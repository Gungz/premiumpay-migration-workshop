import { Q } from '../../src/adapters/couchbase/statements.ts';

/*
 * Minimal in-process stand-in for the Couchbase Node SDK 4.x surface the adapter uses.
 * It models CAS, getAndLock (locked docs reject writes without the lock CAS), document
 * expiry, binary counters, and transactions with staged writes + CAS validation at commit.
 * SQL++ is NOT parsed: only the adapter's statements in statements.ts are recognised.
 * This tests the adapter's mapping logic, not Couchbase itself (contract-tests do that).
 */
export class CouchbaseError extends Error {
  cause?: unknown;
}
export class DocumentNotFoundError extends CouchbaseError {}
export class DocumentExistsError extends CouchbaseError {}
export class CasMismatchError extends CouchbaseError {}
export class DocumentLockedError extends CouchbaseError {}
export class TransactionFailedError extends CouchbaseError {}

type Doc = Record<string, unknown>;
interface Rec { content: Doc; cas: bigint; expiresAt: number | null; lockedUntil: number; lockCas: bigint | null }

const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));

export class FakeCluster {
  readonly data = new Map<string, Map<string, Rec>>(); // "scope.collection" -> key -> rec
  now: () => number;
  private casSeq = 1000n;
  stats = { txAttempts: 0, txCommits: 0 };
  private buckets = new Map<string, FakeBucket>();

  constructor(now: () => number) {
    this.now = now;
  }
  nextCas(): bigint {
    return ++this.casSeq;
  }
  ks(scope: string, coll: string): Map<string, Rec> {
    const k = `${scope}.${coll}`;
    let m = this.data.get(k);
    if (!m) this.data.set(k, (m = new Map()));
    return m;
  }
  live(scope: string, coll: string, key: string): Rec | null {
    const m = this.ks(scope, coll);
    const r = m.get(key);
    if (!r) return null;
    if (r.expiresAt !== null && r.expiresAt <= this.now()) {
      m.delete(key);
      return null;
    }
    return r;
  }
  bucket(name: string): FakeBucket {
    let b = this.buckets.get(name);
    if (!b) this.buckets.set(name, (b = new FakeBucket(this)));
    return b;
  }
  transactions() {
    return { run: (fn: (ctx: FakeAttempt) => Promise<void>) => this.runTx(fn) };
  }
  private async runTx(fn: (ctx: FakeAttempt) => Promise<void>): Promise<{ unstagingComplete: boolean }> {
    for (let attempt = 0; attempt < 10; attempt++) {
      this.stats.txAttempts++;
      const ctx = new FakeAttempt(this);
      try {
        await fn(ctx);
      } catch (e) {
        const f = new TransactionFailedError(`transaction failed: ${(e as Error).message}`);
        f.cause = e;
        throw f;
      }
      if (ctx.commit()) {
        this.stats.txCommits++;
        return { unstagingComplete: true };
      }
    }
    const f = new TransactionFailedError('transaction expired');
    f.cause = new (class TransactionExpiredError extends CouchbaseError {})('expired');
    throw f;
  }
  async close() {}
}

class FakeBucket {
  private scopes = new Map<string, FakeScope>();
  cluster: FakeCluster;
  constructor(c: FakeCluster) {
    this.cluster = c;
  }
  scope(name: string): FakeScope {
    let s = this.scopes.get(name);
    if (!s) this.scopes.set(name, (s = new FakeScope(this.cluster, name)));
    return s;
  }
}

export class FakeScope {
  readonly name: string;
  private cluster: FakeCluster;
  private colls = new Map<string, FakeCollection>();
  constructor(c: FakeCluster, name: string) {
    this.cluster = c;
    this.name = name;
  }
  collection(name: string): FakeCollection {
    let c = this.colls.get(name);
    if (!c) this.colls.set(name, (c = new FakeCollection(this.cluster, this.name, name)));
    return c;
  }
  async query(statement: string, opts: { parameters?: unknown[] } = {}) {
    return { rows: runStatement(statement, (opts.parameters ?? []) as unknown[], (coll) => [...this.cluster.ks(this.name, coll).keys()]
      .map((k) => [k, this.cluster.live(this.name, coll, k)] as const).filter(([, r]) => r).map(([k, r]) => ({ key: k, doc: json(r!.content) }))) };
  }
}

export class FakeCollection {
  readonly scope: string;
  readonly name: string;
  private c: FakeCluster;
  constructor(c: FakeCluster, scope: string, name: string) {
    this.c = c;
    this.scope = scope;
    this.name = name;
  }
  private rec(key: string): Rec {
    const r = this.c.live(this.scope, this.name, key);
    if (!r) throw new DocumentNotFoundError(key);
    return r;
  }
  private locked(r: Rec) {
    return r.lockedUntil > this.c.now();
  }
  async get(key: string) {
    const r = this.rec(key);
    return { content: json(r.content), cas: r.cas };
  }
  async insert(key: string, doc: Doc, opts: { expiry?: number } = {}) {
    if (this.c.live(this.scope, this.name, key)) throw new DocumentExistsError(key);
    const cas = this.c.nextCas();
    this.c.ks(this.scope, this.name).set(key, { content: json(doc), cas, expiresAt: opts.expiry ? this.c.now() + opts.expiry * 1000 : null, lockedUntil: 0, lockCas: null });
    return { cas };
  }
  async replace(key: string, doc: Doc, opts: { cas?: bigint } = {}) {
    const r = this.rec(key);
    if (this.locked(r) && opts.cas !== r.lockCas) throw new DocumentLockedError(key);
    if (opts.cas !== undefined && opts.cas !== r.cas) throw new CasMismatchError(key);
    r.content = json(doc);
    r.cas = this.c.nextCas();
    r.lockedUntil = 0;
    r.lockCas = null;
    return { cas: r.cas };
  }
  async getAndLock(key: string, seconds: number) {
    const r = this.rec(key);
    if (this.locked(r)) throw new DocumentLockedError(key);
    r.cas = this.c.nextCas();
    r.lockCas = r.cas;
    r.lockedUntil = this.c.now() + seconds * 1000;
    return { content: json(r.content), cas: r.cas };
  }
  async unlock(key: string, cas: bigint) {
    const r = this.rec(key);
    if (!this.locked(r) || r.lockCas !== cas) throw new CasMismatchError(key);
    r.lockedUntil = 0;
    r.lockCas = null;
  }
  binary() {
    return {
      increment: async (key: string, delta: number, opts: { initial?: number } = {}) => {
        const r = this.c.live(this.scope, this.name, key);
        if (!r) {
          const value = opts.initial ?? delta;
          this.c.ks(this.scope, this.name).set(key, { content: { value } as Doc, cas: this.c.nextCas(), expiresAt: null, lockedUntil: 0, lockCas: null });
          return { value };
        }
        const value = Number((r.content as { value: number }).value) + delta;
        r.content = { value } as Doc;
        r.cas = this.c.nextCas();
        return { value };
      },
    };
  }
}

interface TxGet { id: string; content: Doc; cas: bigint; coll: FakeCollection }

class FakeAttempt {
  private c: FakeCluster;
  private reads = new Map<string, bigint | null>();
  private staged = new Map<string, { coll: FakeCollection; key: string; content: Doc; insert: boolean }>();
  constructor(c: FakeCluster) {
    this.c = c;
  }
  private k(coll: FakeCollection, key: string) {
    return `${coll.scope}.${coll.name}|${key}`;
  }
  async get(coll: FakeCollection, key: string): Promise<TxGet> {
    const k = this.k(coll, key);
    const s = this.staged.get(k);
    if (s) return { id: key, content: json(s.content), cas: -1n, coll };
    const r = this.c.live(coll.scope, coll.name, key);
    if (!this.reads.has(k)) this.reads.set(k, r ? r.cas : null);
    if (!r) throw new DocumentNotFoundError(key);
    return { id: key, content: json(r.content), cas: r.cas, coll };
  }
  async insert(coll: FakeCollection, key: string, content: Doc): Promise<TxGet> {
    const k = this.k(coll, key);
    if (this.staged.has(k) || this.c.live(coll.scope, coll.name, key)) throw new DocumentExistsError(key);
    this.reads.set(k, null);
    this.staged.set(k, { coll, key, content: json(content), insert: true });
    return { id: key, content: json(content), cas: -1n, coll };
  }
  async replace(doc: TxGet, content: Doc): Promise<TxGet> {
    const k = this.k(doc.coll, doc.id);
    const prev = this.staged.get(k);
    this.staged.set(k, { coll: doc.coll, key: doc.id, content: json(content), insert: prev?.insert ?? false });
    return { ...doc, content: json(content), cas: -1n };
  }
  async query(statement: string, opts: { parameters?: unknown[] } = {}) {
    // Like the server: transaction queries have no query context, so the keyspaces must be qualified
    // (premiumpay.<scope>.<collection>). The scope comes from the statement, whose prefix is then
    // stripped before the statement switch below.
    const qualified = /FROM (?:`?(\w+)`?)\.(?:`?(\w+)`?)\.(\w+)/.exec(statement);
    if (!qualified) throw new Error(`fake couchbase: transaction query is not fully qualified: ${statement.slice(0, 80)}`);
    const scope = qualified[2];
    const rows = runStatement(statement.replace(/(?:`?\w+`?\.){2}(?=\w)/g, ''), opts.parameters ?? [], (coll) => {
      const out = new Map<string, Doc>();
      for (const key of this.c.ks(scope, coll).keys()) {
        const r = this.c.live(scope, coll, key);
        if (r) {
          out.set(key, json(r.content));
          const k = `${scope}.${coll}|${key}`;
          if (!this.reads.has(k)) this.reads.set(k, r.cas);
        }
      }
      for (const s of this.staged.values()) if (s.coll.scope === scope && s.coll.name === coll) out.set(s.key, json(s.content));
      return [...out.entries()].map(([key, doc]) => ({ key, doc }));
    });
    return { rows };
  }
  /** Returns false on a write-write conflict (the SDK would retry the lambda). */
  commit(): boolean {
    for (const [k, seen] of this.reads) {
      const [ks, key] = k.split('|');
      const [scope, coll] = ks.split('.');
      const r = this.c.live(scope, coll, key);
      if ((r ? r.cas : null) !== seen) {
        if (seen === null && this.staged.get(k)?.insert) throw Object.assign(new TransactionFailedError('insert conflict'), { cause: new DocumentExistsError(key) });
        return false;
      }
      if (r && r.lockedUntil > this.c.now() && this.staged.has(k)) return false;
    }
    for (const s of this.staged.values()) {
      this.c.ks(s.coll.scope, s.coll.name).set(s.key, { content: s.content, cas: this.c.nextCas(), expiresAt: null, lockedUntil: 0, lockCas: null });
    }
    return true;
  }
}

type Row = { key: string; doc: Doc };
const cmp = (...fs: Array<(d: Doc) => string>) => (a: Row, b: Row) => {
  for (const f of fs) {
    const x = f(a.doc) ?? '';
    const y = f(b.doc) ?? '';
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};
const s = (f: string) => (d: Doc) => String(d[f] ?? '');

function runStatement(stmt: string, p: unknown[], scan: (coll: string) => Row[]): unknown[] {
  switch (stmt) {
    case Q.invoiceKeysByPolicy:
      return scan('invoices').filter((r) => r.doc.type === 'invoice' && r.doc.policyNo === p[0]).sort(cmp(s('dueDate'), s('invoiceId'))).map((r) => r.key);
    case Q.graceExpiredKeys:
      return scan('invoices').filter((r) => r.doc.type === 'invoice' && ['OPEN', 'PARTIAL'].includes(String(r.doc.status)) && String(r.doc.graceEndsAt) < String(p[0]))
        .sort(cmp(s('graceEndsAt'), s('invoiceId'))).slice(0, Number(p[1])).map((r) => r.key);
    case Q.paymentKeysByPolicy:
      return scan('payments').filter((r) => r.doc.type === 'payment' && r.doc.policyNo === p[0]).sort(cmp(s('createdAt'), s('paymentId'))).reverse().slice(0, Number(p[1])).map((r) => r.key);
    case Q.ledgerByRef:
      return scan('ledger').filter((r) => r.doc.type === 'ledger' && r.doc.refId === p[0]).sort(cmp(s('postedAt'), s('entryId'))).map((r) => r.doc);
    case Q.ledgerByPolicy:
      return scan('ledger').filter((r) => r.doc.type === 'ledger' && r.doc.policyNo === p[0]).sort(cmp(s('postedAt'), s('entryId'))).map((r) => r.doc);
    case Q.outboxUnpublished:
      return scan('outbox').filter((r) => r.doc.type === 'outbox' && (r.doc.publishedAt ?? null) === null).sort(cmp(s('createdAt'), s('eventId'))).slice(0, Number(p[0])).map((r) => r.doc);
    default:
      throw new Error(`fake couchbase: unsupported statement ${stmt.slice(0, 80)}`);
  }
}

export function fakeSdk(now: () => number) {
  const cluster = new FakeCluster(now);
  return {
    cluster,
    sdk: {
      connect: async () => cluster,
      DocumentNotFoundError, DocumentExistsError, CasMismatchError, DocumentLockedError, TransactionFailedError,
    },
  };
}
