import { AGING_BUCKETS } from '../../domain/aging.ts';
import { claimIdOfPayout } from '../../domain/ids.ts';
import { currencyOf, MARKETS, type Market, marketOf } from '../../domain/markets.ts';
import { formatMinor, normalizeAmount, toMinor } from '../../domain/money.ts';
import { toIsoDate } from '../../domain/dates.ts';
import type {
  AgingBucket, AgingReport, Claim, ClaimHit, CollectionsRow, Customer, CustomerHit, IdempotencyRecord, Invoice,
  LedgerEntry, OutboxEvent, Payment, PaymentSession, Policy, Policy360, ReconCandidate, ReconRun,
} from '../../domain/types.ts';
import { AppError, ConcurrencyError, DuplicateKeyError, LockedError, NotFoundError } from '../../errors.ts';
import type {
  ClaimRepository, DataStore, InvoiceRepository, LedgerRepository, OutboxRepository, PaymentRepository, ReadModels,
  Repositories, TxRepositories,
} from '../../ports.ts';
import type { EntityName } from '../entitySpecs.ts';
import { type DecimalCtor, fromMongo, toMongo } from './mongoCodec.ts';
import {
  agingPipeline, collectionsPipeline, highlightsToFragments, policy360Pipeline, reconCandidatesPipeline, searchStage,
} from './pipelines.ts';

/*
 * MongoDB Atlas adapter (the "after" app, Node driver 6.x), plan section 2.5:
 *   databases premiumpay_sg / premiumpay_id (MONGODB_DB_PREFIX + market)
 *   _id = business id, money Decimal128, dates BSON Date, `version` for optimistic concurrency
 *   multi-document transactions via session.withTransaction (driver retries transient errors)
 *   claim payout lock = lease field claimed with findOneAndUpdate (replaces getAndLock)
 *   TTL collections: documents carry expiresAt; reads also filter on it because the TTL
 *   monitor deletes expired documents only about once a minute
 *   settlement side effects always run in-transaction (ledger, customer, outbox)
 * The driver module is injectable so test/mongo-adapter.test.ts can run against a fake.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Driver = any;
type Db = any;
type Session = any;
type Doc = Record<string, unknown>;

export const COLLECTIONS: Record<EntityName, string> = {
  policy: 'policies', invoice: 'invoices', payment: 'payments', claim: 'claims', customer: 'customers',
  ledger: 'ledger_entries', recon: 'recon_runs', outbox: 'outbox', idempotency: 'idempotency_keys', session: 'payment_sessions',
};
const MARKET_LIST = Object.keys(MARKETS) as Market[];
/** Overflow collection for reconciliation runs larger than the 16 MB BSON limit (see migration-toolkit transform). */
export const RECON_CHUNKS = 'recon_run_results';
const ID_FIELD: Partial<Record<EntityName, string>> = {
  policy: 'policyNo', invoice: 'invoiceId', payment: 'paymentId', claim: 'claimId', customer: 'customerId',
};
const TX_OPTIONS = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' };

/** `_rev` of a leased claim also carries the lease token; for everything else it is the version number. */
interface LeasedRev { v: number; lease: string }
const versionOf = (rev: unknown): number => (typeof rev === 'number' ? rev : (rev as LeasedRev | undefined)?.v ?? NaN);
const leaseOf = (rev: unknown): string | null => (rev && typeof rev === 'object' ? (rev as LeasedRev).lease : null);

const isDup = (e: unknown) => (e as { code?: number })?.code === 11000;

export interface MongoStoreOptions {
  dbPrefix: string;
  now?: () => number;
}

export class MongoStore implements DataStore {
  readonly name = 'mongodb' as const;
  readonly settlementMode = 'in-transaction' as const;
  readonly repos: Repositories;
  readonly read: ReadModels;
  private readonly client: any;
  private readonly D: DecimalCtor;
  private readonly prefix: string;
  private readonly now: () => number;

  constructor(client: any, driver: Driver, opts: MongoStoreOptions) {
    this.client = client;
    this.D = driver.Decimal128;
    this.prefix = opts.dbPrefix;
    this.now = opts.now ?? (() => Date.now());
    this.repos = this.buildRepos(null);
    this.read = this.buildReadModels();
  }

  db(m: Market): Db {
    return this.client.db(`${this.prefix}${MARKETS[m].scope}`);
  }

  coll(e: EntityName | 'counters', m: Market) {
    return this.db(m).collection(e === 'counters' ? 'counters' : COLLECTIONS[e]);
  }

  private enc(e: EntityName, v: Doc, version?: number): Doc {
    const d = toMongo(e, { ...v, _rev: version }, this.D);
    if (version === undefined) delete d.version;
    return d;
  }

  private dec<T>(e: EntityName, d: Doc | null): T | null {
    if (!d) return null;
    return fromMongo<T>(e, d);
  }

  // ---- repositories (session = null outside transactions) ---------------

  private buildRepos(session: Session | null): Repositories {
    const so = session ? { session } : {};
    const nowDate = () => new Date(this.now());

    const get = async <T>(e: EntityName, id: string) => this.dec<T>(e, await this.coll(e, marketOf(id)).findOne({ _id: id }, so));
    const insert = async <T>(e: EntityName, id: string, v: Doc): Promise<T> => {
      try {
        await this.coll(e, marketOf(id)).insertOne(this.enc(e, v, 1), so);
      } catch (err) {
        if (isDup(err)) throw new DuplicateKeyError(`${COLLECTIONS[e]}/${id}`);
        throw err;
      }
      return { ...v, _rev: 1 } as T;
    };
    const update = async <T>(e: EntityName, id: string, v: Doc): Promise<T> => {
      if (v._rev === undefined) throw new Error(`${e} ${id}: update() needs an entity loaded from this store (missing _rev)`);
      const ver = versionOf(v._rev);
      const filter: Doc = { _id: id, version: ver };
      if (e === 'claim') {
        // Respect another worker's lease (the getAndLock equivalent); the holder's update clears it.
        const token = leaseOf(v._rev);
        filter.$or = [{ lease: null }, { 'lease.until': { $lte: nowDate() } }, ...(token ? [{ 'lease.token': token }] : [])];
      }
      const r = await this.coll(e, marketOf(id)).replaceOne(filter, this.enc(e, v, ver + 1), so);
      if (r.matchedCount === 1) return { ...v, _rev: ver + 1 } as T;
      const cur = await this.coll(e, marketOf(id)).findOne({ _id: id }, so);
      if (!cur) throw new NotFoundError(e, id);
      if (cur.version === ver && e === 'claim') throw new LockedError('claim', id);
      throw new ConcurrencyError(`${e} ${id} was modified concurrently (version ${ver} is stale)`);
    };
    const entity = <T extends Doc>(e: EntityName) => {
      const idf = ID_FIELD[e]!;
      return {
        get: (id: string) => get<T>(e, id),
        insert: (v: T) => insert<T>(e, String(v[idf]), v),
        update: (v: T) => update<T>(e, String(v[idf]), v),
      };
    };
    /** Append-only and idempotent per _id, also inside a transaction (a duplicate insert would abort it). */
    const upsertOnce = async (e: EntityName, m: Market, docs: Doc[]) => {
      if (docs.length === 0) return;
      await this.coll(e, m).bulkWrite(docs.map((d) => ({ updateOne: { filter: { _id: d._id }, update: { $setOnInsert: d }, upsert: true } })), { ...so, ordered: true });
    };
    const list = async <T>(e: EntityName, m: Market, filter: Doc, sort: Doc, limit = 0) => {
      let cur = this.coll(e, m).find(filter, so).sort(sort);
      if (limit) cur = cur.limit(limit);
      return ((await cur.toArray()) as Doc[]).map((d) => this.dec<T>(e, d)!) as T[];
    };
    const unavailable = (what: string) => async (): Promise<never> => {
      throw new Error(`${what} is not available inside a transaction`);
    };
    const stripRev = <T>(x: T | null): T | null => {
      if (!x) return null;
      const { _rev, ...rest } = x as Doc;
      void _rev;
      return rest as T;
    };

    const claims: ClaimRepository = {
      ...(entity<Claim & Doc>('claim') as Pick<ClaimRepository, 'get' | 'insert' | 'update'>),
      lockForPayout: session
        ? unavailable('lockForPayout')
        : async (claimId, seconds) => {
          const now = nowDate();
          const token = `${process.pid}-${now.getTime()}-${Math.random().toString(36).slice(2, 10)}`;
          const d = await this.coll('claim', marketOf(claimId)).findOneAndUpdate(
            { _id: claimId, $or: [{ lease: null }, { 'lease.until': { $lte: now } }] },
            { $set: { lease: { token, until: new Date(now.getTime() + Math.min(seconds, 30) * 1000) } }, $inc: { version: 1 } },
            { returnDocument: 'after' },
          );
          const doc = d && 'value' in d && !('_id' in d) ? d.value : d; // driver 5 returned a ModifyResult
          if (!doc) {
            const exists = await this.coll('claim', marketOf(claimId)).findOne({ _id: claimId }, { projection: { _id: 1 } });
            if (!exists) throw new NotFoundError('claim', claimId);
            throw new LockedError('claim', claimId);
          }
          const c = this.dec<Claim>('claim', doc)!;
          return { ...c, _rev: { v: doc.version, lease: token } } as Claim;
        },
      unlock: async (c) => {
        const token = leaseOf(c._rev);
        if (token) await this.coll('claim', c.market).updateOne({ _id: c.claimId, 'lease.token': token }, { $unset: { lease: '' } }, so);
      },
      getByPayoutId: async (payoutId) => {
        const c = await get<Claim>('claim', claimIdOfPayout(payoutId));
        return c && c.payouts.some((p) => p.payoutId === payoutId) ? c : null;
      },
    };

    const ledger: LedgerRepository = {
      append: async (entries) => {
        for (const m of MARKET_LIST) await upsertOnce('ledger', m, entries.filter((e) => e.market === m).map((e) => this.enc('ledger', e as unknown as Doc)));
      },
      listByRef: async (m, refId) => (await list<LedgerEntry>('ledger', m, { refId }, { postedAt: 1, _id: 1 })).map((x) => stripRev(x)!),
      listByPolicy: async (policyNo) => (await list<LedgerEntry>('ledger', marketOf(policyNo), { policyNo }, { postedAt: 1, _id: 1 })).map((x) => stripRev(x)!),
    };

    const outbox: OutboxRepository = {
      add: (e) => upsertOnce('outbox', e.market, [this.enc('outbox', e as unknown as Doc)]),
      listUnpublished: async (m, limit) => (await list<OutboxEvent>('outbox', m, { publishedAt: null }, { createdAt: 1, _id: 1 }, limit)).map((x) => stripRev(x)!),
      markPublished: session
        ? unavailable('markPublished')
        : async (eventId, m, at) => {
          await this.coll('outbox', m).updateOne({ _id: eventId, publishedAt: null }, { $set: { publishedAt: new Date(at) } });
        },
    };

    /** TTL collection insert: an expired document the TTL monitor has not deleted yet is replaced. */
    const insertWithTtl = async (e: EntityName, m: Market, d: Doc, ttlSeconds: number): Promise<boolean> => {
      const now = nowDate();
      const doc = { ...d, expiresAt: new Date(now.getTime() + ttlSeconds * 1000) };
      try {
        await this.coll(e, m).insertOne(doc);
        return true;
      } catch (err) {
        if (!isDup(err)) throw err;
        const r = await this.coll(e, m).replaceOne({ _id: d._id, expiresAt: { $lte: now } }, doc);
        return r.matchedCount === 1;
      }
    };
    const getLive = async <T>(e: EntityName, m: Market, id: string) =>
      stripRev(this.dec<T>(e, await this.coll(e, m).findOne({ _id: id, expiresAt: { $gt: nowDate() } })));

    return {
      policies: entity<Policy & Doc>('policy') as Repositories['policies'],
      invoices: {
        ...(entity<Invoice & Doc>('invoice') as Pick<InvoiceRepository, 'get' | 'insert' | 'update'>),
        listByPolicy: (policyNo) => list<Invoice>('invoice', marketOf(policyNo), { policyNo }, { dueDate: 1, _id: 1 }),
        findGraceExpired: session
          ? unavailable('findGraceExpired')
          : (market, asOf, limit) =>
            list<Invoice>('invoice', market, { status: { $in: ['OPEN', 'PARTIAL'] }, graceEndsAt: { $lt: new Date(`${asOf}T00:00:00.000Z`) } }, { graceEndsAt: 1, _id: 1 }, limit),
      },
      payments: {
        ...(entity<Payment & Doc>('payment') as Pick<PaymentRepository, 'get' | 'insert' | 'update'>),
        listByPolicy: (policyNo, limit) => list<Payment>('payment', marketOf(policyNo), { policyNo }, { createdAt: -1, _id: -1 }, limit),
      },
      claims,
      customers: entity<Customer & Doc>('customer') as Repositories['customers'],
      ledger,
      outbox,
      idempotency: {
        get: (market, key) => getLive<IdempotencyRecord>('idempotency', market, key),
        insertIfAbsent: (market, rec, ttl) => insertWithTtl('idempotency', market, this.enc('idempotency', rec as unknown as Doc), ttl),
      },
      sessions: {
        insert: async (s, ttl) => {
          if (!(await insertWithTtl('session', s.market, this.enc('session', s as unknown as Doc), ttl))) throw new DuplicateKeyError(`payment_sessions/${s.sessionId}`);
        },
        get: (sessionId) => getLive<PaymentSession>('session', marketOf(sessionId), sessionId),
      },
      counters: {
        // Atomic $inc on a counters document (replaces the Couchbase binary counter).
        next: async (name, n = 1) => {
          const m = (/::(SG|ID)$/.exec(name)?.[1] ?? 'SG') as Market;
          const r = await this.coll('counters', m).findOneAndUpdate({ _id: name }, { $inc: { seq: n } }, { upsert: true, returnDocument: 'after' });
          const doc = r && 'value' in r && !('_id' in r) ? r.value : r;
          return Number(doc.seq);
        },
      },
      recon: {
        insert: async (run) => {
          await insert('recon', run.runId, run as unknown as Doc);
        },
        get: async (runId) => {
          const m = marketOf(runId);
          const doc = await this.coll('recon', m).findOne({ _id: runId }, so);
          if (!doc) return null;
          if (doc.resultChunks) {
            // Oversized legacy run (> 16 MB): the migration split `results` into recon_run_results chunks.
            const chunks = await this.db(m).collection(RECON_CHUNKS).find({ runId }, so).sort({ chunk: 1 }).toArray();
            doc.results = chunks.flatMap((c: Doc) => c.results as unknown[]);
            delete doc.resultChunks;
          }
          return stripRev(this.dec<ReconRun>('recon', doc));
        },
      },
    };
  }

  // ---- transactions -----------------------------------------------------

  async transaction<T>(fn: (tx: TxRepositories) => Promise<T>): Promise<T> {
    const session = this.client.startSession();
    try {
      let result!: T;
      await session.withTransaction(async () => {
        result = await fn(this.buildRepos(session));
      }, TX_OPTIONS);
      return result;
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (isDup(err)) throw new DuplicateKeyError(String((err as Error).message));
      const labels = (err as { errorLabels?: string[]; errorLabelSet?: Set<string> });
      if (labels.errorLabels?.includes('TransientTransactionError') || labels.errorLabelSet?.has('TransientTransactionError')) {
        throw new ConcurrencyError('transaction kept conflicting with concurrent writers');
      }
      throw err;
    } finally {
      await session.endSession();
    }
  }

  // ---- read models ------------------------------------------------------

  private buildReadModels(): ReadModels {
    const markets = (m?: Market) => (m ? [m] : MARKET_LIST);
    const agg = async (e: EntityName, m: Market, pipeline: unknown[]) => (await this.coll(e, m).aggregate(pipeline).toArray()) as Doc[];
    return {
      policy360: async (policyNo): Promise<Policy360 | null> => {
        const [row] = await agg('policy', marketOf(policyNo), policy360Pipeline(policyNo));
        if (!row) return null;
        const { customer, invoices, payments, claims, ...policy } = row as Doc & { invoices: Doc[]; payments: Doc[]; claims: Doc[]; customer?: Doc };
        return {
          policy: this.dec<Policy>('policy', policy)!,
          customer: this.dec<Customer>('customer', customer ?? null),
          invoices: invoices.map((d) => this.dec<Invoice>('invoice', d)!),
          payments: payments.map((d) => this.dec<Payment>('payment', d)!),
          claims: claims.map((d) => this.dec<Claim>('claim', d)!),
        };
      },

      aging: async (market, asOf): Promise<AgingReport> => {
        const currency = currencyOf(market);
        const rows = await agg('invoice', market, agingPipeline(asOf));
        const buckets: AgingBucket[] = AGING_BUCKETS.map((bucket) => {
          const inB = rows.filter((r) => r.bucket === bucket);
          return {
            bucket,
            count: inB.length ? Number(inB[0].bucketCount) : 0,
            total: formatMinor(inB.length ? toMinor(inB[0].bucketTotal, currency) : 0n, currency),
            top: inB.map((r) => ({ invoiceId: String(r.invoiceId), policyNo: String(r.policyNo), outstanding: normalizeAmount(r.outstanding, currency), daysPastDue: Number(r.daysPastDue) })),
          };
        });
        return { market, asOf, currency, buckets };
      },

      collections: async (from, to, market): Promise<CollectionsRow[]> => {
        const out: CollectionsRow[] = [];
        for (const m of markets(market)) {
          for (const r of await agg('payment', m, collectionsPipeline(from, to))) {
            out.push({ day: String(r.day), market: r.market as Market, method: r.method as CollectionsRow['method'], payments: Number(r.payments), allocated: normalizeAmount(r.allocated, currencyOf(m)), invoicesPaid: Number(r.invoicesPaid) });
          }
        }
        return out.sort((a, b) => a.day.localeCompare(b.day) || a.market.localeCompare(b.market) || a.method.localeCompare(b.method));
      },

      searchCustomers: async (q, market, limit): Promise<CustomerHit[]> => {
        const hits: CustomerHit[] = [];
        for (const m of markets(market)) {
          const rows = await agg('customer', m, [
            searchStage('pp_customers', q, ['fullName', 'city', 'email']),
            { $limit: limit },
            { $project: { fullName: 1, market: 1, city: 1, score: { $meta: 'searchScore' } } },
          ]);
          for (const r of rows) hits.push({ customerId: String(r._id), market: r.market as Market, fullName: String(r.fullName), city: (r.city as string) ?? null, score: Number(r.score) });
        }
        return hits.sort((a, b) => b.score - a.score).slice(0, limit);
      },

      searchClaims: async (q, market, limit): Promise<ClaimHit[]> => {
        const hits: ClaimHit[] = [];
        for (const m of markets(market)) {
          const rows = await agg('claim', m, [
            searchStage('pp_claims', q, ['notes', 'type'], 'notes'),
            { $limit: limit },
            { $project: { market: 1, policyNo: 1, status: 1, score: { $meta: 'searchScore' }, highlights: { $meta: 'searchHighlights' } } },
          ]);
          for (const r of rows) hits.push({ claimId: String(r._id), market: r.market as Market, policyNo: String(r.policyNo), status: r.status as Claim['status'], score: Number(r.score), highlights: highlightsToFragments(r.highlights) });
        }
        return hits.sort((a, b) => b.score - a.score).slice(0, limit);
      },

      reconCandidates: async (market, fromDate, toDate): Promise<ReconCandidate[]> => {
        const cur = currencyOf(market);
        return (await agg('payment', market, reconCandidatesPipeline(fromDate, toDate))).map((r) => ({
          kind: r.kind as ReconCandidate['kind'], id: String(r.id), reference: (r.reference as string) ?? null,
          amount: normalizeAmount(r.amount, cur), valueDate: toIsoDate(r.valueDate) ?? String(r.valueDate),
        }));
      },
    };
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export async function connectMongo(env: NodeJS.ProcessEnv = process.env, driver?: Driver, opts: { now?: () => number } = {}): Promise<MongoStore> {
  const uri = env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is required (see infra/env/atlas.env.example)');
  const d = driver ?? (await import('mongodb' as string).catch(() => {
    throw new Error('the mongodb package is not installed: run `npm install` in node-ts/');
  }));
  const client = new d.MongoClient(uri, { appName: 'premiumpay', retryWrites: true });
  await client.connect();
  return new MongoStore(client, d, { dbPrefix: env.MONGODB_DB_PREFIX ?? 'premiumpay_', now: opts.now });
}

