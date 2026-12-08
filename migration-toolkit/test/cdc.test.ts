import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COLLECTION as CB_COLLECTION } from '../../node-ts/src/adapters/couchbase/couchbaseStore.ts';
import { fromLegacy, toLegacy, upgradeLegacy } from '../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import { SPECS } from '../../node-ts/src/adapters/entitySpecs.ts';
import { COLLECTIONS } from '../../node-ts/src/adapters/mongodb/mongoStore.ts';
import { loadExport } from '../../data-generator/src/load-couchbase.ts';
import { profileOf } from '../../data-generator/src/profiles.ts';
import { simulate } from '../../data-generator/src/simulate.ts';
import { writeWorld } from '../../data-generator/src/write.ts';
import { connectorConfig, DLQ_TOPIC, masked } from '../src/cdc/connectors.ts';
import { ejsonString, fromEjson, toEjson } from '../src/cdc/ejson.ts';
import { applyToTarget, type CdcOptions, newStats, OUT_TOPIC, type OutMessage, routeKey, STREAMED_KEYSPACES, topicOf, transformMessages } from '../src/cdc/forward.ts';
import { ENTITY_OF_TARGET, reverseChange } from '../src/cdc/reverse.ts';
import { exportExtras } from '../src/export-extras.ts';
import { load, loadValidators } from '../src/load.ts';
import { MemDecimal, memoryTarget } from '../src/target.ts';
import { sourceTotals } from '../src/totals.ts';
import { validate } from '../src/validate.ts';
import { FakeCluster } from './fakes/fakeCluster.ts';

/*
 * Lab 6 offline: the Couchbase -> Kafka -> transform -> MongoDB sink path must produce the same
 * documents as the bulk loader, the snapshot + stream ordering of the runbook must converge, and the
 * reverse sync must hand Couchbase back what the legacy app itself would write.
 */
const NOW = Date.parse('2026-11-15T12:00:00Z');
const PREFIX = 'premiumpay_';
const EXPORT_KEYSPACES = STREAMED_KEYSPACES; // scripts/export.sh exports the same keyspaces the connector streams
let gen: string;
let opts: CdcOptions;

before(async () => {
  gen = (await writeWorld(await simulate(profileOf('tiny')), await mkdtemp(path.join(tmpdir(), 'mt-cdc-gen-')))).dir;
  opts = { dbPrefix: PREFIX, now: NOW, validators: loadValidators() };
});

async function clusterOf(): Promise<FakeCluster> {
  const c = new FakeCluster(NOW);
  await loadExport(gen, c.kv(), { now: NOW });
  return c;
}

/** scripts/export.sh against the fake cluster: cbexport lines + export-extras + source totals. */
async function exportOf(c: FakeCluster): Promise<string> {
  const d = await mkdtemp(path.join(tmpdir(), 'mt-cdc-exp-'));
  await mkdir(path.join(d, 'export'), { recursive: true });
  await writeFile(path.join(d, 'export', 'premiumpay.jsonl'), `${EXPORT_KEYSPACES.flatMap((k) => c.cbexportLines(k)).join('\n')}\n`);
  await exportExtras(d, c.source());
  await writeFile(path.join(d, 'control-totals.json'), JSON.stringify(await sourceTotals(d, { now: NOW })));
  return d;
}

const streamed = new Set(STREAMED_KEYSPACES.map((k) => topicOf(k)));
const sink = async (t: ReturnType<typeof memoryTarget>, out: OutMessage[]) => {
  for (const m of out) await applyToTarget(t, m.value);
};
/** Every document of both market databases as canonical Extended JSON, keyed by ns and _id. */
function marketDocs(t: ReturnType<typeof memoryTarget>): Map<string, string> {
  const out = new Map<string, string>();
  for (const db of [`${PREFIX}sg`, `${PREFIX}id`]) for (const [c, x] of t.dbs.get(db) ?? []) for (const [id, d] of x.docs) out.set(`${db}.${c}/${id}`, ejsonString(d));
  return out;
}
const rejectsOf = (t: ReturnType<typeof memoryTarget>) => [...(t.dbs.get(`${PREFIX}migration`)?.get('migration_rejects')?.docs.values() ?? [])].map((r) => `${r._id} ${r.reason}`).sort();

describe('CDC transform (forward)', () => {
  it('a full DCP stream yields exactly the documents of the bulk load', async () => {
    const c = await clusterOf();
    const exp = await exportOf(c);
    const bulk = memoryTarget();
    await load(exp, bulk, { now: NOW });

    const cdc = memoryTarget();
    const stats = newStats();
    await sink(cdc, transformMessages(c.dcp(STREAMED_KEYSPACES), opts, stats));
    await load(exp, cdc, { now: NOW, binaryOnly: true });

    const a = marketDocs(bulk);
    const b = marketDocs(cdc);
    assert.equal(b.size, a.size);
    for (const [k, v] of a) assert.equal(b.get(k), v, k);
    assert.deepEqual(rejectsOf(cdc), rejectsOf(bulk));
    assert.deepEqual(Object.keys(stats.outcomes).sort(), ['reject:INVALID_AMOUNT', 'reject:UNKNOWN_TYPE', 'write']);
    const v = await validate(exp, cdc, { now: NOW, sampleRate: 0.05 });
    assert.ok(v.ok, JSON.stringify(v.checks.filter((x) => !x.ok)));
  });

  describe('snapshot in parallel with the stream (runbook order)', () => {
    let c: FakeCluster;
    let snapshot: string;
    let final: string;
    let backlog: OutMessage[];
    const ids: Record<string, string> = {};

    before(async () => {
      c = await clusterOf();
      c.startStream(); // source connector started with couchbase.stream.from=SAVED_OFFSET_OR_NOW

      const inv = c.find('sg.invoices', (d) => d.status === 'OPEN' && Number(d.outstanding) > 0)!;
      ids.invoice = inv.key;
      const half = (d: Record<string, unknown>) => Math.round(Number(d.amount) * 50) / 100;
      c.mutate('sg', 'invoices', inv.key, (d) => Object.assign(d, { paid: half(d), outstanding: Number(d.amount) - half(d), status: 'PARTIAL' }));

      snapshot = await exportOf(c); // cbexport runs while the app keeps writing

      c.mutate('sg', 'invoices', inv.key, (d) => Object.assign(d, { paid: d.amount, outstanding: 0, status: 'PAID' }));
      const cust = c.find('sg.customers', () => true)!;
      ids.customer = 'cust::SG-999001';
      c.upsert('sg', 'customers', ids.customer, { ...(cust.value as Record<string, unknown>), customerId: 'SG-999001', fullName: 'New Customer' });
      ids.outbox = c.find('sg.outbox', () => true)!.key;
      c.remove('sg', 'outbox', ids.outbox);
      ids.payment = c.find('sg.payments', (d) => d.status === 'FAILED')!.key;
      c.mutate('sg', 'payments', ids.payment, (d) => Object.assign(d, { amount: 'N/A' }));
      ids.idem = c.find('sg.idempotency', () => true)!.key;
      c.remove('sg', 'idempotency', ids.idem, 'expiration');
      c.upsert('_default', '_default', c.find('_default._default', () => true)!.key.replace(/^[a-z]+::/, 'receipt::'), Buffer.from('%PDF-1.4 new'));

      final = await exportOf(c);
      backlog = transformMessages(c.stream!.filter((r) => streamed.has(r.topic)), opts);
    });

    it('bulk load the snapshot, then start the sink: the backlog converges on the final state', async () => {
      const t = memoryTarget();
      await load(snapshot, t, { now: NOW });
      await sink(t, backlog);
      await load(final, t, { now: NOW, binaryOnly: true }); // after the freeze: counters + receipts

      const ref = memoryTarget();
      await load(final, ref, { now: NOW });
      const a = marketDocs(ref);
      const b = marketDocs(t);
      assert.equal(b.size, a.size);
      for (const [k, v] of a) assert.equal(b.get(k), v, k);
      const v = await validate(final, t, { now: NOW, sampleRate: 0.05 });
      assert.ok(v.ok, JSON.stringify(v.checks.filter((x) => !x.ok)));

      const sg = t.dbs.get(`${PREFIX}sg`)!;
      assert.equal(sg.get('invoices')!.docs.get(ids.invoice.slice(5))!.status, 'PAID');
      assert.ok(sg.get('customers')!.docs.has('SG-999001'));
      assert.ok(!sg.get('outbox')!.docs.has(ids.outbox.slice(7)));
      assert.ok(!sg.get('payments')!.docs.has(ids.payment.slice(5)), 'a document that became invalid is removed');
      assert.ok(rejectsOf(t).includes(`sg.payments|${ids.payment} INVALID_AMOUNT`));
      assert.ok(!sg.get('idempotency_keys')!.docs.has(ids.idem.slice(6)));
    });

    it('the wrong order (stream applied, then the snapshot loaded over it) leaves stale documents', async () => {
      const t = memoryTarget();
      await sink(t, backlog);
      await load(snapshot, t, { now: NOW });
      await load(final, t, { now: NOW, binaryOnly: true });
      const sg = t.dbs.get(`${PREFIX}sg`)!;
      assert.equal(sg.get('invoices')!.docs.get(ids.invoice.slice(5))!.status, 'PARTIAL', 'the snapshot overwrote the newer PAID version');
      assert.ok(sg.get('outbox')!.docs.has(ids.outbox.slice(7)), 'a deleted document came back');
      const v = await validate(final, t, { now: NOW, sampleRate: 0 });
      assert.ok(!v.ok);
      assert.ok(v.checks.some((x) => x.name === 'financial control totals' && !x.ok));
    });
  });

  it('routes deletions by key, ignores tombstones, and stops on records it cannot read', () => {
    assert.deepEqual(routeKey('sg', 'payments', 'pay::SG-PAY-1', PREFIX), { db: 'premiumpay_sg', coll: 'payments', _id: 'SG-PAY-1' });
    assert.deepEqual(routeKey('sg', 'invoices', 'inv::SG-POL-000001::2026-01', PREFIX), { db: 'premiumpay_sg', coll: 'invoices', _id: 'SG-POL-000001::2026-01' });
    assert.deepEqual(routeKey('id', 'idempotency', 'idem::ID-POL-000048:2026-10:1', PREFIX), { db: 'premiumpay_id', coll: 'idempotency_keys', _id: 'ID-POL-000048:2026-10:1' });
    assert.deepEqual(routeKey('_default', '_default', 'policy::ID-POL-000007', PREFIX), { db: 'premiumpay_id', coll: 'policies', _id: 'ID-POL-000007' });
    assert.equal(routeKey('_default', '_default', 'tmp::recon-debug', PREFIX), null);
    assert.equal(routeKey('sg', 'payments', 'payment::SG-PAY-1', PREFIX), null);

    const stats = newStats();
    const del = { event: 'expiration', key: 'session::SG-SES-1', bucket: 'premiumpay', partition: 1, cas: 1, bySeqno: 9, revSeqno: 3 };
    const out = transformMessages([{ topic: 'premiumpay.sg.sessions', value: Buffer.from(JSON.stringify(del)) }, { topic: 'premiumpay.sg.sessions', value: null }], opts, stats);
    assert.equal(out.length, 1);
    assert.deepEqual(JSON.parse(out[0].key), { ns: 'premiumpay_sg.payment_sessions', _id: 'SG-SES-1' });
    assert.deepEqual(JSON.parse(out[0].value), { operationType: 'delete', ns: { db: 'premiumpay_sg', coll: 'payment_sessions' }, documentKey: { _id: 'SG-SES-1' }, source: { keyspace: 'sg.sessions', key: 'session::SG-SES-1', event: 'expiration', revSeqno: { $numberInt: '3' } } });
    assert.deepEqual(stats.outcomes, { delete: 1, ignored: 1 });
    assert.throws(() => transformMessages([{ topic: 'premiumpay.sg.payments', value: Buffer.from('not json') }], opts), /RawJsonWithMetadataSourceHandler/);
    assert.throws(() => transformMessages([{ topic: 'sg.payments', value: Buffer.from('{}') }], opts), /bucket/);
  });

  it('Extended JSON keeps Decimal128, dates and BSON number types, and round-trips', async () => {
    const doc = { i: 1, big: 2 ** 31, neg: -2147483648, d: 1.5, z: -0, s: 'x', b: true, n: null, u: undefined, at: new Date(0), m: MemDecimal.fromString('153.38'), a: [undefined, 2], o: { k: 1 } };
    assert.deepEqual(toEjson(doc), {
      i: { $numberInt: '1' }, big: { $numberDouble: '2147483648' }, neg: { $numberInt: '-2147483648' }, d: { $numberDouble: '1.5' }, z: { $numberDouble: '-0.0' },
      s: 'x', b: true, n: null, u: null, at: { $date: { $numberLong: '0' } }, m: { $numberDecimal: '153.38' }, a: [null, { $numberInt: '2' }], o: { k: { $numberInt: '1' } },
    });
    assert.throws(() => toEjson({ $set: 1 }), /operator/);
    const t = memoryTarget();
    await load(gen, t, { now: NOW });
    for (const x of t.dbs.get(`${PREFIX}sg`)!.get('payments')!.docs.values()) assert.equal(ejsonString(fromEjson(toEjson(x), MemDecimal)), ejsonString(x));
  });
});

describe('pipeline configuration (infra/kafka, infra/ee)', () => {
  const REPO = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const cbEnv = { CB_HOST: '10.0.0.5', CB_TLS: 'false', CB_USERNAME: 'premiumpay_app', CB_PASSWORD: 'app', CB_ADMIN_USERNAME: 'Administrator', CB_ADMIN_PASSWORD: 'pa"ss\\word' };

  it('the source connector streams exactly the keyspaces the transform expects, as admin, from NOW', () => {
    const cfg = connectorConfig('source', cbEnv);
    assert.deepEqual(cfg['couchbase.collections'].split(','), STREAMED_KEYSPACES);
    assert.equal(cfg['couchbase.topic'], '${bucket}.${scope}.${collection}', 'connector placeholders are not ours to fill');
    assert.equal(topicOf('sg.payments'), 'premiumpay.sg.payments');
    assert.equal(cfg['couchbase.source.handler'], 'com.couchbase.connect.kafka.handler.source.RawJsonWithMetadataSourceHandler');
    assert.equal(cfg['value.converter'], 'org.apache.kafka.connect.converters.ByteArrayConverter');
    assert.equal(cfg['couchbase.stream.from'], 'SAVED_OFFSET_OR_NOW');
    assert.deepEqual([cfg['couchbase.username'], cfg['couchbase.password'], cfg['couchbase.seed.nodes']], ['Administrator', 'pa"ss\\word', '10.0.0.5']);
    assert.equal(masked(cfg)['couchbase.password'], '*****');
    assert.throws(() => connectorConfig('source', { ...cbEnv, CB_HOST: undefined }), /CB_HOST is not set/);
  });

  it('the sink applies the transform output as change events, ordered, with a dead letter queue', () => {
    const cfg = connectorConfig('sink', { MONGODB_URI: 'mongodb+srv://u:secret@c.mongodb.net/?retryWrites=true&w=majority', MONGODB_DB_PREFIX: 'premiumpay_' });
    assert.equal(cfg.topics, OUT_TOPIC);
    assert.equal(cfg['change.data.capture.handler'], 'com.mongodb.kafka.connect.sink.cdc.mongodb.ChangeStreamHandler');
    assert.deepEqual([cfg['namespace.mapper.value.database.field'], cfg['namespace.mapper.value.collection.field']], ['ns.db', 'ns.coll']);
    assert.equal(cfg['value.converter'], 'org.apache.kafka.connect.storage.StringConverter', 'String values are parsed as Extended JSON');
    assert.equal(cfg['bulk.write.ordered'], 'true', 'an unordered bulk write may run a delete before the replace it follows');
    assert.equal(cfg['errors.deadletterqueue.topic.name'], DLQ_TOPIC);
    assert.equal(masked(cfg)['connection.uri'], 'mongodb+srv://*****@c.mongodb.net/?retryWrites=true&w=majority');
  });

  it('transaction records are dropped by the transform (the 4.3 connector filters them too)', () => {
    const out = transformMessages([{ topic: 'premiumpay._default._default', value: Buffer.from(JSON.stringify({ event: 'mutation', key: '_txn:atr-1-#9', expiration: 0, content: {} })) }], opts, newStats());
    assert.deepEqual(out, []);
  });

  it('the freeze script restores exactly the roles init-cluster.sh grants', async () => {
    const init = await readFile(path.join(REPO, 'infra', 'ee', 'init-cluster.sh'), 'utf8');
    const sh = await readFile(path.join(REPO, 'infra', 'ee', 'app-user.sh'), 'utf8');
    const initRoles = /--roles "([^"]+)"/.exec(init)![1].split(',').sort();
    const rw = /READ_WRITE="([^"]+)"/.exec(sh)![1].replaceAll('$B', 'premiumpay').split(',').sort();
    const ro = /READ_ONLY="([^"]+)"/.exec(sh)![1].replaceAll('$B', 'premiumpay').split(',');
    assert.deepEqual(rw, initRoles);
    assert.ok(ro.every((r) => rw.includes(r)) && !ro.some((r) => /writer|insert|update|delete|manage/.test(r)));
  });
});

describe('reverse sync (rollback path)', () => {
  it('every migrated document goes back under its legacy key, in the shape the legacy app writes', async () => {
    const t = memoryTarget();
    await load(gen, t, { now: NOW });
    const legacy = new Map<string, Record<string, unknown>>();
    for (const l of (await readFile(path.join(gen, 'export', 'premiumpay.jsonl'), 'utf8')).split('\n')) {
      if (!l.trim()) continue;
      const { _cbkey, _scope, _collection, ...v } = JSON.parse(l);
      void _scope; void _collection;
      legacy.set(_cbkey, v);
    }
    const expiry = new Map((await readFile(path.join(gen, 'export', 'expiry.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((e) => [e.id, e.expiration]));
    let n = 0;
    for (const m of ['sg', 'id']) {
      for (const [coll, x] of t.dbs.get(`${PREFIX}${m}`)!) {
        const entity = ENTITY_OF_TARGET[coll];
        if (!entity) continue;
        for (const doc of x.docs.values()) {
          const w = reverseChange({ operationType: 'replace', ns: { db: `${PREFIX}${m}`, coll }, documentKey: { _id: doc._id }, fullDocument: doc }, { dbPrefix: PREFIX, now: NOW });
          assert.ok(w && w.op === 'upsert', `${coll}/${String(doc._id)}`);
          assert.equal(w.key, doc.legacyKey);
          assert.deepEqual([w.scope, w.collection], [m, CB_COLLECTION[entity]]);
          const orig = legacy.get(w.key)!;
          const idField = SPECS[entity].idField;
          assert.deepEqual(w.value, toLegacy(entity, fromLegacy(entity, { ...upgradeLegacy(entity, orig), [idField]: doc._id })), w.key);
          if (entity === 'idempotency' || entity === 'session') assert.equal(w.expiry, Number(expiry.get(w.key)) - NOW / 1000);
          n++;
        }
      }
    }
    assert.ok(n > 5000);
  });

  it('counters, deletes, expired TTL documents and foreign namespaces', () => {
    const o = { dbPrefix: PREFIX, now: NOW };
    assert.deepEqual(reverseChange({ operationType: 'update', ns: { db: 'premiumpay_sg', coll: 'counters' }, documentKey: { _id: 'invoice::SG' }, fullDocument: { _id: 'invoice::SG', seq: 995 } }, o),
      { op: 'counter', scope: '_default', collection: 'control', key: 'counter::invoice::SG', value: 995 });
    assert.deepEqual(reverseChange({ operationType: 'delete', ns: { db: 'premiumpay_id', coll: 'payments' }, documentKey: { _id: 'ID-PAY-1' } }, o),
      { op: 'remove', scope: 'id', collection: 'payments', key: 'pay::ID-PAY-1' });
    assert.deepEqual(reverseChange({ operationType: 'insert', ns: { db: 'premiumpay_sg', coll: 'payment_sessions' }, documentKey: { _id: 'SG-SES-1' }, fullDocument: { _id: 'SG-SES-1', expiresAt: new Date(NOW - 1) } }, o),
      { op: 'remove', scope: 'sg', collection: 'sessions', key: 'session::SG-SES-1' });
    assert.equal(reverseChange({ operationType: 'insert', ns: { db: 'premiumpay_sg', coll: 'recon_run_results' }, documentKey: { _id: 'x#0001' }, fullDocument: {} }, o), null);
    assert.equal(reverseChange({ operationType: 'insert', ns: { db: 'premiumpay_migration', coll: 'migration_rejects' }, documentKey: { _id: 'x' }, fullDocument: {} }, o), null);
    assert.equal(reverseChange({ operationType: 'update', ns: { db: 'premiumpay_sg', coll: 'policies' }, documentKey: { _id: 'SG-POL-1' }, fullDocument: null }, o), null);
    assert.throws(() => reverseChange({ operationType: 'replace', ns: { db: 'premiumpay_sg', coll: 'recon_runs' }, documentKey: { _id: 'R' }, fullDocument: { _id: 'R', resultChunks: 3 } }, o), /reassemble/);
    assert.equal(Object.keys(ENTITY_OF_TARGET).length, Object.keys(COLLECTIONS).length);
  });
});
