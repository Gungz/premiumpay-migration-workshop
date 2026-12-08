import { fromLegacy } from '../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import { type ControlTotals, TotalsAccumulator } from '../../node-ts/src/domain/controlTotals.ts';
import { loadValidators } from './load.ts';
import { readExpiry, readRecords } from './source.ts';
import { MemDecimal } from './target.ts';
import { transformRecord } from './transform.ts';

/*
 * Source control totals (plan section 5.1, step 4) computed from an export directory.
 * The data generator writes control-totals.json as finance ground truth; a real cbexport of the
 * lab cluster has none, because the app has been running since the dataset was loaded. Then the
 * source of truth is the export itself, read the way the legacy app reads it (fromLegacy), so
 * `validate` compares Atlas against what Couchbase held at export time.
 *   - only documents the transformer writes are counted (rejected ones are reported in meta.rejected
 *     and reconciled through migration_rejects; expired TTL documents are skipped on both sides)
 *   - market = the target database's market, the same rule validate uses on the Atlas side
 * Lab 6 uses this after the write freeze: final export -> totals -> validate the CDC-synced target.
 */
export interface SourceTotals extends ControlTotals {
  meta: { source: 'export'; dir: string; computedAt: string; documents: number; rejected: Record<string, number>; skipped: Record<string, number>; unreadable: number };
}

export async function sourceTotals(dir: string, opts: { dbPrefix?: string; now?: number } = {}): Promise<SourceTotals> {
  const prefix = opts.dbPrefix ?? 'premiumpay_';
  const now = opts.now ?? Date.now();
  const validators = loadValidators();
  const expiry = await readExpiry(dir);
  const acc = new TotalsAccumulator();
  const rejected: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  let documents = 0;
  for await (const r of readRecords(dir)) {
    documents++;
    const out = transformRecord(r, { D: MemDecimal, dbPrefix: prefix, expiry, now, validators });
    if (out.kind === 'reject') rejected[out.reject.reason] = (rejected[out.reject.reason] ?? 0) + 1;
    if (out.kind === 'skip') skipped[out.reason] = (skipped[out.reason] ?? 0) + 1;
    if (out.kind !== 'write') continue;
    const market = out.writes[0].db.slice(prefix.length).toUpperCase();
    const doc = fromLegacy<Record<string, unknown>>(out.entity, r.value);
    acc.add(out.entity, { ...doc, market: doc.market ?? market });
  }
  return { ...acc.result(), meta: { source: 'export', dir, computedAt: new Date(now).toISOString(), documents, rejected, skipped, unreadable: acc.unreadable.length } };
}
