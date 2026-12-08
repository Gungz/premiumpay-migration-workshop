/*
 * Eventing function: pp_recon_kickoff        (LEGACY design, migrated in Lab 5)
 * Source keyspace : premiumpay._default.control   (only needed to host the function)
 * Bindings        : app -> cURL binding to the PremiumPay API base URL
 * Setting         : timers enabled
 *
 * New in Couchbase Server 8.0: OnDeploy runs once when the function is deployed or
 * resumed. Here it registers a recurring daily timer, which used to need a "control
 * document" mutation to start.
 * The timer fires at 18:00 UTC (02:00 SGT / 01:00 WIB) and asks the API to reconcile
 * yesterday's bank statement for each market.
 * Target design: an Atlas Scheduled Trigger with CRON "0 18 * * *" (CRON is evaluated in UTC).
 */
function OnDeploy(action) {
  log('OnDeploy', action.reason); // "deploy" | "resume"
  // Re-creating a timer with the same reference replaces it, so this is safe on resume.
  scheduleNext();
}

function scheduleNext() {
  var now = new Date();
  var next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 18, 0, 0));
  if (next.getTime() <= now.getTime()) next = new Date(next.getTime() + 86400000);
  createTimer(ReconCallback, next, 'recon::daily', { scheduledFor: next.toISOString() });
}

function ReconCallback(ctx) {
  scheduleNext(); // re-arm first, so a failure below does not stop the schedule
  var statementDate = new Date(Date.parse(ctx.scheduledFor) - 86400000).toISOString().substr(0, 10);
  ['SG', 'ID'].forEach(function (market) {
    try {
      var r = curl('POST', app, { path: '/reconciliation/runs', headers: { 'Content-Type': 'application/json' },
        body: { market: market, statementDate: statementDate } });
      log('recon', market, statementDate, r.status);
    } catch (e) {
      log('recon kickoff failed', market, e);
    }
  });
}

function OnUpdate(doc, meta) {
  // Not used. Writing control::recon-now runs a reconciliation immediately (demo helper).
  if (meta.id === 'control::recon-now') ReconCallback({ scheduledFor: new Date(Date.now() + 86400000).toISOString() });
}
