-- Policy 360 (Lab 4: NEST -> $lookup). query_context = default:premiumpay.${SCOPE}
-- ANSI JOIN and ANSI NEST only (lookup joins cannot be mixed with ANSI joins in one FROM clause).
SELECT p AS policy,
       c AS customer,
       ARRAY i FOR i IN IFMISSINGORNULL(invs, []) END AS invoices,  -- sorted by the app (ARRAY_SORT has no key selector)
       (SELECT RAW py FROM payments AS py
          WHERE py.type = 'payment' AND py.policyNo = p.policyNo
          ORDER BY py.createdAt DESC LIMIT 20) AS payments,
       (SELECT RAW cl FROM claims AS cl
          WHERE cl.type = 'claim' AND cl.policyNo = p.policyNo
          ORDER BY cl.submittedAt DESC) AS claims
FROM policies AS p
LEFT JOIN customers AS c ON META(c).id = p.customerId
LEFT NEST invoices AS invs ON invs.policyNo = p.policyNo AND invs.type = 'invoice'
WHERE META(p).id = $policyKey;
