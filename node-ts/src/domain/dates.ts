export const DAY_MS = 86_400_000;

/**
 * Tolerant date parser for legacy data:
 *  - epoch milliseconds (or seconds when < 1e11), as number or numeric string
 *  - dd/MM/yyyy (legacy policy admin system)
 *  - ISO-8601 date or date-time
 *  - Date objects and EJSON {"$date": ...}
 */
export function parseDateValue(v: unknown): Date | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number') return new Date(v < 1e11 ? v * 1000 : v);
  if (typeof v === 'object') {
    const ej = (v as Record<string, unknown>).$date;
    if (ej !== undefined) return parseDateValue(typeof ej === 'object' ? (ej as Record<string, unknown>).$numberLong : ej);
  }
  if (typeof v === 'string') {
    const s = v.trim();
    const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
    if (dmy) return new Date(Date.UTC(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1])));
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00.000Z`);
    if (/^-?\d+$/.test(s)) return parseDateValue(Number(s));
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d;
  }
  throw new Error(`Unparseable date: ${JSON.stringify(v)}`);
}

export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function toIsoDate(v: unknown): string | null {
  const d = parseDateValue(v);
  return d ? isoDate(d) : null;
}

export function toIsoDateTime(v: unknown): string | null {
  const d = parseDateValue(v);
  return d ? d.toISOString() : null;
}

export function requireIsoDate(v: unknown, field: string): string {
  const d = toIsoDate(v);
  if (!d) throw new Error(`${field} is required`);
  return d;
}

export function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/** Calendar month arithmetic with end-of-month clamping (31 Jan + 1 month = 28/29 Feb). */
export function addMonthsIso(iso: string, months: number): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  const idx = y * 12 + (m - 1) + months;
  const ny = Math.floor(idx / 12);
  const nm = ((idx % 12) + 12) % 12;
  return isoDate(new Date(Date.UTC(ny, nm, Math.min(d, daysInMonth(ny, nm)))));
}

export function addDaysIso(iso: string, days: number): string {
  return isoDate(new Date(Date.parse(`${iso.slice(0, 10)}T00:00:00.000Z`) + days * DAY_MS));
}

/** Whole calendar days from `fromIso` to `toIso` (positive when toIso is later). */
export function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso.slice(0, 10)}T00:00:00.000Z`);
  const b = Date.parse(`${toIso.slice(0, 10)}T00:00:00.000Z`);
  return Math.round((b - a) / DAY_MS);
}

export function periodIndex(period: string): number {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m) throw new Error(`period must be YYYY-MM (got ${period})`);
  return Number(m[1]) * 12 + Number(m[2]) - 1;
}

export function periodFromIndex(idx: number): string {
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
}

export function todayIso(now: Date = new Date()): string {
  return isoDate(now);
}
