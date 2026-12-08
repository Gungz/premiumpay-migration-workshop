import type { Market } from '../../node-ts/src/domain/markets.ts';

/*
 * Dataset profiles (plan section 9). Counts are targets: the simulation decides how many
 * invoices, payments and ledger postings each policy produces, so totals land close to,
 * not exactly on, the plan's figures. `npm run generate` prints the real counts.
 *
 * ledgerSince: postings before this date are not in the Couchbase `ledger` collection
 * (the GL module went live then; older history lives in the previous GL). Both sides of a
 * transaction share one postedAt, so every txnId in the collection still balances.
 */
export interface Profile {
  name: string;
  seed: number;
  /** Simulation "today": every timestamp is at or before asOf 12:00Z. Fixed, so output is reproducible. */
  asOf: string;
  policies: Record<Market, number>;
  historyMonths: number;
  ledgerSince: string;
  /** Payments created before this date were written by the 2022-2024 app version (v1 document shape). */
  v1Until: string;
  /** Share of policies that arrived through the 2024 CSV bulk import (string amounts, dd/MM/yyyy dates). */
  importBatchRate: number;
  cancelRate: number;
  /** Cancelled policies older than this were "archived" into _default._default by an old job. */
  archiveAfterDays: number;
  claimRate: number;
  receiptsMax: number;
  /** Size of the year-end reconciliation document (the oversized-document trap). */
  oversizeBytes: number;
  reconWeeks: number;
  outboxDays: number;
}

const BASE = {
  seed: 20261119,
  asOf: '2026-11-15',
  v1Until: '2025-01-01',
  importBatchRate: 0.05,
  cancelRate: 0.04,
  archiveAfterDays: 540,
  claimRate: 0.05,
  reconWeeks: 8,
  outboxDays: 7,
  oversizeBytes: 17 * 1024 * 1024,
};

export const PROFILES: Record<string, Profile> = {
  /** Unit tests and a 10-second local smoke run. Every trap is present. */
  tiny: { ...BASE, name: 'tiny', policies: { SG: 70, ID: 50 }, historyMonths: 40, ledgerSince: '2024-11-01', importBatchRate: 0.15, cancelRate: 0.2, claimRate: 0.2, receiptsMax: 12, oversizeBytes: 96 * 1024, reconWeeks: 2 },
  /** Lab default: Capella free tier (Option A) or the B2 EE container (Option B). */
  small: { ...BASE, name: 'small', policies: { SG: 3000, ID: 2000 }, historyMonths: 40, ledgerSince: '2025-06-01', receiptsMax: 400 },
  /** Instructor CDC / performance demo (needs a paid Capella cluster or EE with 8 GB+). */
  large: { ...BASE, name: 'large', policies: { SG: 9000, ID: 6000 }, historyMonths: 54, ledgerSince: '2024-12-01', receiptsMax: 2000 },
};

export function profileOf(name: string, overrides: Partial<Profile> = {}): Profile {
  const p = PROFILES[name];
  if (!p) throw new Error(`unknown profile ${name} (use ${Object.keys(PROFILES).join(', ')})`);
  return { ...p, ...overrides };
}

/**
 * `--as-of` for loading a real cluster. The default asOf (2026-11-15) keeps the offline tests and the
 * workshop UI reproducible, but on a live cluster its idempotency keys (24 h) and payment sessions
 * (15 min) have long expired, so load:couchbase skips them and the expiry trap disappears from
 * Labs 1 and 3. `today` is the current UTC date: the simulation ends at 12:00 UTC that day.
 */
export function resolveAsOf(v: string, now: Date = new Date()): string {
  const iso = v === 'today' ? now.toISOString().slice(0, 10) : v;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(Date.parse(`${iso}T00:00:00Z`))) throw new Error(`--as-of must be yyyy-mm-dd or "today" (got ${v})`);
  // The traps are anchored in time: the 2024-03 CSV import and the v1 payments before 2025 must fall
  // inside the replayed history (40+ months), and the year-end 2025-12-31 reconciliation run must be past.
  if (iso < '2026-01-15' || iso > '2027-06-30') throw new Error(`--as-of ${iso} is outside 2026-01-15..2027-06-30: the planted traps (2024 CSV import, v1 payments, year-end 2025 recon run) need that history`);
  return iso;
}
