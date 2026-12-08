/*
 * SQL++ statements issued by the Couchbase adapter (scope-relative: query_context is the
 * market scope, so `invoices` means premiumpay.<scope>.invoices). Kept in one place so the
 * labs can point at them and the SDK fake in test/fakes can recognise them.
 * Queries that may feed an update return keys only; the adapter then reads by KV to get a CAS.
 */
export const Q = {
  invoiceKeysByPolicy:
    "SELECT RAW META(i).id FROM invoices AS i WHERE i.type = 'invoice' AND i.policyNo = $1 ORDER BY i.dueDate, i.invoiceId",
  graceExpiredKeys:
    "SELECT RAW META(i).id FROM invoices AS i WHERE i.type = 'invoice' AND i.status IN ['OPEN', 'PARTIAL'] AND i.graceEndsAt < $1 ORDER BY i.graceEndsAt, i.invoiceId LIMIT $2",
  paymentKeysByPolicy:
    "SELECT RAW META(p).id FROM payments AS p WHERE p.type = 'payment' AND p.policyNo = $1 ORDER BY p.createdAt DESC, p.paymentId DESC LIMIT $2",
  ledgerByRef:
    "SELECT RAW l FROM ledger AS l WHERE l.type = 'ledger' AND l.refId = $1 ORDER BY l.postedAt, l.entryId",
  ledgerByPolicy:
    "SELECT RAW l FROM ledger AS l WHERE l.type = 'ledger' AND l.policyNo = $1 ORDER BY l.postedAt, l.entryId",
  outboxUnpublished:
    "SELECT RAW o FROM outbox AS o WHERE o.type = 'outbox' AND o.publishedAt IS NULL ORDER BY o.createdAt, o.eventId LIMIT $1",
  udfCalcInstallments: 'SELECT RAW calcInstallments($1)',
  udfAllocatePayment: 'EXECUTE FUNCTION allocatePayment($1, $2)',
  udfProRataRefund:
    'SELECT RAW ARRAY {"invoiceId": r.invoiceId, "refundMinor": proRataRefund(r.paidMinor, r.coverageFrom, r.coverageTo, r.cancelDate)} FOR r IN $1 END',
} as const;
