import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectCouchbase } from '../src/adapters/couchbase/couchbaseStore.ts';
import { DEFAULT_CONFIG, type Ctx } from '../src/services/context.ts';
import { seedBasic } from './helpers.ts';
import { fakeSdk } from './fakes/fakeCouchbase.ts';
import { generateInvoices } from '../src/services/billing.ts';
import { createPayment, handleGatewayEvent } from '../src/services/payments.ts';
import { cancelPolicy, runLapseSweep } from '../src/services/policies.ts';
import { approveClaim, initiatePayout } from '../src/services/claims.ts';
import { unbalancedTxns } from '../src/domain/ledger.ts';
import { toMinor } from '../src/domain/money.ts';
import type { OutboxEvent } from '../src/domain/types.ts';

/*
 * Runs the real services on CouchbaseStore over the SDK fake: checks key prefixes,
 * legacy document shapes, CAS / lock / expiry handling and the transaction mapping.
 */
async function makeCb(mode = 'in-transaction') {
  let nowMs = Date.parse('2026-11-19T02:00:00.000Z');
  const { sdk, cluster } = fakeSdk(() => nowMs);
  const store = await connectCouchbase({ CB_CONNSTR: 'couchbase://fake', CB_USERNAME: 'u', CB_PASSWORD: 'p', CB_SETTLEMENT_MODE: mode, CB_USE_UDFS: 'false' }, sdk);
  const notified: OutboxEvent[] = [];
  const ctx: Ctx = { store, clock: () => new Date(nowMs), notifier: { notify: async (e) => void notified.push(e) }, config: { ...DEFAULT_CONFIG } };
  return { ctx, store, cluster, notified, advance: (ms: number) => void (nowMs += ms) };
}

const raw = (cluster: ReturnType<typeof fakeSdk>['cluster'], ks: string, key: string) => cluster.data.get(ks)?.get(key)?.content as Record<string, unknown> | undefined;

test('couchbase adapter: legacy keys and document shapes', async () => {
  const { ctx, cluster } = await makeCb();
  await seedBasic(ctx);
  const pol = raw(cluster, 'sg.policies', 'policy::SG-POL-000123')!;
  assert.equal(pol.type, 'policy');
  assert.equal(pol.customerId, 'cust::SG-000981');
  assert.equal(pol.effectiveDate, '05/01/2026');
  assert.equal(pol.annualPremium, '1840.50');
  assert.equal(raw(cluster, 'id.claims', 'claim::ID-CLM-000012')!.claimType, 'ACCIDENT');
  const c = await ctx.store.repos.claims.get('ID-CLM-000012');
  assert.equal(c!.type, 'ACCIDENT');
  assert.equal(c!.customerId, 'ID-000310');
});

test('couchbase adapter: billing + settlement in one transaction keeps invariants', async () => {
  const { ctx, cluster } = await makeCb();
  await seedBasic(ctx);
  const g = await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-11' });
  assert.equal(g.created.length, 11);
  assert.equal(g.outstanding, '1687.18');
  assert.equal(typeof raw(cluster, 'sg.invoices', 'inv::SG-POL-000123::2026-01')!.amount, 'number');
  assert.equal(raw(cluster, '_default.control', 'counter::invoice::SG')!.value, 11);
  const { payment } = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '400.00', method: 'CARD' }, 'k1');
  assert.ok(raw(cluster, 'sg.idempotency', 'idem::k1'));
  const r = await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'GW', at: '2026-11-19T03:00:00Z' });
  assert.equal(r.payment!.status, 'SETTLED');
  const again = await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'GW', at: '2026-11-19T03:00:00Z' });
  assert.equal(again.result, 'DUPLICATE');
  const pol = (await ctx.store.repos.policies.get('SG-POL-000123'))!;
  const invs = await ctx.store.repos.invoices.listByPolicy('SG-POL-000123');
  const sum = invs.filter((i) => i.status !== 'VOID').reduce((a, i) => a + toMinor(i.outstanding, 'SGD'), 0n);
  assert.equal(toMinor(pol.outstanding, 'SGD'), sum);
  assert.deepEqual(unbalancedTxns(await ctx.store.repos.ledger.listByPolicy('SG-POL-000123')), []);
  assert.equal((await ctx.store.repos.customers.get('SG-000981'))!.lastPaymentAt, '2026-11-19T03:00:00.000Z');
});

test('couchbase adapter: concurrent generate does not duplicate invoices', async () => {
  const { ctx } = await makeCb();
  await seedBasic(ctx);
  const rs = await Promise.all([1, 2, 3].map(() => generateInvoices(ctx, 'SG-POL-000124', { throughPeriod: '2026-12' })));
  assert.equal(rs.reduce((a, r) => a + r.created.length, 0), 4);
  assert.equal((await ctx.store.repos.invoices.listByPolicy('SG-POL-000124')).length, 4);
});

test('couchbase adapter: stale CAS is a ConcurrencyError, getAndLock blocks writers', async () => {
  const { ctx, advance } = await makeCb();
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
});

test('couchbase adapter: idempotency and session documents expire', async () => {
  const { ctx, advance } = await makeCb();
  await seedBasic(ctx);
  const a = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '10.00', method: 'CARD' }, 'ttl');
  assert.ok(await ctx.store.repos.sessions.get(a.payment.sessionId!));
  advance(24 * 3600 * 1000 + 1000);
  assert.equal(await ctx.store.repos.sessions.get(a.payment.sessionId!), null);
  const b = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '99.00', method: 'CARD' }, 'ttl');
  assert.notEqual(a.payment.paymentId, b.payment.paymentId);
});

test('couchbase adapter: post-commit and eventing modes', async () => {
  for (const mode of ['post-commit', 'eventing']) {
    const { ctx, notified } = await makeCb(mode);
    await seedBasic(ctx);
    await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-01' });
    const { payment } = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '153.38', method: 'CARD' }, 'm');
    await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'G', at: '2026-11-19T03:00:00Z' });
    const ledger = await ctx.store.repos.ledger.listByRef('SG', payment.paymentId);
    assert.equal(ledger.length, mode === 'post-commit' ? 2 : 0, mode);
    assert.equal(notified.length, mode === 'post-commit' ? 1 : 0, mode);
  }
});

test('couchbase adapter: cancellation refund and lapse sweep', async () => {
  const { ctx } = await makeCb();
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
  assert.equal((await ctx.store.repos.policies.get('SG-POL-000123'))!.status, 'CANCELLED');
  assert.ok(toMinor(res.refundAmount, 'SGD') > 0n);
});
