-- PremiumPay SQL++ user-defined functions. Run once per market scope with query_context
-- set to the scope, e.g.  cbq ... -s "\SET -query_context 'default:premiumpay.sg';"
-- deploy-udfs.sh substitutes ${SCOPE}.

-- 1) Inline SQL++ UDF: pro-rata premium refund for one invoice on cancellation.
--    ROUND() in SQL++ for Couchbase Server rounds half to EVEN (banker's rounding).
--    The migrated domain service (node-ts/src/domain/refund.ts) keeps HALF_EVEN on purpose.
CREATE OR REPLACE FUNCTION proRataRefund(paidMinor, coverageFrom, coverageTo, cancelDate) {
  CASE
    WHEN paidMinor IS NOT VALUED OR paidMinor <= 0 THEN 0
    WHEN cancelDate >= coverageTo THEN 0
    WHEN cancelDate < coverageFrom THEN paidMinor
    ELSE ROUND(paidMinor * DATE_DIFF_STR(coverageTo, cancelDate, 'day')
               / (DATE_DIFF_STR(coverageTo, coverageFrom, 'day') + 1))
  END
};

-- 2) JavaScript library UDFs (library code in premiumpay_lib.js, uploaded per scope).
CREATE OR REPLACE FUNCTION calcInstallments(args)
  LANGUAGE JAVASCRIPT AS "calcInstallments" AT "premiumpay/${SCOPE}/premiumpay_lib";

CREATE OR REPLACE FUNCTION allocatePayment(policyNo, amountMinor)
  LANGUAGE JAVASCRIPT AS "allocatePayment" AT "premiumpay/${SCOPE}/premiumpay_lib";

-- 3) SQL++-managed JavaScript UDF (8.0): no separate library; the JS function name must match.
CREATE OR REPLACE FUNCTION graceEndsAt(dueDate, graceDays) LANGUAGE JAVASCRIPT AS
  "function graceEndsAt(dueDate, graceDays) { var t = Date.parse(dueDate.substr(0, 10) + 'T00:00:00Z') + graceDays * 86400000; return new Date(t).toISOString().substr(0, 10); }";

-- Smoke tests (expected values are asserted by tools/golden/capture-golden.ts):
--   EXECUTE FUNCTION proRataRefund(15338, '2026-11-05', '2026-12-04', '2026-11-19');   -- 7669
--   EXECUTE FUNCTION proRataRefund(15337, '2026-11-05', '2026-12-04', '2026-11-19');   -- 7668 (tie -> even)
--   EXECUTE FUNCTION graceEndsAt('2026-01-05', 31);                                     -- "2026-02-05"
--   SELECT RAW calcInstallments({"effectiveDate":"2026-01-05","frequency":"MONTHLY","dueDay":5,"graceDays":31,
--                                "annualPremiumMinor":184050,"throughPeriod":"2026-03","existingPeriods":[]});
