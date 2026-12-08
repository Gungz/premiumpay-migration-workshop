import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { profileOf } from '../../../data-generator/src/profiles.ts';
import { simulate } from '../../../data-generator/src/simulate.ts';
import { writeWorld } from '../../../data-generator/src/write.ts';
import { load } from '../../../migration-toolkit/src/load.ts';
import { readRecords, type SourceRecord } from '../../../migration-toolkit/src/source.ts';
import { memoryTarget } from '../../../migration-toolkit/src/target.ts';

/*
 * The offline dataset every live panel uses: the data generator's `tiny` profile (120 policies,
 * about 8,600 documents, every Lab 3 trap present), written once per server start into the OS temp
 * directory in exactly the layout `cbexport` + `export-extras` produce. Seeded, so every run and
 * every attendee sees the same documents. The lab clusters use the `small` profile instead.
 */
export const NOW = Date.parse('2026-11-15T12:00:00Z'); // the generator's asOf: TTL documents are still alive
export const ROOT = path.join(tmpdir(), 'premiumpay-workshop-ui');

let datasetP: Promise<string> | null = null;
let migratedP: Promise<ReturnType<typeof memoryTarget>> | null = null;
let recordsP: Promise<Map<string, SourceRecord>> | null = null;

/** Directory containing export/, control-totals.json and traps.json. */
export function dataset(): Promise<string> {
  datasetP ??= (async () => {
    await mkdir(ROOT, { recursive: true });
    const w = await writeWorld(await simulate(profileOf('tiny')), ROOT);
    return w.dir;
  })();
  return datasetP;
}

/** The dataset migrated into an in-memory MongoDB target (what `npm run rehearse` builds). */
export function migrated(): Promise<ReturnType<typeof memoryTarget>> {
  migratedP ??= (async () => {
    const t = memoryTarget();
    await load(await dataset(), t, { now: NOW });
    return t;
  })();
  return migratedP;
}

/** Every exported JSON document, by Couchbase key. */
export function records(): Promise<Map<string, SourceRecord>> {
  recordsP ??= (async () => {
    const m = new Map<string, SourceRecord>();
    for await (const r of readRecords(await dataset())) m.set(r.key, r);
    return m;
  })();
  return recordsP;
}

export async function traps(): Promise<Record<string, any>> {
  return JSON.parse(await readFile(path.join(await dataset(), 'traps.json'), 'utf8'));
}
