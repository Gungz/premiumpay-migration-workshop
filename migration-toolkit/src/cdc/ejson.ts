import type { DecimalCtor } from '../../../node-ts/src/adapters/mongodb/mongoCodec.ts';

/*
 * Canonical Extended JSON v2, written by hand so the CDC transform needs no driver.
 * The MongoDB sink connector reads String record values with BsonDocument.parse, so this is how
 * Decimal128 money and BSON dates survive the hop through Kafka. Numbers are typed exactly the
 * way the Node driver serialises a JS number (int32 when it fits, otherwise double) and undefined
 * becomes null (driver default ignoreUndefined: false), so a document that went through Kafka is
 * byte-for-byte the document the bulk loader writes.
 */
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

function doubleString(v: number): string {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  if (Object.is(v, -0)) return '-0.0';
  return String(v);
}

export function toEjson(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isInteger(v) && !Object.is(v, -0) && v >= INT32_MIN && v <= INT32_MAX ? { $numberInt: String(v) } : { $numberDouble: doubleString(v) };
  if (typeof v === 'bigint') return { $numberLong: v.toString() };
  if (v instanceof Date) return { $date: { $numberLong: String(v.getTime()) } };
  if (Buffer.isBuffer(v)) return { $binary: { base64: v.toString('base64'), subType: '00' } };
  if ((v as { _bsontype?: string })._bsontype === 'Decimal128') return { $numberDecimal: String(v) };
  if (Array.isArray(v)) return v.map(toEjson);
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k.startsWith('$')) throw new Error(`field name ${k} would be read as an Extended JSON operator`);
      out[k] = toEjson(x);
    }
    return out;
  }
  throw new Error(`cannot encode ${typeof v} as Extended JSON`);
}

export const ejsonString = (v: unknown) => JSON.stringify(toEjson(v));

/** Inverse of toEjson (the subset it writes), for the offline sink rehearsal and tests. */
export function fromEjson(v: unknown, D: DecimalCtor): unknown {
  if (Array.isArray(v)) return v.map((x) => fromEjson(x, D));
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1 && keys[0].startsWith('$')) {
    const x = o[keys[0]] as never;
    switch (keys[0]) {
      case '$numberInt':
      case '$numberDouble':
        return Number(x);
      case '$numberLong': {
        const n = BigInt(x);
        return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
      }
      case '$numberDecimal':
        return D.fromString(x);
      case '$date':
        return new Date(Number((x as { $numberLong: string }).$numberLong));
      case '$binary':
        return Buffer.from((x as { base64: string }).base64, 'base64');
      default:
        throw new Error(`unsupported Extended JSON type ${keys[0]}`);
    }
  }
  return Object.fromEntries(keys.map((k) => [k, fromEjson(o[k], D)]));
}
