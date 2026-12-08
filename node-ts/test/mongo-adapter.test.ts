import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectMongo } from '../src/adapters/mongodb/mongoStore.ts';
import { DEFAULT_CONFIG, type Ctx } from '../src/services/context.ts';
import { seedBasic } from './helpers.ts';
import { Decimal128, fakeMongoDriver } from './fakes/fakeMongo.ts';
import { generateInvoices } from '../src/services/billing.ts';
import { createPayment, handleGatewayEvent } from '../src/services/payments.ts';
import { cancelPolicy, runLapseSweep } from '../src/services/policies.ts';
import { approveClaim, handlePayoutEvent, initiatePayout } from '../src/services/claims.ts';
import { relayOutbox } from '../src/services/outbox.ts';
import { unbalancedTxns } from '../src/domain/ledger.ts';
import { toMinor } from '../src/domain/money.ts';
import type { OutboxEvent } from '../src/domain/types.ts';

/* Runs the real services on MongoStore over the driver fake (Lab 4 answer-key checks). */
async function makeMongo() {
  let nowMs = Date.parse('2026-11-19T02:00:00.000Z');
  const { server, driver } = fakeMongoDriver();
  const store = await connectMongo({ MONGODB_URI: 'mongodb://fake', MONGODB_DB_PREFIX: 'premiumpay_' }, driver, { now: () => nowMs });
  const notified: OutboxEvent[] = [];
  const ctx: Ctx = { store, clock: () => new Date(nowMs), notifier: { notify: async (e) => void notified.push(e) }, config: { ...DEFAULT_CONFIG } };
  const raw = (ns: string, id: string) => server.data.get(ns)?.get(id)?.doc;
  return { ctx, store, server, raw, notified, advance: (ms: number) => void (nowMs += ms) };
}

test('mongo adapter: target document shapes (plan 2.5)', async () => {
  const { ctx, raw } = await makeMongo();
  await seedBasic(ctx);
  const pol = raw('premiumpay_sg.policies', 'SG-POL-000123')!;
  assert.equal(pol.market, 'SG');
  assert.ok(pol.annualPremium instanceof Decimal128);
  assert.equal(String(pol.annualPremium), '1840.50');
  assert.ok(pol.effectiveDate instanceof Date);
  assert.equal(pol.version, 1);
  assert.equal(pol.schemaVersion, 2);
  assert.equal(pol.policyNo, undefined, '_id replaces policyNo');
  assert.ok(raw('premiumpay_id.claims', 'ID-CLM-000012'), 'ID market goes to premiumpay_id');
});

test('mongo adapter: billing + settlement in one transaction keeps invariants, outbox relayed once', async () => {
  const { ctx, raw, notified } = await makeMongo();
  await seedBasic(ctx);
  const g = await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-11' });
  assert.equal(g.created.length, 11);
  assert.equal(g.outstanding, '1687.18');
  assert.equal(raw('premiumpay_sg.counters', 'invoice::SG')!.seq, 11);
  const { payment } = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '400.00', method: 'CARD' }, 'k1');
  assert.ok(raw('premiumpay_sg.idempotency_keys', 'k1')!.expiresAt instanceof Date);
  await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'GW', at: '2026-11-19T03:00:00Z' });
  const dup = await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'GW', at: '2026-11-19T03:00:00Z' });
  assert.equal(dup.result, 'DUPLICATE');
  const pol = (await ctx.store.repos.policies.get('SG-POL-000123'))!;
  const invs = await ctx.store.repos.invoices.listByPolicy('SG-POL-000123');
  assert.equal(toMinor(pol.outstanding, 'SGD'), invs.reduce((a, i) => a + toMinor(i.outstanding, 'SGD'), 0n));
  assert.deepEqual(unbalancedTxns(await ctx.store.repos.ledger.listByPolicy('SG-POL-000123')), []);
  assert.equal((await ctx.store.repos.ledger.listByRef('SG', payment.paymentId)).length, 2, 'ledger written inside the settlement transaction');
  assert.equal((await ctx.store.repos.customers.get('SG-000981'))!.lastPaymentAt, '2026-11-19T03:00:00.000Z');
  assert.deepEqual(await relayOutbox(ctx), { published: 1 });
  assert.deepEqual(await relayOutbox(ctx), { published: 0 });
  assert.deepEqual(notified.map((e) => e.type), ['PaymentSettled']);
});

test('mongo adapter: concurrent generate does not duplicate invoices', async () => {
  const { ctx } = await makeMongo();
  await seedBasic(ctx);
  const rs = await Promise.all([1, 2, 3].map(() => generateInvoices(ctx, 'SG-POL-000124', { throughPeriod: '2026-12' })));
  assert.equal(rs.reduce((a, r) => a + r.created.length, 0), 4);
  assert.equal((await ctx.store.repos.invoices.listByPolicy('SG-POL-000124')).length, 4);
});

test('mongo adapter: stale version is a ConcurrencyError; lease replaces getAndLock', async () => {
  const { ctx, advance } = await makeMongo();
  await seedBasic(ctx);
  const a = (await ctx.store.repos.customers.get('SG-000981'))!;
  const b = (await ctx.store.repos.customers.get('SG-000981'))!;
  await ctx.store.repos.customers.update({ ...a, city: 'Changi' });
  await assert.rejects(ctx.store.repos.customers.update({ ...b, city: 'Jurong' }), { code: 'CONCURRENT_MODIFICATION' });
  await approveClaim(ctx, 'SG-CLM-000045', { approvedAmount: '100.00' });
  const held = await ctx.store.repos.claims.lockForPayout('SG-CLM-000045', 15);
  await assert.rejects(initiatePayout(ctx, 'SG-CLM-000045', {}), /locked/);
  advance(16_000);
  const r = await initiatePayout(ctx, 'SG-CLM-000045', {});
  assert.equal(r.claim.status, 'PAYOUT_PENDING');
  await assert.rejects(ctx.store.repos.claims.update(held), /modified|locked/);
  const settled = await handlePayoutEvent(ctx, { type: 'PAYOUT', id: r.payout.payoutId, status: 'SETTLED', gatewayRef: 'DBS-1', at: '2026-11-19T04:00:00Z' });
  assert.equal(settled.claim.status, 'PAID');
});

test('mongo adapter: TTL documents are invisible once expired, even before the TTL monitor runs', async () => {
  const { ctx, advance, raw } = await makeMongo();
  await seedBasic(ctx);
  const a = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '10.00', method: 'CARD' }, 'ttl');
  advance(24 * 3600 * 1000 + 1000);
  assert.ok(raw('premiumpay_sg.idempotency_keys', 'ttl'), 'still physically present');
  assert.equal(await ctx.store.repos.sessions.get(a.payment.sessionId!), null);
  const b = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '99.00', method: 'CARD' }, 'ttl');
  assert.notEqual(a.payment.paymentId, b.payment.paymentId);
});

test('mongo adapter: lapse sweep and cancellation', async () => {
  const { ctx } = await makeMongo();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000124', { throughPeriod: '2026-11' });
  const sweep = await runLapseSweep(ctx, { market: 'SG', asOf: '2026-11-19' });
  assert.deepEqual(sweep.lapsed, ['SG-POL-000124']);
  assert.equal((await ctx.store.repos.outbox.listUnpublished('SG', 10))[0].type, 'PolicyLapsed');
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-01' });
  const { payment } = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '153.38', method: 'CARD' }, 'c');
  await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'G', at: '2026-01-06T03:00:00Z' });
  const res = await cancelPolicy(ctx, 'SG-POL-000123', { cancelDate: '2026-01-20' });
  assert.equal(res.status, 'CANCELLED');
  assert.ok(toMinor(res.refundAmount, 'SGD') > 0n);
  assert.deepEqual(unbalancedTxns(await ctx.store.repos.ledger.listByPolicy('SG-POL-000123')), []);
});
