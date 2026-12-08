import { test } from 'node:test';
import assert from 'node:assert/strict';
import { call, today } from './lib/api.ts';
import { payAndSettle, seed } from './lib/fixtures.ts';

test('unpaid past grace -> lapse sweep lapses the policy; paying reinstates it', async () => {
  // 2 months back keeps the lapse inside the 90-day reinstatement window.
  const s = await seed({ graceDays: 1, monthsBack: 2 });
  const sweep = await call('POST', '/admin/jobs/lapse-sweep', { market: 'SG', asOf: today() });
  assert.equal(sweep.status, 200);
  assert.ok(sweep.body.lapsed.includes(s.policyNo), JSON.stringify(sweep.body));
  assert.equal((await call('GET', `/policies/${s.policyNo}`)).body.status, 'LAPSED');
  await payAndSettle(s.policyNo, s.outstanding, `ct-lapse-${s.n}`);
  assert.equal((await call('GET', `/policies/${s.policyNo}`)).body.status, 'IN_FORCE');
});

test('outbox relay job is safe to call repeatedly', async () => {
  const a = await call('POST', '/admin/jobs/outbox-relay');
  assert.equal(a.status, 200);
  assert.equal(typeof a.body.published, 'number');
  const b = await call('POST', '/admin/jobs/outbox-relay');
  assert.equal(b.body.published, 0);
});
