import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { profileOf, resolveAsOf } from './profiles.ts';
import { simulate } from './simulate.ts';
import { ttlWindow, writeWorld } from './write.ts';

/*
 * npm run generate -- --profile small [--out ./out] [--seed 123] [--as-of yyyy-mm-dd|today] [--quiet]
 * Same profile + seed + asOf => byte-identical export (the sha256 is printed and stored in control-totals.json).
 * --as-of today: use before load:couchbase on a real cluster, so the TTL documents (idempotency keys 24 h,
 * payment sessions 15 min) are still alive when they arrive. The simulation ends at 12:00 UTC on asOf.
 */
const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const here = path.dirname(fileURLToPath(import.meta.url));
const overrides = { ...(arg('seed') ? { seed: Number(arg('seed')) } : {}), ...(arg('as-of') ? { asOf: resolveAsOf(arg('as-of')!) } : {}) };
const profile = profileOf(arg('profile') ?? 'small', overrides);
const out = path.resolve(arg('out') ?? path.join(here, '..', 'out'));
const quiet = args.includes('--quiet');
const log = (s: string) => {
  if (!quiet) console.log(s);
};

const t0 = Date.now();
log(`profile ${profile.name}  seed ${profile.seed}  asOf ${profile.asOf}  policies SG ${profile.policies.SG} / ID ${profile.policies.ID}`);
const world = await simulate(profile, log);
const res = await writeWorld(world, out);
const byEntity: Record<string, number> = {};
for (const d of world.docs) byEntity[d.entity] = (byEntity[d.entity] ?? 0) + 1;
console.log(`wrote ${res.documents} documents (${(res.bytes / 1048576).toFixed(1)} MB) + ${world.receipts.length} binary receipts to ${res.dir}`);
console.log(`  ${Object.entries(byEntity).map(([k, v]) => `${k} ${v}`).join(', ')}`);
console.log(`  traps: ${res.traps.floatNoise.length} float-noise, ${res.traps.stringAmounts} string-amount docs, ${res.traps.v1Payments} v1 payments, email missing ${res.traps.emailMissing} / null ${res.traps.emailNull}, ${res.traps.oversized.map((o) => `${o.key} ${(o.bytes / 1048576).toFixed(1)} MB`).join(', ')}`);
for (const l of ttlWindow(world)) console.log(`  TTL ${l}`);
if (world.docs.some((d) => d.expiresAt && d.expiresAt <= Date.now())) console.log('  (expired TTL documents are skipped by load:couchbase; generate with --as-of today just before loading a real cluster)');
console.log(`  sha256 ${res.sha256}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
