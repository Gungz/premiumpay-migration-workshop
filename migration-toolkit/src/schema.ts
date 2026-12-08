/*
 * The subset of MongoDB $jsonSchema used by atlas-assets/validators (bsonType, required,
 * properties, items, enum, pattern, minimum), evaluated on driver-ready JS values. The
 * transformer pre-checks every document so a validator failure becomes a readable
 * migration_rejects entry instead of a bulk write error (server code 121).
 */
type Schema = Record<string, any>;

function bsonTypeOf(v: unknown): string[] {
  if (v === null) return ['null'];
  if (v instanceof Date) return ['date'];
  if (Array.isArray(v)) return ['array'];
  if (typeof v === 'string') return ['string'];
  if (typeof v === 'boolean') return ['bool'];
  if (typeof v === 'number') return Number.isInteger(v) ? (Math.abs(v) < 2 ** 31 ? ['int', 'long', 'number'] : ['long', 'double', 'number']) : ['double', 'number'];
  if (v && typeof v === 'object' && (v as { _bsontype?: string })._bsontype === 'Decimal128') return ['decimal', 'number'];
  if (Buffer.isBuffer(v)) return ['binData'];
  return ['object'];
}

export function schemaErrors(schema: Schema, value: unknown, path = ''): string[] {
  const s = schema.$jsonSchema ?? schema;
  const errs: string[] = [];
  const at = path || '(root)';
  if (s.bsonType) {
    const want = Array.isArray(s.bsonType) ? s.bsonType : [s.bsonType];
    if (!bsonTypeOf(value).some((t) => want.includes(t))) return [`${at}: expected ${want.join('|')}, got ${bsonTypeOf(value)[0]}`];
  }
  if (s.enum && !s.enum.some((e: unknown) => e === value)) errs.push(`${at}: ${JSON.stringify(value)} not in enum`);
  if (s.pattern && typeof value === 'string' && !new RegExp(s.pattern).test(value)) errs.push(`${at}: "${value}" does not match ${s.pattern}`);
  if (s.minimum !== undefined && typeof value === 'number' && value < s.minimum) errs.push(`${at}: ${value} < ${s.minimum}`);
  if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
    const o = value as Record<string, unknown>;
    for (const r of s.required ?? []) if (!(r in o) || o[r] === undefined) errs.push(`${path ? `${path}.` : ''}${r}: required`);
    for (const [k, sub] of Object.entries(s.properties ?? {})) if (o[k] !== undefined) errs.push(...schemaErrors(sub as Schema, o[k], path ? `${path}.${k}` : k));
  }
  if (Array.isArray(value) && s.items) value.forEach((x, i) => errs.push(...schemaErrors(s.items, x, `${path}[${i}]`)));
  return errs;
}

/** BSON size in bytes of a driver-ready document (the 16 MB limit applies to this, not to JSON length). */
export function bsonSize(v: unknown): number {
  const elem = (x: unknown): number => {
    if (x === null || x === undefined) return 0;
    if (typeof x === 'boolean') return 1;
    if (typeof x === 'number') return Number.isInteger(x) && Math.abs(x) < 2 ** 31 ? 4 : 8;
    if (typeof x === 'string') return 4 + Buffer.byteLength(x) + 1;
    if (x instanceof Date) return 8;
    if ((x as { _bsontype?: string })._bsontype === 'Decimal128') return 16;
    if (Buffer.isBuffer(x)) return 4 + 1 + x.length;
    return doc(x as object);
  };
  const doc = (o: object): number => {
    let n = 5;
    const entries = Array.isArray(o) ? o.map((x, i) => [String(i), x] as const) : Object.entries(o).filter(([, x]) => x !== undefined);
    for (const [k, x] of entries) n += 1 + Buffer.byteLength(k) + 1 + elem(x);
    return n;
  };
  return elem(v);
}

export const BSON_LIMIT = 16 * 1024 * 1024;
