import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProfile } from '../../node-ts/tools/lib/env.ts';
import { assess, inventoryMarkdown } from './assess.ts';
import { exportExtras, sdkSource } from './export-extras.ts';
import { load } from './load.ts';
import { atlasTarget, memoryTarget, type MongoTarget } from './target.ts';
import { sourceTotals } from './totals.ts';
import { validate, validationMarkdown } from './validate.ts';

/*
 * npm run assess        -- --dir ../data-generator/out/small            -> <dir>/migration-inventory.md
 * npm run export:extras -- --dir out/ee-... [--profile ee|capella]     -> expiry, binary values, counters (scripts/export.sh)
 * npm run totals        -- --dir out/ee-... [--force]                  -> <dir>/control-totals.json from the export
 * npm run migrate       -- --dir ... [--fresh | --binary-only] [--profile atlas]
 *                          load into Atlas (MONGODB_URI); --binary-only copies only receipts + counters (Lab 6 cutover)
 * npm run validate      -- --dir ... [--profile atlas] [--sample 0.01] -> <dir>/validation-report.md, exit 1 on FAIL
 * npm run rehearse      -- --dir ...                                    -> load + validate in memory (offline dry run)
 * --dir is a directory containing export/ (generator output or scripts/export.sh output).
 */
const [cmd, ...rest] = process.argv.slice(2);
const arg = (n: string, d?: string) => {
  const i = rest.indexOf(`--${n}`);
  return i >= 0 ? rest[i + 1] : d;
};
const flag = (n: string) => rest.includes(`--${n}`);
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(arg('dir', path.join(here, '..', '..', 'data-generator', 'out', 'small'))!);
const now = arg('now') ? Date.parse(arg('now')!) : undefined;

async function atlas(): Promise<{ t: MongoTarget; prefix: string }> {
  const env = process.env.MONGODB_URI ? (process.env as Record<string, string>) : loadProfile(arg('profile', 'atlas')!);
  return { t: await atlasTarget(env.MONGODB_URI), prefix: env.MONGODB_DB_PREFIX ?? 'premiumpay_' };
}

async function runValidate(t: MongoTarget, prefix: string): Promise<boolean> {
  const rep = await validate(dir, t, { dbPrefix: prefix, sampleRate: Number(arg('sample', '0.01')), now });
  await writeFile(path.join(dir, 'validation-report.md'), validationMarkdown(rep));
  for (const c of rep.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}: ${c.detail}`);
  console.log(`validation ${rep.ok ? 'PASSED' : 'FAILED'} -> ${path.join(dir, 'validation-report.md')}`);
  return rep.ok;
}

async function runLoad(t: MongoTarget, prefix: string) {
  const t0 = Date.now();
  const binaryOnly = flag('binary-only');
  const rep = await load(dir, t, { dbPrefix: prefix, fresh: flag('fresh'), binaryOnly, now, log: console.log });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (binaryOnly) {
    console.log(`binary-only: ${rep.files} receipts + ${rep.counters} counters in ${secs} s (JSON documents come from the CDC pipeline)`);
    if (Object.keys(rep.rejected).length) console.log(`  rejected ${JSON.stringify(rep.rejected)}`);
    return;
  }
  const written = Object.values(rep.written).reduce((a, b) => a + b, 0);
  console.log(`read ${rep.read}, wrote ${written} documents + ${rep.files} files + ${rep.counters} counters in ${secs} s`);
  console.log(`  rejected ${JSON.stringify(rep.rejected)}  skipped ${JSON.stringify(rep.skipped)}  split ${JSON.stringify(rep.split)}`);
}

switch (cmd) {
  case 'assess': {
    const inv = await assess(dir);
    const md = inventoryMarkdown(inv, dir);
    await writeFile(path.join(dir, 'migration-inventory.md'), md);
    await writeFile(path.join(dir, 'migration-inventory.json'), `${JSON.stringify(inv, null, 2)}\n`);
    console.log(md);
    break;
  }
  case 'export-extras': {
    // scripts/export.sh exports the profile (CB_CONNSTR is set); standalone, read infra/env/<profile>.env.
    const env = process.env.CB_CONNSTR ? process.env : loadProfile(arg('profile', process.env.CB_PROFILE ?? 'ee')!);
    const cb = await sdkSource(env);
    try {
      const rep = await exportExtras(dir, cb, console.log);
      console.log(`export-extras: ${rep.expiry} expiry entries, ${rep.binary} binary values, ${Object.keys(rep.counters).length} counters -> ${path.join(dir, 'export')}`);
    } finally {
      await cb.close();
    }
    break;
  }
  case 'totals': {
    // The generator's control-totals.json is independent ground truth: never overwrite it silently.
    const file = path.join(dir, 'control-totals.json');
    if (existsSync(file) && !flag('force')) {
      console.log(`${file} exists (kept; --force recomputes it from the export)`);
      break;
    }
    const t = await sourceTotals(dir, { dbPrefix: process.env.MONGODB_DB_PREFIX ?? 'premiumpay_', now });
    await writeFile(file, `${JSON.stringify(t, null, 2)}\n`);
    console.log(`control totals from ${t.meta.documents} exported documents: ${Object.keys(t.sums).length} sums, ${Object.keys(t.daily).length} daily totals -> ${file}`);
    if (Object.keys(t.meta.rejected).length) console.log(`  not counted (rejected by the transform): ${JSON.stringify(t.meta.rejected)}`);
    break;
  }
  case 'migrate': {
    if (flag('fresh') && flag('binary-only')) {
      console.error('--fresh drops the target, --binary-only tops up a CDC-synced target: use one of them');
      process.exitCode = 2;
      break;
    }
    const { t, prefix } = await atlas();
    try {
      await runLoad(t, prefix);
    } finally {
      await t.close();
    }
    break;
  }
  case 'validate': {
    const { t, prefix } = await atlas();
    let ok = false;
    try {
      ok = await runValidate(t, prefix);
    } finally {
      await t.close();
    }
    process.exitCode = ok ? 0 : 1;
    break;
  }
  case 'rehearse': {
    const t = memoryTarget();
    await runLoad(t, 'premiumpay_');
    process.exitCode = (await runValidate(t, 'premiumpay_')) ? 0 : 1;
    break;
  }
  default:
    console.error('usage: cli.ts assess|export-extras|totals|migrate|validate|rehearse --dir <export parent dir>');
    process.exitCode = 2;
}
