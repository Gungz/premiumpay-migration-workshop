import { createHash, randomUUID } from 'node:crypto';
import type { Market } from './markets.ts';

/*
 * Identifier conventions. Every business id starts with its market code so that
 * any backend can route it (Couchbase scope `sg`/`id`, MongoDB `market` field).
 *   customer  SG-000981            Couchbase key cust::SG-000981
 *   policy    SG-POL-000123        policy::SG-POL-000123
 *   invoice   SG-POL-000123::2026-11  inv::SG-POL-000123::2026-11
 *   payment   SG-PAY-<uuid>        pay::SG-PAY-<uuid>
 *   claim     SG-CLM-000045        claim::SG-CLM-000045
 *   payout    SG-CLM-000045-P1     (embedded in the claim)
 */
let uuid: () => string = randomUUID;
/**
 * Replaces the UUID source (null restores crypto.randomUUID). Only the data generator uses it,
 * so the same seed produces byte-identical payment ids; the services never call it.
 */
export function setUuidSource(fn: (() => string) | null): void {
  uuid = fn ?? randomUUID;
}

export const newPaymentId = (m: Market): string => `${m}-PAY-${uuid()}`;
export const newTxnId = (m: Market): string => `${m}-TXN-${uuid()}`;
export const newSessionId = (m: Market): string => `${m}-SES-${uuid()}`;
export const newEventId = (): string => uuid();
export const newReconRunId = (m: Market, statementDate: string): string =>
  `${m}-RECON-${statementDate}-${uuid().slice(0, 8)}`;

export const invoiceIdOf = (policyNo: string, period: string): string => `${policyNo}::${period}`;
export const invoiceNumberOf = (m: Market, n: number): string => `${m}-INV-${String(n).padStart(8, '0')}`;
export const payoutIdOf = (claimId: string, n: number): string => `${claimId}-P${n}`;
export const claimIdOfPayout = (payoutId: string): string => payoutId.replace(/-P\d+$/, '');

/** Deterministic JSON (sorted keys) so equal requests hash equally. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}

export function requestHash(v: unknown): string {
  return createHash('sha256').update(stableStringify(v)).digest('hex');
}
