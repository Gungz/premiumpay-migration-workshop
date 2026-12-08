import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exportFile } from './source.ts';

/*
 * Export step, the part cbexport cannot do (plan section 5.1, step 1). cbexport writes the JSON
 * documents (premiumpay.jsonl); this writes the metadata and non-JSON values next to it:
 *   export/expiry.jsonl           SQL++ META().expiration of every TTL collection (expiry is metadata)
 *   export/binary/manifest.jsonl  + files: non-JSON values (receipts) read over KV with RawBinaryTranscoder
 *   export/counters.json          binary counters in _default.control
 * scripts/export.sh runs cbexport and then this (npm run export:extras). The Couchbase access is
 * behind a small interface so the tests run it against the generator's dataset without a cluster.
 * The SQL++ statements use couchbase-assets/gsi/migration-support.sql (export.sh creates those
 * indexes); without them Couchbase falls back to sequential scans, which need an extra RBAC role.
 */
export interface CouchbaseSource {
  query<T = Record<string, unknown>>(statement: string): Promise<T[]>;
  getBinary(scope: string, collection: string, key: string): Promise<Buffer>;
  /** Counter documents as text, whatever format the server stored them in (JSON via binary().increment, or raw). */
  getCounter(scope: string, collection: string, key: string): Promise<string>;
}

export const BUCKET = 'premiumpay';
/** Collections whose documents carry expiry (collection maxTTL), plan section 2.2. */
export const TTL_KEYSPACES = ['sg.idempotency', 'sg.sessions', 'id.idempotency', 'id.sessions'];
/** Keyspaces that hold non-JSON values (the legacy app wrote receipts into _default._default). */
export const BINARY_KEYSPACES = ['_default._default'];

const ks = (k: string) => `\`${BUCKET}\`.\`${k.split('.')[0]}\`.\`${k.split('.')[1]}\``;

export const STATEMENTS = {
  expiry: (k: string) => `SELECT META(d).id AS id, "${k.split('.')[0]}" AS \`scope\`, "${k.split('.')[1]}" AS \`collection\`, META(d).expiration AS expiration FROM ${ks(k)} AS d WHERE META(d).expiration > 0`,
  // Transaction records (_txn:...) also live in _default._default and may not be JSON: not receipts.
  binary: (k: string) => `SELECT RAW META(d).id FROM ${ks(k)} AS d WHERE META(d).type != "json" AND NOT REGEXP_CONTAINS(META(d).id, "^_txn:")`,
  counters: () => `SELECT RAW META(d).id FROM ${ks('_default.control')} AS d WHERE META(d).id LIKE "counter::%"`,
};

export function contentTypeOf(b: Buffer): string {
  if (b.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  return 'application/octet-stream';
}

const EXT: Record<string, string> = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg' };
export const binaryFileName = (key: string, contentType: string) => `${key.replace(/::/g, '__').replace(/[^A-Za-z0-9_.-]/g, '_')}${EXT[contentType] ?? '.bin'}`;

export interface ExtrasReport {
  expiry: number;
  binary: number;
  binaryBytes: number;
  counters: Record<string, number>;
}

export async function exportExtras(dir: string, cb: CouchbaseSource, log: (s: string) => void = () => undefined): Promise<ExtrasReport> {
  await mkdir(exportFile(dir, 'binary'), { recursive: true });
  const expiry: string[] = [];
  for (const k of TTL_KEYSPACES) {
    for (const r of await cb.query<{ id: string; scope: string; collection: string; expiration: number }>(STATEMENTS.expiry(k))) expiry.push(JSON.stringify({ id: r.id, scope: r.scope, collection: r.collection, expiration: r.expiration }));
  }
  await writeFile(exportFile(dir, 'expiry.jsonl'), expiry.length ? `${expiry.join('\n')}\n` : '');
  log(`  expiry: ${expiry.length} documents with expiry in ${TTL_KEYSPACES.join(', ')}`);

  const manifest: string[] = [];
  let binaryBytes = 0;
  for (const k of BINARY_KEYSPACES) {
    const [scope, collection] = k.split('.');
    for (const key of (await cb.query<string>(STATEMENTS.binary(k))).sort()) {
      const data = await cb.getBinary(scope, collection, key);
      const contentType = contentTypeOf(data);
      const file = binaryFileName(key, contentType);
      await writeFile(exportFile(dir, path.join('binary', file)), data);
      manifest.push(JSON.stringify({ key, scope, collection, file, bytes: data.length, contentType, sha256: createHash('sha256').update(data).digest('hex') }));
      binaryBytes += data.length;
    }
  }
  await writeFile(exportFile(dir, path.join('binary', 'manifest.jsonl')), manifest.length ? `${manifest.join('\n')}\n` : '');
  log(`  binary: ${manifest.length} non-JSON values (${(binaryBytes / 1048576).toFixed(1)} MB)`);

  const counters: Record<string, number> = {};
  for (const key of (await cb.query<string>(STATEMENTS.counters())).sort()) {
    const raw = (await cb.getCounter('_default', 'control', key)).trim();
    if (!/^\d+$/.test(raw)) throw new Error(`counter ${key} is not an unsigned integer: ${JSON.stringify(raw.slice(0, 40))}`);
    counters[key] = Number(raw);
  }
  await writeFile(exportFile(dir, 'counters.json'), `${JSON.stringify(counters, null, 2)}\n`);
  log(`  counters: ${JSON.stringify(counters)}`);
  return { expiry: expiry.length, binary: manifest.length, binaryBytes, counters };
}

/**
 * CouchbaseSource over the real SDK (couchbase 4.x). The SDK module is injectable so the tests can
 * check the wiring (bucket, RawBinaryTranscoder, query rows) against a fake; not yet run on a cluster.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function sdkSource(env: NodeJS.ProcessEnv, sdk?: any): Promise<CouchbaseSource & { close(): Promise<void> }> {
  const { couchbaseOptions } = await import('../../node-ts/src/adapters/couchbase/couchbaseStore.ts');
  const o = couchbaseOptions(env);
  const cb = sdk ?? (await import('couchbase' as string).catch(() => {
    throw new Error('the couchbase package is not installed: run `npm install` in migration-toolkit/');
  }));
  const cluster = await cb.connect(o.connStr, { username: o.username, password: o.password, ...(o.wan ? { configProfile: 'wanDevelopment' } : {}) });
  const bucket = cluster.bucket(env.CB_BUCKET ?? BUCKET);
  const raw = new cb.RawBinaryTranscoder();
  return {
    async query(statement) {
      return (await cluster.query(statement, { timeout: 600_000 })).rows;
    },
    async getBinary(scope, collection, key) {
      return Buffer.from((await bucket.scope(scope).collection(collection).get(key, { transcoder: raw })).content);
    },
    async getCounter(scope, collection, key) {
      // Counters written by binary().increment come back JSON-format on Server 8.0 (the initial
      // value is stored as a JSON string); raw-format counters (EE tools) need the raw transcoder.
      try {
        const r = await bucket.scope(scope).collection(collection).get(key);
        return String(r.content);
      } catch {
        return (await bucket.scope(scope).collection(collection).get(key, { transcoder: raw })).content.toString('utf8');
      }
    },
    close: () => cluster.close(),
  };
}
