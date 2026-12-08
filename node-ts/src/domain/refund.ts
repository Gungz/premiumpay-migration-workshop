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
  throw new Error('lab 5: port the proRataRefund UDF (couchbase-assets/udf/functions.sql; answer key: lab-5-solution)');

}
