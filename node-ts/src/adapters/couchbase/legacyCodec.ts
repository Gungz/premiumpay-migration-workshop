import { amountToNumber, formatMinor, normalizeAmount } from '../../domain/money.ts';
import { toIsoDate, toIsoDateTime } from '../../domain/dates.ts';
import { convert, currencyFor, type EntityName, SPECS } from '../entitySpecs.ts';

/*
 * The Couchbase app's document shapes, i.e. the "typical legacy" design of plan section 2.2:
 *   - key prefixes (policy::, inv::, pay::, cust::, claim::, ledger::, recon::, idem::, session::)
 *   - a `type` discriminator in every document
 *   - most money as JSON numbers (floats!), policy.annualPremium as a string
 *   - policy.effectiveDate and customer.dob as dd/MM/yyyy, policy.paidToDate as epoch millis
 *   - customer references stored with their key prefix (cust::SG-000981)
 * Reads are tolerant (any of the formats the data generator plants); writes use the shapes above.
 */
export const KEY_PREFIX: Record<EntityName, string> = {
  policy: 'policy::', invoice: 'inv::', payment: 'pay::', claim: 'claim::', customer: 'cust::',
  ledger: 'ledger::', recon: 'recon::', outbox: 'event::', idempotency: 'idem::', session: 'session::',
};

export const keyOf = (e: EntityName, id: string): string => `${KEY_PREFIX[e]}${id}`;
export const idOfKey = (key: string): string => key.replace(/^[a-z]+::/, '');

const CUSTOMER_REF = 'cust::';
const RENAMED_TYPE: Partial<Record<EntityName, string>> = { claim: 'claimType', outbox: 'eventType' };

function dmy(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

export function toLegacy(entity: EntityName, value: Record<string, unknown>): Record<string, unknown> {
  const { _rev, ...plain } = value;
  void _rev;
  const cur = currencyFor(plain);
  const doc = convert(plain, SPECS[entity], cur, {
    money: (v, c, f) => (entity === 'policy' && f === 'annualPremium' ? normalizeAmount(v, c) : amountToNumber(v, c)),
    date: (v, f) => {
      const iso = toIsoDate(v)!;
      if ((entity === 'policy' && f === 'effectiveDate') || (entity === 'customer' && f === 'dob')) return dmy(iso);
      if (entity === 'policy' && f === 'paidToDate') return Date.parse(`${iso}T00:00:00.000Z`);
      return iso;
    },
    ts: (v) => toIsoDateTime(v),
  });
  if (typeof doc.customerId === 'string' && entity !== 'customer' && !doc.customerId.startsWith(CUSTOMER_REF)) doc.customerId = CUSTOMER_REF + doc.customerId;
  // Domain fields named `type` would collide with the document discriminator:
  // claim.type (HOSPITALISATION, ACCIDENT) -> claimType, outbox event type (PaymentSettled) -> eventType.
  const renamed = RENAMED_TYPE[entity];
  if (renamed && 'type' in doc) {
    doc[renamed] = doc.type;
    delete doc.type;
  }
  return { ...doc, type: entity };
}

/**
 * Read shim for documents written by the 2022-2024 app version (payment "v1"): integer
 * minor units (`amountMinor`, `creditMinor`, `allocations[].amountMinor`), epoch-millis
 * timestamps and no idempotencyKey / sessionId fields. The legacy app applies it on every
 * read; the migration transformer must apply the same shim. Other documents pass through.
 */
export function isV1Payment(doc: Record<string, unknown>): boolean {
  return doc.type === 'payment' && 'amountMinor' in doc && !('amount' in doc);
}

export function upgradeLegacy(entity: EntityName, doc: Record<string, unknown>): Record<string, unknown> {
  // lab 3: this shim is the exercise — restore it from lab-3-solution.
  if (entity === 'payment' && 'amountMinor' in doc && !('amount' in doc)) throw new Error('Invalid amount: v1 payment (amountMinor) needs the upgradeLegacy shim (lab 3)');
  if (entity !== 'payment' || !('amountMinor' in doc) || 'amount' in doc) return doc;

  const cur = currencyFor(doc);
  const minor = (v: unknown) => {
    const n = Number(v ?? 0);
    if (!Number.isFinite(n)) throw new Error(`Invalid amount: ${JSON.stringify(v)} (v1 minor units)`);
    return formatMinor(BigInt(Math.round(n)), cur);
  };
  const { amountMinor, creditMinor, allocations, ...rest } = doc;
  return {
    ...rest,
    amount: minor(amountMinor),
    credit: minor(creditMinor),
    allocations: Array.isArray(allocations)
      ? allocations.map((a: Record<string, unknown>) => {
          const { amountMinor: am, ...ar } = a;
          return { ...ar, amount: minor(am) };
        })
      : [],
    idempotencyKey: rest.idempotencyKey ?? null,
    sessionId: rest.sessionId ?? null,
  };
}

export function fromLegacy<T>(entity: EntityName, raw: Record<string, unknown>): T {
  const doc = upgradeLegacy(entity, raw);
  const { type, ...rest } = doc;
  void type;
  const cur = currencyFor(rest);
  const out = convert(rest, SPECS[entity], cur, {
    money: (v, c) => normalizeAmount(v, c),
    date: (v) => toIsoDate(v),
    ts: (v) => toIsoDateTime(v),
  });
  if (typeof out.customerId === 'string') out.customerId = out.customerId.replace(/^cust::/, '');
  const renamed = RENAMED_TYPE[entity];
  if (renamed && renamed in out) {
    out.type = out[renamed];
    delete out[renamed];
  }
  return out as T;
}
