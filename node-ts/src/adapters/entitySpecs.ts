import { currencyOf, type Market } from '../domain/markets.ts';

/*
 * Field-type map of every persisted entity. Both document codecs (Couchbase legacy and
 * MongoDB target) and the migration transformer are driven by this one table, so a
 * field added to the domain is converted the same way everywhere.
 *   money -> decimal string in the API / Decimal128 in MongoDB / JSON number (legacy)
 *   date  -> 'yyyy-mm-dd' in the API / BSON Date at 00:00Z in MongoDB
 *   ts    -> ISO date-time in the API / BSON Date in MongoDB
 */
export interface FieldSpec {
  money?: string[];
  date?: string[];
  ts?: string[];
  nested?: Record<string, FieldSpec>; // object or array of objects
}

export type EntityName = 'policy' | 'invoice' | 'payment' | 'claim' | 'customer' | 'ledger' | 'recon' | 'outbox' | 'idempotency' | 'session';

export const SPECS: Record<EntityName, FieldSpec & { idField: string }> = {
  policy: {
    idField: 'policyNo',
    money: ['annualPremium', 'outstanding', 'credit'],
    date: ['effectiveDate', 'paidToDate'],
    ts: ['createdAt', 'lapsedAt', 'reinstatedAt', 'cancelledAt'],
    nested: {
      recentPayments: { money: ['amount'], ts: ['at'] },
      cancellation: { money: ['refundAmount'], date: ['cancelDate'] },
      collections: { ts: ['lastFailureAt'] },
    },
  },
  invoice: { idField: 'invoiceId', money: ['amount', 'paid', 'outstanding'], date: ['dueDate', 'graceEndsAt', 'coverageFrom', 'coverageTo'] },
  payment: {
    idField: 'paymentId',
    money: ['amount', 'credit'],
    ts: ['createdAt', 'settledAt', 'failedAt'],
    nested: { allocations: { money: ['amount'], date: ['coverageTo'] } },
  },
  claim: {
    idField: 'claimId',
    money: ['claimedAmount', 'approvedAmount'],
    date: ['incidentDate'],
    ts: ['submittedAt', 'approvedAt'],
    nested: { payouts: { money: ['amount'], ts: ['initiatedAt', 'settledAt', 'failedAt'] } },
  },
  customer: { idField: 'customerId', date: ['dob'], ts: ['createdAt', 'lastPaymentAt'] },
  ledger: { idField: 'entryId', money: ['amount'], ts: ['postedAt'] },
  recon: { idField: 'runId', date: ['statementDate'], ts: ['createdAt'] },
  outbox: { idField: 'eventId', ts: ['createdAt', 'publishedAt'] },
  idempotency: { idField: 'key', ts: ['createdAt'] },
  session: { idField: 'sessionId', ts: ['createdAt'] },
};

export interface Converters {
  money(v: unknown, currency: string, field: string): unknown;
  date(v: unknown, field: string): unknown;
  ts(v: unknown, field: string): unknown;
}

/** Applies converters to every typed field (null/undefined are preserved as-is). */
export function convert(doc: Record<string, unknown>, spec: FieldSpec, currency: string, c: Converters, path = ''): Record<string, unknown> {
  const out: Record<string, unknown> = { ...doc };
  for (const f of spec.money ?? []) if (out[f] !== undefined && out[f] !== null) out[f] = c.money(out[f], currency, path + f);
  for (const f of spec.date ?? []) if (out[f] !== undefined && out[f] !== null) out[f] = c.date(out[f], path + f);
  for (const f of spec.ts ?? []) if (out[f] !== undefined && out[f] !== null) out[f] = c.ts(out[f], path + f);
  for (const [f, sub] of Object.entries(spec.nested ?? {})) {
    const v = out[f];
    if (Array.isArray(v)) out[f] = v.map((x) => (x && typeof x === 'object' ? convert(x as Record<string, unknown>, sub, currency, c, `${path}${f}.`) : x));
    else if (v && typeof v === 'object') out[f] = convert(v as Record<string, unknown>, sub, currency, c, `${path}${f}.`);
  }
  return out;
}

export function currencyFor(doc: Record<string, unknown>): string {
  if (typeof doc.currency === 'string') return doc.currency;
  const m = (doc.market ?? String(doc[Object.keys(doc).find((k) => /Id$|No$/.test(k)) ?? ''] ?? '').slice(0, 2)) as Market;
  return currencyOf(m);
}
