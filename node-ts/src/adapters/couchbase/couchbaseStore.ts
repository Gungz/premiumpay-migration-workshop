import { AGING_BUCKETS, AGING_TOP_N } from '../../domain/aging.ts';
import { claimIdOfPayout } from '../../domain/ids.ts';
import { currencyOf, MARKETS, type Market, marketOf } from '../../domain/markets.ts';
import { currencyDigits, formatMinor, normalizeAmount } from '../../domain/money.ts';
import type {
  AgingBucket, AgingReport, Claim, ClaimHit, CollectionsRow, Customer, CustomerHit, IdempotencyRecord, Invoice,
  LedgerEntry, OutboxEvent, Payment, PaymentSession, Policy, Policy360, ReconCandidate, ReconRun,
} from '../../domain/types.ts';
import { AppError, ConcurrencyError, DuplicateKeyError, LockedError, NotFoundError } from '../../errors.ts';
import type {
  ClaimRepository, DataStore, InvoiceRepository, LedgerRepository, OutboxRepository, PaymentRepository, ReadModels,
  Repositories, ServerLogic, SettlementMode, TxRepositories,
} from '../../ports.ts';
import type { EntityName } from '../entitySpecs.ts';
import { fromLegacy, idOfKey, keyOf, toLegacy } from './legacyCodec.ts';
import { sqlFile } from './sqlFiles.ts';
import { Q } from './statements.ts';

/*
 * Couchbase Server 8.0 / Capella adapter (the "before" app, Node SDK 4.x).
 *   KV        get / insert / replace({ cas }) / getAndLock / unlock / binary().increment
 *   ACID      cluster.transactions().run(ctx => ...), ctx.query with fully qualified keyspaces
 *   SQL++     scope.query() with the files in couchbase-assets/queries
 *   Search    scope.search() on the scoped indexes pp_customers_<scope> / pp_claims_<scope>
 *   UDFs      calcInstallments / allocatePayment (JavaScript library), proRataRefund (inline SQL++)
 * `_rev` holds the CAS (outside transactions) or the TransactionGetResult (inside).
 * The SDK module is injectable so test/couchbase-adapter.test.ts can run it against a fake.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Sdk = any;
type Cluster = any;
type Scope = any;
type Collection = any;
type Doc = Record<string, unknown>;

const BUCKET = 'premiumpay';
const MARKET_LIST = Object.keys(MARKETS) as Market[];

export const COLLECTION: Record<EntityName, string> = {
  policy: 'policies', invoice: 'invoices', payment: 'payments', claim: 'claims', customer: 'customers',
  ledger: 'ledger', recon: 'recon', outbox: 'outbox', idempotency: 'idempotency', session: 'sessions',
};

export interface CouchbaseStoreOptions {
  settlementMode: SettlementMode;
  useUdfs: boolean;
}

function errName(e: unknown): string[] {
  const names: string[] = [];
  let c: unknown = e;
  for (let i = 0; i < 4 && c && typeof c === 'object'; i++) {
    let proto = Object.getPrototypeOf(c);
    while (proto && proto !== Object.prototype) {
      if (proto.constructor?.name) names.push(proto.constructor.name);
      proto = Object.getPrototypeOf(proto);
    }
    c = (c as { cause?: unknown }).cause;
  }
  return names;
}
let sdkRef: Sdk = null;
/** True if e (or its cause chain) is the SDK error class `name` (instanceof when the SDK exports it, else by class name). */
function isErr(e: unknown, name: string): boolean {
  const cls = sdkRef?.[name];
  let c: unknown = e;
  for (let i = 0; cls && i < 4 && c; i++) {
    if (c instanceof cls) return true;
    c = (c as { cause?: unknown }).cause;
  }
  return errName(e).includes(name);
}

function rootAppError(e: unknown): AppError | null {
  let c: unknown = e;
  for (let i = 0; i < 5 && c; i++) {
    if (c instanceof AppError) return c;
    c = (c as { cause?: unknown }).cause;
  }
  return null;
}

const casEq = (a: unknown, b: unknown) => a !== undefined && b !== undefined && String(a) === String(b);

export class CouchbaseStore implements DataStore {
  readonly name = 'couchbase' as const;
  readonly settlementMode: SettlementMode;
  readonly serverLogic?: ServerLogic;
  readonly repos: Repositories;
  readonly read: ReadModels;
  private readonly cluster: Cluster;
  private readonly sdk: Sdk;
  private readonly bucket: any;

  constructor(cluster: Cluster, sdk: Sdk, opts: CouchbaseStoreOptions) {
    this.cluster = cluster;
    this.sdk = sdk;
    sdkRef = sdk;
    this.bucket = cluster.bucket(BUCKET);
    this.settlementMode = opts.settlementMode;
    if (opts.useUdfs) this.serverLogic = this.buildServerLogic();
    this.repos = this.buildRepos();
    this.read = this.buildReadModels();
  }

  scope(m: Market): Scope {
    return this.bucket.scope(MARKETS[m].scope);
  }

  coll(e: EntityName, m: Market): Collection {
    return this.scope(m).collection(COLLECTION[e]);
  }

  private async rows<T>(m: Market, statement: string, parameters: unknown): Promise<T[]> {
    const res = await this.scope(m).query(statement, { parameters });
    return res.rows as T[];
  }

  // ---- KV ---------------------------------------------------------------

  private async kvGet<T>(e: EntityName, id: string): Promise<T | null> {
    try {
      const r = await this.coll(e, marketOf(id)).get(keyOf(e, id));
      return { ...fromLegacy<Doc>(e, r.content), _rev: r.cas } as T;
    } catch (err) {
      if (isErr(err, 'DocumentNotFoundError')) return null;
      throw err;
    }
  }

  private async kvGetMany<T>(e: EntityName, keys: string[]): Promise<T[]> {
    const got = await Promise.all(keys.map((k) => this.kvGet<T>(e, idOfKey(k))));
    return got.filter((x): x is Awaited<T> => x !== null) as T[];
  }

  private async kvInsert<T>(e: EntityName, id: string, value: Doc, expirySeconds?: number): Promise<T> {
    try {
      const r = await this.coll(e, marketOf(id)).insert(keyOf(e, id), toLegacy(e, value), expirySeconds ? { expiry: expirySeconds } : {});
      return { ...value, _rev: r.cas } as T;
    } catch (err) {
      if (isErr(err, 'DocumentExistsError')) throw new DuplicateKeyError(keyOf(e, id));
      throw err;
    }
  }

  private async kvReplace<T>(e: EntityName, id: string, value: Doc): Promise<T> {
    if (value._rev === undefined) throw new Error(`${e} ${id}: update() needs an entity loaded from this store (missing _rev)`);
    // An entity returned by a transaction carries a TransactionGetResult; use its CAS.
    const rev = value._rev as { cas?: unknown };
    const cas = rev && typeof rev === 'object' && 'cas' in rev && 'content' in rev ? rev.cas : value._rev;
    try {
      const r = await this.coll(e, marketOf(id)).replace(keyOf(e, id), toLegacy(e, value), { cas });
      return { ...value, _rev: r.cas } as T;
    } catch (err) {
      if (isErr(err, 'DocumentLockedError')) throw new LockedError(e, id);
      if (isErr(err, 'CasMismatchError')) throw new ConcurrencyError(`${e} ${id} was modified concurrently (CAS mismatch)`);
      if (isErr(err, 'DocumentNotFoundError')) throw new NotFoundError(e, id);
      throw err;
    }
  }

  private async kvAppend(e: EntityName, m: Market, id: string, value: Doc): Promise<void> {
    try {
      await this.coll(e, m).insert(keyOf(e, id), toLegacy(e, value));
    } catch (err) {
      if (!isErr(err, 'DocumentExistsError')) throw err; // append-only and idempotent per id
    }
  }

  // ---- repositories -----------------------------------------------------

  private buildRepos(): Repositories {
    const entity = <T extends Doc>(e: EntityName, idOf: (v: T) => string) => ({
      get: (id: string) => this.kvGet<T>(e, id),
      insert: (v: T) => this.kvInsert<T>(e, idOf(v), v),
      update: (v: T) => this.kvReplace<T>(e, idOf(v), v),
    });
    const ledgerRows = async (m: Market, stmt: string, arg: string) =>
      (await this.rows<Doc>(m, stmt, [arg])).map((d) => fromLegacy<LedgerEntry>('ledger', d));

    const claims: ClaimRepository = {
      ...(entity<Claim & Doc>('claim', (c) => c.claimId) as Pick<ClaimRepository, 'get' | 'insert' | 'update'>),
      lockForPayout: async (claimId, seconds) => {
        try {
          const r = await this.coll('claim', marketOf(claimId)).getAndLock(keyOf('claim', claimId), Math.min(seconds, 30));
          return { ...fromLegacy<Doc>('claim', r.content), _rev: r.cas } as unknown as Claim;
        } catch (err) {
          if (isErr(err, 'DocumentLockedError')) throw new LockedError('claim', claimId);
          if (isErr(err, 'DocumentNotFoundError')) throw new NotFoundError('claim', claimId);
          throw err;
        }
      },
      unlock: async (c) => {
        try {
          await this.coll('claim', c.market).unlock(keyOf('claim', c.claimId), c._rev);
        } catch {
          /* lock already expired or released */
        }
      },
      getByPayoutId: async (payoutId) => {
        const c = await this.kvGet<Claim>('claim', claimIdOfPayout(payoutId));
        return c && c.payouts.some((p) => p.payoutId === payoutId) ? c : null;
      },
    };

    return {
      policies: entity<Policy & Doc>('policy', (p) => p.policyNo) as Repositories['policies'],
      invoices: {
        ...(entity<Invoice & Doc>('invoice', (i) => i.invoiceId) as Pick<InvoiceRepository, 'get' | 'insert' | 'update'>),
        listByPolicy: async (policyNo) => {
          const m = marketOf(policyNo);
          return this.kvGetMany<Invoice>('invoice', await this.rows<string>(m, Q.invoiceKeysByPolicy, [policyNo]));
        },
        findGraceExpired: async (market, asOf, limit) =>
          this.kvGetMany<Invoice>('invoice', await this.rows<string>(market, Q.graceExpiredKeys, [asOf, limit])),
      },
      payments: {
        ...(entity<Payment & Doc>('payment', (p) => p.paymentId) as Pick<PaymentRepository, 'get' | 'insert' | 'update'>),
        listByPolicy: async (policyNo, limit) => {
          const m = marketOf(policyNo);
          return this.kvGetMany<Payment>('payment', await this.rows<string>(m, Q.paymentKeysByPolicy, [policyNo, limit]));
        },
      },
      claims,
      customers: entity<Customer & Doc>('customer', (c) => c.customerId) as Repositories['customers'],
      ledger: {
        append: async (entries) => {
          for (const e of entries) await this.kvAppend('ledger', e.market, e.entryId, { ...e } as Doc);
        },
        listByRef: (market, refId) => ledgerRows(market, Q.ledgerByRef, refId),
        listByPolicy: (policyNo) => ledgerRows(marketOf(policyNo), Q.ledgerByPolicy, policyNo),
      },
      outbox: {
        add: (e) => this.kvAppend('outbox', e.market, e.eventId, e as unknown as Doc),
        listUnpublished: async (market, limit) =>
          (await this.rows<Doc>(market, Q.outboxUnpublished, [limit])).map((d) => fromLegacy<OutboxEvent>('outbox', d)),
        markPublished: async (eventId, market, at) => {
          const c = this.coll('outbox', market);
          const key = keyOf('outbox', eventId);
          for (let i = 0; i < 3; i++) {
            const r = await c.get(key);
            if (r.content.publishedAt) return;
            try {
              await c.replace(key, { ...r.content, publishedAt: at }, { cas: r.cas });
              return;
            } catch (err) {
              if (!isErr(err, 'CasMismatchError')) throw err;
            }
          }
        },
      },
      idempotency: {
        get: async (market, key) => {
          try {
            const r = await this.coll('idempotency', market).get(keyOf('idempotency', key));
            return fromLegacy<IdempotencyRecord>('idempotency', r.content);
          } catch (err) {
            if (isErr(err, 'DocumentNotFoundError')) return null;
            throw err;
          }
        },
        insertIfAbsent: async (market, rec, ttlSeconds) => {
          try {
            await this.coll('idempotency', market).insert(keyOf('idempotency', rec.key), toLegacy('idempotency', rec as unknown as Doc), { expiry: ttlSeconds });
            return true;
          } catch (err) {
            if (isErr(err, 'DocumentExistsError')) return false;
            throw err;
          }
        },
      },
      sessions: {
        insert: async (s, ttlSeconds) => {
          await this.kvInsert('session', s.sessionId, s as unknown as Doc, ttlSeconds);
        },
        get: async (sessionId) => {
          const s = await this.kvGet<PaymentSession & Doc>('session', sessionId);
          if (!s) return null;
          const { _rev, ...rest } = s;
          void _rev;
          return rest as PaymentSession;
        },
      },
      counters: {
        // Binary counter document in _default.control. Not transactional: see services/billing.ts.
        next: async (name, n = 1) => {
          const c = this.bucket.scope('_default').collection('control');
          const r = await c.binary().increment(`counter::${name}`, n, { initial: n });
          return Number(r.value);
        },
      },
      recon: {
        insert: async (run) => {
          await this.kvInsert('recon', run.runId, run as unknown as Doc);
        },
        get: async (runId) => {
          const r = await this.kvGet<ReconRun & Doc>('recon', runId);
          if (!r) return null;
          const { _rev, ...rest } = r;
          void _rev;
          return rest as ReconRun;
        },
      },
    };
  }

  // ---- transactions -----------------------------------------------------

  async transaction<T>(fn: (tx: TxRepositories) => Promise<T>): Promise<T> {
    let result!: T;
    try {
      await this.cluster.transactions().run(async (ctx: any) => {
        result = await fn(this.txRepos(ctx));
      });
      return result;
    } catch (err) {
      const app = rootAppError(err);
      if (app) throw app;
      if (isErr(err, 'DocumentExistsError')) throw new DuplicateKeyError(String((err as Error).message));
      if (isErr(err, 'TransactionExpiredError')) throw new ConcurrencyError('transaction expired after repeated write-write conflicts');
      throw err;
    }
  }

  private txRepos(ctx: any): TxRepositories {
    const tracked = new Map<string, any>(); // key -> latest TransactionGetResult in this attempt

    const txGet = async <T>(e: EntityName, id: string): Promise<T | null> => {
      const key = keyOf(e, id);
      try {
        const r = await ctx.get(this.coll(e, marketOf(id)), key);
        tracked.set(key, r);
        return { ...fromLegacy<Doc>(e, r.content), _rev: r } as T;
      } catch (err) {
        if (isErr(err, 'DocumentNotFoundError')) return null;
        throw err;
      }
    };
    const txInsert = async <T>(e: EntityName, id: string, value: Doc): Promise<T> => {
      const key = keyOf(e, id);
      const r = await ctx.insert(this.coll(e, marketOf(id)), key, toLegacy(e, value));
      tracked.set(key, r);
      return { ...value, _rev: r } as T;
    };
    const txReplace = async <T>(e: EntityName, id: string, value: Doc): Promise<T> => {
      const key = keyOf(e, id);
      let cur = tracked.get(key);
      if (!cur) {
        cur = await ctx.get(this.coll(e, marketOf(id)), key);
        // Entity loaded outside the transaction: its CAS must still be current.
        if (value._rev !== undefined && !casEq(value._rev, cur.cas)) throw new ConcurrencyError(`${e} ${id} was modified concurrently (CAS mismatch)`);
      }
      const r = await ctx.replace(cur, toLegacy(e, value));
      tracked.set(key, r);
      return { ...value, _rev: r } as T;
    };
    // TransactionAttemptContext.query has no scope/queryContext option (the SDK silently drops
    // it), so the scope-relative statements must be qualified to premiumpay.<scope>.<collection>.
    const txRows = async <T>(m: Market, stmt: string, parameters: unknown[]): Promise<T[]> => {
      const q = stmt.replace(/\bFROM (\w+) AS\b/g, `FROM \`${BUCKET}\`.\`${MARKETS[m].scope}\`.$1 AS`);
      return (await ctx.query(q, { parameters })).rows as T[];
    };
    const txMany = async <T>(e: EntityName, keys: string[]) =>
      (await Promise.all(keys.map((k) => txGet<T>(e, idOfKey(k))))).filter((x) => x !== null) as T[];
    const entity = <T extends Doc>(e: EntityName, idOf: (v: T) => string) => ({
      get: (id: string) => txGet<T>(e, id),
      insert: (v: T) => txInsert<T>(e, idOf(v), v),
      update: (v: T) => txReplace<T>(e, idOf(v), v),
    });
    const unavailable = (what: string) => async (): Promise<never> => {
      throw new Error(`${what} is not available inside a transaction`);
    };

    const ledger: LedgerRepository = {
      append: async (entries) => {
        for (const e of entries) await ctx.insert(this.coll('ledger', e.market), keyOf('ledger', e.entryId), toLegacy('ledger', e as unknown as Doc));
      },
      listByRef: async (m, refId) => (await txRows<Doc>(m, Q.ledgerByRef, [refId])).map((d) => fromLegacy<LedgerEntry>('ledger', d)),
      listByPolicy: async (policyNo) => (await txRows<Doc>(marketOf(policyNo), Q.ledgerByPolicy, [policyNo])).map((d) => fromLegacy<LedgerEntry>('ledger', d)),
    };
    const outbox: OutboxRepository = {
      add: async (e) => {
        await ctx.insert(this.coll('outbox', e.market), keyOf('outbox', e.eventId), toLegacy('outbox', e as unknown as Doc));
      },
      listUnpublished: async (m, limit) => (await txRows<Doc>(m, Q.outboxUnpublished, [limit])).map((d) => fromLegacy<OutboxEvent>('outbox', d)),
      markPublished: unavailable('markPublished'),
    };

    return {
      policies: entity<Policy & Doc>('policy', (p) => p.policyNo) as TxRepositories['policies'],
      invoices: {
        ...(entity<Invoice & Doc>('invoice', (i) => i.invoiceId) as Pick<InvoiceRepository, 'get' | 'insert' | 'update'>),
        listByPolicy: async (policyNo) => txMany<Invoice>('invoice', await txRows<string>(marketOf(policyNo), Q.invoiceKeysByPolicy, [policyNo])),
        findGraceExpired: unavailable('findGraceExpired'),
      },
      payments: {
        ...(entity<Payment & Doc>('payment', (p) => p.paymentId) as Pick<PaymentRepository, 'get' | 'insert' | 'update'>),
        listByPolicy: async (policyNo, limit) => txMany<Payment>('payment', await txRows<string>(marketOf(policyNo), Q.paymentKeysByPolicy, [policyNo, limit])),
      },
      claims: {
        ...(entity<Claim & Doc>('claim', (c) => c.claimId) as Pick<ClaimRepository, 'get' | 'insert' | 'update'>),
        lockForPayout: unavailable('lockForPayout'),
        unlock: async () => undefined,
        getByPayoutId: async (payoutId) => {
          const c = await txGet<Claim>('claim', claimIdOfPayout(payoutId));
          return c && c.payouts.some((p) => p.payoutId === payoutId) ? c : null;
        },
      },
      customers: entity<Customer & Doc>('customer', (c) => c.customerId) as TxRepositories['customers'],
      ledger,
      outbox,
    };
  }

  // ---- server-side logic (UDFs) -----------------------------------------

  private buildServerLogic(): ServerLogic {
    return {
      calcInstallments: async (args) => (await this.rows<any>(marketOf(args.policyNo), Q.udfCalcInstallments, [args]))[0] ?? [],
      allocatePayment: async (policyNo, amountMinor) => (await this.rows<any>(marketOf(policyNo), Q.udfAllocatePayment, [policyNo, amountMinor]))[0],
      proRataRefund: async (rows) => (rows.length === 0 ? [] : (await this.rows<any>(marketOf(rows[0].invoiceId), Q.udfProRataRefund, [rows]))[0] ?? []),
    };
  }

  // ---- read models ------------------------------------------------------

  private buildReadModels(): ReadModels {
    const factor = (m: Market) => 10 ** currencyDigits(currencyOf(m));
    const markets = (m?: Market) => (m ? [m] : MARKET_LIST);
    const fetchHits = async <T>(e: EntityName, ids: string[]) => Promise.all(ids.map((id) => this.kvGet<T>(e, id)));

    return {
      policy360: async (policyNo): Promise<Policy360 | null> => {
        const [row] = await this.rows<any>(marketOf(policyNo), sqlFile('policy360'), { policyKey: keyOf('policy', policyNo) });
        if (!row) return null;
        return {
          policy: fromLegacy<Policy>('policy', row.policy),
          customer: row.customer ? fromLegacy<Customer>('customer', row.customer) : null,
          invoices: (row.invoices ?? []).map((d: Doc) => fromLegacy<Invoice>('invoice', d))
            .sort((a: Invoice, b: Invoice) => a.dueDate.localeCompare(b.dueDate) || a.invoiceId.localeCompare(b.invoiceId)),
          payments: (row.payments ?? []).map((d: Doc) => fromLegacy<Payment>('payment', d)),
          claims: (row.claims ?? []).map((d: Doc) => fromLegacy<Claim>('claim', d)),
        };
      },

      aging: async (market, asOf): Promise<AgingReport> => {
        const currency = currencyOf(market);
        const rows = await this.rows<any>(market, sqlFile('aging'), { asOf, f: factor(market) });
        const buckets: AgingBucket[] = AGING_BUCKETS.map((bucket) => {
          const inB = rows.filter((r) => r.bucket === bucket).sort((a, b) => a.rn - b.rn);
          return {
            bucket,
            count: inB.length ? Number(inB[0].bucketCount) : 0,
            total: formatMinor(BigInt(inB.length ? Math.round(inB[0].bucketTotalMinor) : 0), currency),
            top: inB.filter((r) => r.rn <= AGING_TOP_N).map((r) => ({
              invoiceId: r.invoiceId, policyNo: r.policyNo, outstanding: formatMinor(BigInt(Math.round(r.outstandingMinor)), currency), daysPastDue: r.daysPastDue,
            })),
          };
        });
        return { market, asOf, currency, buckets };
      },

      collections: async (from, to, market): Promise<CollectionsRow[]> => {
        const out: CollectionsRow[] = [];
        for (const m of markets(market)) {
          for (const r of await this.rows<any>(m, sqlFile('collections'), { from, to, f: factor(m) })) {
            out.push({ day: r.day, market: r.market, method: r.method, payments: r.payments, allocated: formatMinor(BigInt(Math.round(r.allocatedMinor)), currencyOf(m)), invoicesPaid: r.invoicesPaid });
          }
        }
        return out.sort((a, b) => a.day.localeCompare(b.day) || a.market.localeCompare(b.market) || a.method.localeCompare(b.method));
      },

      searchCustomers: async (q, market, limit): Promise<CustomerHit[]> => {
        const hits: CustomerHit[] = [];
        for (const m of markets(market)) {
          const res = await this.scope(m).search(`pp_customers_${MARKETS[m].scope}`, this.searchRequest(q, null), { limit });
          const docs = await fetchHits<Customer>('customer', res.rows.map((r: any) => idOfKey(r.id)));
          res.rows.forEach((r: any, i: number) => {
            const c = docs[i];
            if (c) hits.push({ customerId: c.customerId, market: c.market, fullName: c.fullName, city: c.city, score: r.score });
          });
        }
        return hits.sort((a, b) => b.score - a.score).slice(0, limit);
      },

      searchClaims: async (q, market, limit): Promise<ClaimHit[]> => {
        const hits: ClaimHit[] = [];
        for (const m of markets(market)) {
          const res = await this.scope(m).search(`pp_claims_${MARKETS[m].scope}`, this.searchRequest(q, null), {
            limit,
            highlight: { style: this.sdk.HighlightStyle?.HTML ?? 'html', fields: ['notes'] },
          });
          const docs = await fetchHits<Claim>('claim', res.rows.map((r: any) => idOfKey(r.id)));
          res.rows.forEach((r: any, i: number) => {
            const c = docs[i];
            if (c) hits.push({ claimId: c.claimId, market: c.market, policyNo: c.policyNo, status: c.status, score: r.score, highlights: r.fragments?.notes ?? [] });
          });
        }
        return hits.sort((a, b) => b.score - a.score).slice(0, limit);
      },

      reconCandidates: async (market, fromDate, toDate): Promise<ReconCandidate[]> => {
        const cur = currencyOf(market);
        const rows = await this.rows<any>(market, sqlFile('recon-candidates'), { from: fromDate, to: toDate });
        return rows
          .map((r) => ({ kind: r.kind, id: r.id, reference: r.reference ?? null, amount: normalizeAmount(r.amount, cur), valueDate: r.valueDate }) as ReconCandidate)
          .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'PAYMENT' ? -1 : 1) || a.valueDate.localeCompare(b.valueDate) || a.id.localeCompare(b.id));
      },
    };
  }

  /** Fuzzy match over the index's _all field (fuzziness 1, AND between terms), as in fts/README.md. */
  private searchRequest(q: string, field: string | null): unknown {
    const { SearchQuery, SearchRequest, MatchOperator } = this.sdk;
    let mq = SearchQuery.match(q).fuzziness(1);
    if (field) mq = mq.field(field);
    if (MatchOperator && typeof mq.operator === 'function') mq = mq.operator(MatchOperator.And);
    return SearchRequest.create(mq);
  }

  async close(): Promise<void> {
    await this.cluster.close();
  }
}

export function couchbaseOptions(env: NodeJS.ProcessEnv): CouchbaseStoreOptions & { connStr: string; username: string; password: string; wan: boolean } {
  const connStr = env.CB_CONNSTR;
  if (!connStr || !env.CB_USERNAME || !env.CB_PASSWORD) throw new Error('CB_CONNSTR, CB_USERNAME and CB_PASSWORD are required (see infra/env/*.env.example)');
  const profile = env.CB_PROFILE ?? (connStr.startsWith('couchbases://') ? 'capella' : 'ee');
  const mode = (env.CB_SETTLEMENT_MODE ?? (profile === 'capella' ? 'post-commit' : 'eventing')) as SettlementMode;
  if (!['in-transaction', 'eventing', 'post-commit'].includes(mode)) throw new Error(`CB_SETTLEMENT_MODE must be in-transaction, eventing or post-commit (got ${mode})`);
  return {
    connStr, username: env.CB_USERNAME, password: env.CB_PASSWORD,
    wan: profile === 'capella' || connStr.startsWith('couchbases://'),
    settlementMode: mode,
    useUdfs: (env.CB_USE_UDFS ?? 'true') === 'true',
  };
}

export async function connectCouchbase(env: NodeJS.ProcessEnv = process.env, sdk?: Sdk): Promise<CouchbaseStore> {
  const o = couchbaseOptions(env);
  const cb = sdk ?? (await import('couchbase' as string).catch(() => {
    throw new Error('the couchbase package is not installed: run `npm install` in node-ts/');
  }));
  const cluster = await cb.connect(o.connStr, { username: o.username, password: o.password, ...(o.wan ? { configProfile: 'wanDevelopment' } : {}) });
  return new CouchbaseStore(cluster, cb, o);
}
