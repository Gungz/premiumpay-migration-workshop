import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventingHarness, loadLegacy } from './legacy-sandbox.ts';
import { makeCtx, seedBasic } from './helpers.ts';
import { generateInvoices } from '../src/services/billing.ts';
import { createPayment, handleGatewayEvent } from '../src/services/payments.ts';
import { runLapseSweep } from '../src/services/policies.ts';
import { publicView } from '../src/services/context.ts';

/*
 * Lab 5: the legacy Eventing functions and the migrated in-transaction / Scheduled-Trigger
 * logic must have the same business outcome.
 */

async function settledPayment(amount: string) {
  const { ctx } = makeCtx(); // in-transaction reference
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-02' });
  const { payment } = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount, method: 'CARD' }, `k-${amount}`);
  const r = await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'GW-1', at: '2026-11-19T03:00:00Z' });
  const ledger = await ctx.store.repos.ledger.listByRef('SG', payment.paymentId);
  return { payment: publicView(r.payment!), ledger };
}

test('Eventing OnUpdate writes the same ledger as the in-transaction design, idempotently', async () => {
  for (const amount of ['153.38', '400.00', '20.00']) {
    const { payment, ledger } = await settledPayment(amount);
    const h = new EventingHarness();
    h.put('customers', 'SG-000981', { type: 'customer', customerId: 'SG-000981', lastPaymentAt: null });
    const fn = loadLegacy('eventing/pp_payment_settled.js', h.globals({ ledger: 'ledger', customers: 'customers', crm: 'crm' }));
    // legacy documents store amounts as JSON numbers
    const legacyDoc = { ...payment, type: 'payment', amount: Number(payment.amount), allocations: payment.allocations.map((a) => ({ ...a, amount: Number(a.amount) })) };
    const onUpdate = fn.OnUpdate as (d: unknown, m: unknown) => void;
    onUpdate(legacyDoc, { id: `pay::${payment.paymentId}` });
    onUpdate(legacyDoc, { id: `pay::${payment.paymentId}` }); // replayed mutation
    const written = [...h.stores.get('ledger')!.values()].map((r) => r.doc);
    assert.equal(written.length, ledger.length, `entries for ${amount}`);
    for (const e of ledger) {
      const w = written.find((x) => x.entryId === e.entryId);
      assert.ok(w, `missing ${e.entryId}`);
      assert.equal(w.account, e.account);
      assert.equal(w.side, e.side);
      assert.equal(Number(w.amount).toFixed(2), Number(e.amount).toFixed(2));
    }
    assert.equal(h.get('customers', 'SG-000981').lastPaymentAt, '2026-11-19T03:00:00.000Z');
    assert.equal(h.curls.length, 2, 'cURL is not idempotent: a replay notifies the CRM twice');
  }
});

test('Eventing customer update retries on CAS mismatch', async () => {
  const { payment } = await settledPayment('153.38');
  const h = new EventingHarness();
  h.put('customers', 'SG-000981', { customerId: 'SG-000981', lastPaymentAt: '2026-01-01T00:00:00Z' });
  h.casBumpOnNextGet = 'SG-000981';
  const fn = loadLegacy('eventing/pp_payment_settled.js', h.globals({ ledger: 'ledger', customers: 'customers', crm: 'crm' }));
  (fn.OnUpdate as Function)({ ...payment, type: 'payment', amount: 153.38, allocations: [{ ...payment.allocations[0], amount: 153.38 }] }, { id: 'x' });
  assert.equal(h.get('customers', 'SG-000981').lastPaymentAt, '2026-11-19T03:00:00.000Z');
});

test('grace timers lapse the same policy on the same date as the Scheduled-Trigger sweep', async () => {
  const { ctx } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-02' });
  const invs = await ctx.store.repos.invoices.listByPolicy('SG-POL-000123');
  const pol = await ctx.store.repos.policies.get('SG-POL-000123');

  const h = new EventingHarness();
  h.put('policies', 'policy::SG-POL-000123', { ...publicView(pol), type: 'policy' });
  for (const i of invs) h.put('invoices', `inv::${i.invoiceId}`, { ...publicView(i), type: 'invoice', outstanding: Number(i.outstanding) });
  const fn = loadLegacy('eventing/pp_grace_timers.js', h.globals({ invoices: 'invoices', policies: 'policies', crm: 'crm' }));
  for (const i of invs) (fn.OnUpdate as Function)(h.get('invoices', `inv::${i.invoiceId}`), { id: `inv::${i.invoiceId}` });
  assert.equal(h.timers.size, 2);

  // Jan invoice is paid before its timer fires -> mutation cancels the timer
  const jan = h.get('invoices', `inv::${invs[0].invoiceId}`);
  assert.equal(h.fireDue(fn, new Date('2026-02-05T23:59:59Z')), 0);
  // Feb invoice paid, Jan not: fire Jan's timer at 2026-02-06
  assert.equal(h.fireDue(fn, new Date('2026-02-06T00:00:10Z')), 1);
  const legacyPolicy = h.get('policies', 'policy::SG-POL-000123');
  assert.equal(legacyPolicy.status, 'LAPSED');

  const sweep = await runLapseSweep(ctx, { asOf: '2026-02-06' });
  const target = await ctx.store.repos.policies.get('SG-POL-000123');
  assert.deepEqual(sweep.lapsed, ['SG-POL-000123']);
  assert.equal(target!.lapsedAt, legacyPolicy.lapsedAt);
  assert.equal(jan.status, 'OPEN');

  // paying an invoice cancels its timer
  const feb = { ...h.get('invoices', `inv::${invs[1].invoiceId}`), status: 'PAID', outstanding: 0 };
  (fn.OnUpdate as Function)(feb, { id: `inv::${invs[1].invoiceId}` });
  assert.equal(h.timers.size, 0);
});

test('OnDeploy registers one recurring recon timer at 18:00 UTC and re-arms on fire', () => {
  const h = new EventingHarness();
  const fn = loadLegacy('eventing/pp_recon_kickoff.js', h.globals({ app: 'app' }));
  (fn.OnDeploy as Function)({ reason: 'deploy' });
  (fn.OnDeploy as Function)({ reason: 'resume' }); // same reference -> replaces, not duplicates
  assert.equal(h.timers.size, 1);
  const t = [...h.timers.values()][0];
  assert.equal(t.at.getUTCHours(), 18);
  h.fireDue(fn, new Date(t.at.getTime() + 1000));
  assert.equal(h.curls.length, 2);
  assert.deepEqual(h.curls.map((c) => c.req.body.market), ['SG', 'ID']);
  assert.equal(h.timers.size, 1, 're-armed');
});
