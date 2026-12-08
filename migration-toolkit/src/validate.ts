import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fromLegacy } from '../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import type { EntityName } from '../../node-ts/src/adapters/entitySpecs.ts';
import { fromMongo } from '../../node-ts/src/adapters/mongodb/mongoCodec.ts';
import { COLLECTIONS, RECON_CHUNKS } from '../../node-ts/src/adapters/mongodb/mongoStore.ts';
import { type ControlTotals, compareTotals, type TotalsDiff, TotalsAccumulator } from '../../node-ts/src/domain/controlTotals.ts';
import { unbalancedTxns } from '../../node-ts/src/domain/ledger.ts';
import type { LedgerEntry } from '../../node-ts/src/domain/types.ts';
import { hash01 } from '../../data-generator/src/rng.ts';
import { createHash } from 'node:crypto';
import { loadValidators, migrationDb } from './load.ts';
import type { MongoTarget } from './target.ts';
import { type Doc, readCounters, readExpiry, readManifest, readRecords } from './source.ts';
import { dbOf, transformRecord } from './transform.ts';

/*
 * Validate (plan section 5.1, step 4). Reads the target back through the app's own codec
 * (fromMongo) and checks:
 *   counts      per target collection = what the source should have produced (minus rejects / expired)
 *   totals      financial control totals (amount per currency, status, day; flags) = control-totals.json
 *   ledger      every txnId balances in every market
 *   sample      ~1% of source documents (deterministic) field-by-field equal after both codecs
 *   files       GridFS receipts present with the exported sha256; counters equal the source
 *   rejects     migration_rejects holds exactly the documents the transform rejected
 * Query parity for the business-critical read models is covered by the contract tests
 * (npm run test:contract with DATA_BACKEND=mongodb).
 */
export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ValidationReport {
  ok: boolean;
  checks: Check[];
  totalsDiffs: TotalsDiff[];
  sampleDiffs: Array<{ key: string; field: string; source: unknown; target: unknown }>;
}

const MARKETS = ['sg', 'id'];
const ENTITIES = Object.keys(COLLECTIONS) as EntityName[];

function firstDiff(a: unknown, b: unknown, path = ''): { field: string; source: unknown; target: unknown } | null {
  if (isDeepStrictEqual(a, b)) return null;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a as Doc), ...Object.keys(b as Doc)])) {
      const d = firstDiff((a as Doc)[k], (b as Doc)[k], path ? `${path}.${k}` : k);
      if (d) return d;
    }
  }
  return { field: path || '(document)', source: a, target: b };
}

export async function validate(dir: string, target: MongoTarget, opts: { dbPrefix?: string; sampleRate?: number; now?: number } = {}): Promise<ValidationReport> {
  const prefix = opts.dbPrefix ?? 'premiumpay_';
  const rate = opts.sampleRate ?? 0.01;
  const now = opts.now ?? Date.now();
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  // 1. What the source should have produced (re-run the pure transform: no writes).
  const expectedCounts: Record<string, number> = {};
  const expectedRejects = new Set<string>();
  const samples: Array<{ key: string; entity: EntityName; db: string; coll: string; id: string; canonical: Doc }> = [];
  const validators = loadValidators();
  const expiry = await readExpiry(dir);
  for await (const r of readRecords(dir)) {
    const out = transformRecord(r, { D: target.D, dbPrefix: prefix, expiry, now, validators });
    if (out.kind === 'reject') expectedRejects.add(out.reject._id);
    if (out.kind !== 'write') continue;
    for (const w of out.writes) expectedCounts[`${w.db}.${w.collection}`] = (expectedCounts[`${w.db}.${w.collection}`] ?? 0) + 1;
    if (hash01(r.key, 'sample') < rate || out.split) {
      const w = out.writes[0];
      samples.push({ key: r.key, entity: out.entity, db: w.db, coll: w.collection, id: String(w.doc._id), canonical: fromLegacy<Doc>(out.entity, r.value) });
    }
  }

  // 2. Counts.
  const countDiffs: string[] = [];
  for (const m of MARKETS) {
    for (const c of [...Object.values(COLLECTIONS), RECON_CHUNKS, 'counters']) {
      const ns = `${dbOf(prefix, m)}.${c}`;
      const actual = await target.count(dbOf(prefix, m), c);
      const expected = c === 'counters' ? actual : expectedCounts[ns] ?? 0;
      if (actual !== expected) countDiffs.push(`${ns}: expected ${expected}, found ${actual}`);
    }
  }
  add('document counts', countDiffs.length === 0, countDiffs.length ? countDiffs.join('; ') : `${Object.values(expectedCounts).reduce((a, b) => a + b, 0)} documents in ${Object.keys(expectedCounts).length} collections`);

  // 3. Control totals + ledger balance (full scan through fromMongo).
  const acc = new TotalsAccumulator();
  const ledgerByMarket: Record<string, LedgerEntry[]> = {};
  let shapeIssues = 0;
  for (const m of MARKETS) {
    const db = dbOf(prefix, m);
    for (const e of ENTITIES) {
      for await (const raw of target.scan(db, COLLECTIONS[e])) {
        if (raw.schemaVersion !== 2 || typeof raw.legacyKey !== 'string') shapeIssues++;
        const doc = fromMongo<Doc>(e, raw);
        acc.add(e, { ...doc, market: doc.market ?? m.toUpperCase() });
        if (e === 'ledger') (ledgerByMarket[m] ??= []).push(doc as unknown as LedgerEntry);
      }
    }
  }
  const raw = JSON.parse(await readFile(path.join(dir, 'control-totals.json'), 'utf8')) as ControlTotals;
  const totalsDiffs = compareTotals(raw, acc.result());
  add('financial control totals', totalsDiffs.length === 0 && acc.unreadable.length === 0, totalsDiffs.length ? `${totalsDiffs.length} differences, first: ${totalsDiffs[0].section} ${totalsDiffs[0].key} expected ${totalsDiffs[0].expected} found ${totalsDiffs[0].actual}` : `${Object.keys(raw.sums).length} sums, ${Object.keys(raw.daily).length} daily totals, ${Object.keys(raw.flags).length} flags match`);
  const unbalanced = MARKETS.flatMap((m) => unbalancedTxns(ledgerByMarket[m] ?? []));
  const nTxn = new Set(MARKETS.flatMap((m) => (ledgerByMarket[m] ?? []).map((l) => l.txnId))).size;
  add('ledger balances per txnId', unbalanced.length === 0, unbalanced.length ? `${unbalanced.length} unbalanced, e.g. ${unbalanced.slice(0, 3).join(', ')}` : `${nTxn} transactions balance`);
  add('target shape (schemaVersion 2, legacyKey)', shapeIssues === 0, shapeIssues ? `${shapeIssues} documents without schemaVersion 2 / legacyKey` : 'all documents stamped');

  // 4. Sample field comparison.
  const sampleDiffs: ValidationReport['sampleDiffs'] = [];
  for (const s of samples) {
    const doc = await target.findById(s.db, s.coll, s.id);
    if (!doc) {
      sampleDiffs.push({ key: s.key, field: '(missing)', source: s.id, target: null });
      continue;
    }
    if (doc.resultChunks) {
      const parts: Doc[] = [];
      for await (const c of target.scan(s.db, RECON_CHUNKS)) if (c.runId === s.id) parts.push(c);
      doc.results = parts.sort((a, b) => Number(a.chunk) - Number(b.chunk)).flatMap((c) => c.results as unknown[]);
      delete doc.resultChunks;
    }
    const back = fromMongo<Doc>(s.entity, doc);
    delete back._rev;
    const d = firstDiff(s.canonical, back);
    if (d) sampleDiffs.push({ key: s.key, ...d });
  }
  add(`sample comparison (${(rate * 100).toFixed(0)}% + split documents)`, sampleDiffs.length === 0, sampleDiffs.length ? `${sampleDiffs.length} of ${samples.length} differ, first ${sampleDiffs[0].key} field ${sampleDiffs[0].field}` : `${samples.length} documents identical`);

  // 5. Binary values and counters.
  const manifest = await readManifest(dir);
  const files = new Map<string, string>();
  for (const m of MARKETS) for await (const f of target.files(dbOf(prefix, m), 'receipts')) files.set(String(f.metadata.legacyKey), createHash('sha256').update(f.data).digest('hex'));
  const badFiles = manifest.filter((b) => files.get(b.key) !== b.sha256);
  add('GridFS receipts (sha256)', badFiles.length === 0 && files.size === manifest.length, badFiles.length ? `${badFiles.length} missing or different, e.g. ${badFiles[0].key}` : `${manifest.length} files match`);
  const counters = await readCounters(dir);
  const badCounters: string[] = [];
  for (const [k, v] of Object.entries(counters)) {
    const name = k.replace(/^counter::/, '');
    const doc = await target.findById(dbOf(prefix, /::(SG|ID)$/.exec(name)?.[1] ?? 'SG'), 'counters', name);
    if (Number(doc?.seq) !== v) badCounters.push(`${name}: ${doc?.seq} != ${v}`);
  }
  add('counters', badCounters.length === 0, badCounters.length ? badCounters.join('; ') : `${Object.keys(counters).length} counters match`);

  // 6. Rejects are recorded, and only those.
  const recorded = new Set<string>();
  for await (const r of target.scan(migrationDb(prefix), 'migration_rejects')) recorded.add(String(r._id));
  const missing = [...expectedRejects].filter((k) => !recorded.has(k));
  add('migration_rejects', missing.length === 0, missing.length ? `${missing.length} rejected documents not recorded` : `${recorded.size} rejects recorded (${expectedRejects.size} expected from transform${recorded.size > expectedRejects.size ? ', rest are write errors' : ''})`);

  return { ok: checks.every((c) => c.ok), checks, totalsDiffs, sampleDiffs };
}

export function validationMarkdown(rep: ValidationReport): string {
  const L = ['# Migration validation', '', `Result: **${rep.ok ? 'PASS' : 'FAIL'}**`, '', '| Check | Result | Detail |', '|---|---|---|'];
  for (const c of rep.checks) L.push(`| ${c.name} | ${c.ok ? 'pass' : '**FAIL**'} | ${c.detail.replace(/\|/g, '\\|')} |`);
  if (rep.totalsDiffs.length) {
    L.push('', '## Control total differences', '', '| Section | Key | Expected | Found |', '|---|---|---:|---:|');
    for (const d of rep.totalsDiffs.slice(0, 50)) L.push(`| ${d.section} | ${d.key} | ${d.expected ?? '-'} | ${d.actual ?? '-'} |`);
  }
  if (rep.sampleDiffs.length) {
    L.push('', '## Sample differences', '', '| Source key | Field | Source | Target |', '|---|---|---|---|');
    for (const d of rep.sampleDiffs.slice(0, 50)) L.push(`| ${d.key} | ${d.field} | ${JSON.stringify(d.source)?.slice(0, 60)} | ${JSON.stringify(d.target)?.slice(0, 60)} |`);
  }
  return `${L.join('\n')}\n`;
}
