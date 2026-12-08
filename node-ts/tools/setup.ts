import { readFileSync } from 'node:fs';
import { cbRest, http, query, splitStatements } from './lib/cbRest.ts';
import { arg, asset, loadProfile } from './lib/env.ts';

/*
 * npm run setup -- --profile ee|capella [--steps collections,udf,gsi,fts]
 * Idempotent: every step can be re-run.
 *   collections : scopes sg/id + collections via SQL++ DDL (EE: init-cluster.sh already did it)
 *   udf         : JS library upload (POST :8093/evaluator/v1/libraries) + functions.sql per scope
 *   gsi         : couchbase-assets/gsi/*.sql per scope
 *   fts         : PUT {search-host}:8094/api/bucket/premiumpay/scope/<scope>/index/<name>
 *                 (couchbase-assets/fts/README.md; Capella 18094 over TLS)
 * Eventing is separate: npm run deploy:eventing.
 */
const SCOPES = ['sg', 'id'];
const COLLECTIONS = ['customers', 'policies', 'invoices', 'payments', 'claims', 'ledger', 'recon', 'outbox', 'idempotency', 'sessions'];
const profile = arg('profile', process.env.CB_PROFILE ?? 'ee')!;
const steps = (arg('steps') ?? 'collections,udf,gsi,fts').split(',');
const env = loadProfile(profile);
const r = cbRest(env);
let failures = 0;

async function run(statements: string[], ctx: string, label: string) {
  for (const s of statements) {
    const res = await query(r, s, ctx);
    const err = res.errors[0];
    const benign = err && /already exists|duplicate/i.test(err.msg);
    if (res.status !== 'success' && !benign) {
      failures++;
      console.error(`  ✗ ${label}: ${err?.code} ${err?.msg}\n    ${s.slice(0, 120)}`);
    }
  }
  console.log(`  ${label}: ${statements.length} statement(s)`);
}
const perScope = (file: string, scope: string) => splitStatements(readFileSync(asset(file), 'utf8').replace(/\$\{SCOPE\}/g, scope));

if (steps.includes('collections')) {
  console.log('== collections');
  const ddl = [
    ...SCOPES.map((s) => `CREATE SCOPE IF NOT EXISTS premiumpay.${s}`),
    ...SCOPES.flatMap((s) => COLLECTIONS.map((c) => `CREATE COLLECTION IF NOT EXISTS premiumpay.${s}.${c}`)),
    'CREATE COLLECTION IF NOT EXISTS premiumpay._default.control',
    'CREATE COLLECTION IF NOT EXISTS premiumpay._default.eventing_meta',
  ];
  await run(ddl, 'default:premiumpay', 'scopes/collections');
  // The app sets per-document expiry on idempotency (24 h) and sessions (15 min), so collection
  // max-TTL is a safety net only: init-cluster.sh sets it on EE, the Capella UI on Capella.
  await new Promise((res) => setTimeout(res, 2000)); // collection manifest propagation
}

if (steps.includes('udf')) {
  console.log('== UDFs');
  const lib = readFileSync(asset('couchbase-assets/udf/premiumpay_lib.js'), 'utf8');
  for (const s of SCOPES) {
    const up = await http(r, 'POST', `${r.queryUrl}/evaluator/v1/libraries/premiumpay_lib?bucket=premiumpay&scope=${s}`, lib, 'application/json');
    if (!up.ok) {
      failures++;
      console.error(`  ✗ library upload ${s}: ${up.status} ${up.text.slice(0, 200)}`);
    }
    await run(perScope('couchbase-assets/udf/functions.sql', s), `default:premiumpay.${s}`, `functions ${s}`);
  }
}

if (steps.includes('gsi')) {
  console.log('== GSI');
  for (const s of SCOPES) await run(perScope('couchbase-assets/gsi/indexes.sql', s), `default:premiumpay.${s}`, `indexes ${s}`);
  await run(splitStatements(readFileSync(asset('couchbase-assets/gsi/default-collection.sql'), 'utf8')), 'default:premiumpay._default', 'indexes _default');
}

if (steps.includes('fts')) {
  console.log('== Search indexes');
  for (const s of SCOPES) {
    for (const kind of ['customers', 'claims']) {
      const name = `pp_${kind}_${s}`;
      const body = readFileSync(asset(`couchbase-assets/fts/${name}.json`), 'utf8');
      const res = await http(r, 'PUT', `${r.ftsUrl}/api/bucket/premiumpay/scope/${s}/index/${name}`, body);
      const exists = !res.ok && /exists/i.test(res.text);
      if (!res.ok && !exists) {
        failures++;
        console.error(`  ✗ ${name}: ${res.status} ${res.text.slice(0, 200)}`);
      } else console.log(`  ${name}: ${exists ? 'already exists' : 'created'}`);
    }
  }
}

console.log(failures ? `setup finished with ${failures} failure(s)` : `setup complete (${profile})`);
process.exitCode = failures ? 1 : 0;
