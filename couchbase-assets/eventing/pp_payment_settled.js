/*
 * Eventing function: pp_payment_settled_<scope>     (LEGACY design, migrated in Lab 5)
 * Source keyspace : premiumpay.<scope>.payments
 * Bindings        : ledger    -> premiumpay.<scope>.ledger     (read+write)
 *                   customers -> premiumpay.<scope>.customers  (read+write)
 *                   crm       -> cURL binding to the CRM / notification endpoint
 *
 * When a payment becomes SETTLED this function, asynchronously and outside the app's
 * transaction:
 *   1. writes the double-entry ledger lines for the settlement
 *   2. updates customer.lastPaymentAt (CAS-protected)
 *   3. notifies the CRM over cURL
 *
 * Teaching points:
 *   - Eventing cannot tell a create from an update, and it may coalesce rapid mutations,
 *     so every write here is idempotent (deterministic keys, "only move forward" checks).
 *   - Between the app's commit and this handler running, the ledger is behind the payment.
 *   - In the Atlas design, (1) and (2) move INTO the settlement transaction and (3) goes to
 *     an outbox + Database Trigger (atlas-assets/triggers/).
 * Ledger keys and amounts must match node-ts/src/domain/ledger.ts exactly (the contract
 * tests compare ledgers across backends).
 */
function OnUpdate(doc, meta) {
  if (doc.type !== 'payment' || doc.status !== 'SETTLED') return;
  var digits = doc.currency === 'IDR' ? 0 : 2;
  var f = Math.pow(10, digits);
  var toMinor = function (v) {
    var n = typeof v === 'string' ? Number(v) : v;
    return Math.round(n * f);
  };
  var fmt = function (minor) {
    return digits === 0 ? minor : Math.round(minor) / f;
  };

  var amount = toMinor(doc.amount);
  var allocated = 0;
  (doc.allocations || []).forEach(function (a) { allocated += toMinor(a.amount); });
  var credit = amount - allocated;
  var txnId = doc.paymentId + '-SETTLE';
  var lines = [['CASH_CLEARING', 'DR', amount], ['PREMIUM_RECEIVABLE', 'CR', allocated], ['POLICY_CREDIT', 'CR', credit]]
    .filter(function (l) { return l[2] !== 0; });

  for (var i = 0; i < lines.length; i++) {
    var entryId = txnId + '-' + (i + 1);
    var entry = {
      type: 'ledger', entryId: entryId, txnId: txnId, market: doc.market,
      account: lines[i][0], side: lines[i][1], amount: fmt(lines[i][2]), currency: doc.currency,
      refType: 'PAYMENT', refId: doc.paymentId, policyNo: doc.policyNo, postedAt: doc.settledAt
    };
    // insert-if-absent: a replayed mutation must not double-post
    var r = couchbase.insert(ledger, { id: 'ledger::' + entryId }, entry);
    if (!r.success && !(r.error && r.error.key_already_exists)) {
      log('ledger insert failed', entryId, r.error);
    }
  }

  // customer.lastPaymentAt only moves forward; retry on CAS mismatch
  for (var attempt = 0; attempt < 5; attempt++) {
    var c = couchbase.get(customers, { id: doc.customerId });
    if (!c.success) break;
    if (c.doc.lastPaymentAt && c.doc.lastPaymentAt >= doc.settledAt) break;
    c.doc.lastPaymentAt = doc.settledAt;
    var u = couchbase.replace(customers, { id: doc.customerId, cas: c.meta.cas }, c.doc);
    if (u.success) break;
    if (!(u.error && u.error.cas_mismatch)) { log('customer update failed', doc.customerId, u.error); break; }
  }

  // side effect: best effort, no retry queue (a lost notification is silently lost)
  try {
    var res = curl('POST', crm, {
      path: '/events',
      headers: { 'Content-Type': 'application/json' },
      body: { type: 'PaymentSettled', paymentId: doc.paymentId, policyNo: doc.policyNo, amount: doc.amount, currency: doc.currency }
    });
    if (res.status >= 300) log('crm notify status', res.status, doc.paymentId);
  } catch (e) {
    log('crm notify error', doc.paymentId, e);
  }
}
