-- Collections dashboard (Lab 4: UNNEST + GROUP BY -> $unwind + $group).
-- query_context = default:premiumpay.${SCOPE};  $from/$to = 'yyyy-mm-dd';  $f = minor-unit factor
SELECT SUBSTR(p.settledAt, 0, 10) AS day,
       p.market,
       p.method,
       COUNT(DISTINCT META(p).id) AS payments,
       IFMISSINGORNULL(SUM(ROUND(TONUMBER(a.amount) * $f)), 0) AS allocatedMinor,
       SUM(CASE WHEN a.fullyPaid = TRUE THEN 1 ELSE 0 END) AS invoicesPaid
FROM payments AS p
LEFT UNNEST p.allocations AS a
WHERE p.type = 'payment' AND p.status = 'SETTLED'
  AND p.settledAt >= $from AND p.settledAt < DATE_ADD_STR($to, 1, 'day')
GROUP BY SUBSTR(p.settledAt, 0, 10), p.market, p.method
ORDER BY day, p.market, p.method;
