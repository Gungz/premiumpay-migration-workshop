import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cbRest, http } from './lib/cbRest.ts';
import { arg, asset, flag, loadProfile } from './lib/env.ts';
import { buildDefinitions, type Manifest } from './lib/eventingDef.ts';

/*
 * npm run deploy:eventing -- --profile ee [--build-only] [--undeploy] [--from-now]
 * Writes build/eventing/<name>.json (importable in Capella: Data Tools > Eventing > Import)
 * and, unless --build-only, creates + deploys each function through the Eventing REST API.
 * Eventing needs EE (Option B2) or a paid Capella cluster; the free tier has no Eventing service.
 * --undeploy stops the functions (Lab 6 cutover: Atlas Triggers own the side effects from then on);
 * --from-now deploys with dcp_stream_boundary from_now (Lab 6 rollback: do not replay history).
 */
const profile = arg('profile', process.env.CB_PROFILE ?? 'ee')!;
const env = loadProfile(profile);
const manifest = JSON.parse(readFileSync(asset('couchbase-assets/eventing/functions.json'), 'utf8')) as Manifest;
const defs = buildDefinitions(manifest, (f) => readFileSync(asset(`couchbase-assets/eventing/${f}`), 'utf8'), {
  CRM_URL: env.CRM_URL ?? 'http://host.docker.internal:9090',
  APP_URL: env.APP_URL ?? 'http://host.docker.internal:8080',
}, undefined, flag('from-now') ? 'from_now' : 'everything');

const outDir = asset('build/eventing');
mkdirSync(outDir, { recursive: true });
for (const d of defs) writeFileSync(`${outDir}/${d.name}.json`, JSON.stringify([d.def], null, 2));
console.log(`wrote ${defs.length} definitions to build/eventing/`);

if (!flag('build-only')) {
  if (env.CB_SETTLEMENT_MODE && env.CB_SETTLEMENT_MODE !== 'eventing') {
    console.log(`CB_SETTLEMENT_MODE=${env.CB_SETTLEMENT_MODE}: the app emulates Eventing, not deploying. Use --build-only to just build.`);
    process.exit(0);
  }
  const r = cbRest(env);
  for (const d of defs) {
    const q = `bucket=${encodeURIComponent(d.functionScope.bucket)}&scope=${encodeURIComponent(d.functionScope.scope)}`;
    const base = `${r.eventingUrl}/api/v1/functions/${d.name}`;
    if (flag('undeploy')) {
      const u = await http(r, 'POST', `${base}/undeploy?${q}`);
      console.log(`${d.name}: undeploy ${u.status}`);
      continue;
    }
    const created = await http(r, 'POST', `${base}?${q}`, JSON.stringify(d.def));
    if (!created.ok) {
      console.error(`${d.name}: create failed ${created.status} ${created.text.slice(0, 300)}`);
      process.exitCode = 1;
      continue;
    }
    const dep = await http(r, 'POST', `${base}/deploy?${q}`);
    console.log(`${d.name}: created, deploy ${dep.ok ? 'requested' : `failed ${dep.status} ${dep.text.slice(0, 200)}`}`);
  }
}
