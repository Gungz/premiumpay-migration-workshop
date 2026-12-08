/*
 * How documents are shown in the UI.
 *   shell()      MongoDB documents the way mongosh prints them: Decimal128('153.38'), ISODate('...').
 *                The point of Module 2: the target types are visible, not just "a number".
 *   relaxed()    Relaxed Extended JSON for editable inputs ({"$numberDecimal": "..."}, {"$date": "..."}),
 *   fromRelaxed  and back, with any Decimal128 class (the toolkit's MemDecimal by default).
 */
import type { DecimalCtor } from '../../node-ts/src/adapters/mongodb/mongoCodec.ts';

const isDecimal = (v: unknown) => !!v && typeof v === 'object' && (v as { _bsontype?: string })._bsontype === 'Decimal128';
const IDENT = /^[A-Za-z_$][\w$]*$/;
const q = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;

function scalar(v: unknown): string | null {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return q(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'bigint') return `Long('${v}')`;
  if (v instanceof Date) return `ISODate('${v.toISOString()}')`;
  if (isDecimal(v)) return `Decimal128('${String(v)}')`;
  if (Buffer.isBuffer(v)) return `Binary.createFromBase64('${v.subarray(0, 24).toString('base64')}${v.length > 24 ? '…' : ''}', 0) /* ${v.length} bytes */`;
  return null;
}

export function shell(v: unknown, indent = 0, opts: { maxArray?: number } = {}): string {
  const s = scalar(v);
  if (s !== null) return s;
  const pad = '  '.repeat(indent + 1);
  const end = '  '.repeat(indent);
  const max = opts.maxArray ?? 6;
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    const shown = v.slice(0, max).map((x) => shell(x, indent + 1, opts));
    const more = v.length > max ? [`/* … ${v.length - max} more */`] : [];
    const one = `[ ${[...shown, ...more].join(', ')} ]`;
    if (one.length <= 72 && !one.includes('\n')) return one;
    return `[\n${[...shown, ...more].map((x) => pad + x).join(',\n')}\n${end}]`;
  }
  const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
  if (!entries.length) return '{}';
  const parts = entries.map(([k, x]) => `${IDENT.test(k) ? k : q(k)}: ${shell(x, indent + 1, opts)}`);
  const one = `{ ${parts.join(', ')} }`;
  if (indent > 0 && one.length <= 72 && !one.includes('\n')) return one;
  return `{\n${parts.map((p) => pad + p).join(',\n')}\n${end}}`;
}

/** Couchbase values: JSON as the SDK returns it (arrays of scalars kept on one line). */
export function json(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2).replace(/\[\n\s+([^[\]{}]*?)\n\s*\]/g, (m, inner: string) => (inner.length < 60 ? `[${inner.replace(/\n\s+/g, ' ')}]` : m));
}

export function relaxed(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return { $date: v.toISOString() };
  if (isDecimal(v)) return { $numberDecimal: String(v) };
  if (Buffer.isBuffer(v)) return { $binary: { base64: v.toString('base64'), subType: '00' } };
  if (Array.isArray(v)) return v.map(relaxed);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => [k, relaxed(x)]));
  return v;
}

export function fromRelaxed(v: unknown, D: DecimalCtor): unknown {
  if (Array.isArray(v)) return v.map((x) => fromRelaxed(x, D));
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1) {
    const x = o[keys[0]];
    if (keys[0] === '$numberDecimal') return D.fromString(String(x));
    if (keys[0] === '$date') {
      const d = typeof x === 'string' ? new Date(x) : new Date(Number((x as { $numberLong?: string }).$numberLong ?? x));
      if (Number.isNaN(d.getTime())) throw new Error(`invalid $date ${JSON.stringify(x)}`);
      return d;
    }
    if (keys[0] === '$numberInt' || keys[0] === '$numberDouble' || keys[0] === '$numberLong') return Number(x);
  }
  return Object.fromEntries(keys.map((k) => [k, fromRelaxed(o[k], D)]));
}
