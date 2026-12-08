import { readFileSync, writeFileSync } from 'node:fs';
import { cbRest, query } from '../lib/cbRest.ts';
import { arg, asset, loadProfile } from '../lib/env.ts';

/*
 * npm run golden:capture -- --profile ee|capella
 * Re-evaluates every input row of domain-spec/golden/proRataRefund.json with the deployed
 * inline SQL++ UDF proRataRefund() on Couchbase 8.0 and rewrites the file with source
 * "couchbase-<version>". test/golden-parity.test.ts then holds the migrated domain code to
 * the values Couchbase really produced (ROUND() is half-to-even).
 */
const profile = arg('profile', process.env.CB_PROFILE ?? 'ee')!;
const r = cbRest(loadProfile(profile));
const file = asset('domain-spec/golden/proRataRefund.json');
const golden = JSON.parse(readFileSync(file, 'utf8')) as { rows: Array<{ paidMinor: number; coverageFrom: string; coverageTo: string; cancelDate: string; refundMinor: number }> };

const ver = await query(r, "SELECT RAW ds_version()", 'default:premiumpay.sg');
const version = String(ver.results[0] ?? 'unknown');
if (!version.startsWith('8.0')) console.warn(`warning: cluster reports ${version}, the workshop targets 8.0`);

// One statement for all rows: ARRAY comprehension over the input parameter.
const stmt = 'SELECT RAW ARRAY proRataRefund(r.paidMinor, r.coverageFrom, r.coverageTo, r.cancelDate) FOR r IN $1 END';
const res = await query(r, stmt, 'default:premiumpay.sg', [golden.rows.map(({ refundMinor, ...input }) => (void refundMinor, input))]);
if (res.status !== 'success') throw new Error(`UDF call failed: ${JSON.stringify(res.errors)} (did you run npm run setup -- --steps udf?)`);
const values = res.results[0] as number[];
let changed = 0;
const rows = golden.rows.map((row, i) => {
  if (values[i] !== row.refundMinor) changed++;
  return { ...row, refundMinor: values[i] };
});
writeFileSync(file, `${JSON.stringify({ source: `couchbase-${version}`, capturedAt: new Date().toISOString(), function: 'proRataRefund (couchbase-assets/udf/functions.sql)', rows }, null, 2)}\n`);
console.log(`captured ${rows.length} rows from Couchbase ${version}; ${changed} differ from the previous file`);
if (changed) console.log('Run `npm test`: golden-parity fails if the domain refund code no longer matches Couchbase.');
