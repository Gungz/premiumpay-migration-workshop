import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { connectMongo } from '../../node-ts/src/adapters/mongodb/mongoStore.ts';
import { toMinor } from '../../node-ts/src/domain/money.ts';
import type { Invoice } from '../../node-ts/src/domain/types.ts';
import { DEFAULT_CONFIG, type Ctx } from '../../node-ts/src/services/context.ts';
import { getClaim } from '../../node-ts/src/services/claims.ts';
import { createPayment, handleGatewayEvent } from '../../node-ts/src/services/payments.ts';
import { getPolicy } from '../../node-ts/src/services/policies.ts';
import { getReconRun } from '../../node-ts/src/services/recon.ts';
import { fakeMongoDriver } from '../../node-ts/test/fakes/fakeMongo.ts';
import { profileOf } from '../../data-generator/src/profiles.ts';
import { simulate } from '../../data-generator/src/simulate.ts';
import { writeWorld } from '../../data-generator/src/write.ts';
import { assess, inventoryMarkdown, kindOf } from '../src/assess.ts';
import { load } from '../src/load.ts';
import { bsonSize, schemaErrors } from '../src/schema.ts';
import { MemDecimal, memoryTarget, type MongoTarget } from '../src/target.ts';
import { transformRecord } from '../src/transform.ts';
import { validate } from '../src/validate.ts';

const NOW = Date.parse('2026-11-15T12:00:00Z');
let dir: string;
let oversizeDir: string;

before(async () => {
  dir = (await writeWorld(await simulate(profileOf('tiny')), await mkdtemp(path.join(tmpdir(), 'mt-')))).dir;
  // 17 MB year-end run: crosses the 16 MB BSON limit, so the split path runs (still fast).
  oversizeDir = (await writeWorld(await simulate(profileOf('tiny', { name: 'tiny-oversize', oversizeBytes: 17 * 1024 * 1024 })), await mkdtemp(path.join(tmpdir(), 'mt-big-')))).dir;
});

const rec = (collection: string, key: string, value: Record<string, unknown>, scope = 'sg') => ({ key, scope, collection, value, bytes: JSON.stringify(value).length });
const opts = { D: MemDecimal, dbPrefix: 'premiumpay_', expiry: new Map<string, number>(), now: NOW, validators: {} };

describe('transform rules', () => {
  it('v1 payment: minor units + epoch -> Decimal128 + Date, customer ref stripped', () => {
    const out = transformRecord(rec('payments', 'pay::SG-PAY-1', {
      type: 'payment', paymentId: 'SG-PAY-1', market: 'SG', policyNo: 'SG-POL-000001', customerId: 'cust::SG-000001', amountMinor: 15338, creditMinor: 0, currency: 'SGD', method: 'CARD', status: 'SETTLED',
      gatewayRef: 'ch_1', createdAt: 1704067200000, settledAt: 1704067260000, failedAt: null, failureReason: null, allocations: [{ invoiceId: 'SG-POL-000001::2024-01', amountMinor: 15338, fullyPaid: true, coverageTo: '2024-01-31' }],
    }), opts);
    assert.equal(out.kind, 'write');
    const d = (out as any).writes[0].doc;
    assert.equal(d._id, 'SG-PAY-1');
    assert.equal(String(d.amount), '153.38');
    assert.equal(String(d.allocations[0].amount), '153.38');
    assert.ok(d.createdAt instanceof Date && d.createdAt.toISOString() === '2024-01-01T00:00:00.000Z');
    assert.equal(d.customerId, 'SG-000001');
    assert.equal(d.idempotencyKey, null);
    assert.equal(d.version, 1);
    assert.equal(d.legacyKey, 'pay::SG-PAY-1');
  });

  it('float noise and string amounts become exact decimals; dd/MM/yyyy becomes a Date', () => {
    const out = transformRecord(rec('invoices', 'inv::SG-POL-000002::2024-03', {
      type: 'invoice', invoiceId: 'SG-POL-000002::2024-03', invoiceNumber: 'SG-INV-00000007', policyNo: 'SG-POL-000002', market: 'SG', period: '2024-03', installmentNo: 3, policyYear: 1,
      dueDate: '05/03/2024', graceEndsAt: '05/04/2024', coverageFrom: '05/03/2024', coverageTo: '04/04/2024', amount: 306.76000000000005, paid: '306.76', outstanding: 0, status: 'PAID', currency: 'SGD',
    }, '_default'), { ...opts });
    const d = (out as any).writes[0].doc;
    assert.equal((out as any).writes[0].db, 'premiumpay_sg', '_default split by type and market');
    assert.equal((out as any).writes[0].collection, 'invoices');
    assert.equal(String(d.amount), '306.76');
    assert.equal(String(d.paid), '306.76');
    assert.equal(d.dueDate.toISOString(), '2024-03-05T00:00:00.000Z');
  });

  it('rejects with a reason instead of guessing', () => {
    const bad = (r: ReturnType<typeof rec>) => (transformRecord(r, opts) as any).reject?.reason;
    assert.equal(bad(rec('_default', 'tmp::x', { note: 'x' }, '_default')), 'UNKNOWN_TYPE');
    assert.equal(bad(rec('payments', 'pay::SG-PAY-2', { type: 'payment', paymentId: 'SG-PAY-2', market: 'SG', amount: 'N/A', currency: 'SGD' })), 'INVALID_AMOUNT');
    assert.equal(bad(rec('payments', 'payment::SG-PAY-3', { type: 'payment' })), 'KEY_PATTERN');
    assert.equal(bad(rec('payments', 'pay::SG-PAY-4', { type: 'payment', paymentId: 'SG-PAY-5' })), 'ID_MISMATCH');
  });

  it('expiry metadata -> expiresAt; already-expired TTL documents are skipped', () => {
    const v = { type: 'idempotency', key: 'k1', requestHash: 'h', paymentId: 'SG-PAY-1', createdAt: '2026-11-15T11:50:00.000Z' };
    const live = transformRecord(rec('idempotency', 'idem::k1', v), { ...opts, expiry: new Map([['sg.idempotency|idem::k1', NOW / 1000 + 600]]) }) as any;
    assert.equal(live.writes[0].doc.expiresAt.getTime(), NOW + 600_000);
    assert.equal(live.writes[0].doc.version, undefined);
    assert.equal((transformRecord(rec('idempotency', 'idem::k1', v), { ...opts, now: NOW + 2 * 86_400_000 }) as any).reason, 'EXPIRED');
  });

  it('schema pre-check mirrors the validators; bsonSize is close to BSON', () => {
    const v = { $jsonSchema: { bsonType: 'object', required: ['a'], properties: { a: { bsonType: 'decimal' }, b: { enum: ['X'] } } } };
    assert.deepEqual(schemaErrors(v, { a: MemDecimal.fromString('1'), b: 'X' }), []);
    assert.equal(schemaErrors(v, { a: 1.5 }).length, 1);
    assert.equal(schemaErrors(v, { b: 'Y' }).length, 2);
    assert.equal(bsonSize({ a: 'x' }), 14); // matches BSON.calculateObjectSize({ a: 'x' })
    assert.equal(kindOf(306.76000000000005, 'money'), 'number (float noise)');
    assert.equal(kindOf('05/01/2025', 'date'), 'string (dd/MM/yyyy)');
  });
});

describe('assess', () => {
  it('finds every planted trap', async () => {
    const inv = await assess(dir);
    const md = inventoryMarkdown(inv, dir);
    for (const s of ['_default._default holds', 'binary (non-JSON) values', 'Documents with expiry', 'v1 shape', 'float noise', 'dd/MM/yyyy', 'epoch ms', 'customer.email', 'no application type', 'Counters']) assert.ok(md.includes(s), s);
    assert.ok(inv.keyspaces['_default._default'].types.policy > 0);
  });
});

describe('load + validate (in-memory target)', () => {
  let t: ReturnType<typeof memoryTarget>;
  before(async () => {
    t = memoryTarget();
    await load(dir, t, { now: NOW });
  });

  it('passes every check, and a re-run converges (idempotent)', async () => {
    const rep = await validate(dir, t, { now: NOW, sampleRate: 0.05 });
    assert.ok(rep.ok, JSON.stringify(rep.checks.filter((c) => !c.ok)));
    const again = await load(dir, t, { now: NOW });
    assert.deepEqual(again.rejected, { UNKNOWN_TYPE: 1, INVALID_AMOUNT: 1 });
    assert.ok((await validate(dir, t, { now: NOW })).ok);
  });

  it('catches a broken transformer: float rounding, a lost document, an unbalanced ledger', async () => {
    const sg = t.dbs.get('premiumpay_sg')!;
    const pays = sg.get('payments')!.docs;
    const [id, p] = [...pays.entries()].find(([, d]) => d.status === 'SETTLED')!;
    const orig = p.amount;
    p.amount = MemDecimal.fromString(String(Number(String(orig)) + 0.01));
    const ledger = sg.get('ledger_entries')!.docs;
    const [lid, l] = [...ledger.entries()][0];
    ledger.delete(lid);
    const rep = await validate(dir, t, { now: NOW, sampleRate: 1 });
    const failed = rep.checks.filter((c) => !c.ok).map((c) => c.name);
    assert.ok(failed.includes('document counts'));
    assert.ok(failed.includes('financial control totals'));
    assert.ok(failed.includes('ledger balances per txnId'));
    assert.ok(rep.sampleDiffs.some((d) => d.field === 'amount'));
    assert.ok(rep.totalsDiffs.some((d) => d.key.startsWith('payment.amount|SGD|SETTLED')));
    p.amount = orig;
    pays.set(id, p);
    ledger.set(lid, l);
  });

  it('write errors from the server end up in migration_rejects', async () => {
    const t2 = memoryTarget();
    const lines = (await readFile(path.join(dir, 'export', 'premiumpay.jsonl'), 'utf8')).split('\n');
    const inv = JSON.parse(lines.find((l) => l.includes('"_collection":"invoices"'))!);
    const dup = { ...inv, _cbkey: `${inv._cbkey.slice(0, -2)}99`, invoiceId: `${inv.invoiceId.slice(0, -2)}99`, period: `${inv.period.slice(0, 5)}12` };
    const d2 = await mkdtemp(path.join(tmpdir(), 'mt-dup-'));
    const { cp } = await import('node:fs/promises');
    await cp(dir, d2, { recursive: true });
    await appendFile(path.join(d2, 'export', 'premiumpay.jsonl'), `${JSON.stringify(dup)}\n`);
    const rep = await load(d2, t2, { now: NOW });
    assert.equal(rep.rejected.WRITE_ERROR, 1, 'duplicate invoiceNumber hits the unique index created before the load');
    const rejects = [...t2.dbs.get('premiumpay_migration')!.get('migration_rejects')!.docs.values()];
    assert.ok(rejects.some((r) => r.reason === 'WRITE_ERROR' && String(r.detail).includes('E11000')));
  });
});

describe('oversized document', () => {
  it('17 MB recon run is split into recon_run_results chunks and validates', async () => {
    const t = memoryTarget();
    const rep = await load(oversizeDir, t, { now: NOW });
    const [key, chunks] = Object.entries(rep.split)[0];
    assert.match(key, /^recon::SG-RECON-2025-12-31-/);
    assert.ok(chunks >= 4);
    for (const c of t.dbs.get('premiumpay_sg')!.get('recon_run_results')!.docs.values()) assert.ok(bsonSize(c) < 16 * 1024 * 1024);
    assert.ok((await validate(oversizeDir, t, { now: NOW, sampleRate: 0 })).ok);
  });
});

describe('the MongoDB app runs on migrated data', () => {
  it('loads through the driver API, then reads, pays and reassembles split runs via MongoStore', async () => {
    const { server, driver } = fakeMongoDriver();
    // Thin MongoTarget over the fake driver (its bulkWrite only does $setOnInsert upserts).
    const client = new driver.MongoClient('mongodb://fake');
    const c = (db: string, coll: string) => client.db(db).collection(coll);
    const target: MongoTarget = {
      ...memoryTarget(),
      name: 'fake-driver',
      D: driver.Decimal128,
      async bulkReplace(db, coll, docs) {
        for (const d of docs) await c(db, coll).replaceOne({ _id: d._id }, d).then(async (r: any) => (r.matchedCount ? r : c(db, coll).insertOne(d)));
        return [];
      },
    };
    await load(oversizeDir, target, { now: NOW });
    let now = NOW;
    const store = await connectMongo({ MONGODB_URI: 'mongodb://fake', MONGODB_DB_PREFIX: 'premiumpay_' }, driver, { now: () => now });
    const ctx: Ctx = { store, clock: () => new Date(now), notifier: { async notify() {} }, config: { ...DEFAULT_CONFIG } };

    // A policy with an open invoice: pay it on the migrated data.
    const invoices = [...server.data.get('premiumpay_sg.invoices')!.values()].map((r: any) => r.doc);
    const policies = new Map([...server.data.get('premiumpay_sg.policies')!.values()].map((r: any) => [r.doc._id, r.doc]));
    const open = invoices.find((i: any) => i.status === 'OPEN' && policies.get(i.policyNo)?.status === 'IN_FORCE')!;
    assert.ok(open, 'an in-force policy with an open invoice exists');
    const before = await getPolicy(ctx, open.policyNo);
    assert.ok(before._rev === 1 || typeof before._rev === 'number');
    const res = await createPayment(ctx, { policyNo: open.policyNo, amount: String(open.outstanding), method: 'CARD' }, 'post-migration-1');
    const settled = await handleGatewayEvent(ctx, { type: 'PAYMENT', id: res.payment.paymentId, status: 'SETTLED', gatewayRef: 'ch_post', at: new Date(now).toISOString() });
    assert.match(settled.result, /^SETTLED/);
    const after = await getPolicy(ctx, open.policyNo);
    assert.equal(toMinor(after.outstanding, after.currency), toMinor(before.outstanding, before.currency) - toMinor(String(open.outstanding), after.currency));
    const inv = (await store.repos.invoices.get(open._id)) as Invoice;
    assert.equal(inv.status, 'PAID');

    // Invoice numbering continues from the migrated counter (no duplicate invoice numbers).
    const n = await store.repos.counters.next('invoice::SG');
    const max = Math.max(...invoices.filter((i: any) => i.market === 'SG').map((i: any) => Number(String(i.invoiceNumber).slice(-8))));
    assert.ok(n > max, `counter ${n} > highest migrated invoice number ${max}`);

    // Archived (_default) policy and the split year-end run are readable through the app.
    const runId = [...server.data.get('premiumpay_sg.recon_runs')!.values()].map((r: any) => r.doc).find((d: any) => d.resultChunks)._id;
    const run = await getReconRun(ctx, runId);
    assert.equal(run.results.length, run.lineCount);
    const claimDoc = [...server.data.get('premiumpay_sg.claims')!.values()][0] as any;
    if (claimDoc) assert.equal((await getClaim(ctx, claimDoc.doc._id)).claimId, claimDoc.doc._id);
    now += 1000;
  });
});
