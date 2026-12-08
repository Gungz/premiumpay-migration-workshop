import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, eventually, minor, thisPeriod } from './lib/api.ts';
import { payAndSettle, seed } from './lib/fixtures.ts';

test('health reports the backend', async () => {
  const r = await call('GET', '/health');
  assert.equal(r.status, 200);
  assert.ok(['memory', 'couchbase', 'mongodb'].includes(r.body.backend));
});

test('invoice generation is idempotent and money stays exact', async () => {
  const s = await seed();
  assert.equal(s.invoices.length, 4);
  assert.deepEqual(s.invoices.map((i) => i.amount), ['153.38', '153.38', '153.38', '153.38']);
  assert.equal(s.outstanding, '613.52');
  const again = await call('POST', `/policies/${s.policyNo}/invoices:generate`, { throughPeriod: thisPeriod() });
  assert.equal(again.status, 200);
  assert.equal(again.body.created.length, 0);
  const bad = await call('POST', `/policies/${s.policyNo}/invoices:generate`, { throughPeriod: '2026-13' });
  assert.equal(bad.status, 400);
});

test('payment idempotency: replay returns the same payment, different body is rejected', async () => {
  const s = await seed();
  const key = `ct-${s.n}`;
  const body = { policyNo: s.policyNo, amount: '153.38', method: 'CARD' };
  const a = await call('POST', '/payments', body, { 'idempotency-key': key });
  assert.equal(a.status, 201);
  const b = await call('POST', '/payments', body, { 'idempotency-key': key });
  assert.equal(b.status, 200);
  assert.equal(b.headers.get('idempotent-replayed'), 'true');
  assert.equal(b.body.payment.paymentId, a.body.payment.paymentId);
  const c = await call('POST', '/payments', { ...body, amount: '10.00' }, { 'idempotency-key': key });
  assert.equal(c.status, 409);
  assert.equal(c.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
  const many = await Promise.all([1, 2, 3, 4, 5].map(() => call('POST', '/payments', body, { 'idempotency-key': `${key}-race` })));
  assert.equal(new Set(many.map((r) => r.body.payment.paymentId)).size, 1);
});

test('settlement allocates oldest first; policy, invoices and ledger agree', async () => {
  const s = await seed();
  const pay = await payAndSettle(s.policyNo, '400.00', `ct-settle-${s.n}`);
  assert.equal(pay.status, 'SETTLED');
  assert.deepEqual(pay.allocations.map((a) => a.amount), ['153.38', '153.38', '93.24']);
  const dup = await call('POST', '/webhooks/gateway', { type: 'PAYMENT', id: pay.paymentId, status: 'SETTLED', gatewayRef: 'x', at: new Date().toISOString() });
  assert.equal(dup.body.result, 'DUPLICATE');
  const pol = await call('GET', `/policies/${s.policyNo}`);
  assert.equal(pol.body.outstanding, '213.52');
  const v = await call('GET', `/policies/${s.policyNo}/360`);
  const sum = v.body.invoices.reduce((a: number, i: { outstanding: string }) => a + minor(i.outstanding), 0);
  assert.equal(sum, minor(pol.body.outstanding));
  // Legacy Eventing writes the settlement ledger asynchronously: wait for it.
  const ledger = await eventually(() => call('GET', `/policies/${s.policyNo}/ledger`), (r) => r.body.entries.some((e: { refId: string }) => e.refId === pay.paymentId));
  assert.deepEqual(ledger.body.unbalancedTxns, []);
  assert.ok(ledger.body.entries.some((e: { refId: string }) => e.refId === pay.paymentId), 'settlement ledger entries');
});

test('validation and not-found errors use the shared error shape', async () => {
  const r1 = await call('POST', '/payments', { policyNo: 'SG-POL-000001', amount: '-5', method: 'CARD' }, { 'idempotency-key': 'neg' });
  assert.equal(r1.status, 400);
  assert.equal(r1.body.error.code, 'VALIDATION_ERROR');
  const r2 = await call('GET', '/policies/SG-POL-999999999');
  assert.equal(r2.status, 404);
  assert.equal(r2.body.error.code, 'NOT_FOUND');
});
