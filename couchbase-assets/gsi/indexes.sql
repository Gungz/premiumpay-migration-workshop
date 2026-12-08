-- PremiumPay GSI definitions (per market scope; ${SCOPE} = sg | id). Created DEFERRED, then built together.
-- Legacy quirk kept on purpose: several collections hold more than one document type
-- (payments holds payment and idem:: records), so every index has a type predicate.

CREATE PRIMARY INDEX IF NOT EXISTS `#primary` ON `premiumpay`.`${SCOPE}`.`policies` WITH {"defer_build": true};
CREATE PRIMARY INDEX IF NOT EXISTS `#primary` ON `premiumpay`.`${SCOPE}`.`customers` WITH {"defer_build": true};

CREATE INDEX IF NOT EXISTS ix_inv_policy_due ON `premiumpay`.`${SCOPE}`.`invoices`(policyNo, dueDate, invoiceId)
  WHERE type = 'invoice' WITH {"defer_build": true};
CREATE INDEX IF NOT EXISTS ix_inv_open_grace ON `premiumpay`.`${SCOPE}`.`invoices`(status, graceEndsAt)
  WHERE type = 'invoice' AND status IN ['OPEN', 'PARTIAL'] WITH {"defer_build": true};
CREATE INDEX IF NOT EXISTS ix_inv_aging ON `premiumpay`.`${SCOPE}`.`invoices`(status, dueDate, outstanding, policyNo)
  WHERE type = 'invoice' WITH {"defer_build": true};

CREATE INDEX IF NOT EXISTS ix_pay_policy_created ON `premiumpay`.`${SCOPE}`.`payments`(policyNo, createdAt DESC)
  WHERE type = 'payment' WITH {"defer_build": true};
CREATE INDEX IF NOT EXISTS ix_pay_settled ON `premiumpay`.`${SCOPE}`.`payments`(status, settledAt, method)
  WHERE type = 'payment' WITH {"defer_build": true};

CREATE INDEX IF NOT EXISTS ix_claim_policy ON `premiumpay`.`${SCOPE}`.`claims`(policyNo, submittedAt DESC)
  WHERE type = 'claim' WITH {"defer_build": true};
CREATE INDEX IF NOT EXISTS ix_claim_payouts_settled ON `premiumpay`.`${SCOPE}`.`claims`
  (DISTINCT ARRAY p.settledAt FOR p IN payouts WHEN p.status = 'SETTLED' END)
  WHERE type = 'claim' WITH {"defer_build": true};

CREATE INDEX IF NOT EXISTS ix_ledger_policy ON `premiumpay`.`${SCOPE}`.`ledger`(policyNo, postedAt)
  WHERE type = 'ledger' WITH {"defer_build": true};
CREATE INDEX IF NOT EXISTS ix_ledger_ref ON `premiumpay`.`${SCOPE}`.`ledger`(refId) WHERE type = 'ledger' WITH {"defer_build": true};

BUILD INDEX ON `premiumpay`.`${SCOPE}`.`policies`(`#primary`);
BUILD INDEX ON `premiumpay`.`${SCOPE}`.`customers`(`#primary`);
BUILD INDEX ON `premiumpay`.`${SCOPE}`.`invoices`(ix_inv_policy_due, ix_inv_open_grace, ix_inv_aging);
BUILD INDEX ON `premiumpay`.`${SCOPE}`.`payments`(ix_pay_policy_created, ix_pay_settled);
BUILD INDEX ON `premiumpay`.`${SCOPE}`.`claims`(ix_claim_policy, ix_claim_payouts_settled);
BUILD INDEX ON `premiumpay`.`${SCOPE}`.`ledger`(ix_ledger_policy, ix_ledger_ref);
