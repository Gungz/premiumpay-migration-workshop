import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { cbRest, connectionHint, query, splitStatements } from '../tools/lib/cbRest.ts';
import { buildDefinitions, type Manifest } from '../tools/lib/eventingDef.ts';
import { atlasPlan } from '../tools/lib/atlasPlan.ts';
import { asset, parseEnvFile } from '../tools/lib/env.ts';
import { COLLECTIONS } from '../src/adapters/mongodb/mongoStore.ts';

const run = promisify(execFile);
const json = (rel: string) => JSON.parse(readFileSync(asset(rel), 'utf8'));

test('SQL++ splitter keeps function bodies and strings intact', () => {
  const fns = splitStatements(readFileSync(asset('couchbase-assets/udf/functions.sql'), 'utf8'));
  assert.equal(fns.length, 4);
  assert.match(fns[0], /^CREATE OR REPLACE FUNCTION proRataRefund[\s\S]*END\s*}$/);
  assert.match(fns[3], /graceEndsAt[\s\S]*toISOString\(\)\.substr\(0, 10\); }"$/);
  const gsi = splitStatements(readFileSync(asset('couchbase-assets/gsi/indexes.sql'), 'utf8'));
  assert.equal(gsi.filter((s) => s.startsWith('CREATE')).length, 11);
  assert.equal(gsi.filter((s) => s.startsWith('BUILD')).length, 6);
});

test('env files parse with inline comments', () => {
  const e = parseEnvFile(readFileSync(asset('infra/env/ee.env.example'), 'utf8'));
  assert.equal(e.CB_SETTLEMENT_MODE, 'eventing');
  assert.equal(e.CB_TLS, 'false');
});

test('Eventing definitions: per-scope keyspaces, bindings and cURL', () => {
  const defs = buildDefinitions(json('couchbase-assets/eventing/functions.json') as Manifest, () => 'function OnUpdate(){}', { CRM_URL: 'http://crm:9090', APP_URL: 'http://app:8080' });
  assert.deepEqual(defs.map((d) => d.name), ['pp_payment_settled_sg', 'pp_payment_settled_id', 'pp_grace_timers_sg', 'pp_grace_timers_id', 'pp_recon_kickoff']);
  const d = defs[1].def as any;
  assert.deepEqual([d.depcfg.source_bucket, d.depcfg.source_scope, d.depcfg.source_collection], ['premiumpay', 'id', 'payments']);
  assert.deepEqual([d.depcfg.metadata_scope, d.depcfg.metadata_collection], ['_default', 'eventing_meta']);
  assert.deepEqual(d.depcfg.buckets.map((b: any) => `${b.alias}:${b.scope_name}.${b.collection_name}:${b.access}`), ['ledger:id.ledger:rw', 'customers:id.customers:rw']);
  assert.equal(d.depcfg.curl[0].value, 'crm');
  assert.deepEqual(d.function_scope, { bucket: 'premiumpay', scope: 'id' });
  assert.throws(() => buildDefinitions(json('couchbase-assets/eventing/functions.json'), () => '', {}), /CRM_URL/);
});

test('Atlas plan: every collection the adapter uses, validators, TTL and search indexes', () => {
  const plan = atlasPlan(json, 'premiumpay_');
  for (const db of ['premiumpay_sg', 'premiumpay_id']) {
    const colls = plan.filter((o) => o.kind === 'collection' && o.db === db).map((o) => (o as { collection: string }).collection);
    for (const c of Object.values(COLLECTIONS)) assert.ok(colls.includes(c), `${db}.${c}`);
    assert.equal(plan.filter((o) => o.kind === 'collection' && o.db === db && 'validator' in o).length, 3);
    const ttl = plan.filter((o) => o.kind === 'index' && o.db === db && o.options.expireAfterSeconds === 0).map((o) => (o as { collection: string }).collection);
    assert.deepEqual(ttl.sort(), ['idempotency_keys', 'payment_sessions']);
    assert.deepEqual(plan.filter((o) => o.kind === 'search' && o.db === db).map((o) => (o as { name: string }).name), ['pp_customers', 'pp_claims']);
  }
  for (const o of plan) if (o.kind === 'index') assert.ok(Object.values(COLLECTIONS).includes(o.collection), `index on unknown collection ${o.collection}`);
});

test('Atlas Search fields mirror the Couchbase FTS fields (claimType -> type)', () => {
  const fts = json('couchbase-assets/fts/pp_claims_sg.json').params.mapping.types['sg.claims'].properties;
  const atlas = json('atlas-assets/search/pp_claims.json').definition.mappings.fields;
  assert.deepEqual(Object.keys(fts).sort(), ['claimType', 'notes']);
  assert.equal(atlas.notes.analyzer, 'lucene.english');
  assert.equal(atlas.type.analyzer, 'lucene.keyword');
  const cust = json('atlas-assets/search/pp_customers.json').definition.mappings.fields;
  const ftsC = json('couchbase-assets/fts/pp_customers_sg.json').params.mapping.types['sg.customers'].properties;
  for (const f of Object.keys(ftsC)) assert.ok(cust[f], `customers.${f}`);
  assert.equal(cust.email.analyzer, 'lucene.keyword');
});

test('tools/setup.ts sends the requests documented in couchbase-assets/fts/README.md', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/query/service') res.end(JSON.stringify({ status: 'success', results: [] }));
      else res.end('{"status":"ok"}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const envFile = asset('infra/env/ci-mock.env');
  writeFileSync(envFile, 'CB_HOST=127.0.0.1\nCB_TLS=false\nCB_USERNAME=u\nCB_PASSWORD=p\n');
  try {
    // all three Couchbase services are on the mock: rewrite the ports via a loader-free trick (same host, one port)
    // Hermetic child env: the shell's CB_* / DATA_BACKEND / MONGODB_* (e.g. after load_env capella)
    // must not leak in — loadProfile lets process.env win over the ci-mock.env file.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(CB_|DATA_BACKEND|MONGODB_|NODE_EXTRA_CA_CERTS)/.test(k)),
    );
    env.CB_PORT_OVERRIDE = String(port);
    const { stdout } = await run(process.execPath, ['--experimental-strip-types', 'tools/setup.ts', '--profile', 'ci-mock'], { env, cwd: asset('node-ts') });
    assert.match(stdout, /setup complete \(ci-mock\)/);
  } finally {
    rmSync(envFile);
    server.close();
  }
  for (const s of ['sg', 'id']) {
    for (const k of ['customers', 'claims']) assert.ok(seen.includes(`PUT /api/bucket/premiumpay/scope/${s}/index/pp_${k}_${s}`), `FTS ${k} ${s}`);
    assert.ok(seen.includes(`POST /evaluator/v1/libraries/premiumpay_lib?bucket=premiumpay&scope=${s}`));
  }
  assert.ok(seen.filter((x) => x === 'POST /query/service').length > 40);
});

test('Couchbase REST tools explain the usual Capella connection failures', async () => {
  const failed = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code.toLowerCase()), { code }) });
  assert.match(connectionHint(failed('SELF_SIGNED_CERT_IN_CHAIN'), 'https://cb.x.cloud.couchbase.com:18093/query/service').message, /NODE_EXTRA_CA_CERTS="\$CB_CACERT"/);
  assert.match(connectionHint(failed('UNABLE_TO_GET_ISSUER_CERT_LOCALLY'), 'https://h:18093').message, /NODE_EXTRA_CA_CERTS/);
  assert.match(connectionHint(failed('ENOTFOUND'), 'https://cb.x.cloud.couchbase.com:18093').message, /DNS SRV name.*dig \+short SRV _couchbases\._tcp/);
  assert.match(connectionHint(failed('ECONNREFUSED'), 'http://10.0.0.5:8093').message, /allowed IP list/);
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw failed('SELF_SIGNED_CERT_IN_CHAIN');
  }) as typeof fetch;
  try {
    const r = cbRest({ CB_HOST: 'cb.x.cloud.couchbase.com', CB_TLS: 'true', CB_USERNAME: 'u', CB_PASSWORD: 'p' });
    assert.equal(r.queryUrl, 'https://cb.x.cloud.couchbase.com:18093');
    await assert.rejects(query(r, 'SELECT 1', 'default:premiumpay.sg'), (e: Error) => /NODE_EXTRA_CA_CERTS/.test(e.message) && (e.cause as Error).message === 'fetch failed');
  } finally {
    globalThis.fetch = real;
  }
});
