import assert from 'node:assert/strict';
import { readFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { fromLegacy } from '../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import { compareTotals } from '../../node-ts/src/domain/controlTotals.ts';
import { unbalancedTxns } from '../../node-ts/src/domain/ledger.ts';
import { toMinor } from '../../node-ts/src/domain/money.ts';
import type { Invoice, LedgerEntry, Payment, Policy } from '../../node-ts/src/domain/types.ts';
import { controlTotalsOf, type LegacyDoc, toLegacyDocs, type TrapReport } from '../src/legacy.ts';
import { type KvTarget, loadExport } from '../src/load-couchbase.ts';
import { profileOf, resolveAsOf } from '../src/profiles.ts';
import { simulate, type World } from '../src/simulate.ts';
import { ttlWindow, writeWorld } from '../src/write.ts';

const ENTITY_OF: Record<string, string> = {
  customers: 'customer', policies: 'policy', invoices: 'invoice', payments: 'payment', claims: 'claim', ledger: 'ledger', recon: 'recon', outbox: 'outbox', idempotency: 'idempotency', sessions: 'session',
};
const entityOf = (d: LegacyDoc) => (d.collection === '_default' ? String(d.value.type) : ENTITY_OF[d.collection]);

let world: World;
let legacy: LegacyDoc[];
let traps: TrapReport;
const canon = (e: string) => world.docs.filter((d) => d.entity === e).map((d) => d.doc);

before(async () => {
  world = await simulate(profileOf('tiny'));
  ({ docs: legacy, traps } = toLegacyDocs(world));
});

describe('simulation produces a consistent book', () => {
  it('every ledger transaction balances', () => {
    const entries = canon('ledger') as unknown as LedgerEntry[];
    assert.ok(entries.length > 1000);
    assert.deepEqual(unbalancedTxns(entries), []);
    assert.ok(entries.every((e) => e.postedAt >= world.profile.ledgerSince));
  });

  it('invoices: paid + outstanding = amount; policy outstanding = sum of its open invoices', () => {
    const invoices = canon('invoice') as unknown as Invoice[];
    const open = new Map<string, bigint>();
    for (const i of invoices) {
      if (i.status === 'VOID') continue;
      assert.equal(toMinor(i.paid, i.currency) + toMinor(i.outstanding, i.currency), toMinor(i.amount, i.currency), i.invoiceId);
      open.set(i.policyNo, (open.get(i.policyNo) ?? 0n) + toMinor(i.outstanding, i.currency));
    }
    for (const p of canon('policy') as unknown as Policy[]) assert.equal(toMinor(p.outstanding, p.currency), open.get(p.policyNo) ?? 0n, p.policyNo);
  });

  it('settled payments: allocations + credit = amount', () => {
    for (const p of canon('payment') as unknown as Payment[]) {
      if (p.status !== 'SETTLED') continue;
      const alloc = p.allocations.reduce((a, l) => a + toMinor(l.amount, p.currency), 0n);
      assert.equal(alloc + toMinor(p.credit, p.currency), toMinor(p.amount, p.currency), p.paymentId);
    }
  });

  it('covers every lifecycle path', () => {
    const s = world.stats;
    for (const k of ['payments.failed', 'payments.abandoned', 'payments.replayed', 'payments.live', 'policies.lapsed', 'policies.reinstated', 'policies.cancelled', 'claims.approved', 'claims.rejected', 'payouts.settled']) {
      assert.ok((s[k] ?? 0) > 0, `${k} = ${s[k]}`);
    }
    const statuses = new Set(canon('policy').map((p) => p.status));
    assert.deepEqual([...statuses].sort(), ['CANCELLED', 'IN_FORCE', 'LAPSED']);
    assert.ok(canon('payment').some((p) => p.status === 'PENDING'));
    assert.ok(canon('idempotency').length > 0 && canon('session').length > 0, 'live checkouts leave unexpired TTL documents');
  });

  it('unexpected service errors would have thrown; only expected business rejections are counted', () => {
    for (const k of Object.keys(world.errors)) assert.match(k, /^(approve:NOT_COVERED|cancel:ALREADY_CANCELLED|generate:POLICY_CANCELLED|payout:\w+|createPayment:POLICY_CANCELLED)$/);
  });
});

describe('legacy documents and traps', () => {
  it('keys are unique per keyspace and follow the prefixes', () => {
    const seen = new Set<string>();
    for (const d of legacy) {
      const k = `${d.scope}.${d.collection}|${d.key}`;
      assert.ok(!seen.has(k), k);
      seen.add(k);
      if (d.key.startsWith('tmp::')) continue;
      assert.match(d.key, /^(policy|inv|pay|claim|cust|ledger|recon|event|idem|session)::/);
      assert.equal(d.value.type, entityOf(d));
    }
  });

  it('plants every trap', () => {
    assert.ok(traps.floatNoise.length > 0, 'float noise');
    assert.ok(traps.stringAmounts > 0, 'string amounts');
    assert.ok(traps.v1Payments > 0, 'v1 minor units + epoch timestamps');
    assert.ok(traps.emailMissing > 0 && traps.emailNull > 0, 'missing vs null');
    assert.ok((traps.defaultCollection.policy ?? 0) > 0 && (traps.defaultCollection.invoice ?? 0) > 0, '_default with type');
    assert.ok(traps.receipts.count > 0);
    assert.ok(Object.keys(traps.expiring).length > 0);
    const big = traps.oversized[0];
    assert.ok(big && big.bytes >= world.profile.oversizeBytes, 'oversized recon run');
    const v1 = legacy.find((d) => 'amountMinor' in d.value)!;
    assert.equal(typeof v1.value.amountMinor, 'number');
    assert.equal(typeof v1.value.createdAt, 'number');
    assert.ok(!('idempotencyKey' in v1.value));
    const pol = legacy.find((d) => d.collection === 'policies' && d.value.paidToDate !== null)!;
    assert.match(String(pol.value.effectiveDate), /^\d{2}\/\d{2}\/\d{4}$/);
    assert.equal(typeof pol.value.paidToDate, 'number');
    assert.equal(typeof pol.value.annualPremium, 'string');
  });

  it('fromLegacy recovers every canonical document exactly (traps are lossless)', () => {
    const byKey = new Map(world.docs.map((d) => [`${d.entity}|${d.doc[Object.keys(d.doc)[0]]}`, d.doc]));
    let n = 0;
    const junk = new Set(traps.junk.map((j) => j.key));
    for (const d of legacy) {
      if (junk.has(d.key)) continue;
      const e = entityOf(d);
      const back = fromLegacy<Record<string, unknown>>(e as never, d.value);
      const id = back[Object.keys(back)[0]];
      const orig = byKey.get(`${e}|${id}`);
      assert.ok(orig, `${d.key} has a canonical source`);
      assert.deepEqual(back, orig, d.key);
      n++;
    }
    assert.equal(n, world.docs.length);
  });

  it('control totals read back from legacy documents match the ground truth', () => {
    const junk = new Set(traps.junk.map((j) => j.key));
    const fromLegacyDocs = legacy.filter((d) => !junk.has(d.key)).map((d) => ({ entity: entityOf(d) as never, doc: fromLegacy<Record<string, unknown>>(entityOf(d) as never, d.value), expiresAt: null }));
    const expected = controlTotalsOf(world.docs);
    assert.deepEqual(compareTotals(expected, controlTotalsOf(fromLegacyDocs)), []);
    assert.ok(Object.keys(expected.daily).length > 300);
    assert.ok(expected.flags['customer.email.missing|SG'] !== undefined || expected.flags['customer.email.missing|ID'] !== undefined);
  });
});

describe('output files', () => {
  it('is reproducible and loadable', async () => {
    const a = await writeWorld(world, await mkdtemp(path.join(tmpdir(), 'gen-a-')));
    const again = await simulate(profileOf('tiny'));
    const b = await writeWorld(again, await mkdtemp(path.join(tmpdir(), 'gen-b-')));
    assert.equal(a.sha256, b.sha256, 'same seed, same bytes');

    const lines = (await readFile(path.join(a.dir, 'export', 'premiumpay.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(lines.length, a.documents);
    assert.equal(a.traps.junk.length, 2);
    const first = JSON.parse(lines[0]);
    assert.ok('_cbkey' in first && '_scope' in first && '_collection' in first);
    const totals = JSON.parse(await readFile(path.join(a.dir, 'control-totals.json'), 'utf8'));
    assert.equal(totals.meta.exportSha256, a.sha256);

    const writes: Array<[string, string, string, boolean, number | undefined]> = [];
    const counters: Record<string, number> = {};
    const kv: KvTarget = {
      async upsert(s, c, k, _v, o) {
        writes.push([s, c, k, !!o.binary, o.expiry]);
      },
      async counter(_s, _c, k, v) {
        counters[k] = v;
      },
    };
    const asOfMs = Date.parse(`${world.profile.asOf}T12:00:00Z`);
    const res = await loadExport(a.dir, kv, { now: asOfMs });
    assert.equal(res.json, a.documents);
    assert.equal(res.binary, world.receipts.length);
    assert.equal(counters['counter::invoice::SG'], world.counters['invoice::SG']);
    const ttl = writes.filter((w) => w[4] !== undefined);
    assert.ok(ttl.length > 0 && ttl.every((w) => w[4]! > 0 && w[4]! <= 86400));
    const later = await loadExport(a.dir, kv, { now: asOfMs + 2 * 86400_000 });
    assert.equal(later.skippedExpired, ttl.length, 'expired TTL documents are not resurrected');
  });
});

describe('--as-of (loading a real cluster)', () => {
  it('"today" is the UTC date; out-of-range dates are refused', () => {
    assert.equal(resolveAsOf('today', new Date('2026-11-20T23:30:00+08:00')), '2026-11-20');
    assert.equal(resolveAsOf('2027-02-01'), '2027-02-01');
    assert.throws(() => resolveAsOf('20/11/2026'), /yyyy-mm-dd/);
    assert.throws(() => resolveAsOf('2025-03-01'), /outside/);
    assert.throws(() => resolveAsOf('2028-01-01'), /outside/);
  });

  it('a later asOf keeps every trap and brings the TTL documents to life for the load', async () => {
    const asOf = '2026-12-01';
    const w = await simulate(profileOf('tiny', { asOf }));
    const { traps: t } = toLegacyDocs(w);
    assert.ok(t.floatNoise.length > 0 && t.stringAmounts > 0 && t.v1Payments > 0 && t.oversized.length > 0 && (t.defaultCollection.policy ?? 0) > 0);
    const dir = (await writeWorld(w, await mkdtemp(path.join(tmpdir(), 'gen-asof-')))).dir;
    const kv: KvTarget = { async upsert() {}, async counter() {} };
    const loadAt = Date.parse(`${asOf}T11:00:00Z`);
    const fresh = await loadExport(dir, kv, { now: loadAt });
    assert.equal(fresh.skippedExpired, 0, 'loaded on the as-of morning: every TTL document is alive');
    const stale = await loadExport(dir, kv, { now: Date.parse('2026-12-05T00:00:00Z') });
    assert.ok(stale.skippedExpired > 0, 'a few days later they are gone, as with the default asOf');
    const win = ttlWindow(w, loadAt);
    assert.equal(win.length, 2);
    for (const l of win) assert.match(l, /^(idempotency|session): (\d+) documents expire 2026-12-0\d.*, \2 still alive now$/);
  });
});
