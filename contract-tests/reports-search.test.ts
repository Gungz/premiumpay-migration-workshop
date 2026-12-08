import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, eventually, today } from './lib/api.ts';
import { payAndSettle, seed } from './lib/fixtures.ts';

test('policy 360, aging buckets and collections dashboard', async () => {
  const s = await seed();
  await payAndSettle(s.policyNo, '153.38', `ct-rep-${s.n}`);
  const v = await call('GET', `/policies/${s.policyNo}/360`);
  assert.equal(v.status, 200);
  assert.equal(v.body.customer.customerId, s.customerId);
  assert.equal(v.body.invoices.length, 4);
  assert.equal(v.body.payments.length, 1);
  assert.equal(v.body.claims.length, 1);
  const ag = await call('GET', `/reports/aging?market=SG&asOf=${today()}`);
  assert.deepEqual(ag.body.buckets.map((b: { bucket: string }) => b.bucket), ['CURRENT', '1-30', '31-60', '61-90', '90+']);
  assert.ok(ag.body.buckets.every((b: { top: unknown[] }) => b.top.length <= 3));
  const col = await call('GET', `/reports/collections?from=${today()}&to=${today()}&market=SG`);
  const row = col.body.rows.find((r: { method: string }) => r.method === 'CARD');
  assert.ok(row && row.payments >= 1);
  assert.equal((await call('GET', '/reports/collections?from=2026-01-01&to=2026-12-31')).status, 400, 'range > 92 days');
});

test('fuzzy customer search and claim search with highlights', async () => {
  const s = await seed();
  const cs = await eventually(() => call('GET', `/search/customers?q=${encodeURIComponent(`contract testr ${s.n}`)}&market=SG`), (r) => r.body.hits?.[0]?.customerId === s.customerId);
  assert.equal(cs.body.hits[0].customerId, s.customerId);
  const cl = await eventually(() => call('GET', `/search/claims?q=leptospirosis${s.n}`), (r) => r.body.hits?.[0]?.claimId === s.claimId);
  assert.equal(cl.body.hits[0].claimId, s.claimId);
  assert.match(cl.body.hits[0].highlights[0], /<mark>/i);
  assert.equal((await call('GET', '/search/customers?q=a')).status, 400);
});
