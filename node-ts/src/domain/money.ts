import { ValidationError } from '../errors.ts';

/**
 * Money is handled as integer minor units (bigint) inside the domain and as
 * decimal strings ("153.38") at the API boundary. Never do arithmetic on floats.
 *
 * Minor-unit digits: SGD = 2, IDR = 0 (IDR is quoted without cents in practice).
 */
const CURRENCY_DIGITS: Record<string, number> = { SGD: 2, IDR: 0 };

export function currencyDigits(currency: string): number {
  const d = CURRENCY_DIGITS[currency];
  if (d === undefined) throw new Error(`Unsupported currency: ${currency}`);
  return d;
}

/** Tolerant parser: number | decimal string | Decimal128-like | bigint -> minor units (round half away from zero). */
export function toMinor(value: unknown, currency: string): bigint {
  const d = currencyDigits(currency);
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Invalid amount: ${value}`);
    const scaled = Math.round(Math.abs(value) * 10 ** d);
    return BigInt(value < 0 ? -scaled : scaled);
  }
  if (typeof value === 'string') return parseDecimal(value, d);
  if (value !== null && typeof value === 'object') {
    // MongoDB Decimal128 or EJSON {"$numberDecimal": "..."}
    const ejson = (value as Record<string, unknown>).$numberDecimal;
    if (typeof ejson === 'string') return parseDecimal(ejson, d);
    if ((value as { _bsontype?: string })._bsontype === 'Decimal128') return parseDecimal(String(value), d);
  }
  throw new Error(`Invalid amount: ${JSON.stringify(value)}`);
}

function parseDecimal(raw: string, d: number): bigint {
  const s = raw.trim().replace(/,/g, '');
  const m = /^([+-])?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m || ((m[2] ?? '') === '' && (m[3] ?? '') === '')) throw new Error(`Invalid amount: "${raw}"`);
  const sign = m[1] === '-' ? -1n : 1n;
  let allDigits = (m[2] || '0') + (m[3] ?? '');
  let point = (m[2] || '0').length + Number(m[4] ?? 0);
  if (point < 0) {
    allDigits = '0'.repeat(-point) + allDigits;
    point = 0;
  }
  if (point > allDigits.length) allDigits += '0'.repeat(point - allDigits.length);
  const intPart = allDigits.slice(0, point) || '0';
  const frac = allDigits.slice(point);
  const kept = (frac + '0'.repeat(d)).slice(0, d);
  let minor = BigInt(intPart + kept);
  const rest = frac.slice(d);
  if (rest.length > 0 && rest.charCodeAt(0) >= 53 /* '5' */) minor += 1n;
  return sign * minor;
}

export function formatMinor(minor: bigint, currency: string): string {
  const d = currencyDigits(currency);
  const neg = minor < 0n;
  const abs = (neg ? -minor : minor).toString().padStart(d + 1, '0');
  const out = d === 0 ? abs : `${abs.slice(0, -d)}.${abs.slice(-d)}`;
  return neg ? `-${out}` : out;
}

/** Normalise any accepted amount representation to the canonical decimal string. */
export function normalizeAmount(value: unknown, currency: string): string {
  return formatMinor(toMinor(value ?? 0, currency), currency);
}

/** For legacy stores that keep amounts as JSON numbers (Couchbase app). */
export function amountToNumber(value: unknown, currency: string): number {
  return Number(normalizeAmount(value, currency));
}

export function addAmounts(currency: string, ...values: unknown[]): string {
  let total = 0n;
  for (const v of values) total += toMinor(v ?? 0, currency);
  return formatMinor(total, currency);
}

export function minorFromField(minorValue: unknown): bigint {
  if (typeof minorValue === 'number' && Number.isInteger(minorValue)) return BigInt(minorValue);
  if (typeof minorValue === 'string' && /^-?\d+$/.test(minorValue)) return BigInt(minorValue);
  throw new Error(`Invalid minor-unit amount: ${JSON.stringify(minorValue)}`);
}

export type RoundingMode = 'HALF_EVEN' | 'HALF_UP';

/**
 * Exact integer division with rounding (numerator and denominator are bigints).
 * HALF_UP rounds ties away from zero; HALF_EVEN rounds ties to the even neighbour
 * (banker's rounding, which is what SQL++ ROUND() does on Couchbase Server).
 */
export function roundDiv(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (denominator === 0n) throw new Error('division by zero');
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const neg = numerator < 0n;
  const n = neg ? -numerator : numerator;
  let q = n / denominator;
  const r2 = (n % denominator) * 2n;
  if (r2 > denominator || (r2 === denominator && (mode === 'HALF_UP' || q % 2n === 1n))) q += 1n;
  return neg ? -q : q;
}

export function sumMinor(values: bigint[]): bigint {
  return values.reduce((a, b) => a + b, 0n);
}

export function maxMinor(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export function minMinor(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/**
 * Strict parser for amounts arriving at the API: positive, finite, and with no more
 * decimal places than the currency allows (IDR has none, SGD has two).
 */
export function parseApiAmount(value: unknown, currency: string, field = 'amount'): bigint {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new ValidationError(`${field} must be a decimal string`);
  }
  const s = String(value).trim();
  const d = currencyDigits(currency);
  const re = d === 0 ? /^\d+$/ : new RegExp(`^\\d+(\\.\\d{1,${d}})?$`);
  if (!re.test(s)) throw new ValidationError(`${field} must be a positive amount with at most ${d} decimal places for ${currency}`);
  const minor = toMinor(s, currency);
  if (minor <= 0n) throw new ValidationError(`${field} must be greater than zero`);
  return minor;
}

