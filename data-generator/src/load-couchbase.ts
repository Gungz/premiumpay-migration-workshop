import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/*
 * npm run load:couchbase -- --profile small   (CB_CONNSTR / CB_USERNAME / CB_PASSWORD from infra/env)
 * Writes the generated legacy dataset into the premiumpay bucket with the Couchbase Node SDK:
 *   JSON docs via upsert (keeping their expiry), receipts with RawBinaryTranscoder, counters via
 *   binary().increment. Run `npm run setup` in node-ts/ first (bucket, scopes, collections, indexes).
 * Safe to re-run (upserts). Not verified against a live cluster in this repo's CI.
 */
export interface KvTarget {
  upsert(scope: string, collection: string, key: string, value: unknown, opts: { expiry?: number; binary?: boolean }): Promise<void>;
  counter(scope: string, collection: string, key: string, value: number): Promise<void>;
}

export async function loadExport(dir: string, kv: KvTarget, opts: { concurrency?: number; now?: number; log?: (s: string) => void } = {}): Promise<{ json: number; binary: number; counters: number; skippedExpired: number }> {
  const conc = opts.concurrency ?? 64;
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const expiry = new Map<string, number>();
  const expLines = createInterface({ input: createReadStream(path.join(dir, 'export', 'expiry.jsonl')) });
  for await (const l of expLines) if (l.trim()) {
    const e = JSON.parse(l);
    expiry.set(`${e.scope}.${e.collection}|${e.id}`, e.expiration);
  }
  let json = 0;
  let skippedExpired = 0;
  let inflight: Promise<void>[] = [];
  const flush = async () => {
    await Promise.all(inflight);
    inflight = [];
  };
  const rl = createInterface({ input: createReadStream(path.join(dir, 'export', 'premiumpay.jsonl')), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const { _cbkey, _scope, _collection, ...value } = JSON.parse(line);
    const exp = expiry.get(`${_scope}.${_collection}|${_cbkey}`);
    if (exp !== undefined && exp <= now) {
      skippedExpired++; // already expired: Couchbase would reject or purge it
      continue;
    }
    // Couchbase expiry: absolute epoch seconds is accepted for values > 30 days; the SDK takes a duration in seconds.
    inflight.push(kv.upsert(_scope, _collection, _cbkey, value, exp ? { expiry: exp - now } : {}));
    json++;
    if (inflight.length >= conc) await flush();
    if (json % 50_000 === 0) opts.log?.(`  ${json} documents`);
  }
  await flush();
  let binary = 0;
  const manifest = (await readFile(path.join(dir, 'export', 'binary', 'manifest.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (const m of manifest) {
    inflight.push(kv.upsert(m.scope, m.collection, m.key, await readFile(path.join(dir, 'export', 'binary', m.file)), { binary: true }));
    binary++;
    if (inflight.length >= conc) await flush();
  }
  await flush();
  const counters = JSON.parse(await readFile(path.join(dir, 'export', 'counters.json'), 'utf8')) as Record<string, number>;
  for (const [k, v] of Object.entries(counters)) await kv.counter('_default', 'control', k, v);
  return { json, binary, counters: Object.keys(counters).length, skippedExpired };
}

/** KvTarget over the real SDK (couchbase 4.x). */
export async function sdkTarget(env: NodeJS.ProcessEnv = process.env): Promise<KvTarget & { close(): Promise<void> }> {
  const { couchbaseOptions } = await import('../../node-ts/src/adapters/couchbase/couchbaseStore.ts');
  const o = couchbaseOptions(env);
  const cb = await import('couchbase' as string).catch(() => {
    throw new Error('the couchbase package is not installed: run `npm install` in data-generator/');
  });
  const cluster = await cb.connect(o.connStr, { username: o.username, password: o.password, ...(o.wan ? { configProfile: 'wanDevelopment' } : {}) });
  const bucket = cluster.bucket(env.CB_BUCKET ?? 'premiumpay');
  const raw = new cb.RawBinaryTranscoder();
  const coll = (s: string, c: string) => bucket.scope(s).collection(c);
  return {
    async upsert(s, c, key, value, opts) {
      await coll(s, c).upsert(key, value, { ...(opts.expiry ? { expiry: opts.expiry } : {}), ...(opts.binary ? { transcoder: raw } : {}) });
    },
    async counter(s, c, key, value) {
      // Set the counter to an exact value: remove, then increment with initial = value.
      await coll(s, c).remove(key).catch(() => undefined);
      await coll(s, c).binary().increment(key, 1, { initial: value });
    },
    close: () => cluster.close(),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--profile');
  const j = args.indexOf('--out');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.join(path.resolve(j >= 0 ? args[j + 1] : path.join(here, '..', 'out')), i >= 0 ? args[i + 1] : 'small');
  const kv = await sdkTarget();
  try {
    const t = Date.now();
    const res = await loadExport(dir, kv, { log: console.log });
    console.log(`loaded ${res.json} JSON documents, ${res.binary} binary receipts, ${res.counters} counters (${res.skippedExpired} already-expired skipped) in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  } finally {
    await kv.close();
  }
}
