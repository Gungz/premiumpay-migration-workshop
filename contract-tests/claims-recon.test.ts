import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, today } from './lib/api.ts';
import { payAndSettle, seed } from './lib/fixtures.ts';

test('claim approval and payout; a second worker cannot pay twice', async () => {
  const s = await seed();
  const ap = await call('POST', `/claims/${s.claimId}/approve`, { approvedAmount: '1000.00' });
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  const [a, b] = await Promise.all([call('POST', `/claims/${s.claimId}/payouts`, {}), call('POST', `/claims/${s.claimId}/payouts`, {})]);
  const codes = [a.status, b.status].sort();
  assert.equal(codes[0], 201);
  assert.equal(codes[1], 409, 'locked or already pending');
  const ok = a.status === 201 ? a : b;
  const settled = await call('POST', '/webhooks/gateway', { type: 'PAYOUT', id: ok.body.payout.payoutId, status: 'SETTLED', gatewayRef: `BANK-${s.n}`, at: new Date().toISOString() });
  assert.equal(settled.status, 200);
  assert.equal((await call('GET', `/claims/${s.claimId}`)).body.status, 'PAID');
});

test('reconciliation matches by reference and leaves unknown lines unmatched', async () => {
  const s = await seed();
  const ref = `GW-RC-${s.n}`;
  const pay = await payAndSettle(s.policyNo, '153.38', `ct-rc-${s.n}`, ref);
  const csv = `lineId,valueDate,amount,direction,reference\nL1,${today()},153.38,CR,${ref}\nL2,${today()},0.03,CR,NOPE-${s.n}`;
  const run = await call('POST', '/reconciliation/runs', { market: 'SG', statementDate: today(), csv });
  assert.equal(run.status, 201, JSON.stringify(run.body));
  assert.deepEqual(run.body.results.map((r: { matchedId: string | null }) => r.matchedId), [pay.paymentId, null]);
  const got = await call('GET', `/reconciliation/runs/${run.body.runId}`);
  assert.equal(got.body.unmatched, 1);
});

test('cancellation refunds unused premium and voids future invoices', async () => {
  const s = await seed();
  await payAndSettle(s.policyNo, '613.52', `ct-cx-${s.n}`);
  const r = await call('POST', `/policies/${s.policyNo}/cancel`, { cancelDate: today(), reason: 'contract test' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, 'CANCELLED');
  assert.ok(Number(r.body.refundAmount) >= 0);
  const pay = await call('POST', '/payments', { policyNo: s.policyNo, amount: '1.00', method: 'CARD' }, { 'idempotency-key': `ct-cx2-${s.n}` });
  assert.equal(pay.status, 409);
  assert.equal(pay.body.error.code, 'POLICY_CANCELLED');
  const ledger = await call('GET', `/policies/${s.policyNo}/ledger`);
  assert.deepEqual(ledger.body.unbalancedTxns, []);
});
