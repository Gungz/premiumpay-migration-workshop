import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import { controlTotalsOf, keyspaceCounts, type LegacyDoc, toLegacyDocs, type TrapReport } from './legacy.ts';
import type { World } from './simulate.ts';

/*
 * Output layout (<out>/<profile>/):
 *   export/premiumpay.jsonl   one JSON document per line, exactly as
 *                             `cbexport json --format lines --include-key _cbkey --scope-field _scope --collection-field _collection`
 *                             writes it, so Lab 3 can run offline from this file or from a real export
 *   export/expiry.jsonl       META().id / META().expiration of TTL documents (expiry is metadata, not JSON)
 *   export/binary/            non-JSON values (PDF receipts) + manifest.jsonl with sha256
 *   export/counters.json      binary counter documents of _default.control
 *   control-totals.json       finance ground truth (domain/controlTotals.ts) + inventory metadata
 *   traps.json                instructor answer key: which documents carry which trap
 */
export interface WriteResult {
  dir: string;
  documents: number;
  bytes: number;
  sha256: string;
  traps: TrapReport;
}

async function writeLines(file: string, lines: Iterable<string>, hash?: ReturnType<typeof createHash>): Promise<number> {
  const ws = createWriteStream(file);
  let bytes = 0;
  for (const l of lines) {
    const s = `${l}\n`;
    bytes += Buffer.byteLength(s);
    hash?.update(s);
    if (!ws.write(s)) await once(ws, 'drain');
  }
  ws.end();
  await once(ws, 'finish');
  return bytes;
}

export const exportLine = (d: LegacyDoc): string => JSON.stringify({ _cbkey: d.key, _scope: d.scope, _collection: d.collection, ...d.value });
export const receiptFile = (key: string): string => `${key.replace(/::/g, '__')}.pdf`;

export async function writeWorld(world: World, outRoot: string): Promise<WriteResult> {
  const dir = path.join(outRoot, world.profile.name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(path.join(dir, 'export', 'binary'), { recursive: true });
  const { docs, traps } = toLegacyDocs(world);
  const hash = createHash('sha256');
  const bytes = await writeLines(path.join(dir, 'export', 'premiumpay.jsonl'), (function* () {
    for (const d of docs) yield exportLine(d);
  })(), hash);
  await writeLines(path.join(dir, 'export', 'expiry.jsonl'), docs.filter((d) => d.expiry).map((d) => JSON.stringify({ id: d.key, scope: d.scope, collection: d.collection, expiration: d.expiry })));

  const manifest: string[] = [];
  for (const r of world.receipts) {
    await writeFile(path.join(dir, 'export', 'binary', receiptFile(r.key)), r.bytes);
    manifest.push(JSON.stringify({ key: r.key, scope: '_default', collection: '_default', file: receiptFile(r.key), bytes: r.bytes.length, contentType: 'application/pdf', sha256: createHash('sha256').update(r.bytes).digest('hex') }));
  }
  await writeLines(path.join(dir, 'export', 'binary', 'manifest.jsonl'), manifest);
  await writeFile(path.join(dir, 'export', 'counters.json'), `${JSON.stringify(Object.fromEntries(Object.entries(world.counters).map(([k, v]) => [`counter::${k}`, v])), null, 2)}\n`);

  const totals = controlTotalsOf(world.docs);
  const meta = {
    profile: world.profile.name, seed: world.profile.seed, asOf: world.profile.asOf, ledgerSince: world.profile.ledgerSince, v1Until: world.profile.v1Until,
    exportSha256: hash.digest('hex'), keyspaces: keyspaceCounts(docs, world.receipts.length), simulation: world.stats, rejectedBusinessCalls: world.errors,
  };
  await writeFile(path.join(dir, 'control-totals.json'), `${JSON.stringify({ ...totals, meta }, null, 2)}\n`);
  const answerKey = {
    ...traps,
    floatNoise: { count: traps.floatNoise.length, sample: traps.floatNoise.slice(0, 10) },
    importBatch: [...world.importBatch].sort().map((p) => `policy::${p}`),
    archivedToDefault: [...world.archived].sort().map((p) => `policy::${p}`),
    v1Sample: docs.filter((d) => 'amountMinor' in d.value).slice(0, 5).map((d) => d.key),
    emailMissingSample: docs.filter((d) => d.collection === 'customers' && !('email' in d.value)).slice(0, 5).map((d) => d.key),
    emailNullSample: docs.filter((d) => d.collection === 'customers' && d.value.email === null).slice(0, 5).map((d) => d.key),
  };
  await writeFile(path.join(dir, 'traps.json'), `${JSON.stringify(answerKey, null, 2)}\n`);
  return { dir, documents: docs.length, bytes, sha256: meta.exportSha256, traps };
}

/** When the TTL documents expire, relative to now: tells the tester how long they have to load. */
export function ttlWindow(world: World, nowMs = Date.now()): string[] {
  const out: string[] = [];
  for (const entity of ['idempotency', 'session']) {
    const exp = world.docs.filter((d) => d.entity === entity && d.expiresAt).map((d) => d.expiresAt!);
    if (!exp.length) continue;
    const live = exp.filter((e) => e > nowMs);
    const first = new Date(Math.min(...exp)).toISOString().slice(0, 16);
    const last = new Date(Math.max(...exp)).toISOString().slice(0, 16);
    out.push(`${entity}: ${exp.length} documents expire ${first}Z..${last}Z, ${live.length} still alive now`);
  }
  return out;
}
