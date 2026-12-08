/*
 * Atlas Database Trigger: outboxRelay            (replaces the cURL calls in Eventing, Lab 5)
 *   Watch     : <db>.outbox   operation types: Insert
 *   Match     : { "fullDocument.publishedAt": null }
 *   Options   : Full Document = on, Event Ordering = on, Auto-Resume = on
 *   Config    : see DEFAULTS below. App Services (Values/Secrets) is end-of-life, so the function
 *               is self-contained: it reads Values when they exist and otherwise uses the constants
 *               here. serviceName is your project's linked data source (the trigger template shows
 *               it, e.g. "pru" — no longer the historical "mongodb-atlas"); crmUrl is your CRM
 *               stand-in (the function appends /events).
 *
 * The outbox row was written INSIDE the business transaction, so an event exists if and only if
 * the payment settled. Delivery is at-least-once: the CRM receives `eventId` and must dedupe.
 * Marking publishedAt is conditional, so a redelivered change event is a no-op.
 * The app's relayOutbox() (node-ts/src/services/outbox.ts) is the same logic for local runs.
 */
exports = async function outboxRelay(changeEvent) {
  const DEFAULTS = { serviceName: 'pru', crmUrl: 'https://crm.example/REPLACE-ME' };
  const val = (k) => {
    try {
      const v = context.values.get(k);
      return v === undefined || v === null ? DEFAULTS[k] : v;
    } catch {
      return DEFAULTS[k]; // no Values runtime: use the constants above
    }
  };
  const ev = changeEvent.fullDocument;
  if (!ev || ev.publishedAt !== null) return { skipped: true };
  const dbName = changeEvent.ns.db;
  const svc = context.services.get(val('serviceName'));
  if (!svc) throw new Error(`no linked data source "${val('serviceName')}": check the service name in the trigger template / Linked Data Sources`);
  const outbox = svc.db(dbName).collection('outbox');
  const crmUrl = val('crmUrl');

  const res = await context.http.post({
    url: `${crmUrl}/events`,
    headers: { 'Content-Type': ['application/json'], 'Idempotency-Key': [String(ev._id)] },
    body: { eventId: ev._id, type: ev.type, market: ev.market, aggregateId: ev.aggregateId, payload: ev.payload, createdAt: ev.createdAt },
    encodeBodyAsJSON: true,
  });
  if (res.statusCode >= 300) {
    // Throwing makes the trigger retry; after repeated failures it suspends and can be resumed.
    throw new Error(`CRM returned ${res.statusCode} for event ${ev._id}`);
  }
  const r = await outbox.updateOne({ _id: ev._id, publishedAt: null }, { $set: { publishedAt: new Date() } });
  return { published: r.modifiedCount === 1 };
};
