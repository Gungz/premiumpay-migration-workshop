import { normalizeAmount } from '../../domain/money.ts';
import { toIsoDate, toIsoDateTime } from '../../domain/dates.ts';
import { convert, currencyFor, type EntityName, SPECS } from '../entitySpecs.ts';

/*
 * MongoDB target document shapes (plan section 2.5, Lab 2 answer key):
 *   _id = business id without prefix, `market` on every document,
 *   money = Decimal128, dates and timestamps = BSON Date,
 *   `version` for optimistic concurrency, `schemaVersion` for evolution.
 * The Decimal128 class is injected so this module (and its tests) need no driver.
 */
export const SCHEMA_VERSION = 2;

export interface DecimalCtor {
  fromString(s: string): unknown;
}

const isoMidnight = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

export function toMongo(entity: EntityName, value: Record<string, unknown>, D: DecimalCtor): Record<string, unknown> {
  const { _rev, ...plain } = value;
  const spec = SPECS[entity];
  const cur = currencyFor(plain);
  const doc = convert(plain, spec, cur, {
    money: (v, c) => D.fromString(normalizeAmount(v, c)),
    date: (v) => isoMidnight(toIsoDate(v)!),
    ts: (v) => new Date(toIsoDateTime(v)!),
  });
  const id = doc[spec.idField];
  delete doc[spec.idField];
  const out: Record<string, unknown> = { _id: id, ...doc, schemaVersion: SCHEMA_VERSION };
  if (typeof _rev === 'number') out.version = _rev;
  return out;
}

export function fromMongo<T>(entity: EntityName, doc: Record<string, unknown>): T {
  const spec = SPECS[entity];
  const { _id, version, schemaVersion, legacyKey, lease, expiresAt, ...rest } = doc;
  void schemaVersion; void legacyKey; void lease; void expiresAt;
  const plain: Record<string, unknown> = { [spec.idField]: _id, ...rest };
  const cur = currencyFor(plain);
  const out = convert(plain, spec, cur, {
    money: (v, c) => normalizeAmount(v, c),
    date: (v) => toIsoDate(v),
    ts: (v) => toIsoDateTime(v),
  });
  if (typeof version === 'number') out._rev = version;
  return out as T;
}
