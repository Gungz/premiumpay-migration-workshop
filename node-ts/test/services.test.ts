import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCtx, seedBasic } from './helpers.ts';
import { generateInvoices } from '../src/services/billing.ts';
import { createPayment, handleGatewayEvent } from '../src/services/payments.ts';
import { cancelPolicy, runLapseSweep } from '../src/services/policies.ts';
import { approveClaim, initiatePayout } from '../src/services/claims.ts';
import { runReconciliation } from '../src/services/recon.ts';
import { aging, collections, policy360, searchClaims, searchCustomers } from '../src/services/reports.ts';
import { relayOutbox } from '../src/services/outbox.ts';
import { unbalancedTxns } from '../src/domain/ledger.ts';
import { toMinor } from '../src/domain/money.ts';
import type { Ctx } from '../src/services/context.ts';

async function pay(ctx: Ctx, policyNo: string, amount: string, key: string, at = '2026-11-19T03:00:00Z', ref = `GW-${key}`) {
  const { payment } = await createPayment(ctx, { policyNo, amount, method: 'CARD' }, key);
  const r = await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: ref, at });
  return r.payment!;
}

async function assertInvariants(ctx: Ctx, policyNo: string) {
  const pol = (await ctx.store.repos.policies.get(policyNo))!;
  const invs = await ctx.store.repos.invoices.listByPolicy(policyNo);
  const sum = invs.filter((i) => i.status !== 'VOID').reduce((a, i) => a + toMinor(i.outstanding, i.currency), 0n);
  assert.equal(toMinor(pol.outstanding, pol.currency), sum, 'policy.outstanding == sum(invoice.outstanding)');
  for (const i of invs) assert.equal(toMinor(i.paid, i.currency) + toMinor(i.outstanding, i.currency) <= toMinor(i.amount, i.currency), true);
  const ledger = await ctx.store.repos.ledger.listByPolicy(policyNo);
  assert.deepEqual(unbalancedTxns(ledger), [], 'ledger balanced');
  return { pol, invs, ledger };
}

test('generate invoices is idempotent and posts receivables', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  const a = await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-11' });
  assert.equal(a.created.length, 11);
  assert.equal(a.created[0].invoiceNumber, 'SG-INV-00000001');
  assert.equal(a.outstanding, '1687.18');
  const b = await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-11' });
  assert.equal(b.created.length, 0);
  const c = await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-12' });
  assert.equal(c.created.length, 1);
  assert.equal(c.created[0].amount, '153.32'); // last installment of the year absorbs rounding
  const { ledger } = await assertInvariants(ctx, 'SG-POL-000123');
  assert.equal(ledger.length, 24);
  await assert.rejects(generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-13' }), /YYYY-MM/);
  await assert.rejects(generateInvoices(ctx, 'SG-POL-999999', { throughPeriod: '2026-11' }), /not found/);
});

test('concurrent generate calls do not duplicate invoices', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  const rs = await Promise.all([1, 2, 3].map(() => generateInvoices(ctx, 'SG-POL-000124', { throughPeriod: '2026-12' })));
  assert.equal(rs.reduce((a, r) => a + r.created.length, 0), 4);
  assert.equal((await ctx.store.repos.invoices.listByPolicy('SG-POL-000124')).length, 4);
  await assertInvariants(ctx, 'SG-POL-000124');
});

test('payment: idempotency replay, key reuse conflict, validation', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  const first = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '153.38', method: 'CARD' }, 'key-1');
  assert.equal(first.replayed, false);
  assert.match(first.checkoutUrl!, /SG-SES-/);
  const again = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '153.38', method: 'CARD' }, 'key-1');
  assert.equal(again.replayed, true);
  assert.equal(again.payment.paymentId, first.payment.paymentId);
  await assert.rejects(createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '200.00', method: 'CARD' }, 'key-1'), (e: { code: string }) => e.code === 'IDEMPOTENCY_KEY_REUSED');
  await assert.rejects(createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '1.234', method: 'CARD' }, 'key-2'), /decimal places/);
  await assert.rejects(createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '10', method: 'CARD' }, undefined), /Idempotency-Key/);
  await assert.rejects(createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '10', method: 'CASH' }, 'key-3'), /method/);
  // 20 concurrent identical requests -> exactly one payment
  const many = await Promise.all(Array.from({ length: 20 }, () => createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '50.00', method: 'QR' }, 'burst')));
  assert.equal(new Set(many.map((m) => m.payment.paymentId)).size, 1);
  assert.equal(many.filter((m) => !m.replayed).length, 1);
});

test('idempotency key expires after 24h', async () => {
  const { ctx, advance } = makeCtx();
  await seedBasic(ctx);
  const a = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '10.00', method: 'CARD' }, 'ttl-key');
  advance(24 * 3600 * 1000 + 1000);
  const b = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '99.00', method: 'CARD' }, 'ttl-key');
  assert.notEqual(a.payment.paymentId, b.payment.paymentId);
  assert.equal(await ctx.store.repos.sessions.get(a.payment.sessionId!), null); // 15-minute session also expired
});

test('settlement allocates oldest first, updates policy, posts ledger, is idempotent', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-03' });
  const p = await pay(ctx, 'SG-POL-000123', '400.00', 'k-400');
  assert.equal(p.status, 'SETTLED');
  assert.deepEqual(p.allocations.map((a) => [a.invoiceId, a.amount, a.fullyPaid]), [
    ['SG-POL-000123::2026-01', '153.38', true],
    ['SG-POL-000123::2026-02', '153.38', true],
    ['SG-POL-000123::2026-03', '93.24', false],
  ]);
  const dup = await handleGatewayEvent(ctx, { type: 'PAYMENT', id: p.paymentId, status: 'SETTLED', gatewayRef: 'x', at: '2026-11-19T03:00:00Z' });
  assert.equal(dup.result, 'DUPLICATE');
  const { pol, ledger } = await assertInvariants(ctx, 'SG-POL-000123');
  assert.equal(pol.outstanding, '60.14');
  assert.equal(pol.paidToDate, '2026-03-04');
  assert.equal(pol.recentPayments[0].paymentId, p.paymentId);
  assert.equal(ledger.filter((e) => e.refType === 'PAYMENT').length, 2);
  const cust = await ctx.store.repos.customers.get('SG-000981');
  assert.equal(cust!.lastPaymentAt, '2026-11-19T03:00:00.000Z');
  await assert.rejects(handleGatewayEvent(ctx, { type: 'PAYMENT', id: p.paymentId, status: 'FAILED', at: '2026-11-19T03:00:00Z' }), /already SETTLED/);
});

test('overpayment becomes credit and is applied to the next invoice', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-01' });
  const p = await pay(ctx, 'SG-POL-000123', '200.00', 'k-over');
  assert.equal(p.credit, '46.62');
  const g = await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-02' });
  assert.equal(g.creditApplied, '46.62');
  const { pol, invs } = await assertInvariants(ctx, 'SG-POL-000123');
  assert.equal(pol.credit, '0.00');
  assert.equal(invs[1].status, 'PARTIAL');
  assert.equal(invs[1].outstanding, '106.76');
});

test('concurrent settlements of different payments keep the books consistent', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-06' });
  const created = await Promise.all(['a', 'b', 'c', 'd'].map((k) => createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '153.38', method: 'CARD' }, `c-${k}`)));
  await Promise.all(created.map((c) => handleGatewayEvent(ctx, { type: 'PAYMENT', id: c.payment.paymentId, status: 'SETTLED', gatewayRef: c.payment.paymentId, at: '2026-11-19T03:00:00Z' })));
  const { pol, invs } = await assertInvariants(ctx, 'SG-POL-000123');
  assert.deepEqual(invs.map((i) => i.status), ['PAID', 'PAID', 'PAID', 'PAID', 'OPEN', 'OPEN']);
  assert.equal(pol.paymentCount, 4);
});

test('failed payment increments collection attempts and cannot later settle', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  const { payment } = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '153.38', method: 'CARD' }, 'f-1');
  const r = await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'FAILED', reason: 'INSUFFICIENT_FUNDS', at: '2026-11-19T03:00:00Z' });
  assert.equal(r.payment!.status, 'FAILED');
  assert.equal((await ctx.store.repos.policies.get('SG-POL-000123'))!.collections.failedAttempts, 1);
  await assert.rejects(handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', at: '2026-11-19T03:00:00Z' }), /already FAILED/);
});

test('grace expiry lapses the policy; paying arrears reinstates it', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-02' });
  // Jan invoice: due 2026-01-05, grace ends 2026-02-05
  assert.deepEqual((await runLapseSweep(ctx, { asOf: '2026-02-05' })).lapsed, []);
  const sweep = await runLapseSweep(ctx, { asOf: '2026-02-06' });
  assert.deepEqual(sweep.lapsed, ['SG-POL-000123']);
  let pol = (await ctx.store.repos.policies.get('SG-POL-000123'))!;
  assert.equal(pol.status, 'LAPSED');
  assert.equal(pol.lapsedAt, '2026-02-06T00:00:00.000Z');
  assert.deepEqual((await runLapseSweep(ctx, { asOf: '2026-02-07' })).lapsed, []); // already lapsed
  await pay(ctx, 'SG-POL-000123', '153.38', 'r-1', '2026-02-20T01:00:00Z');
  pol = (await ctx.store.repos.policies.get('SG-POL-000123'))!;
  assert.equal(pol.status, 'IN_FORCE');
  assert.equal(pol.reinstatedAt, '2026-02-20T01:00:00.000Z');
  const events = await ctx.store.repos.outbox.listUnpublished('SG', 100);
  assert.deepEqual(events.map((e) => e.type).sort(), ['PaymentSettled', 'PolicyLapsed', 'PolicyReinstated']);
});

test('no reinstatement outside the 90-day window', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-01' });
  await runLapseSweep(ctx, { asOf: '2026-02-06' });
  await pay(ctx, 'SG-POL-000123', '153.38', 'late', '2026-06-01T00:00:00Z');
  assert.equal((await ctx.store.repos.policies.get('SG-POL-000123'))!.status, 'LAPSED');
});

test('cancellation: pro-rata refund (half-even), credit refund, future invoices voided', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-12' });
  // pays Jan..Nov fully (11 x 153.38 = 1687.18) plus 20.00 towards Dec
  await pay(ctx, 'SG-POL-000123', '1707.18', 'big');
  const r = await cancelPolicy(ctx, 'SG-POL-000123', { cancelDate: '2026-11-19', reason: 'customer request' });
  // Nov coverage 2026-11-05..2026-12-04 (30 days), 15 unused -> 153.38 * 15/30 = 76.69
  // Dec invoice due 2026-12-05 > cancelDate: its 20.00 paid is refunded in full, rest voided
  assert.deepEqual(r.breakdown.map((b) => [b.invoiceId, b.refund]), [['SG-POL-000123::2026-11', '76.69'], ['SG-POL-000123::2026-12', '20.00']]);
  assert.equal(r.refundAmount, '96.69');
  assert.deepEqual(r.voidedInvoices, ['SG-POL-000123::2026-12']);
  const { pol } = await assertInvariants(ctx, 'SG-POL-000123');
  assert.equal(pol.status, 'CANCELLED');
  assert.equal(pol.outstanding, '0.00');
  await assert.rejects(cancelPolicy(ctx, 'SG-POL-000123', { cancelDate: '2026-11-20' }), /already cancelled/);
  await assert.rejects(createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '1.00', method: 'CARD' }, 'after-cancel'), /cancelled/);
});

test('cancellation refund rounding: tie rounds to even like SQL++ ROUND()', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  // IDR monthly 300000; June coverage 06-01..06-30 (30 days). Pay 300001 -> 1 IDR credit.
  await generateInvoices(ctx, 'ID-POL-000777', { throughPeriod: '2026-06' });
  await pay(ctx, 'ID-POL-000777', '300001', 'id-1', '2026-06-02T00:00:00Z');
  // cancel 2026-06-15 -> 15 unused / 30 -> 150000 exactly; plus 1 credit
  const r = await cancelPolicy(ctx, 'ID-POL-000777', { cancelDate: '2026-06-15' });
  assert.equal(r.premiumRefund, '150000');
  assert.equal(r.creditRefunded, '1');
  assert.equal(r.refundAmount, '150001');
});

test('claims: approve, single payout worker under concurrency, settle to PAID', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await assert.rejects(approveClaim(ctx, 'SG-CLM-000045', { approvedAmount: '9999.00' }), /exceeds/);
  const c = await approveClaim(ctx, 'SG-CLM-000045', { approvedAmount: '4800.00', notes: 'Ward upgrade excluded' });
  assert.equal(c.status, 'APPROVED');
  await assert.rejects(approveClaim(ctx, 'SG-CLM-000045', { approvedAmount: '1.00' }), /expected SUBMITTED/);
  const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => initiatePayout(ctx, 'SG-CLM-000045', {})));
  const ok = results.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 1, 'exactly one payout initiated');
  for (const r of results) if (r.status === 'rejected') assert.match(String((r.reason as { code: string }).code), /RESOURCE_LOCKED|INVALID_CLAIM_STATE/);
  const { payout } = (ok[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof initiatePayout>>>).value;
  assert.equal(payout.amount, '4800.00');
  const s = await handleGatewayEvent(ctx, { type: 'PAYOUT', id: payout.payoutId, status: 'SETTLED', gatewayRef: 'BNK-77', at: '2026-11-19T05:00:00Z' });
  assert.equal((s.claim as { status: string }).status, 'PAID');
  const ledger = await ctx.store.repos.ledger.listByRef('SG', payout.payoutId);
  assert.equal(ledger.length, 2);
  assert.deepEqual(unbalancedTxns(await ctx.store.repos.ledger.listByPolicy('SG-POL-000123')), []);
});

test('claims: failed payout returns claim to APPROVED; partial payouts', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await approveClaim(ctx, 'ID-CLM-000012', { approvedAmount: '12000000' });
  const a = await initiatePayout(ctx, 'ID-CLM-000012', { amount: '5000000' });
  await handleGatewayEvent(ctx, { type: 'PAYOUT', id: a.payout.payoutId, status: 'FAILED', at: '2026-11-19T05:00:00Z' });
  const b = await initiatePayout(ctx, 'ID-CLM-000012', { amount: '5000000' });
  assert.equal(b.payout.payoutId, 'ID-CLM-000012-P2');
  const s = await handleGatewayEvent(ctx, { type: 'PAYOUT', id: b.payout.payoutId, status: 'SETTLED', gatewayRef: 'BCA-1', at: '2026-11-19T05:00:00Z' });
  assert.equal((s.claim as { status: string }).status, 'APPROVED');
  await assert.rejects(initiatePayout(ctx, 'ID-CLM-000012', { amount: '8000000' }), /exceeds/);
  const c = await initiatePayout(ctx, 'ID-CLM-000012', {});
  assert.equal(c.payout.amount, '7000000');
});

test('payout lock expires (getAndLock max 30s semantics)', async () => {
  const { ctx, store, advance } = makeCtx();
  await seedBasic(ctx);
  await approveClaim(ctx, 'SG-CLM-000045', { approvedAmount: '100.00' });
  const held = await store.repos.claims.lockForPayout('SG-CLM-000045', 15);
  await assert.rejects(initiatePayout(ctx, 'SG-CLM-000045', {}), /locked/);
  advance(16_000);
  const r = await initiatePayout(ctx, 'SG-CLM-000045', {});
  assert.equal(r.claim.status, 'PAYOUT_PENDING');
  await assert.rejects(store.repos.claims.update(held), /modified|locked/); // stale holder cannot write
});

test('reconciliation matches settled payments and payouts', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-11' });
  const p1 = await pay(ctx, 'SG-POL-000123', '153.38', 'rc-1', '2026-11-18T03:00:00Z', 'GW-AAA');
  const p2 = await pay(ctx, 'SG-POL-000123', '306.76', 'rc-2', '2026-11-18T04:00:00Z', 'GW-BBB');
  await approveClaim(ctx, 'SG-CLM-000045', { approvedAmount: '1000.00' });
  const { payout } = await initiatePayout(ctx, 'SG-CLM-000045', {});
  await handleGatewayEvent(ctx, { type: 'PAYOUT', id: payout.payoutId, status: 'SETTLED', gatewayRef: 'DBS-PO-1', at: '2026-11-19T01:00:00Z' });
  const run = await runReconciliation(ctx, {
    market: 'SG', statementDate: '2026-11-19',
    csv: 'lineId,valueDate,amount,direction,reference\nS1,2026-11-18,153.38,CR,GW-AAA\nS2,2026-11-19,306.76,CR,\nS3,2026-11-19,1000.00,DR,DBS-PO-1\nS4,2026-11-19,12.00,CR,UNKNOWN',
  });
  assert.equal(run.matched, 3);
  assert.deepEqual(run.results.map((r) => r.matchedId), [p1.paymentId, p2.paymentId, payout.payoutId, null]);
  assert.deepEqual((await ctx.store.repos.recon.get(run.runId))!.unmatched, 1);
});

test('reports: 360, aging buckets with top-N, collections dashboard, search', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-11' });
  await generateInvoices(ctx, 'SG-POL-000124', { throughPeriod: '2026-11' });
  await pay(ctx, 'SG-POL-000123', '1000.00', 'rep-1', '2026-11-18T03:00:00Z');
  const v = await policy360(ctx, 'SG-POL-000123');
  assert.equal(v.customer!.fullName, 'Tan Wei Ming');
  assert.equal(v.invoices.length, 11);
  assert.equal(v.payments.length, 1);
  assert.equal(v.claims.length, 1);
  const ag = await aging(ctx, { market: 'SG', asOf: '2026-11-19' });
  assert.deepEqual(ag.buckets.map((b) => b.bucket), ['CURRENT', '1-30', '31-60', '61-90', '90+']);
  const total = ag.buckets.reduce((a, b) => a + toMinor(b.total, 'SGD'), 0n);
  const p1 = await ctx.store.repos.policies.get('SG-POL-000123');
  const p2 = await ctx.store.repos.policies.get('SG-POL-000124');
  assert.equal(total, toMinor(p1!.outstanding, 'SGD') + toMinor(p2!.outstanding, 'SGD'));
  assert.ok(ag.buckets.every((b) => b.top.length <= 3));
  const col = await collections(ctx, { from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(col.rows, [{ day: '2026-11-18', market: 'SG', method: 'CARD', payments: 1, allocated: '1000.00', invoicesPaid: 6 }]);
  const cs = await searchCustomers(ctx, { q: 'siti rahmawti' });
  assert.equal(cs.hits[0].customerId, 'ID-000310');
  const cl = await searchClaims(ctx, { q: 'dengue' });
  assert.equal(cl.hits[0].claimId, 'SG-CLM-000045');
  assert.match(cl.hits[0].highlights[0], /<mark>dengue<\/mark>/i);
  await assert.rejects(searchCustomers(ctx, { q: 'a' }), /at least 2/);
});

test('post-commit mode (Capella free tier without Eventing) still produces the ledger, non-atomically', async () => {
  const { ctx, notified } = makeCtx({ settlementMode: 'post-commit' });
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-01' });
  await pay(ctx, 'SG-POL-000123', '153.38', 'pc-1');
  assert.equal((await ctx.store.repos.outbox.listUnpublished('SG', 10)).length, 0); // no outbox in the legacy design
  assert.deepEqual(notified.map((e) => e.type), ['PaymentSettled']); // direct "curl" to CRM
  await assertInvariants(ctx, 'SG-POL-000123');
});

test('eventing mode leaves ledger to the Couchbase Eventing function', async () => {
  const { ctx } = makeCtx({ settlementMode: 'eventing' });
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-01' });
  const p = await pay(ctx, 'SG-POL-000123', '153.38', 'ev-1');
  assert.equal((await ctx.store.repos.ledger.listByRef('SG', p.paymentId)).length, 0);
});

test('outbox relay publishes each event once', async () => {
  const { ctx, notified } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-01' });
  await pay(ctx, 'SG-POL-000123', '153.38', 'ob-1');
  assert.deepEqual(await relayOutbox(ctx), { published: 1 });
  assert.deepEqual(await relayOutbox(ctx), { published: 0 });
  assert.equal(notified.length, 1);
});
