import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { LIVE } from '../server/live/index.ts';
import { close as closeTour } from '../server/live/tour.ts';

/*
 * The live panels run the repository's real code on the offline dataset. These tests pin the
 * teaching outcome of each one, so a change elsewhere in the repo cannot silently turn a demo
 * into a different (or broken) story in front of the customer.
 */
const run = (name: string, body?: unknown) => LIVE[name](body) as Promise<any>;
after(() => closeTour());

describe('live panels', () => {
  it('tour: the same request stores the legacy shape on Couchbase and the target shape on MongoDB', async () => {
    const client = 'test-tour';
    const { steps } = await run('tour/reset', { client });
    assert.deepEqual(steps.map((s: { id: string }) => s.id), ['fixtures', 'invoices', 'pay', 'settle', 'replay', 'p360', 'aging', 'search']);
    const settle = await run('tour/step', { id: 'settle', client }); // runs fixtures, invoices, pay first
    assert.deepEqual(settle.done, ['fixtures', 'invoices', 'pay', 'settle']);
    const [cb, mdb, mem] = settle.results;
    assert.deepEqual([cb.status, mdb.status, mem.status], [200, 200, 200]);
    assert.equal(cb.body.result, 'SETTLED');
    const cbPolicy = cb.docs.find((d: { key: string }) => d.key === 'policy::SG-POL-000123');
    assert.match(cbPolicy.text, /"customerId": "cust::SG-000981"/);
    assert.match(cbPolicy.text, /"effectiveDate": "05\/01\/2026"/);
    const mPolicy = mdb.docs.find((d: { where: string }) => d.where === 'premiumpay_sg.policies');
    assert.match(mPolicy.text, /annualPremium: Decimal128\('1840\.50'\)/);
    assert.match(mPolicy.text, /effectiveDate: ISODate\('2026-01-05T00:00:00\.000Z'\)/);
    assert.equal(cb.ledger.length, 2);
    const replay = await run('tour/step', { id: 'replay', client });
    assert.equal(replay.results[0].body.result, 'DUPLICATE');
    assert.equal(replay.results[0].ledger.length, 2, 'no second posting');
    const pay = await run('tour/step', { id: 'pay', client });
    assert.match(pay.results[0].docs[1].meta, /expiry .* \(metadata, not in the JSON\)/);
    const search = await run('tour/step', { id: 'search', client });
    assert.equal(search.results[2].body.hits[0].customerId, 'SG-000981', 'fuzzy "minh" finds Ming');
    assert.ok(search.results[0].skipped && search.results[1].skipped);
    const other = await run('tour/step', { id: 'fixtures', client: 'another-browser' });
    assert.equal(other.results[0].status, 201, 'each browser has its own backends');
  });

  it('assess: the inventory finds every planted trap', async () => {
    const r = await run('assess');
    assert.equal(r.documents, 8644);
    for (const s of ['_default._default holds', 'binary (non-JSON) values', 'Documents with expiry', 'v1 shape', 'float noise', 'customer.email', 'no application type']) assert.ok(r.markdown.includes(s), s);
    assert.ok((await run('assess', { reveal: true })).answerKey.floatNoise.count > 0);
  });

  it('target model: plan per collection, validators accept migrated documents and reject broken ones', async () => {
    const p = await run('atlas-plan');
    const inv = p.collections.find((c: { collection: string }) => c.collection === 'invoices');
    assert.ok(inv.validator);
    assert.ok(inv.indexes.some((i: { name: string; replaces: string }) => i.name === 'aging' && i.replaces === 'ix_inv_aging'));
    const s = await run('validator/samples');
    for (const c of s.collections) assert.equal((await run('validator/check', { collection: c, doc: s.samples[c] })).ok, true, c);
    const bad = JSON.parse(s.samples.payments);
    bad.amount = 153.38;
    const r = await run('validator/check', { collection: 'payments', doc: JSON.stringify(bad) });
    assert.deepEqual(r.errors, ['amount: expected decimal, got double']);
    assert.equal((await run('validator/check', { collection: 'payments', doc: '{' })).ok, false);
  });

  it('traps: every trap has a real example and the expected outcome', async () => {
    const { traps } = await run('traps');
    const by = Object.fromEntries(traps.map((t: { id: string }) => [t.id, t]));
    assert.equal(traps.length, 12);
    assert.ok(traps.every((t: { missing?: boolean }) => !t.missing));
    assert.match(by.float.source.text, /"amount": \d+\.\d{5,}/);
    assert.match(by.float.outcome.writes[0].text, /amount: Decimal128\('\d+\.\d{2}'\)/);
    assert.match(by.v1.source.text, /"amountMinor"/);
    assert.equal(by.junk.outcome.reason, 'UNKNOWN_TYPE');
    assert.equal(by.junk2.outcome.reason, 'INVALID_AMOUNT');
    assert.match(by.expiry.outcome.writes[0].text, /expiresAt: ISODate/);
    assert.match(by.default.outcome.writes[0].ns, /\.policies$/);
    const t = await run('transform', { key: 'pay::SG-PAY-1', scope: 'sg', collection: 'payments', value: JSON.stringify({ type: 'payment', paymentId: 'SG-PAY-1', market: 'SG', currency: 'SGD', amountMinor: 'N/A', creditMinor: 0, allocations: [] }) });
    assert.deepEqual([t.kind, t.reason], ['reject', 'INVALID_AMOUNT']);
  });

  it('rehearse: the correct transformer passes; each planted bug is caught by the check it claims', async () => {
    assert.equal((await run('rehearse', {})).validate.ok, true);
    const opts = await run('rehearse/options');
    for (const [k, o] of Object.entries(opts) as Array<[string, { caughtBy: string }]>) {
      const r = await run('rehearse', { sabotage: [k] });
      const failed = r.validate.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { name: string }) => c.name);
      assert.ok(failed.includes(o.caughtBy), `${k}: failed ${failed}`);
    }
  });

  it('concurrency, golden parity, at-least-once replay', async () => {
    const c = await run('concurrency');
    for (const b of c.results) {
      assert.ok(b.log.every((l: { ok: boolean }) => l.ok), b.backend);
      assert.match(b.log[3].result, /CONCURRENT_MODIFICATION/);
      assert.match(b.log[5].result, /RESOURCE_LOCKED/);
    }
    const g = await run('golden');
    assert.equal(g.refund.matched, g.refund.total);
    assert.deepEqual([g.installments.matched, g.installments.cases], [450, 450]);
    const r = await run('replay');
    assert.deepEqual(r.eventing.map((x: { crmCalls: number }) => x.crmCalls), [1, 2]);
    assert.deepEqual(r.eventing.at(-1).idempotencyKeys, [null, null]);
    assert.equal(new Set(r.trigger.at(-1).idempotencyKeys).size, 1, 'the redelivery carries the same key');
    assert.deepEqual(r.trigger.map((x: { ledgerEntries: number }) => x.ledgerEntries), [2, 2]);
  });

  it('cdc: runbook order converges and validates; the wrong order does not', async () => {
    const r = await run('cdc');
    assert.ok(r.validation.runbook.every((c: { ok: boolean }) => c.ok));
    assert.ok(!r.validation.wrong.every((c: { ok: boolean }) => c.ok));
    const inv = r.tracked[0];
    assert.deepEqual([inv.couchbase, inv.runbook, inv.wrong], ['PAID', 'PAID', 'PARTIAL']);
    assert.ok(r.messages.some((m: { event: string }) => m.event === 'expiration'));
    assert.match(r.reverse.couchbase.key, /^policy::SG-POL-/);
    assert.match(r.reverse.couchbase.text, /"customerId": "cust::/);
  });
});
