import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { connectCouchbase } from '../../../node-ts/src/adapters/couchbase/couchbaseStore.ts';
import { connectMongo } from '../../../node-ts/src/adapters/mongodb/mongoStore.ts';
import { calcInstallments } from '../../../node-ts/src/domain/billing.ts';
import { proRataRefundMinor } from '../../../node-ts/src/domain/refund.ts';
import type { Frequency } from '../../../node-ts/src/domain/types.ts';
import { AppError } from '../../../node-ts/src/errors.ts';
import type { DataStore } from '../../../node-ts/src/ports.ts';
import { generateInvoices } from '../../../node-ts/src/services/billing.ts';
import { DEFAULT_CONFIG, type Ctx, publicView } from '../../../node-ts/src/services/context.ts';
import { loadFixtures } from '../../../node-ts/src/services/fixtures.ts';
import { createPayment, handleGatewayEvent } from '../../../node-ts/src/services/payments.ts';
import { fakeSdk } from '../../../node-ts/test/fakes/fakeCouchbase.ts';
import { fakeMongoDriver } from '../../../node-ts/test/fakes/fakeMongo.ts';
import { EventingHarness, loadLegacy } from '../../../node-ts/test/legacy-sandbox.ts';
import { REPO } from '../content.ts';
import { FIXTURES } from './tour.ts';

/*
 * Lab 4 and Lab 5 panels, all on the real app code:
 *   concurrency  CAS vs `version`, getAndLock vs a lease, run against both adapters
 *   golden       migrated domain functions vs the legacy UDFs (golden file and the JS library in a sandbox)
 *   replay       at-least-once delivery: Couchbase Eventing (cURL) vs Atlas Trigger + outbox
 */
const T0 = Date.parse('2026-11-19T02:00:00.000Z');

async function stores(): Promise<Array<{ name: 'couchbase' | 'mongodb'; ctx: Ctx }>> {
  const now = () => T0;
  const mk = (store: DataStore): Ctx => ({ store, clock: () => new Date(T0), notifier: { notify: async () => undefined }, config: { ...DEFAULT_CONFIG } });
  const f = fakeSdk(now);
  const cb = mk(await connectCouchbase({ CB_CONNSTR: 'couchbase://lab4', CB_USERNAME: 'u', CB_PASSWORD: 'p', CB_SETTLEMENT_MODE: 'in-transaction', CB_USE_UDFS: 'false' }, f.sdk));
  const m = fakeMongoDriver();
  const mg = mk(await connectMongo({ MONGODB_URI: 'mongodb://lab4', MONGODB_DB_PREFIX: 'premiumpay_' }, m.driver, { now }));
  for (const c of [cb, mg]) await loadFixtures(c, FIXTURES);
  return [{ name: 'couchbase', ctx: cb }, { name: 'mongodb', ctx: mg }];
}

const rev = (r: unknown) => (typeof r === 'bigint' ? `cas ${r}` : typeof r === 'number' ? `version ${r}` : r && typeof r === 'object' && 'v' in r ? `version ${(r as { v: number }).v}, lease ${(r as { lease: string }).lease.slice(-8)}` : String(r));
const err = (e: unknown) => (e instanceof AppError ? `${e.status} ${e.code}: ${e.message}` : String((e as Error)?.message ?? e));

export async function lab4Concurrency() {
  const out = [];
  for (const { name, ctx } of await stores()) {
    const log: Array<{ who: string; op: string; result: string; ok: boolean }> = [];
    const { policies, claims } = ctx.store.repos;
    const under = name === 'couchbase'
      ? { get: 'collection.get(key) → content + CAS', update: 'collection.replace(key, doc, { cas })', lock: 'collection.getAndLock(key, 10)', unlock: 'collection.unlock(key, cas)' }
      : { get: 'findOne({ _id })', update: 'replaceOne({ _id, version: v }, { …, version: v + 1 })', lock: 'findOneAndUpdate({ _id, $or: [{ lease: null }, { "lease.until": { $lte: now } }] }, { $set: { lease } })', unlock: 'updateOne({ _id, "lease.token": t }, { $unset: { lease: "" } })' };
    // Optimistic: two readers, two writers.
    const a = (await policies.get('SG-POL-000123'))!;
    const b = (await policies.get('SG-POL-000123'))!;
    log.push({ who: 'request A', op: under.get, result: rev(a._rev), ok: true });
    log.push({ who: 'request B', op: under.get, result: rev(b._rev), ok: true });
    a.collections = { ...a.collections, failedAttempts: a.collections.failedAttempts + 1 };
    const a2 = await policies.update(a);
    log.push({ who: 'request A', op: under.update, result: `ok → ${rev(a2._rev)}`, ok: true });
    b.product = 'TERM_LIFE_25';
    try {
      await policies.update(b);
      log.push({ who: 'request B', op: under.update, result: 'ok (lost update!)', ok: false });
    } catch (e) {
      log.push({ who: 'request B', op: under.update, result: `rejected: ${err(e)}. Re-read and retry.`, ok: true });
    }
    // Pessimistic: one payout worker at a time.
    const c1 = await claims.lockForPayout('SG-CLM-000045', 10);
    log.push({ who: 'worker 1', op: under.lock, result: `locked (${rev(c1._rev)})`, ok: true });
    try {
      await claims.lockForPayout('SG-CLM-000045', 10);
      log.push({ who: 'worker 2', op: under.lock, result: 'locked too (double payout risk!)', ok: false });
    } catch (e) {
      log.push({ who: 'worker 2', op: under.lock, result: `refused: ${err(e)}`, ok: true });
    }
    await claims.unlock(c1);
    log.push({ who: 'worker 1', op: under.unlock, result: 'released', ok: true });
    const c2 = await claims.lockForPayout('SG-CLM-000045', 10);
    log.push({ who: 'worker 2', op: under.lock, result: `locked (${rev(c2._rev)})`, ok: true });
    await claims.unlock(c2);
    out.push({ backend: name, log });
  }
  return { results: out };
}

export async function lab5Golden() {
  const golden = JSON.parse(readFileSync(`${REPO}/domain-spec/golden/proRataRefund.json`, 'utf8')) as { source: string; note?: string; rows: Array<{ paidMinor: number; coverageFrom: string; coverageTo: string; cancelDate: string; refundMinor: number }> };
  const rows = golden.rows.map((r) => {
    const d = proRataRefundMinor(BigInt(r.paidMinor), r.coverageFrom, r.coverageTo, r.cancelDate);
    return { ...r, domain: Number(d.refundMinor), unusedDays: d.unusedDays, totalDays: d.totalDays, match: Number(d.refundMinor) === r.refundMinor };
  });
  // calcInstallments: the legacy JavaScript library UDF itself, in a sandbox, against the domain service.
  const lib = loadLegacy('udf/premiumpay_lib.js');
  let cases = 0;
  let same = 0;
  let example: unknown = null;
  for (const frequency of ['MONTHLY', 'QUARTERLY', 'ANNUAL'] as Frequency[]) {
    for (const effectiveDate of ['2024-01-31', '2025-02-28', '2025-01-05', '2026-03-10', '2026-12-29']) {
      for (const dueDay of [1, 5, 28, 29, 30, 31]) {
        for (const [annual, currency] of [['1840.50', 'SGD'], ['1000.01', 'SGD'], ['3600000', 'IDR'], ['0.07', 'SGD'], ['999999.99', 'SGD']] as const) {
          const billing = { frequency, method: 'CARD' as const, dueDay, graceDays: frequency === 'MONTHLY' ? 10 : 31 };
          const domain = calcInstallments({ effectiveDate, billing, annualPremium: annual, currency }, '2028-06', [], 1200).map((d) => ({ ...d, amountMinor: Number(d.amountMinor) }));
          const minor = currency === 'IDR' ? Number(annual) : Math.round(Number(annual) * 100);
          const legacy = JSON.parse(JSON.stringify((lib.calcInstallments as Function)({ effectiveDate, frequency, dueDay, graceDays: billing.graceDays, annualPremiumMinor: minor, throughPeriod: '2028-06', existingPeriods: [] })));
          cases++;
          if (JSON.stringify(legacy) === JSON.stringify(domain)) same++;
          if (!example && frequency === 'QUARTERLY' && effectiveDate === '2025-01-05' && dueDay === 31 && annual === '1000.01') example = { input: { effectiveDate, frequency, dueDay, annualPremiumMinor: minor }, legacy: legacy.slice(0, 4), domain: domain.slice(0, 4) };
        }
      }
    }
  }
  return {
    refund: { source: golden.source, note: golden.note ?? null, total: rows.length, matched: rows.filter((r) => r.match).length, rows },
    installments: { cases, matched: same, example },
  };
}

/** Lab 5: what happens when the same "payment settled" change is delivered twice. */
export async function lab5Replay() {
  // Legacy: the Eventing OnUpdate handler (couchbase-assets/eventing/pp_payment_settled.js) in a sandbox.
  const nowMs = T0;
  const { MemoryStore } = await import('../../../node-ts/src/adapters/inmemory/memoryStore.ts');
  const mem: Ctx = { store: new MemoryStore({ now: () => nowMs }), clock: () => new Date(nowMs), notifier: { notify: async () => undefined }, config: { ...DEFAULT_CONFIG } };
  await loadFixtures(mem, FIXTURES);
  await generateInvoices(mem, 'SG-POL-000123', { throughPeriod: '2026-02' });
  const p = await createPayment(mem, { policyNo: 'SG-POL-000123', amount: '153.38', method: 'CARD' }, 'replay-1');
  const settled = await handleGatewayEvent(mem, { type: 'PAYMENT', id: p.payment.paymentId, status: 'SETTLED', gatewayRef: 'GW-1', at: '2026-11-19T03:00:00Z' });
  const payment = publicView(settled.payment!);
  const h = new EventingHarness();
  h.put('customers', 'SG-000981', { type: 'customer', customerId: 'SG-000981', lastPaymentAt: null });
  const fn = loadLegacy('eventing/pp_payment_settled.js', h.globals({ ledger: 'ledger', customers: 'customers', crm: 'crm' }));
  const legacyDoc = { ...payment, type: 'payment', amount: Number(payment.amount), allocations: payment.allocations.map((a) => ({ ...a, amount: Number(a.amount) })) };
  const eventing = [];
  for (const n of [1, 2]) {
    (fn.OnUpdate as (d: unknown, m: unknown) => void)(legacyDoc, { id: `pay::${payment.paymentId}` });
    const keys = h.curls.map((c) => c.req?.headers?.['Idempotency-Key'] ?? null);
    eventing.push({ delivery: n, ledgerEntries: h.stores.get('ledger')!.size, crmCalls: h.curls.length, idempotencyKeys: keys, crmBody: h.curls[h.curls.length - 1]?.req?.body ?? null });
  }

  // Target: the outboxRelay Atlas Database Trigger (atlas-assets/triggers/outboxRelay.js) on the MongoDB app's outbox.
  const { driver } = fakeMongoDriver();
  const store = await connectMongo({ MONGODB_URI: 'mongodb://lab5' }, driver, { now: () => nowMs });
  const ctx: Ctx = { store, clock: () => new Date(nowMs), notifier: { notify: async () => undefined }, config: { ...DEFAULT_CONFIG } };
  await loadFixtures(ctx, FIXTURES);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-02' });
  const q = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '153.38', method: 'CARD' }, 'replay-2');
  await handleGatewayEvent(ctx, { type: 'PAYMENT', id: q.payment.paymentId, status: 'SETTLED', gatewayRef: 'GW-2', at: '2026-11-19T03:00:00Z' });
  const client = new driver.MongoClient('mongodb://lab5');
  const [ev] = await store.repos.outbox.listUnpublished('SG', 10);
  const full = await client.db('premiumpay_sg').collection('outbox').findOne({ _id: ev.eventId });
  const posts: Array<{ headers?: Record<string, string[]>; body?: unknown }> = [];
  const atlasContext = {
    services: { get: () => client },
    values: { get: (k: string) => ({ crmUrl: 'https://crm.mock' } as Record<string, unknown>)[k] },
    http: { post: async (req: (typeof posts)[number]) => (posts.push(req), { statusCode: 200 }) },
  };
  const sandbox = vm.createContext({ context: atlasContext, BSON: { UUID: class { toString() { return randomUUID(); } } }, exports: null, Date, Number, Object, Error, String });
  vm.runInContext(readFileSync(`${REPO}/atlas-assets/triggers/outboxRelay.js`, 'utf8'), sandbox, { filename: 'outboxRelay.js' });
  const relay = sandbox.exports as (e: unknown) => Promise<Record<string, unknown>>;
  const change = { operationType: 'insert', ns: { db: 'premiumpay_sg', coll: 'outbox' }, fullDocument: full };
  const trigger = [];
  for (const n of [1, 2]) {
    const r = await relay(change);
    trigger.push({
      delivery: n, result: JSON.stringify({ ...r }), crmCalls: posts.length, ledgerEntries: (await store.repos.ledger.listByRef('SG', q.payment.paymentId)).length,
      idempotencyKeys: posts.map((x) => [...(x.headers?.['Idempotency-Key'] ?? [])][0] ?? null), crmBody: JSON.parse(JSON.stringify(posts[posts.length - 1]?.body ?? null)),
    });
  }
  return { eventing, trigger, eventType: ev.type, idempotencyKey: ev.eventId };
}
