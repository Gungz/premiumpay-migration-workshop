/*
 * Minimal in-process stand-in for the MongoDB Node driver 6.x surface the adapter uses:
 * CRUD with a small filter/update language, sessions + withTransaction with write-conflict
 * detection (TransientTransactionError -> the callback is retried), E11000 on duplicate _id.
 * Reads inside a transaction are read-committed + own writes (real Atlas: snapshot).
 * aggregate() is not emulated: read models are covered by contract-tests against Atlas.
 */
type Doc = Record<string, any>;

export class Decimal128 {
  readonly _bsontype = 'Decimal128';
  private readonly s: string;
  constructor(s: string) {
    this.s = s;
  }
  static fromString(s: string) {
    return new Decimal128(s);
  }
  toString() {
    return this.s;
  }
}

class MongoServerError extends Error {
  code?: number;
  errorLabels: string[] = [];
}
const dupError = (ns: string, id: unknown) => Object.assign(new MongoServerError(`E11000 duplicate key error collection: ${ns} index: _id_ dup key: { _id: "${String(id)}" }`), { code: 11000 });
const writeConflict = () => Object.assign(new MongoServerError('WriteConflict'), { code: 112, errorLabels: ['TransientTransactionError'] });

function clone<T>(v: T): T {
  if (v instanceof Date) return new Date(v.getTime()) as T;
  if (v instanceof Decimal128) return v;
  if (Array.isArray(v)) return v.map(clone) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) as T;
  return v;
}
const scalar = (v: unknown) => (v instanceof Date ? v.getTime() : v instanceof Decimal128 ? Number(v.toString()) : v);
const getPath = (d: Doc, path: string) => path.split('.').reduce<any>((o, k) => (o == null ? undefined : o[k]), d);

function cmp(a: unknown, b: unknown): number {
  const x = scalar(a) as any;
  const y = scalar(b) as any;
  if (x === y) return 0;
  if (x === undefined || x === null) return -1;
  if (y === undefined || y === null) return 1;
  return x < y ? -1 : 1;
}

export function matches(d: Doc, f: Doc): boolean {
  for (const [k, cond] of Object.entries(f)) {
    if (k === '$or') {
      if (!(cond as Doc[]).some((c) => matches(d, c))) return false;
      continue;
    }
    const v = getPath(d, k);
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof Decimal128) && Object.keys(cond).some((x) => x.startsWith('$'))) {
      for (const [op, arg] of Object.entries(cond)) {
        const c = cmp(v, arg);
        const ok = op === '$in' ? (arg as unknown[]).some((a) => cmp(v, a) === 0)
          : op === '$lt' ? v != null && c < 0
          : op === '$lte' ? v != null && c <= 0
          : op === '$gt' ? v != null && c > 0
          : op === '$gte' ? v != null && c >= 0
          : op === '$ne' ? c !== 0
          : (() => { throw new Error(`fake mongo: operator ${op}`); })();
        if (!ok) return false;
      }
    } else if (cond === null) {
      if (v !== null && v !== undefined) return false;
    } else if (cmp(v, cond) !== 0) return false;
  }
  return true;
}

function applyUpdate(d: Doc, u: Doc, inserting: boolean): Doc {
  const out = clone(d);
  for (const [op, fields] of Object.entries(u)) {
    for (const [k, v] of Object.entries(fields as Doc)) {
      if (op === '$set' || (op === '$setOnInsert' && inserting)) out[k] = clone(v);
      else if (op === '$inc') out[k] = Number(out[k] ?? 0) + Number(v);
      else if (op === '$unset') delete out[k];
      else if (op !== '$setOnInsert') throw new Error(`fake mongo: update ${op}`);
    }
  }
  return out;
}

interface Rec { doc: Doc; ts: number }

class Server {
  data = new Map<string, Map<unknown, Rec>>();
  clock = 0;
  stats = { txRetries: 0 };
  ns(name: string) {
    let m = this.data.get(name);
    if (!m) this.data.set(name, (m = new Map()));
    return m;
  }
}

class Tx {
  readonly start: number;
  readonly staged = new Map<string, Map<unknown, Doc | null>>();
  constructor(start: number) {
    this.start = start;
  }
}

export class FakeSession {
  tx: Tx | null = null;
  private server: Server;
  constructor(server: Server) {
    this.server = server;
  }
  async withTransaction(fn: () => Promise<void>) {
    for (let attempt = 0; attempt < 20; attempt++) {
      this.tx = new Tx(this.server.clock);
      try {
        await fn();
        this.commit();
        return;
      } catch (e) {
        if ((e as MongoServerError).errorLabels?.includes('TransientTransactionError')) {
          this.server.stats.txRetries++;
          continue;
        }
        throw e;
      } finally {
        this.tx = null;
      }
    }
    throw writeConflict();
  }
  private commit() {
    const tx = this.tx!;
    for (const [ns, docs] of tx.staged) for (const id of docs.keys()) {
      const r = this.server.ns(ns).get(id);
      if (r && r.ts > tx.start) throw writeConflict();
    }
    for (const [ns, docs] of tx.staged) for (const [id, d] of docs) {
      const ts = ++this.server.clock;
      if (d === null) this.server.ns(ns).delete(id);
      else this.server.ns(ns).set(id, { doc: d, ts });
    }
  }
  async endSession() {}
}

class Cursor {
  private docs: Doc[];
  constructor(docs: Doc[]) {
    this.docs = docs;
  }
  sort(spec: Doc) {
    const keys = Object.entries(spec);
    this.docs.sort((a, b) => {
      for (const [k, dir] of keys) {
        const c = cmp(getPath(a, k), getPath(b, k));
        if (c) return c * (dir as number);
      }
      return 0;
    });
    return this;
  }
  limit(n: number) {
    this.docs = this.docs.slice(0, n);
    return this;
  }
  async toArray() {
    return this.docs.map(clone);
  }
}

class FakeCollection {
  private server: Server;
  private name: string;
  constructor(server: Server, name: string) {
    this.server = server;
    this.name = name;
  }
  private view(session?: FakeSession): Map<unknown, Doc> {
    const out = new Map<unknown, Doc>([...this.server.ns(this.name)].map(([id, r]) => [id, r.doc]));
    const staged = session?.tx?.staged.get(this.name);
    if (staged) for (const [id, d] of staged) (d === null ? out.delete(id) : out.set(id, d));
    return out;
  }
  private write(id: unknown, d: Doc | null, session?: FakeSession) {
    const tx = session?.tx;
    if (tx) {
      const r = this.server.ns(this.name).get(id);
      if (r && r.ts > tx.start) throw writeConflict(); // modified after this transaction started
      let m = tx.staged.get(this.name);
      if (!m) tx.staged.set(this.name, (m = new Map()));
      m.set(id, d);
      return;
    }
    if (d === null) this.server.ns(this.name).delete(id);
    else this.server.ns(this.name).set(id, { doc: d, ts: ++this.server.clock });
  }
  private first(filter: Doc, session?: FakeSession): Doc | null {
    for (const d of this.view(session).values()) if (matches(d, filter)) return d;
    return null;
  }
  async findOne(filter: Doc, opts: { session?: FakeSession; projection?: Doc } = {}) {
    const d = this.first(filter, opts.session);
    return d ? clone(d) : null;
  }
  find(filter: Doc, opts: { session?: FakeSession } = {}) {
    return new Cursor([...this.view(opts.session).values()].filter((d) => matches(d, filter)));
  }
  async insertOne(doc: Doc, opts: { session?: FakeSession } = {}) {
    if (this.view(opts.session).has(doc._id)) throw dupError(this.name, doc._id);
    this.write(doc._id, clone(doc), opts.session);
    return { insertedId: doc._id };
  }
  async replaceOne(filter: Doc, doc: Doc, opts: { session?: FakeSession } = {}) {
    const cur = this.first(filter, opts.session);
    if (!cur) return { matchedCount: 0, modifiedCount: 0 };
    this.write(cur._id, { ...clone(doc), _id: cur._id }, opts.session);
    return { matchedCount: 1, modifiedCount: 1 };
  }
  async updateOne(filter: Doc, update: Doc, opts: { session?: FakeSession; upsert?: boolean } = {}) {
    const cur = this.first(filter, opts.session);
    if (cur) {
      this.write(cur._id, applyUpdate(cur, update, false), opts.session);
      return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
    }
    if (opts.upsert) {
      const base = Object.fromEntries(Object.entries(filter).filter(([k]) => !k.startsWith('$')));
      this.write(base._id, applyUpdate(base, update, true), opts.session);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    }
    return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
  }
  async findOneAndUpdate(filter: Doc, update: Doc, opts: { session?: FakeSession; upsert?: boolean; returnDocument?: string } = {}) {
    const cur = this.first(filter, opts.session);
    if (!cur && !opts.upsert) return null;
    const base = cur ?? Object.fromEntries(Object.entries(filter).filter(([k]) => !k.startsWith('$')));
    const next = applyUpdate(base, update, !cur);
    this.write(next._id, next, opts.session);
    return clone(opts.returnDocument === 'after' ? next : cur);
  }
  async bulkWrite(ops: Array<{ updateOne: { filter: Doc; update: Doc; upsert?: boolean } }>, opts: { session?: FakeSession } = {}) {
    for (const op of ops) {
      const cur = this.first(op.updateOne.filter, opts.session);
      if (cur) continue; // $setOnInsert only: an existing document is left untouched (no write, no conflict)
      await this.updateOne(op.updateOne.filter, op.updateOne.update, { session: opts.session, upsert: op.updateOne.upsert });
    }
    return { ok: 1 };
  }
  aggregate() {
    throw new Error('fake mongo: aggregate() is not emulated (covered by contract-tests against Atlas)');
  }
}

export function fakeMongoDriver() {
  const server = new Server();
  class MongoClient {
    constructor(_uri: string, _opts?: unknown) {}
    async connect() {
      return this;
    }
    db(name: string) {
      return { collection: (c: string) => new FakeCollection(server, `${name}.${c}`) };
    }
    startSession() {
      return new FakeSession(server);
    }
    async close() {}
  }
  return { server, driver: { MongoClient, Decimal128 } };
}
