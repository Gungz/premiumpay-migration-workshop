/*
 * Eventing function: pp_grace_timers_<scope>      (LEGACY design, migrated in Lab 5)
 * Source keyspace : premiumpay.<scope>.invoices
 * Bindings        : invoices -> premiumpay.<scope>.invoices (read only)
 *                   policies -> premiumpay.<scope>.policies (read+write)
 *                   crm      -> cURL binding
 * Setting         : timers enabled (timer context <= 1 KB by default)
 *
 * One timer per open invoice, due the day after its grace period ends. Creating a timer
 * with the same reference replaces the previous one, and cancelTimer() removes it when
 * the invoice is paid or voided.
 * Couchbase fires timers at or after their due time (scan about every 7 s) and does not
 * guarantee their order.
 *
 * Atlas has no per-document timer. Target design: a Scheduled Trigger runs every few
 * minutes and queries {status: {$in: ['OPEN','PARTIAL']}, graceEndsAt: {$lt: today}}
 * over an index (atlas-assets/triggers/lapseSweep.js). lapsedAt is the same in both
 * designs: graceEndsAt + 1 day, at 00:00 UTC.
 */
function OnUpdate(doc, meta) {
  if (doc.type !== 'invoice') return;
  var open = (doc.status === 'OPEN' || doc.status === 'PARTIAL') && Number(doc.outstanding) > 0;
  if (!open) {
    cancelTimer(LapseCallback, meta.id); // no-op if none exists
    return;
  }
  var fire = new Date(Date.parse(doc.graceEndsAt.substr(0, 10) + 'T00:00:00Z') + 86400000);
  createTimer(LapseCallback, fire, meta.id, { invoiceKey: meta.id, policyKey: 'policy::' + doc.policyNo });
}

function LapseCallback(ctx) {
  var inv = couchbase.get(invoices, { id: ctx.invoiceKey });
  if (!inv.success) return;
  var d = inv.doc;
  if (!((d.status === 'OPEN' || d.status === 'PARTIAL') && Number(d.outstanding) > 0)) return;
  var lapsedAt = new Date(Date.parse(d.graceEndsAt.substr(0, 10) + 'T00:00:00Z') + 86400000).toISOString();

  for (var attempt = 0; attempt < 5; attempt++) {
    var p = couchbase.get(policies, { id: ctx.policyKey });
    if (!p.success || p.doc.status !== 'IN_FORCE') return;
    p.doc.status = 'LAPSED';
    p.doc.lapsedAt = lapsedAt;
    var r = couchbase.replace(policies, { id: ctx.policyKey, cas: p.meta.cas }, p.doc);
    if (r.success) {
      try {
        curl('POST', crm, { path: '/events', headers: { 'Content-Type': 'application/json' },
          body: { type: 'PolicyLapsed', policyNo: d.policyNo, invoiceId: d.invoiceId, lapsedAt: lapsedAt } });
      } catch (e) { log('crm notify error', d.policyNo, e); }
      return;
    }
    if (!(r.error && r.error.cas_mismatch)) { log('lapse failed', ctx.policyKey, r.error); return; }
  }
}
