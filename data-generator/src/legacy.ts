import { COLLECTION } from '../../node-ts/src/adapters/couchbase/couchbaseStore.ts';
import { keyOf, toLegacy } from '../../node-ts/src/adapters/couchbase/legacyCodec.ts';
import type { EntityName } from '../../node-ts/src/adapters/entitySpecs.ts';
import { SPECS } from '../../node-ts/src/adapters/entitySpecs.ts';
import { type ControlTotals, TotalsAccumulator } from '../../node-ts/src/domain/controlTotals.ts';
import { toMinor } from '../../node-ts/src/domain/money.ts';
import type { Doc, World } from './simulate.ts';


/*
 * Turns canonical entities into the documents the legacy Couchbase app actually holds,
 * and plants the Lab 3 data-quality traps (plan section 2.2). Every trap is a real legacy
 * pattern, and each one is still readable by fromLegacy() / upgradeLegacy(), so the
 * values are recoverable: a transformer that loses or changes one fails validation.
 *
 *   trap              where                                                  why it exists
 *   float amounts     all money fields (JSON numbers); some payment.amount     app code summed floats
 *                     values carry float noise (306.76000000000005)
 *   string amounts    policies + invoices from the 2024 CSV import              importer kept CSV text
 *   minor-unit ints   payments created before v1Until (amountMinor: 15338)     2022-2024 app version
 *   ISO dates         default
 *   epoch millis      policy.paidToDate; v1 payment timestamps
 *   dd/MM/yyyy        policy.effectiveDate, customer.dob; import-batch invoice dates
 *   missing vs null   customer.email; v1 payments have no idempotencyKey/sessionId
 *   oversized doc     year-end recon run (> 16 MB BSON limit, < 20 MB Couchbase limit)
 *   binary values     PDF receipts in _default._default (not JSON)
 *   _default + type   archived cancelled policies and their invoices, receipts
 *   expiry metadata   idempotency (24 h) and session (15 min) docs: expiry is not in the JSON
 */

export interface LegacyDoc {
  key: string;
  scope: string;
  collection: string;
  value: Record<string, unknown>;
  /** Couchbase expiry as absolute epoch seconds (0 = none). */
  expiry: number;
}

export interface TrapReport {
  floatNoise: string[];
  stringAmounts: number;
  v1Payments: number;
  emailMissing: number;
  emailNull: number;
  defaultCollection: Record<string, number>;
  oversized: Array<{ key: string; bytes: number }>;
  receipts: { count: number; bytes: number };
  expiring: Record<string, number>;
  /** Documents that cannot be migrated as-is: the transformer must route them to migration_rejects. */
  junk: Array<{ key: string; scope: string; collection: string; why: string }>;
}

const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const epoch = (iso: unknown) => (typeof iso === 'string' ? Date.parse(iso) : iso);

function stringify(v: unknown, cur: string): unknown {
  if (typeof v !== 'number') return v;
  return cur === 'IDR' ? String(v) : v.toFixed(2);
}

/** Money fields as CSV text ("1840.50", IDR "250000"): the 2024 bulk importer never converted them. */
function importBatchShape(entity: EntityName, doc: Record<string, unknown>, cur: string): void {
  for (const f of SPECS[entity].money ?? []) if (f in doc) doc[f] = stringify(doc[f], cur);
  if (entity === 'invoice') for (const f of SPECS.invoice.date ?? []) if (typeof doc[f] === 'string') doc[f] = dmy(doc[f] as string);
}

/** 2022-2024 payment document: minor units, epoch-millis timestamps, no idempotency/session fields. */
function v1Shape(doc: Record<string, unknown>, cur: string): Record<string, unknown> {
  const minor = (v: unknown) => Number(toMinor(v, cur));
  const { amount, credit, allocations, idempotencyKey, sessionId, createdAt, settledAt, failedAt, ...rest } = doc;
  void idempotencyKey;
  void sessionId;
  return {
    ...rest,
    amountMinor: minor(amount),
    creditMinor: minor(credit),
    allocations: (allocations as Array<Record<string, unknown>>).map(({ amount: a, ...x }) => ({ ...x, amountMinor: minor(a) })),
    createdAt: epoch(createdAt),
    settledAt: settledAt === null ? null : epoch(settledAt),
    failedAt: failedAt === null ? null : epoch(failedAt),
  };
}

export function toLegacyDocs(world: World): { docs: LegacyDoc[]; traps: TrapReport } {
  const { profile, archived, importBatch } = world;
  const traps: TrapReport = { floatNoise: [], stringAmounts: 0, v1Payments: 0, emailMissing: 0, emailNull: 0, defaultCollection: {}, oversized: [], receipts: { count: 0, bytes: 0 }, expiring: {}, junk: [] };

  const out: LegacyDoc[] = [];
  for (const d of world.docs) {
    const id = String(d.doc[SPECS[d.entity].idField]);
    const market = String(d.doc.market ?? id.slice(0, 2)).toLowerCase();
    const cur = market === 'sg' ? 'SGD' : 'IDR';
    let value = toLegacy(d.entity, d.doc);
    const policyNo = d.entity === 'policy' || d.entity === 'invoice' ? String(d.doc.policyNo) : null;

    if (policyNo && importBatch.has(policyNo)) {
      importBatchShape(d.entity, value, cur);
      traps.stringAmounts++;
    }
    if (cur === 'SGD' && d.entity === 'payment' && String(d.doc.createdAt) >= profile.v1Until) {
      // Float noise: the 2025 app computed amount = sum(allocations) + credit with JS numbers.
      const parts = [...(d.doc.allocations as Array<{ amount: string }>).map((a) => Number(a.amount)), Number(d.doc.credit)];
      const floatSum = parts.reduce((a, b) => a + b, 0);
      if (parts.length > 2 && floatSum !== Number(d.doc.amount) && toMinor(floatSum, cur) === toMinor(d.doc.amount, cur)) {
        value.amount = floatSum;
        traps.floatNoise.push(keyOf('payment', id));
      }
    }
    if (d.entity === 'payment' && String(d.doc.createdAt) < profile.v1Until) {
      value = v1Shape(value, cur);
      traps.v1Payments++;
    }
    if (d.entity === 'customer') {
      if (!('email' in d.doc) || d.doc.email === undefined) traps.emailMissing++;
      else if (d.doc.email === null) traps.emailNull++;
    }

    let scope = market;
    let collection = COLLECTION[d.entity];
    if (policyNo && archived.has(policyNo)) {
      scope = '_default';
      collection = '_default';
      traps.defaultCollection[d.entity] = (traps.defaultCollection[d.entity] ?? 0) + 1;
    }
    const expiry = d.expiresAt ? Math.floor(d.expiresAt / 1000) : 0;
    if (expiry) traps.expiring[`${scope}.${collection}`] = (traps.expiring[`${scope}.${collection}`] ?? 0) + 1;
    const key = keyOf(d.entity, id);
    out.push({ key, scope, collection, value, expiry });
  }
  for (const doc of out) {
    if (doc.collection !== 'recon') continue;
    const bytes = Buffer.byteLength(JSON.stringify(doc.value));
    if (bytes > 16 * 1024 * 1024 || bytes >= profile.oversizeBytes * 0.9) traps.oversized.push({ key: doc.key, bytes });
  }
  // Junk that real clusters accumulate. Not business data, so not in the control totals.
  const junk: LegacyDoc[] = [
    {
      key: 'tmp::recon-debug-2024-08-14', scope: '_default', collection: '_default', expiry: 0,
      value: { note: 'debug dump of statement parser input, delete after INC-2291', lines: 3, createdBy: 'ops' },
    },
    {
      key: 'pay::SG-PAY-PRODTEST-0001', scope: 'sg', collection: 'payments', expiry: 0,
      value: { type: 'payment', paymentId: 'SG-PAY-PRODTEST-0001', market: 'SG', policyNo: 'SG-POL-000001', customerId: 'cust::SG-000001', amount: 'N/A', currency: 'SGD', method: 'CARD', status: 'PENDING', idempotencyKey: null, sessionId: null, gatewayRef: null, createdAt: '2025-03-04T09:00:00.000Z', settledAt: null, failedAt: null, failureReason: null, allocations: [], credit: 0 },
    },
  ];
  traps.junk = [
    { key: junk[0].key, scope: '_default', collection: '_default', why: 'no type field, not an application document' },
    { key: junk[1].key, scope: 'sg', collection: 'payments', why: 'smoke test written to production; amount "N/A"' },
  ];
  out.push(...junk);
  traps.receipts = { count: world.receipts.length, bytes: world.receipts.reduce((a, r) => a + r.bytes.length, 0) };
  traps.defaultCollection.receipt = world.receipts.length;
  out.sort((a, b) => (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : a.collection < b.collection ? -1 : a.collection > b.collection ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { docs: out, traps };
}

/** Ground truth for validation: computed from the canonical entities, before any trap was applied. */
export function controlTotalsOf(docs: Doc[]): ControlTotals {
  const acc = new TotalsAccumulator();
  for (const d of docs) {
    const market = d.doc.market ?? String(d.doc.paymentId ?? '').slice(0, 2);
    acc.add(d.entity === 'idempotency' ? 'idempotency' : d.entity, { ...d.doc, market });
  }
  if (acc.unreadable.length) throw new Error(`unreadable canonical values: ${JSON.stringify(acc.unreadable.slice(0, 3))}`);
  return acc.result();
}

/** Keyspace inventory (what `cbstats` / a SQL++ count per keyspace would show). */
export function keyspaceCounts(docs: LegacyDoc[], receipts: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of docs) {
    const k = d.collection === '_default' ? `_default._default|${d.value.type}` : `${d.scope}.${d.collection}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  if (receipts) out['_default._default|<binary>'] = receipts;
  return Object.fromEntries(Object.entries(out).sort());
}

