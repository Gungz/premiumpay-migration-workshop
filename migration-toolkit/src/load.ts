import { readFileSync } from 'node:fs';
import { atlasPlan } from '../../node-ts/tools/lib/atlasPlan.ts';
import { REPO } from '../../node-ts/tools/lib/env.ts';
import { COLLECTIONS, RECON_CHUNKS } from '../../node-ts/src/adapters/mongodb/mongoStore.ts';
import type { MongoTarget } from './target.ts';
import { type Doc, readBinary, readCounters, readExpiry, readManifest, readRecords } from './source.ts';
import { dbOf, type Reject, type RejectReason, transformRecord, type Write } from './transform.ts';

/*
 * Load (plan section 5.1, step 3):
 *   before: collections + $jsonSchema validators, unique and TTL indexes (they must hold during the load)
 *   load:   stream -> transform -> unordered bulkWrite batches per namespace (replace + upsert by _id,
 *           so a re-run converges instead of duplicating)
 *   binary: GridFS bucket `receipts`; counters: `counters` collection
 *   after:  secondary indexes (faster bulk load; Atlas Search indexes stay with npm run setup:atlas)
 *   audit:  migration_rejects + migration_runs in <prefix>migration
 */
export interface LoadOptions {
  dbPrefix?: string;
  batchSize?: number;
  now?: number;
  /** Drop the target databases first (lab re-runs). */
  fresh?: boolean;
  /**
   * Cutover after CDC (Lab 6): copy only what the Kafka pipeline cannot carry (binary receipts
   * into GridFS, counters). JSON documents, indexes and rejects are left alone.
   */
  binaryOnly?: boolean;
  log?: (s: string) => void;
}

export interface LoadReport {
  runId: string;
  source: string;
  startedAt: string;
  finishedAt: string;
  read: number;
  written: Record<string, number>;
  rejected: Record<RejectReason | string, number>;
  skipped: Record<string, number>;
  split: Record<string, number>;
  files: number;
  counters: number;
  indexes: { before: number; after: number };
}

export const migrationDb = (prefix: string) => `${prefix}migration`;
const readJson = (rel: string) => JSON.parse(readFileSync(`${REPO}${rel}`, 'utf8'));

export function loadValidators(): Record<string, unknown> {
  return Object.fromEntries(['payments', 'ledger_entries', 'invoices'].map((c) => [c, readJson(`atlas-assets/validators/${c}.json`)]));
}

export async function load(dir: string, target: MongoTarget, opts: LoadOptions = {}): Promise<LoadReport> {
  const prefix = opts.dbPrefix ?? 'premiumpay_';
  const batchSize = opts.batchSize ?? 1000;
  const now = opts.now ?? Date.now();
  const log = opts.log ?? (() => undefined);
  const startedAt = new Date().toISOString();
  const runId = `run-${startedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}`;
  const validators = loadValidators();
  const plan = atlasPlan(readJson, prefix);
  const mdb = migrationDb(prefix);

  if (opts.binaryOnly) {
    const report: LoadReport = { runId, source: dir, startedAt, finishedAt: '', read: 0, written: {}, rejected: {}, skipped: {}, split: {}, files: 0, counters: 0, indexes: { before: 0, after: 0 } };
    await copyBinaryAndCounters(dir, target, prefix, report, []);
    report.finishedAt = new Date().toISOString();
    await target.bulkReplace(mdb, 'migration_runs', [{ _id: runId, mode: 'binary-only', ...report }]);
    return report;
  }
  if (opts.fresh) for (const db of [dbOf(prefix, 'sg'), dbOf(prefix, 'id'), mdb]) await target.dropDatabase(db);
  let before = 0;
  let after = 0;
  for (const op of plan) {
    if (op.kind === 'collection') await target.ensureCollection(op.db, op.collection, op.validator);
    else if (op.kind === 'index' && (op.options.unique || op.options.expireAfterSeconds !== undefined)) {
      await target.createIndex(op.db, op.collection, op.key, op.options);
      before++;
    }
  }
  for (const m of ['sg', 'id']) await target.ensureCollection(dbOf(prefix, m), RECON_CHUNKS);

  const report: LoadReport = { runId, source: dir, startedAt, finishedAt: '', read: 0, written: {}, rejected: {}, skipped: {}, split: {}, files: 0, counters: 0, indexes: { before, after: 0 } };
  const rejects: Reject[] = [];
  const batches = new Map<string, Array<{ w: Write; key: string; scope: string; collection: string; raw: Doc }>>();
  const flush = async (ns: string) => {
    const b = batches.get(ns);
    if (!b?.length) return;
    batches.set(ns, []);
    const { db, collection } = b[0].w;
    const errors = await target.bulkReplace(db, collection, b.map((x) => x.w.doc));
    const failed = new Set(errors.map((e) => e.index));
    for (const e of errors) {
      const x = b[e.index];
      rejects.push({ _id: `${x.scope}.${x.collection}|${x.key}`, key: x.key, scope: x.scope, collection: x.collection, reason: 'WRITE_ERROR', detail: `${e.code}: ${e.message}`, raw: JSON.stringify(x.raw).slice(0, 65536) });
    }
    report.written[`${db}.${collection}`] = (report.written[`${db}.${collection}`] ?? 0) + b.length - failed.size;
  };

  const expiry = await readExpiry(dir);
  for await (const r of readRecords(dir)) {
    report.read++;
    const out = transformRecord(r, { D: target.D, dbPrefix: prefix, expiry, now, validators });
    if (out.kind === 'reject') {
      rejects.push(out.reject);
      continue;
    }
    if (out.kind === 'skip') {
      report.skipped[out.reason] = (report.skipped[out.reason] ?? 0) + 1;
      continue;
    }
    if (out.split) report.split[r.key] = out.split;
    for (const w of out.writes) {
      const ns = `${w.db}.${w.collection}`;
      const list = batches.get(ns) ?? [];
      list.push({ w, key: r.key, scope: r.scope, collection: r.collection, raw: r.value });
      batches.set(ns, list);
      // Large documents go alone, so one oversized batch cannot exceed the 48 MB message limit.
      if (list.length >= batchSize || out.split) await flush(ns);
    }
    if (report.read % 50_000 === 0) log(`  read ${report.read}`);
  }
  for (const ns of [...batches.keys()]) await flush(ns);

  await copyBinaryAndCounters(dir, target, prefix, report, rejects);

  for (const op of plan) {
    if (op.kind === 'index' && !op.options.unique && op.options.expireAfterSeconds === undefined) {
      await target.createIndex(op.db, op.collection, op.key, op.options);
      after++;
    }
  }
  report.indexes.after = after;
  for (const r of rejects) report.rejected[r.reason] = (report.rejected[r.reason] ?? 0) + 1;
  await target.ensureCollection(mdb, 'migration_rejects');
  for (let i = 0; i < rejects.length; i += batchSize) await target.bulkReplace(mdb, 'migration_rejects', rejects.slice(i, i + batchSize).map((r) => ({ ...r, runId })));
  report.finishedAt = new Date().toISOString();
  await target.bulkReplace(mdb, 'migration_runs', [{ _id: runId, ...report }]);
  return report;
}

/** Receipts -> GridFS bucket `receipts`, counters -> `counters` (both idempotent). */
async function copyBinaryAndCounters(dir: string, target: MongoTarget, prefix: string, report: LoadReport, rejects: Reject[]) {
  for (const b of await readManifest(dir)) {
    const id = b.key.replace(/^[a-z]+::/, '');
    const market = /^(SG|ID)-/.exec(id)?.[1];
    if (!market) {
      rejects.push({ _id: `${b.scope}.${b.collection}|${b.key}`, key: b.key, scope: b.scope, collection: b.collection, reason: 'UNKNOWN_MARKET', detail: 'binary value without a market-prefixed id', raw: '' });
      continue;
    }
    await target.putFile(dbOf(prefix, market), 'receipts', `${id}.pdf`, await readBinary(dir, b), { legacyKey: b.key, paymentId: id, contentType: b.contentType, sha256: b.sha256, schemaVersion: 2 });
    report.files++;
  }
  for (const [k, v] of Object.entries(await readCounters(dir))) {
    const name = k.replace(/^counter::/, '');
    const market = /::(SG|ID)$/.exec(name)?.[1] ?? 'SG';
    await target.bulkReplace(dbOf(prefix, market), 'counters', [{ _id: name, seq: v, legacyKey: k }]);
    report.counters++;
  }
}

export { COLLECTIONS };
