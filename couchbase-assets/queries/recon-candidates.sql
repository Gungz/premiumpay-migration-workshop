-- Settled payments and payouts in a value-date window. query_context = default:premiumpay.${SCOPE}
SELECT 'PAYMENT' AS kind, META(p).id AS k, p.paymentId AS id, p.gatewayRef AS reference, p.amount, SUBSTR(p.settledAt, 0, 10) AS valueDate
FROM payments AS p
WHERE p.type = 'payment' AND p.status = 'SETTLED' AND p.settledAt >= $from AND p.settledAt < DATE_ADD_STR($to, 1, 'day')
UNION ALL
SELECT 'PAYOUT' AS kind, META(c).id AS k, po.payoutId AS id, po.bankRef AS reference, po.amount, SUBSTR(po.settledAt, 0, 10) AS valueDate
FROM claims AS c UNNEST c.payouts AS po
WHERE c.type = 'claim' AND po.status = 'SETTLED' AND po.settledAt >= $from AND po.settledAt < DATE_ADD_STR($to, 1, 'day');
