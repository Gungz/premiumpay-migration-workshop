import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromLegacy, idOfKey, keyOf, toLegacy } from '../src/adapters/couchbase/legacyCodec.ts';
import { fromMongo, toMongo } from '../src/adapters/mongodb/mongoCodec.ts';
import { makeCtx, seedBasic } from './helpers.ts';
import { generateInvoices } from '../src/services/billing.ts';
import { createPayment, handleGatewayEvent } from '../src/services/payments.ts';
import { publicView } from '../src/services/context.ts';

class FakeDecimal128 {
  _bsontype = 'Decimal128';
  s: string;
  constructor(s: string) {
    this.s = s;
  }
  static fromString(s: string) { return new FakeDecimal128(s); }
  toString() { return this.s; }
}

async function sampleEntities() {
  const { ctx, store } = makeCtx();
  await seedBasic(ctx);
  await generateInvoices(ctx, 'SG-POL-000123', { throughPeriod: '2026-02' });
  const { payment } = await createPayment(ctx, { policyNo: 'SG-POL-000123', amount: '200.00', method: 'CARD' }, 'codec');
  await handleGatewayEvent(ctx, { type: 'PAYMENT', id: payment.paymentId, status: 'SETTLED', gatewayRef: 'G', at: '2026-11-19T03:00:00Z' });
  return {
    policy: store.dump('policies'), invoice: store.dump('invoices'), payment: store.dump('payments'),
    claim: store.dump('claims'), customer: store.dump('customers'), ledger: store.dump('ledger'),
  } as Record<string, Record<string, unknown>[]>;
}

test('legacy codec writes the plan 2.2 shapes and round-trips losslessly', async () => {
  const all = await sampleEntities();
  const pol = toLegacy('policy', all.policy.find((p) => p.policyNo === 'SG-POL-000123')!);
  assert.equal(pol.type, 'policy');
  assert.equal(pol.effectiveDate, '05/01/2026');
  assert.equal(pol.annualPremium, '1840.50');
  assert.equal(typeof pol.outstanding, 'number');
  assert.equal(pol.paidToDate, Date.parse('2026-02-04T00:00:00Z'));
  assert.equal(pol.customerId, 'cust::SG-000981');
  const legacyClaim = toLegacy('claim', all.claim[0]);
  assert.equal(legacyClaim.type, 'claim');
  assert.ok(['HOSPITALISATION', 'ACCIDENT'].includes(String(legacyClaim.claimType)));
  for (const [entity, rows] of Object.entries(all)) {
    for (const r of rows) assert.deepEqual(fromLegacy(entity as never, toLegacy(entity as never, r)), publicView(r), entity);
  }
  assert.equal(keyOf('invoice', 'SG-POL-000123::2026-01'), 'inv::SG-POL-000123::2026-01');
  assert.equal(idOfKey('inv::SG-POL-000123::2026-01'), 'SG-POL-000123::2026-01');
});

test('legacy codec reads planted data-quality traps', () => {
  const p = fromLegacy<Record<string, unknown>>('policy', {
    type: 'policy', policyNo: 'SG-POL-9', market: 'SG', currency: 'SGD', customerId: 'cust::SG-1',
    annualPremium: 1840.5, outstanding: '153.38', credit: 1534, effectiveDate: 1735862400000, paidToDate: '2026-11-05', createdAt: 1735862400,
  });
  assert.deepEqual([p.annualPremium, p.outstanding, p.effectiveDate, p.paidToDate, p.customerId, p.createdAt], ['1840.50', '153.38', '2025-01-03', '2026-11-05', 'SG-1', '2025-01-03T00:00:00.000Z']);
  assert.equal(p.credit, '1534.00'); // a minor-unit integer is indistinguishable from a whole amount: Lab 3 trap
});

test('mongo codec: Decimal128, BSON dates, _id, version, schemaVersion; round-trip', async () => {
  const all = await sampleEntities();
  const raw = all.payment[0];
  const doc = toMongo('payment', { ...raw, _rev: 3 }, FakeDecimal128);
  assert.equal(doc._id, raw.paymentId);
  assert.ok(doc.amount instanceof FakeDecimal128);
  assert.ok(doc.createdAt instanceof Date);
  assert.equal(doc.version, 3);
  assert.equal(doc.schemaVersion, 2);
  for (const [entity, rows] of Object.entries(all)) {
    for (const r of rows) {
      const back = fromMongo<Record<string, unknown>>(entity as never, toMongo(entity as never, { ...r, _rev: 1 }, FakeDecimal128));
      assert.equal(back._rev, 1);
      delete back._rev;
      assert.deepEqual(back, publicView(r), entity);
    }
  }
});

test('legacy codec keeps the outbox event type apart from the document discriminator', () => {
  const ev = { eventId: 'e1', type: 'PolicyLapsed', market: 'SG', aggregateId: 'SG-POL-000124', payload: { a: 1 }, createdAt: '2026-11-19T02:00:00.000Z', publishedAt: null };
  const doc = toLegacy('outbox', ev);
  assert.equal(doc.type, 'outbox');
  assert.equal(doc.eventType, 'PolicyLapsed');
  assert.deepEqual(fromLegacy('outbox', doc), ev);
});
