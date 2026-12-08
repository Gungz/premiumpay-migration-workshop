import { ValidationError } from '../errors.ts';
import { addDaysIso, daysInMonth, periodFromIndex, periodIndex } from './dates.ts';
import { roundDiv, toMinor } from './money.ts';
import type { Billing, Frequency } from './types.ts';

/*
 * Installment schedule. This is the reference implementation of the legacy
 * Couchbase JavaScript UDF `calcInstallments()` (couchbase-assets/udf/premiumpay_lib.js).
 * Both must produce identical output; see test/golden-parity.test.ts.
 *
 * Rules
 *  - installment k (0-based from the effective date) falls in month  effMonth + k * monthsPerInstallment
 *  - due date = billing.dueDay in that month, clamped to the month length
 *  - coverage runs from this due date to the day before the next due date
 *  - regular installment = annualPremium / installmentsPerYear, rounded half-up to minor units;
 *    the last installment of each policy year absorbs the remainder so a year sums exactly
 *  - grace ends `graceDays` after the due date
 */
export const FREQUENCY_MONTHS: Record<Frequency, number> = { MONTHLY: 1, QUARTERLY: 3, ANNUAL: 12 };

export interface InstallmentDraft {
  k: number;
  period: string;
  installmentNo: number;
  policyYear: number;
  dueDate: string;
  graceEndsAt: string;
  coverageFrom: string;
  coverageTo: string;
  amountMinor: bigint;
}

export interface ScheduleInput {
  effectiveDate: string;
  billing: Billing;
  annualPremium: string;
  currency: string;
}

export function installmentsPerYear(f: Frequency): number {
  const m = FREQUENCY_MONTHS[f];
  if (!m) throw new ValidationError(`Unsupported billing frequency ${f}`);
  return 12 / m;
}

export function dueDateOf(effectiveDate: string, dueDay: number, k: number, months: number): string {
  const idx = periodIndex(effectiveDate.slice(0, 7)) + k * months;
  const period = periodFromIndex(idx);
  const y = Number(period.slice(0, 4));
  const m0 = Number(period.slice(5, 7)) - 1;
  const day = Math.min(dueDay, daysInMonth(y, m0));
  return `${period}-${String(day).padStart(2, '0')}`;
}

export function installmentAmountMinor(annualMinor: bigint, perYear: number, installmentNo: number): bigint {
  const regular = roundDiv(annualMinor, BigInt(perYear), 'HALF_UP');
  return installmentNo === perYear ? annualMinor - regular * BigInt(perYear - 1) : regular;
}

export function installmentAt(input: ScheduleInput, k: number): InstallmentDraft {
  const months = FREQUENCY_MONTHS[input.billing.frequency];
  const perYear = installmentsPerYear(input.billing.frequency);
  const annualMinor = toMinor(input.annualPremium, input.currency);
  const dueDate = dueDateOf(input.effectiveDate, input.billing.dueDay, k, months);
  const nextDue = dueDateOf(input.effectiveDate, input.billing.dueDay, k + 1, months);
  const installmentNo = (k % perYear) + 1;
  return {
    k,
    period: dueDate.slice(0, 7),
    installmentNo,
    policyYear: Math.floor(k / perYear) + 1,
    dueDate,
    graceEndsAt: addDaysIso(dueDate, input.billing.graceDays),
    coverageFrom: dueDate,
    coverageTo: addDaysIso(nextDue, -1),
    amountMinor: installmentAmountMinor(annualMinor, perYear, installmentNo),
  };
}

/**
 * All installments with period <= throughPeriod that are not in `existingPeriods`.
 * `notAfter` (e.g. a cancellation date) stops the schedule.
 */
export function calcInstallments(
  input: ScheduleInput,
  throughPeriod: string,
  existingPeriods: Iterable<string> = [],
  maxCount = 36,
): InstallmentDraft[] {
  const through = periodIndex(throughPeriod);
  const existing = new Set(existingPeriods);
  const out: InstallmentDraft[] = [];
  for (let k = 0; k < 1200; k++) {
    const inst = installmentAt(input, k);
    if (periodIndex(inst.period) > through) break;
    if (existing.has(inst.period)) continue;
    out.push(inst);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function validateBilling(b: Billing): void {
  if (!FREQUENCY_MONTHS[b.frequency]) throw new ValidationError('billing.frequency must be MONTHLY, QUARTERLY or ANNUAL');
  if (!Number.isInteger(b.dueDay) || b.dueDay < 1 || b.dueDay > 31) throw new ValidationError('billing.dueDay must be 1-31');
  if (!Number.isInteger(b.graceDays) || b.graceDays < 0 || b.graceDays > 90) throw new ValidationError('billing.graceDays must be 0-90');
}
