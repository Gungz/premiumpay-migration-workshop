import { AGING_BUCKETS, AGING_TOP_N, agingBucketOf } from '../../domain/aging.ts';
import { daysBetween } from '../../domain/dates.ts';
import { claimIdOfPayout } from '../../domain/ids.ts';
import { currencyOf, type Market } from '../../domain/markets.ts';
import { formatMinor, toMinor } from '../../domain/money.ts';
import { fuzzyScore, highlight } from '../../domain/textsearch.ts';
import type {
  AgingBucket, AgingReport, Claim, ClaimHit, CollectionsRow, Customer, CustomerHit, IdempotencyRecord, Invoice,
  LedgerEntry, OutboxEvent, Payment, PaymentSession, Policy, Policy360, ReconCandidate, ReconRun,
} from '../../domain/types.ts';
import { ConcurrencyError, DuplicateKeyError, LockedError, NotFoundError } from '../../errors.ts';
import type {
  ClaimRepository, CustomerRepository, DataStore, InvoiceRepository, LedgerRepository, OutboxRepository,
  PaymentRepository, PolicyRepository, ReadModels, Repositories, ServerLogic, SettlementMode, TxRepositories,
} from '../../ports.ts';

/*
 * In-memory reference backend. It is the executable specification the Couchbase and
 * MongoDB adapters are contract-tested against, so it implements the same semantics:
 *   - `_rev` optimistic concurrency (Couchbase CAS / MongoDB version)
 *   - transactions with read-set validation at commit (Couchbase ACID transactions /
 *     MongoDB multi-document transactions); inserts of an existing key -> DuplicateKeyError
 *   - document expiry for idempotency keys and payment sessions (Couchbase TTL / MongoDB TTL index)
 *   - getAndLock-style claim locks with a 30 s ceiling
 * Single-threaded JavaScript makes commit() atomic because it never awaits.
 */
export interface MemoryStoreOptions {
  settlementMode?: SettlementMode;
  serverLogic?: ServerLogic;
  /** Epoch-millis clock used for expiry and lock timeouts (tests advance it). */
  now?: () => number;
}

type Coll = 'policies' | 'invoices' | 'payments' | 'claims' | 'customers' | 'ledger' | 'outbox' | 'idempotency' | 'sessions' | 'recon';
const COLLS: Coll[] = ['policies', 'invoices', 'payments', 'claims', 'customers', 'ledger', 'outbox', 'idempotency', 'sessions', 'recon'];

interface Rec {
  doc: Record<string, unknown>;
  rev: number;
  expiresAt: number | null;
  lockUntil: number;
}

type Doc = Record<string, unknown>;
const MAX_LOCK_SECONDS = 30;
const clone = <T>(v: T): T => structuredClone(v);
const strip = (v: Doc): Doc => {
  const { _rev, ...rest } = v;
  void _rev;
  return clone(rest);
};
const byKey = <T>(...keys: Array<(x: T) => string | number>) => (a: T, b: T) => {
  for (const k of keys) {
    const x = k(a);
    const y = k(b);
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
};

interface Write {
  coll: Coll;
  id: string;
  doc: Doc;
  appendOnly: boolean;
}

class MemoryTx {
  readonly reads = new Map<string, number | null>();
  readonly writes = new Map<string, Write>();
  readonly handed = new Map<string, Doc[]>();
  readonly store: MemoryStore;
  constructor(store: MemoryStore) {
    this.store = store;
  }

  get<T>(coll: Coll, id: string): T | null {
    const k = `${coll}|${id}`;
    const w = this.writes.get(k);
    if (w) return this.hand(k, clone(w.doc)) as T;
    const r = this.store.live(coll, id);
    if (!this.reads.has(k)) this.reads.set(k, r ? r.rev : null);
    if (!r) return null;
    return this.hand(k, { ...clone(r.doc), _rev: r.rev }) as T;
  }

  insert<T>(coll: Coll, id: string, value: Doc): T {
    const k = `${coll}|${id}`;
    if (this.writes.has(k) || this.store.live(coll, id)) throw new DuplicateKeyError(`${coll}/${id}`);
    this.reads.set(k, null);
    this.writes.set(k, { coll, id, doc: strip(value), appendOnly: false });
    return this.hand(k, strip(value)) as T;
  }

  replace<T>(coll: Coll, id: string, value: Doc): T {
    const k = `${coll}|${id}`;
    if (!this.writes.has(k)) {
      const r = this.store.live(coll, id);
      if (!r) throw new NotFoundError(coll, id);
      if (value._rev !== r.rev) throw new ConcurrencyError(`${coll}/${id} was modified concurrently`);
      if (!this.reads.has(k)) this.reads.set(k, r.rev);
    }
    this.writes.set(k, { coll, id, doc: strip(value), appendOnly: false });
    return this.hand(k, strip(value)) as T;
  }

  append(coll: Coll, id: string, value: Doc): void {
    const k = `${coll}|${id}`;
    if (this.writes.has(k) || this.store.live(coll, id)) return; // idempotent per id
    this.writes.set(k, { coll, id, doc: strip(value), appendOnly: true });
  }

  /** Visible documents of a collection: committed state overlaid with this transaction's writes. */
  scan<T>(coll: Coll, pred: (d: Doc) => boolean): T[] {
    const out = new Map<string, Doc>();
    for (const [id, r] of this.store.entries(coll)) {
      const k = `${coll}|${id}`;
      if (!this.reads.has(k)) this.reads.set(k, r.rev);
      out.set(id, { ...clone(r.doc), _rev: r.rev });
    }
    for (const w of this.writes.values()) if (w.coll === coll) out.set(w.id, clone(w.doc));
    return [...out.entries()].filter(([, d]) => pred(d)).map(([id, d]) => this.hand(`${coll}|${id}`, d) as T);
  }

  private hand(k: string, d: Doc): Doc {
    const list = this.handed.get(k) ?? [];
    list.push(d);
    this.handed.set(k, list);
    return d;
  }
}

export class MemoryStore implements DataStore {
  readonly name = 'memory' as const;
  readonly settlementMode: SettlementMode;
  readonly serverLogic?: ServerLogic;
  readonly repos: Repositories;
  readonly read: ReadModels;
  private readonly data = new Map<Coll, Map<string, Rec>>();
  private readonly counterValues = new Map<string, number>();
  private readonly now: () => number;
  private revSeq = 0;

  constructor(opts: MemoryStoreOptions = {}) {
    this.settlementMode = opts.settlementMode ?? 'in-transaction';
    this.serverLogic = opts.serverLogic;
    this.now = opts.now ?? (() => Date.now());
    for (const c of COLLS) this.data.set(c, new Map());
    this.repos = this.buildRepos();
    this.read = this.buildReadModels();
  }

  // ---- storage primitives -------------------------------------------------

  /** Committed, non-expired record (expired ones are purged lazily, like Couchbase expiry pager / TTL monitor). */
  live(coll: Coll, id: string): Rec | null {
    const m = this.data.get(coll)!;
    const r = m.get(id);
    if (!r) return null;
    if (r.expiresAt !== null && r.expiresAt <= this.now()) {
      m.delete(id);
      return null;
    }
    return r;
  }

  entries(coll: Coll): Array<[string, Rec]> {
    const out: Array<[string, Rec]> = [];
    for (const id of [...this.data.get(coll)!.keys()]) {
      const r = this.live(coll, id);
      if (r) out.push([id, r]);
    }
    return out;
  }

  private docs<T>(coll: Coll, pred: (d: Doc) => boolean = () => true): T[] {
    return this.entries(coll).filter(([, r]) => pred(r.doc)).map(([, r]) => ({ ...clone(r.doc), _rev: r.rev }) as T);
  }

  private put(coll: Coll, id: string, doc: Doc, expiresAt: number | null = null): number {
    const rev = ++this.revSeq;
    this.data.get(coll)!.set(id, { doc: strip(doc), rev, expiresAt, lockUntil: 0 });
    return rev;
  }

  private kvGet<T>(coll: Coll, id: string): T | null {
    const r = this.live(coll, id);
    return r ? ({ ...clone(r.doc), _rev: r.rev } as T) : null;
  }

  private kvInsert<T>(coll: Coll, id: string, value: Doc, ttlSeconds?: number): T {
    if (this.live(coll, id)) throw new DuplicateKeyError(`${coll}/${id}`);
    const rev = this.put(coll, id, value, ttlSeconds ? this.now() + ttlSeconds * 1000 : null);
    return { ...strip(value), _rev: rev } as T;
  }

  private kvReplace<T>(coll: Coll, id: string, value: Doc): T {
    const r = this.live(coll, id);
    if (!r) throw new NotFoundError(coll, id);
    const locked = r.lockUntil > this.now();
    if (value._rev !== r.rev) {
      if (locked) throw new LockedError(coll, id);
      throw new ConcurrencyError(`${coll}/${id} was modified concurrently`);
    }
    const rev = this.put(coll, id, value, r.expiresAt); // a successful replace also releases a lock
    return { ...strip(value), _rev: rev } as T;
  }

  /** Test/tooling helper: committed documents of a collection without adapter fields. */
  dump(coll: Coll): Doc[] {
    return this.entries(coll).map(([, r]) => clone(r.doc));
  }

  // ---- transactions -------------------------------------------------------

  async transaction<T>(fn: (tx: TxRepositories) => Promise<T>): Promise<T> {
    let last: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      const tx = new MemoryTx(this);
      const result = await fn(this.txRepos(tx));
      try {
        this.commit(tx);
        return result;
      } catch (e) {
        // Write-write conflicts are retried by the transaction itself; a duplicate key is surfaced
        // (the caller has to re-plan, e.g. re-read which invoices already exist).
        if (!(e instanceof ConcurrencyError) || e instanceof DuplicateKeyError) throw e;
        last = e;
      }
    }
    throw last;
  }

  private commit(tx: MemoryTx): void {
    const now = this.now();
    for (const [k, seen] of tx.reads) {
      const [coll, id] = k.split('|') as [Coll, string];
      const cur = this.live(coll, id);
      const rev = cur ? cur.rev : null;
      if (rev === seen) continue;
      if (seen === null) throw new DuplicateKeyError(`${coll}/${id}`);
      throw new ConcurrencyError(`${coll}/${id} was modified by a concurrent transaction`);
    }
    for (const w of tx.writes.values()) {
      const r = this.live(w.coll, w.id);
      if (r && !w.appendOnly && r.lockUntil > now) throw new ConcurrencyError(`${w.coll}/${w.id} is locked`);
    }
    for (const [k, w] of tx.writes) {
      if (w.appendOnly && this.live(w.coll, w.id)) continue;
      const rev = this.put(w.coll, w.id, w.doc);
      for (const h of tx.handed.get(k) ?? []) h._rev = rev;
    }
  }

  private txRepos(tx: MemoryTx): TxRepositories {
    const entity = <T extends Doc>(coll: Coll, idOf: (v: T) => string) => ({
      get: async (id: string) => tx.get<T>(coll, id),
      insert: async (v: T) => tx.insert<T>(coll, idOf(v), v),
      update: async (v: T) => tx.replace<T>(coll, idOf(v), v),
    });
    const policies = entity<Policy & Doc>('policies', (p) => p.policyNo) as PolicyRepository;
    const invoices: InvoiceRepository = {
      ...(entity<Invoice & Doc>('invoices', (i) => i.invoiceId) as Pick<InvoiceRepository, 'get' | 'insert' | 'update'>),
      listByPolicy: async (policyNo) => tx.scan<Invoice>('invoices', (d) => d.policyNo === policyNo).sort(byKey((i) => i.dueDate, (i) => i.invoiceId)),
      findGraceExpired: async () => {
        throw new Error('findGraceExpired is not available inside a transaction');
      },
    };
    const payments: PaymentRepository = {
      ...(entity<Payment & Doc>('payments', (p) => p.paymentId) as Pick<PaymentRepository, 'get' | 'insert' | 'update'>),
      listByPolicy: async (policyNo, limit) =>
        tx.scan<Payment>('payments', (d) => d.policyNo === policyNo).sort(byKey((p) => p.createdAt)).reverse().slice(0, limit),
    };
    const claimBase = entity<Claim & Doc>('claims', (c) => c.claimId);
    const claims: ClaimRepository = {
      ...(claimBase as Pick<ClaimRepository, 'get' | 'insert' | 'update'>),
      lockForPayout: async () => {
        throw new Error('lockForPayout is not available inside a transaction');
      },
      unlock: async () => undefined,
      getByPayoutId: async (payoutId) => {
        const c = tx.get<Claim>('claims', claimIdOfPayout(payoutId));
        return c && c.payouts.some((p) => p.payoutId === payoutId) ? c : null;
      },
    };
    const customers = entity<Customer & Doc>('customers', (c) => c.customerId) as CustomerRepository;
    const ledger: LedgerRepository = {
      append: async (entries) => {
        for (const e of entries) tx.append('ledger', e.entryId, e as unknown as Doc);
      },
      listByRef: async (market, refId) => tx.scan<LedgerEntry>('ledger', (d) => d.market === market && d.refId === refId).map(strip) as unknown as LedgerEntry[],
      listByPolicy: async (policyNo) => tx.scan<LedgerEntry>('ledger', (d) => d.policyNo === policyNo).map(strip) as unknown as LedgerEntry[],
    };
    const outbox: OutboxRepository = {
      add: async (e) => tx.append('outbox', e.eventId, e as unknown as Doc),
      listUnpublished: async (market, limit) =>
        (tx.scan<OutboxEvent>('outbox', (d) => d.market === market && d.publishedAt === null).map(strip) as unknown as OutboxEvent[])
          .sort(byKey((e) => e.createdAt, (e) => e.eventId)).slice(0, limit),
      markPublished: async () => {
        throw new Error('markPublished is not available inside a transaction');
      },
    };
    return { policies, invoices, payments, claims, customers, ledger, outbox };
  }

  // ---- repositories -------------------------------------------------------

  private buildRepos(): Repositories {
    const entity = <T extends Doc>(coll: Coll, idOf: (v: T) => string) => ({
      get: async (id: string) => this.kvGet<T>(coll, id),
      insert: async (v: T) => this.kvInsert<T>(coll, idOf(v), v),
      update: async (v: T) => this.kvReplace<T>(coll, idOf(v), v),
    });
    const sortLedger = (xs: LedgerEntry[]) => xs.map((x) => strip(x as unknown as Doc) as unknown as LedgerEntry).sort(byKey((e) => e.postedAt, (e) => e.entryId));

    const claimBase = entity<Claim & Doc>('claims', (c) => c.claimId);
    const claims: ClaimRepository = {
      ...(claimBase as Pick<ClaimRepository, 'get' | 'insert' | 'update'>),
      lockForPayout: async (claimId, seconds) => {
        const r = this.live('claims', claimId);
        if (!r) throw new NotFoundError('claim', claimId);
        const now = this.now();
        if (r.lockUntil > now) throw new LockedError('claim', claimId);
        r.rev = ++this.revSeq; // getAndLock returns a new CAS
        r.lockUntil = now + Math.min(seconds, MAX_LOCK_SECONDS) * 1000;
        return { ...clone(r.doc), _rev: r.rev } as unknown as Claim;
      },
      unlock: async (c) => {
        const r = this.live('claims', c.claimId);
        if (r && r.rev === c._rev && r.lockUntil > this.now()) r.lockUntil = 0;
      },
      getByPayoutId: async (payoutId) => {
        const c = this.kvGet<Claim>('claims', claimIdOfPayout(payoutId));
        return c && c.payouts.some((p) => p.payoutId === payoutId) ? c : null;
      },
    };

    return {
      policies: entity<Policy & Doc>('policies', (p) => p.policyNo) as PolicyRepository,
      invoices: {
        ...(entity<Invoice & Doc>('invoices', (i) => i.invoiceId) as Pick<InvoiceRepository, 'get' | 'insert' | 'update'>),
        listByPolicy: async (policyNo) => this.docs<Invoice>('invoices', (d) => d.policyNo === policyNo).sort(byKey((i) => i.dueDate, (i) => i.invoiceId)),
        findGraceExpired: async (market, asOf, limit) =>
          this.docs<Invoice>('invoices', (d) => d.market === market && (d.status === 'OPEN' || d.status === 'PARTIAL') && String(d.graceEndsAt) < asOf)
            .sort(byKey((i) => i.graceEndsAt, (i) => i.invoiceId))
            .slice(0, limit),
      },
      payments: {
        ...(entity<Payment & Doc>('payments', (p) => p.paymentId) as Pick<PaymentRepository, 'get' | 'insert' | 'update'>),
        listByPolicy: async (policyNo, limit) =>
          this.docs<Payment>('payments', (d) => d.policyNo === policyNo).sort(byKey((p) => p.createdAt, (p) => p.paymentId)).reverse().slice(0, limit),
      },
      claims,
      customers: entity<Customer & Doc>('customers', (c) => c.customerId) as CustomerRepository,
      ledger: {
        append: async (entries) => {
          for (const e of entries) if (!this.live('ledger', e.entryId)) this.put('ledger', e.entryId, e as unknown as Doc);
        },
        listByRef: async (market, refId) => sortLedger(this.docs<LedgerEntry>('ledger', (d) => d.market === market && d.refId === refId)),
        listByPolicy: async (policyNo) => sortLedger(this.docs<LedgerEntry>('ledger', (d) => d.policyNo === policyNo)),
      },
      outbox: {
        add: async (e) => {
          if (!this.live('outbox', e.eventId)) this.put('outbox', e.eventId, e as unknown as Doc);
        },
        listUnpublished: async (market, limit) =>
          this.docs<OutboxEvent>('outbox', (d) => d.market === market && d.publishedAt === null)
            .map((e) => strip(e as unknown as Doc) as unknown as OutboxEvent)
            .sort(byKey((e) => e.createdAt, (e) => e.eventId))
            .slice(0, limit),
        markPublished: async (eventId, _market, at) => {
          const r = this.live('outbox', eventId);
          if (r && r.doc.publishedAt === null) this.put('outbox', eventId, { ...r.doc, publishedAt: at });
        },
      },
      idempotency: {
        get: async (market, key) => {
          const r = this.live('idempotency', `${market}|${key}`);
          return r ? (clone(r.doc) as unknown as IdempotencyRecord) : null;
        },
        insertIfAbsent: async (market, rec, ttlSeconds) => {
          const id = `${market}|${rec.key}`;
          if (this.live('idempotency', id)) return false;
          this.put('idempotency', id, rec as unknown as Doc, this.now() + ttlSeconds * 1000);
          return true;
        },
      },
      sessions: {
        insert: async (s, ttlSeconds) => {
          this.kvInsert('sessions', s.sessionId, s as unknown as Doc, ttlSeconds);
        },
        get: async (sessionId) => {
          const r = this.live('sessions', sessionId);
          return r ? (clone(r.doc) as unknown as PaymentSession) : null;
        },
      },
      counters: {
        next: async (name, n = 1) => {
          const v = (this.counterValues.get(name) ?? 0) + n;
          this.counterValues.set(name, v);
          return v;
        },
      },
      recon: {
        insert: async (run) => {
          this.kvInsert('recon', run.runId, run as unknown as Doc);
        },
        get: async (runId) => {
          const r = this.live('recon', runId);
          return r ? (clone(r.doc) as unknown as ReconRun) : null;
        },
      },
    };
  }

  // ---- read models (the legacy SQL++ / FTS queries) -----------------------

  private buildReadModels(): ReadModels {
    const marketOk = (m: Market | undefined) => (d: Doc) => !m || d.market === m;
    return {
      policy360: async (policyNo): Promise<Policy360 | null> => {
        const policy = this.kvGet<Policy>('policies', policyNo);
        if (!policy) return null;
        return {
          policy,
          customer: this.kvGet<Customer>('customers', policy.customerId),
          invoices: this.docs<Invoice>('invoices', (d) => d.policyNo === policyNo).sort(byKey((i) => i.dueDate, (i) => i.invoiceId)),
          payments: this.docs<Payment>('payments', (d) => d.policyNo === policyNo).sort(byKey((p) => p.createdAt, (p) => p.paymentId)).reverse().slice(0, 20),
          claims: this.docs<Claim>('claims', (d) => d.policyNo === policyNo).sort(byKey((c) => c.submittedAt, (c) => c.claimId)).reverse(),
        };
      },

      aging: async (market, asOf): Promise<AgingReport> => {
        const currency = currencyOf(market);
        const rows = this.docs<Invoice>('invoices', (d) => d.market === market && (d.status === 'OPEN' || d.status === 'PARTIAL'))
          .map((i) => ({ i, out: toMinor(i.outstanding, currency), dpd: daysBetween(i.dueDate, asOf) }))
          .filter((r) => r.out > 0n);
        const buckets: AgingBucket[] = AGING_BUCKETS.map((bucket) => {
          const inB = rows.filter((r) => agingBucketOf(r.dpd) === bucket)
            .sort((a, b) => (a.out === b.out ? (a.i.invoiceId < b.i.invoiceId ? -1 : 1) : a.out > b.out ? -1 : 1));
          return {
            bucket,
            count: inB.length,
            total: formatMinor(inB.reduce((s, r) => s + r.out, 0n), currency),
            top: inB.slice(0, AGING_TOP_N).map((r) => ({ invoiceId: r.i.invoiceId, policyNo: r.i.policyNo, outstanding: r.i.outstanding, daysPastDue: Math.max(r.dpd, 0) })),
          };
        });
        return { market, asOf, currency, buckets };
      },

      collections: async (from, to, market): Promise<CollectionsRow[]> => {
        const groups = new Map<string, CollectionsRow & { minor: bigint }>();
        for (const p of this.docs<Payment>('payments', (d) => d.status === 'SETTLED' && marketOk(market)(d))) {
          const day = (p.settledAt ?? '').slice(0, 10);
          if (day < from || day > to) continue;
          const k = `${day}|${p.market}|${p.method}`;
          const g = groups.get(k) ?? { day, market: p.market, method: p.method, payments: 0, allocated: '', invoicesPaid: 0, minor: 0n };
          g.payments += 1;
          for (const a of p.allocations) {
            g.minor += toMinor(a.amount, p.currency);
            if (a.fullyPaid) g.invoicesPaid += 1;
          }
          groups.set(k, g);
        }
        return [...groups.values()]
          .sort(byKey((r) => r.day, (r) => r.market, (r) => r.method))
          .map(({ minor, ...r }) => ({ ...r, allocated: formatMinor(minor, currencyOf(r.market)) }));
      },

      searchCustomers: async (q, market, limit): Promise<CustomerHit[]> =>
        this.docs<Customer>('customers', marketOk(market))
          .map((c) => ({ c, s: fuzzyScore(q, [c.fullName, c.city, c.email].filter(Boolean).join(' ')).score }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s || (a.c.customerId < b.c.customerId ? -1 : 1))
          .slice(0, limit)
          .map(({ c, s }) => ({ customerId: c.customerId, market: c.market, fullName: c.fullName, city: c.city, score: s })),

      searchClaims: async (q, market, limit): Promise<ClaimHit[]> =>
        this.docs<Claim>('claims', marketOk(market))
          .map((c) => ({ c, m: fuzzyScore(q, `${c.notes ?? ''} ${c.type}`) }))
          .filter((x) => x.m.score > 0)
          .sort((a, b) => b.m.score - a.m.score || (a.c.claimId < b.c.claimId ? -1 : 1))
          .slice(0, limit)
          .map(({ c, m }) => ({ claimId: c.claimId, market: c.market, policyNo: c.policyNo, status: c.status, score: m.score, highlights: highlight(c.notes ?? '', m.matched) })),

      reconCandidates: async (market, fromDate, toDate): Promise<ReconCandidate[]> => {
        const inWindow = (ts: string | null) => !!ts && ts.slice(0, 10) >= fromDate && ts.slice(0, 10) <= toDate;
        const pays: ReconCandidate[] = this.docs<Payment>('payments', (d) => d.market === market && d.status === 'SETTLED')
          .filter((p) => inWindow(p.settledAt))
          .sort(byKey((p) => p.settledAt ?? '', (p) => p.paymentId))
          .map((p) => ({ kind: 'PAYMENT', id: p.paymentId, reference: p.gatewayRef, amount: p.amount, valueDate: p.settledAt!.slice(0, 10) }));
        const outs: ReconCandidate[] = [];
        for (const c of this.docs<Claim>('claims', (d) => d.market === market)) {
          for (const po of c.payouts) {
            if (po.status === 'SETTLED' && inWindow(po.settledAt)) outs.push({ kind: 'PAYOUT', id: po.payoutId, reference: po.bankRef, amount: po.amount, valueDate: po.settledAt!.slice(0, 10) });
          }
        }
        return [...pays, ...outs.sort(byKey((o) => o.valueDate, (o) => o.id))];
      },
    };
  }

  async close(): Promise<void> {}
}
