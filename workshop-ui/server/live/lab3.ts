import { readExpiry, readManifest, type SourceRecord } from '../../../migration-toolkit/src/source.ts';
import { loadValidators, load } from '../../../migration-toolkit/src/load.ts';
import { MemDecimal, memoryTarget, type StoredFile } from '../../../migration-toolkit/src/target.ts';
import { transformRecord } from '../../../migration-toolkit/src/transform.ts';
import { validate } from '../../../migration-toolkit/src/validate.ts';
import { json, shell } from '../format.ts';
import { dataset, NOW, records, traps } from './dataset.ts';

/*
 * Lab 3 panels.
 *   traps      the planted data-quality traps, each with a real source document and what the
 *              toolkit's transformRecord makes of it (the same function the bulk load and Lab 6 CDC use)
 *   transform  edit a legacy document and see the outcome: write (target document), reject, or skip
 *   rehearse   load + validate in memory, optionally with a classic transformer bug planted, to show
 *              which validation check catches which mistake
 */
interface Trap {
  id: string;
  title: string;
  lesson: string;
  key?: string;
  count: string;
  note?: string;
}

async function trapList(): Promise<Trap[]> {
  const t = await traps();
  const recs = await records();
  const exp = await readExpiry(await dataset());
  const firstKey = (pred: (r: SourceRecord) => boolean) => [...recs.values()].find(pred)?.key;
  const importBatch = (t.importBatch as string[]).find((k) => recs.get(k)?.collection === 'policies');
  const expiring = [...exp.keys()].map((k) => k.split('|')[1]).find((k) => recs.has(k));
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  return [
    { id: 'float', title: 'Float noise in money', count: `${t.floatNoise.count} payments`, key: t.floatNoise.sample[0], lesson: 'The 2025 app summed allocations with JavaScript numbers. `normalizeAmount` rounds to the currency scale and stores Decimal128; never `parseFloat`.' },
    { id: 'string', title: 'Money and dates as strings (2024 CSV import)', count: `${t.stringAmounts} documents`, key: importBatch, lesson: 'The importer kept CSV text: `"1840.50"`, and invoice dates as dd/MM/yyyy. Same field, several types: the assess report shows it as field-type drift.' },
    { id: 'v1', title: 'Old payment shape (v1): minor units + epoch millis', count: `${t.v1Payments} payments`, key: t.v1Sample[0], lesson: '`amountMinor: 15338` means 153.38. Apply the app\'s own read shim (`upgradeLegacy`) in the transformer instead of inventing a second interpretation.' },
    { id: 'dates', title: 'dd/MM/yyyy and epoch dates in one document', count: 'every policy', key: firstKey((r) => r.collection === 'policies' && !(t.importBatch as string[]).includes(r.key)), lesson: '`effectiveDate: "05/01/2026"` is 5 January, not 1 May. `paidToDate` is epoch millis. Both become BSON Date at 00:00Z.' },
    { id: 'email-missing', title: 'Missing field', count: `${t.emailMissing} customers`, key: t.emailMissingSample[0], lesson: 'No `email` field at all: never captured. Keep it missing.' },
    { id: 'email-null', title: 'Explicit null', count: `${t.emailNull} customers`, key: t.emailNullSample[0], lesson: '`email: null`: the customer withdrew it. A different business state from "missing"; control totals count both.' },
    { id: 'default', title: 'Data in _default._default with a type field', count: `${sum(t.defaultCollection)} documents`, key: t.archivedToDefault[0], lesson: 'Archived policies and their invoices never moved out of the default collection. Route by `type` into the entity collection and market database.' },
    { id: 'expiry', title: 'Expiry lives in metadata', count: `${sum(t.expiring)} documents`, key: expiring, lesson: 'The JSON has no expiry; `export-extras` reads `META().expiration`. The transformer writes `expiresAt` for the TTL index and skips documents that already expired.' },
    { id: 'junk', title: 'Not application data', count: `${t.junk.length} documents`, key: t.junk[0].key, lesson: 'No `type`, unknown key prefix. Rejected with a reason into `migration_rejects`, never guessed.' },
    { id: 'junk2', title: 'A production smoke test', count: '1 document', key: t.junk[1].key, lesson: '`amount: "N/A"`. Rejected as INVALID_AMOUNT; the data owner decides.' },
    { id: 'oversized', title: 'Year-end reconciliation run (the oversized document)', count: `${t.oversized.length} document`, key: t.oversized[0]?.key, note: 'In the lab profiles this run is 17 MB: over the 16 MB BSON limit, so the transformer splits `results` into `recon_run_results` chunks (bucket pattern). The offline tiny dataset keeps it small (~96 KB) so it loads as one document.', lesson: 'Couchbase allows 20 MB values; MongoDB documents are limited to 16 MB of BSON. Lab 1 flags it; Lab 3 splits it.' },
    { id: 'binary', title: 'Binary (non-JSON) receipts', count: `${t.receipts.count} values`, lesson: 'PDF receipts stored as raw KV values. Not exported by cbexport; `export-extras` reads them with RawBinaryTranscoder and the loader puts them in GridFS bucket `receipts`.' },
  ];
}

function outcomeOf(r: SourceRecord, expiry: Map<string, number>) {
  const out = transformRecord(r, { D: MemDecimal, dbPrefix: 'premiumpay_', expiry, now: NOW, validators: loadValidators() });
  if (out.kind === 'reject') return { kind: 'reject', reason: out.reject.reason, detail: out.reject.detail };
  if (out.kind === 'skip') return { kind: 'skip', reason: out.reason };
  return { kind: 'write', entity: out.entity, split: out.split ?? 0, writes: out.writes.map((w) => ({ ns: `${w.db}.${w.collection}`, text: shell(w.doc, 0, { maxArray: 4 }) })) };
}

const sourceText = (r: SourceRecord) => {
  const v = r.bytes > 20_000 ? Object.fromEntries(Object.entries(r.value).map(([k, x]) => [k, Array.isArray(x) && x.length > 3 ? [...x.slice(0, 2), `… ${x.length - 2} more`] : x])) : r.value;
  return json(v);
};

export async function lab3Traps() {
  const recs = await records();
  const expiry = await readExpiry(await dataset());
  const manifest = await readManifest(await dataset());
  const list = await trapList();
  return {
    traps: list.map((t) => {
      if (t.id === 'binary') {
        const b = manifest[0];
        return { ...t, source: { key: b.key, keyspace: '_default._default', meta: `non-JSON value · ${b.bytes} bytes · ${b.contentType}`, text: `%PDF-1.4 … (${b.bytes} bytes)\nsha256 ${b.sha256}` }, outcome: { kind: 'write', writes: [{ ns: `premiumpay_${b.key.includes('::ID-') ? 'id' : 'sg'}.receipts (GridFS)`, text: shell({ filename: `${b.key.replace(/^[a-z]+::/, '')}.pdf`, metadata: { legacyKey: b.key, contentType: b.contentType, sha256: b.sha256, schemaVersion: 2 } }) }] } };
      }
      const r = t.key ? recs.get(t.key) : undefined;
      if (!r) return { ...t, missing: true };
      const exp = expiry.get(`${r.scope}.${r.collection}|${r.key}`);
      return {
        ...t,
        source: { key: r.key, keyspace: `${r.scope}.${r.collection}`, meta: `${r.bytes} bytes${exp ? ` · META().expiration ${exp} (${new Date(exp * 1000).toISOString()})` : ''}`, text: sourceText(r), editable: r.bytes < 20_000 ? JSON.stringify(r.value, null, 2) : null, expiry: exp ?? 0 },
        outcome: outcomeOf(r, expiry),
      };
    }),
  };
}

export async function lab3Transform(body: { key: string; scope: string; collection: string; value: string; expiry?: number }) {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(body.value);
  } catch (e) {
    return { kind: 'error', detail: `not JSON: ${(e as Error).message}` };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'error', detail: 'a Couchbase JSON document is an object' };
  const r: SourceRecord = { key: body.key, scope: body.scope, collection: body.collection, value, bytes: Buffer.byteLength(body.value) };
  const expiry = new Map<string, number>(body.expiry ? [[`${r.scope}.${r.collection}|${r.key}`, Number(body.expiry)]] : []);
  return outcomeOf(r, expiry);
}

export const SABOTAGE: Record<string, { title: string; bug: string; caughtBy: string }> = {
  floor: { title: 'Minor units with Math.floor(amount * 100)', bug: '153.38 * 100 = 15337.999999999998 in IEEE doubles; floor() loses a cent on many SGD amounts.', caughtBy: 'financial control totals' },
  batch: { title: 'Ignored bulkWrite errors', bug: 'An unordered batch failed part-way and the loader did not check writeErrors: ten invoices never arrived.', caughtBy: 'document counts' },
  ledger: { title: 'Lost one ledger line', bug: 'One entry of a double-entry pair did not make it.', caughtBy: 'ledger balances per txnId' },
  email: { title: '$set email: null where the field was missing', bug: 'A "normalise optional fields" step turned missing into null: the control-total flags count missing and null separately.', caughtBy: 'financial control totals' },
  receipt: { title: 'One receipt not copied to GridFS', bug: 'The binary step was skipped for one value.', caughtBy: 'GridFS receipts (sha256)' },
};

export async function lab3Rehearse(body: { sabotage?: string[] }) {
  const dir = await dataset();
  const t = memoryTarget();
  const t0 = performance.now();
  const rep = await load(dir, t, { now: NOW });
  const loadMs = Math.round(performance.now() - t0);
  const on = new Set(body?.sabotage ?? []);
  const sg = t.dbs.get('premiumpay_sg')!;
  if (on.has('floor')) {
    for (const d of sg.get('payments')!.docs.values()) d.amount = MemDecimal.fromString((Math.floor(Number(String(d.amount)) * 100) / 100).toFixed(2));
  }
  if (on.has('batch')) {
    const inv = sg.get('invoices')!.docs;
    for (const id of [...inv.keys()].slice(0, 10)) inv.delete(id);
  }
  if (on.has('ledger')) {
    const l = sg.get('ledger_entries')!.docs;
    l.delete([...l.keys()][0]);
  }
  if (on.has('email')) {
    for (const db of ['premiumpay_sg', 'premiumpay_id']) for (const d of t.dbs.get(db)!.get('customers')!.docs.values()) if (!('email' in d)) d.email = null;
  }
  if (on.has('receipt')) {
    const files = t.files.bind(t);
    let skipped = false;
    t.files = async function* (db: string, bucket: string): AsyncIterable<StoredFile> {
      for await (const f of files(db, bucket)) {
        if (!skipped) {
          skipped = true;
          continue;
        }
        yield f;
      }
    };
  }
  const t1 = performance.now();
  const v = await validate(dir, t, { now: NOW, sampleRate: 0.05 });
  const written = Object.values(rep.written).reduce((a, b) => a + b, 0);
  return {
    load: { read: rep.read, written, files: rep.files, counters: rep.counters, rejected: rep.rejected, skipped: rep.skipped, indexes: rep.indexes, ms: loadMs },
    validate: { ok: v.ok, checks: v.checks, totalsDiffs: v.totalsDiffs.slice(0, 8), sampleDiffs: v.sampleDiffs.slice(0, 5).map((d) => ({ ...d, source: JSON.stringify(d.source)?.slice(0, 80), target: JSON.stringify(d.target)?.slice(0, 80) })), ms: Math.round(performance.now() - t1) },
    sabotage: [...on],
  };
}
