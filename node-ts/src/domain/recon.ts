import { ValidationError } from '../errors.ts';
import { daysBetween, requireIsoDate } from './dates.ts';
import { toMinor } from './money.ts';
import type { MatchResult, ReconCandidate, StatementLine } from './types.ts';

/*
 * Bank statement matching.
 *  Rule 1 REFERENCE   : line.reference == payment.gatewayRef / payout.bankRef (case-insensitive) and same amount
 *  Rule 2 AMOUNT_DATE : exactly one unmatched candidate with the same amount and value date within +/- toleranceDays
 * CR lines match settled payments (money in); DR lines match settled payouts (money out).
 * Each candidate matches at most one line.
 */
export function matchStatement(
  lines: StatementLine[],
  candidates: ReconCandidate[],
  currency: string,
  toleranceDays = 2,
): MatchResult[] {
  const used = new Set<string>();
  const key = (c: ReconCandidate) => `${c.kind}:${c.id}`;
  const kindOf = (l: StatementLine) => (l.direction === 'CR' ? 'PAYMENT' : 'PAYOUT');
  const results = new Map<string, MatchResult>();
  const norm = (s: string | null) => (s ?? '').trim().toUpperCase();

  for (const line of lines) {
    const amt = toMinor(line.amount, currency);
    const ref = norm(line.reference);
    if (!ref) continue;
    const hit = candidates.find(
      (c) => !used.has(key(c)) && c.kind === kindOf(line) && norm(c.reference) === ref && toMinor(c.amount, currency) === amt,
    );
    if (hit) {
      used.add(key(hit));
      results.set(line.lineId, { lineId: line.lineId, status: 'MATCHED', matchedKind: hit.kind, matchedId: hit.id, rule: 'REFERENCE' });
    }
  }
  for (const line of lines) {
    if (results.has(line.lineId)) continue;
    const amt = toMinor(line.amount, currency);
    const options = candidates.filter(
      (c) =>
        !used.has(key(c)) &&
        c.kind === kindOf(line) &&
        toMinor(c.amount, currency) === amt &&
        Math.abs(daysBetween(c.valueDate, line.valueDate)) <= toleranceDays,
    );
    if (options.length === 1) {
      used.add(key(options[0]));
      results.set(line.lineId, { lineId: line.lineId, status: 'MATCHED', matchedKind: options[0].kind, matchedId: options[0].id, rule: 'AMOUNT_DATE' });
    } else {
      results.set(line.lineId, { lineId: line.lineId, status: 'UNMATCHED', matchedKind: null, matchedId: null, rule: null });
    }
  }
  return lines.map((l) => results.get(l.lineId)!);
}

/** CSV with header: lineId,valueDate,amount,direction,reference */
export function parseStatementCsv(csv: string): StatementLine[] {
  const rows = csv.split(/\r?\n/).map((r) => r.trim()).filter(Boolean);
  if (rows.length === 0) return [];
  const header = rows[0].split(',').map((h) => h.trim());
  const expected = ['lineId', 'valueDate', 'amount', 'direction', 'reference'];
  if (expected.some((h, i) => header[i] !== h)) throw new ValidationError(`statement CSV header must be ${expected.join(',')}`);
  return rows.slice(1).map((r, i) => {
    const [lineId, valueDate, amount, direction, reference] = r.split(',').map((c) => c.trim());
    return validateLine({ lineId, valueDate, amount, direction, reference: reference || null }, i + 2);
  });
}

export function validateLine(l: Partial<StatementLine> & Record<string, unknown>, row: number | string): StatementLine {
  if (!l.lineId) throw new ValidationError(`statement line ${row}: lineId is required`);
  if (l.direction !== 'CR' && l.direction !== 'DR') throw new ValidationError(`statement line ${row}: direction must be CR or DR`);
  if (l.amount === undefined || l.amount === null || !/^\d+(\.\d+)?$/.test(String(l.amount))) {
    throw new ValidationError(`statement line ${row}: amount must be a positive decimal`);
  }
  let valueDate: string;
  try {
    valueDate = requireIsoDate(l.valueDate, 'valueDate');
  } catch {
    throw new ValidationError(`statement line ${row}: valueDate must be a date`);
  }
  return {
    lineId: String(l.lineId),
    valueDate,
    amount: String(l.amount),
    direction: l.direction,
    reference: l.reference ? String(l.reference) : null,
  };
}
