import { createReadStream, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

/*
 * Reads a Couchbase export directory:
 *   export/premiumpay.jsonl      cbexport json --format lines --include-key _cbkey --scope-field _scope --collection-field _collection
 *   export/expiry.jsonl          SELECT META().id, META().expiration ... (optional; expiry is metadata)
 *   export/binary/manifest.jsonl non-JSON values + files (optional)
 *   export/counters.json         binary counters of _default.control (optional)
 * Works the same for the data generator's output and a real cbexport of the lab cluster.
 */
export type Doc = Record<string, unknown>;

export interface SourceRecord {
  key: string;
  scope: string;
  collection: string;
  value: Doc;
  /** Size of the exported JSON line (bytes), a good proxy for the Couchbase item size. */
  bytes: number;
}

export interface BinaryItem {
  key: string;
  scope: string;
  collection: string;
  file: string;
  bytes: number;
  contentType: string;
  sha256: string;
}

export const exportFile = (dir: string, name: string) => path.join(dir, 'export', name);

export async function* readRecords(dir: string): AsyncGenerator<SourceRecord> {
  // Non-JSON values are exported separately (binary/manifest.jsonl). If the cbexport build in use
  // also emitted a line for them, the manifest wins and the line is ignored.
  const binaryKeys = new Set((await readManifest(dir)).map((b) => `${b.scope}.${b.collection}|${b.key}`));
  const rl = createInterface({ input: createReadStream(exportFile(dir, 'premiumpay.jsonl')), crlfDelay: Infinity });
  let line = 0;
  for await (const raw of rl) {
    line++;
    if (!raw.trim()) continue;
    let parsed: Doc;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`premiumpay.jsonl line ${line} is not JSON (export with --format lines)`);
    }
    const { _cbkey, _scope, _collection, ...value } = parsed;
    if (typeof _cbkey !== 'string') throw new Error(`line ${line} has no _cbkey: export with --include-key _cbkey`);
    if (binaryKeys.has(`${String(_scope ?? '_default')}.${String(_collection ?? '_default')}|${_cbkey}`)) continue;
    yield { key: _cbkey, scope: String(_scope ?? '_default'), collection: String(_collection ?? '_default'), value, bytes: Buffer.byteLength(raw) };
  }
}

/** keyspace|key -> absolute expiry (epoch seconds). */
export async function readExpiry(dir: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const f = exportFile(dir, 'expiry.jsonl');
  if (!existsSync(f)) return out;
  for (const l of (await readFile(f, 'utf8')).split('\n')) {
    if (!l.trim()) continue;
    const e = JSON.parse(l);
    if (e.expiration) out.set(`${e.scope}.${e.collection}|${e.id}`, Number(e.expiration));
  }
  return out;
}

export async function readManifest(dir: string): Promise<BinaryItem[]> {
  const f = exportFile(dir, path.join('binary', 'manifest.jsonl'));
  if (!existsSync(f)) return [];
  return (await readFile(f, 'utf8')).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

export const readBinary = (dir: string, item: BinaryItem) => readFile(exportFile(dir, path.join('binary', item.file)));

export async function readCounters(dir: string): Promise<Record<string, number>> {
  const f = exportFile(dir, 'counters.json');
  return existsSync(f) ? JSON.parse(await readFile(f, 'utf8')) : {};
}
