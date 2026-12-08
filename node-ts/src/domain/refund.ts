import { daysBetween } from './dates.ts';
import { roundDiv, type RoundingMode } from './money.ts';

/*
 * Pro-rata premium refund for one invoice on cancellation.
 * Reference implementation of the legacy inline SQL++ UDF `proRataRefund()`:
 *
 *   CASE WHEN cancelDate >= coverageTo THEN 0
 *        WHEN cancelDate <  coverageFrom THEN paidMinor
 *        ELSE ROUND(paidMinor * DATE_DIFF_STR(coverageTo, cancelDate, 'day')
 *                   / (DATE_DIFF_STR(coverageTo, coverageFrom, 'day') + 1))
 *   END
 *
 * Coverage on the cancellation date itself is used (not refunded).
 *
 * Rounding: SQL++ ROUND() on Couchbase Server rounds half to EVEN. The migrated
 * service keeps HALF_EVEN by default so refunds do not change silently during the
 * migration. Changing the rounding rule is a business decision, not a refactor.
 */
export interface RefundCalc {
  refundMinor: bigint;
  unusedDays: number;
  totalDays: number;
}

export function proRataRefundMinor(
  paidMinor: bigint,
  coverageFrom: string,
  coverageTo: string,
  cancelDate: string,
  mode: RoundingMode = 'HALF_EVEN',
): RefundCalc {
  const totalDays = daysBetween(coverageFrom, coverageTo) + 1;
  if (paidMinor <= 0n) return { refundMinor: 0n, unusedDays: 0, totalDays };
  if (cancelDate >= coverageTo) return { refundMinor: 0n, unusedDays: 0, totalDays };
  if (cancelDate < coverageFrom) return { refundMinor: paidMinor, unusedDays: totalDays, totalDays };
  const unusedDays = daysBetween(cancelDate, coverageTo);
  return { refundMinor: roundDiv(paidMinor * BigInt(unusedDays), BigInt(totalDays), mode), unusedDays, totalDays };
}
