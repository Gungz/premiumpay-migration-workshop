import type { AgingBucketName } from './types.ts';

export const AGING_BUCKETS: AgingBucketName[] = ['CURRENT', '1-30', '31-60', '61-90', '90+'];
export const AGING_TOP_N = 3;

/** Same CASE expression as the SQL++ query and the $switch in the aggregation. */
export function agingBucketOf(daysPastDue: number): AgingBucketName {
  if (daysPastDue <= 0) return 'CURRENT';
  if (daysPastDue <= 30) return '1-30';
  if (daysPastDue <= 60) return '31-60';
  if (daysPastDue <= 90) return '61-90';
  return '90+';
}
