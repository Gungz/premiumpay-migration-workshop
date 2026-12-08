-- Receivables aging (Lab 4: window functions -> $setWindowFields).
-- query_context = default:premiumpay.${SCOPE};  $asOf = 'yyyy-mm-dd';  $f = minor-unit factor (sg 100, id 1)
-- Aggregates used as window functions (COUNT/SUM OVER) need Enterprise Edition (Capella includes it).
WITH aged AS (
  SELECT i.invoiceId, i.policyNo,
         ROUND(TONUMBER(i.outstanding) * $f) AS outstandingMinor,
         DATE_DIFF_STR($asOf, i.dueDate, 'day') AS daysPastDue
  FROM invoices AS i
  WHERE i.type = 'invoice' AND i.status IN ['OPEN', 'PARTIAL'] AND TONUMBER(i.outstanding) > 0
),
bucketed AS (
  SELECT a.*,
         CASE WHEN a.daysPastDue <= 0 THEN 'CURRENT'
              WHEN a.daysPastDue <= 30 THEN '1-30'
              WHEN a.daysPastDue <= 60 THEN '31-60'
              WHEN a.daysPastDue <= 90 THEN '61-90'
              ELSE '90+' END AS `bucket`
  FROM aged AS a
)
SELECT b.`bucket`, b.invoiceId, b.policyNo, b.outstandingMinor, GREATEST(b.daysPastDue, 0) AS daysPastDue,
       ROW_NUMBER() OVER (PARTITION BY b.`bucket` ORDER BY b.outstandingMinor DESC, b.invoiceId) AS rn,
       COUNT(1) OVER (PARTITION BY b.`bucket`) AS bucketCount,
       SUM(b.outstandingMinor) OVER (PARTITION BY b.`bucket`) AS bucketTotalMinor
FROM bucketed AS b
ORDER BY b.`bucket`, rn;
-- The app keeps rn <= 3 per bucket. (Filtering on a window result needs one more SELECT level.)
