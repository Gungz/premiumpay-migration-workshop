/*
 * Atlas Scheduled Trigger: lapseSweep            (replaces Eventing pp_grace_timers_<scope>, Lab 5)
 *   Schedule : every 5 minutes (Basic schedule type, or cron "0/5 * * * *")
 *   Config   : see DEFAULTS below. App Services (Values/Secrets) is end-of-life, so the function
 *              is self-contained: it reads Values when they exist and otherwise uses these
 *              constants. serviceName is your project's linked data source (the trigger template
 *              shows it, e.g. "pru" — no longer the historical "mongodb-atlas").
 *
 * Legacy: one Eventing timer per invoice, created at graceEndsAt + 1 day and cancelled when the
 * invoice is paid. Target: a sweep over the partial index open_grace { status, graceEndsAt }.
 * Same business rule as runLapseSweep() in node-ts/src/services/policies.ts:
 *   a policy lapses when an OPEN/PARTIAL invoice with outstanding > 0 is past its grace period;
 *   lapsedAt = first expired graceEndsAt + 1 day (00:00Z), so both designs give the same date.
 * When the runtime supports sessions each policy is lapsed in its own transaction; otherwise the
 * writes are guarded by the policy version check (CAS) and a deterministic outbox _id, so a
 * re-run after a partial write converges instead of duplicating the event. No BSON globals are used.
 */
exports = async function lapseSweep(asOfOverride) {
  const DEFAULTS = { serviceName: 'pru', markets: ['sg', 'id'], dbPrefix: 'premiumpay_' };
  const val = (k) => {
    try {
      const v = context.values.get(k);
      return v === undefined || v === null ? DEFAULTS[k] : v;
    } catch {
      return DEFAULTS[k]; // no Values runtime: use the constants above
    }
  };
  const DAY = 86400000;
  // The scheduled runtime may call the function with a truthy non-date argument (e.g. a trigger
  // event object): only a string timestamp is an override, anything else means "now".
  const arg = typeof asOfOverride === 'string' && asOfOverride ? asOfOverride : null;
  const now = arg ? new Date(arg) : new Date();
  const asOf = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const svc = context.services.get(val('serviceName'));
  if (!svc) throw new Error(`no linked data source "${val('serviceName')}": check the service name in the trigger template / Linked Data Sources`);
  const client = svc;
  const markets = val('markets');
  const prefix = val('dbPrefix');
  const lapsed = [];
  const useTx = typeof client.startSession === 'function';

  const lapseOne = async (db, policyNo, candidates, session) => {
    const sOpt = session ? { session } : undefined;
    const policies = db.collection('policies');
    const pol = await policies.findOne({ _id: policyNo }, sOpt);
    if (!pol || pol.status !== 'IN_FORCE') return;
    // re-check: a payment may have just settled some invoices
    const stillDue = [];
    for (const c of candidates) {
      const cur = await db.collection('invoices').findOne({ _id: c._id, status: { $in: ['OPEN', 'PARTIAL'] } }, sOpt);
      if (cur && Number(cur.outstanding.toString()) > 0 && cur.graceEndsAt < asOf) stillDue.push(cur);
    }
    if (stillDue.length === 0) return;
    const first = stillDue.reduce((a, b) => (b.graceEndsAt < a.graceEndsAt ? b : a));
    const lapsedAt = new Date(first.graceEndsAt.getTime() + DAY);
    // Deterministic id (the trigger runtime has no BSON globals): a re-run after a partial
    // write re-inserts the same event instead of duplicating it.
    const event = {
      _id: `PolicyLapsed:${policyNo}:${lapsedAt.toISOString()}`,
      type: 'PolicyLapsed',
      market: pol.market,
      aggregateId: policyNo,
      payload: { policyNo, invoiceId: stillDue[0]._id, lapsedAt: lapsedAt.toISOString() },
      createdAt: new Date(),
      publishedAt: null,
      schemaVersion: 2,
    };
    try { await db.collection('outbox').insertOne(event, sOpt); } catch (e) { if (!/E11000|duplicate/i.test(e.message)) throw e; }
    const r = await policies.updateOne(
      { _id: policyNo, version: pol.version, status: 'IN_FORCE' },
      { $set: { status: 'LAPSED', lapsedAt }, $inc: { version: 1 } },
      sOpt,
    );
    if (r.modifiedCount !== 1) {
      // a payment settled the arrears meanwhile: the policy must not be lapsed, drop the event
      await db.collection('outbox').deleteOne({ _id: event._id, publishedAt: null }, sOpt);
      return;
    }
    lapsed.push(policyNo);
  };

  for (const m of markets) {
    const db = client.db(prefix + m);
    const expired = await db.collection('invoices')
      .find({ status: { $in: ['OPEN', 'PARTIAL'] }, graceEndsAt: { $lt: asOf } })
      .sort({ graceEndsAt: 1, _id: 1 })
      .limit(1000)
      .toArray();
    const byPolicy = {};
    for (const inv of expired) {
      if (Number(inv.outstanding.toString()) <= 0) continue;
      (byPolicy[inv.policyNo] = byPolicy[inv.policyNo] || []).push(inv);
    }

    for (const policyNo of Object.keys(byPolicy).sort()) {
      if (useTx) {
        const session = client.startSession();
        try {
          await session.withTransaction(async () => { await lapseOne(db, policyNo, byPolicy[policyNo], session); });
        } finally {
          await session.endSession();
        }
      } else {
        await lapseOne(db, policyNo, byPolicy[policyNo], null);
      }
    }
  }
  return { asOf: asOf.toISOString().slice(0, 10), lapsed };
};
