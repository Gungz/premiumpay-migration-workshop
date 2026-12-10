---
id: module-4-lab-5
start: 15:15
end: 16:15
title: "Module 4 + Lab 5: Server-side logic and search"
type: Slides + hands-on
kind: lab
summary: UDFs become domain services with golden parity tests, Eventing becomes transactions plus Atlas Triggers, timers become Scheduled Triggers, FTS becomes Atlas Search.
---
<!-- class: title section -->
<!-- eyebrow: Module 4 + Lab 5 · 60 minutes -->

# Server-side logic and search

UDFs to services, Eventing to Triggers, timers to Scheduled Triggers, FTS to Atlas Search.

:::notes
Consequence framing: this is where the migration stops being mechanical — server-side logic has no lift-and-shift path, so it becomes APPLICATION CODE: versioned, tested, deployed like any other service. The customer's consequence: logic that used to change with a bucket deployment now needs a release process. That is a governance change, and it is the price for testability and parity proofs.
:::

---

## Where each piece of logic goes

| Couchbase construct | PremiumPay | Atlas design |
|---|---|---|
| Inline SQL++ UDF | `proRataRefund()` | pure function in the domain service |
| JavaScript library UDF (with embedded SQL++) | `calcInstallments()`, `allocatePayment()` | domain service + repository calls. **Not** `$function` |
| Eventing `OnUpdate`, core writes | ledger and customer update on `SETTLED` | inside the **application transaction** |
| Eventing `OnUpdate`, side effects (cURL) | notify the CRM | **outbox** document + Atlas **Database Trigger** |
| Eventing per-document timer | grace period → lapse | **Scheduled Trigger** + indexed `graceEndsAt` query |
| `OnDeploy` + recurring timer (new in 8.0) | daily reconciliation kickoff | Scheduled Trigger, CRON in UTC |
| FTS index + match query | fuzzy customer and claim search | **Atlas Search** index + `$search` |

:::notes
Consequence of the table as a whole: "core writes" move INTO the transaction (stronger than today — no window), "side effects" move OUT (at-least-once, dedupe required), timers become a sweep (minute granularity, not seconds), and search logic becomes application code. Every row also has a GOVERNANCE consequence: server-side logic that deployed with the bucket now ships with the application release process — the room should see this as the price of testability, and plan their release accordingly.
:::

:::warn
Server-side JavaScript in queries (`$function`, `$accumulator`, `$where`) is deprecated as of MongoDB 8.0 ([MongoDB docs](https://www.mongodb.com/docs/v8.0/reference/operator/query/where/)). Logic moves to the application, where it is versioned, tested and deployed like any other code.
:::

---

## Inline SQL++ UDF → a pure function

:::compare
```code file=couchbase-assets/udf/functions.sql from="CREATE OR REPLACE FUNCTION proRataRefund" to="};" title="Legacy: inline SQL++ UDF"
```
```code file=node-ts/src/domain/refund.ts from="export function proRataRefundMinor(" to="}" title="Target: domain service"
```
:::

SQL++ `ROUND()` rounds half to **even**. The service keeps half-even on purpose: a migration must not change refunds silently. Changing the rounding rule is a business decision, not a refactor.

:::notes
Consequence of the rounding choice: SQL++ ROUND is half-EVEN, JavaScript `Math.round` is half-UP — a naive port changes the refund on every tie, one cent at a time, in the customer's favour or against. This is the classic migration bug that passes functional tests and reaches the regulator. The golden file makes the difference impossible to miss: the parity test compares the ported service against Couchbase's own captured outputs, row by row.
:::

---

## Prove it: golden parity

Capture the legacy outputs on Couchbase (`EXECUTE FUNCTION`), then hold the new code to them in a unit test. The JavaScript library UDF runs unchanged in a sandbox next to the domain service.

:::live golden
Run `cd node-ts && npm test` (test/golden-parity.test.ts).
:::

:::notes
Consequence: the golden file was CAPTURED FROM YOUR COUCHBASE (stage 7 of the dry run) — it is the legacy system's own answer sheet, not a hand-written expectation. The parity test proves the ported service reproduces it exactly. In the customer's migration, "capture from the source system" is the pattern: any business rule you port must be compared against the legacy engine's real outputs over a parameter grid, not against a few hand-picked examples.
:::

```bash title="Capture the golden file from your cluster (once, before the migration)"
cd node-ts
npm run golden:capture -- --profile ee         # or --profile capella
```

---

## Eventing `OnUpdate`: what it does today

```code file=couchbase-assets/eventing/pp_payment_settled.js from="function OnUpdate(doc, meta) {" lines=2 title="pp_payment_settled.js: fires on every payment mutation"
```

```code file=couchbase-assets/eventing/pp_payment_settled.js from="// side effect: best effort" lines=8 title="…and calls the CRM over cURL"
```

- **Asynchronous**: between commit and handler, the ledger is behind the payment
- **Coalesced**: rapid mutations may arrive as one; a create looks like an update
- **cURL**: no retry queue, and replays call the CRM again

:::notes
Consequence of the legacy design being shown here: today, a crash between the payment commit and the Eventing handler leaves a settled payment with NO ledger entry and NO CRM call — money moved, books did not. Coalescing means rapid mutations can skip intermediate states. This is not an edge case: it is the state the business is in during every Eventing lag. The next slide's transaction + outbox design exists to close exactly this window.
:::

---

## Split it: core writes in the transaction, side effects through an outbox

1. The settlement transaction writes the payment, invoices, policy, **ledger** and an **outbox** event together, atomically.
2. An Atlas **Database Trigger** on `outbox` inserts posts the event to the CRM with an `Idempotency-Key`.

```code file=atlas-assets/triggers/outboxRelay.js from="exports = async function outboxRelay" title="atlas-assets/triggers/outboxRelay.js"
```

:::info
Database Triggers need a dedicated cluster (not Flex), and each one uses a change stream ([Database Triggers](https://www.mongodb.com/docs/atlas/atlas-ui/triggers/database-triggers/)).
:::

:::notes
Consequence of the outbox design: the side effect is no longer best-effort — the event exists IF AND ONLY IF the payment settled (same transaction), and delivery becomes at-least-once with an Idempotency-Key the CRM must dedupe on. The cost to be honest about: the CRM now receives EVERY event (including redeliveries) and MUST implement the dedupe — at-least-once shifts the exactly-once burden from the database to the receiver. That is the trade, and it is a good one: idempotent receivers are testable; lost ledger entries are not.
:::

:::warn
Atlas App Services (Device Sync, Hosting, **Values/Secrets**) is end-of-life; Database and Scheduled **Triggers remain supported** in the Atlas UI. That is why the trigger functions carry their configuration inline (`DEFAULTS`) instead of reading Values. For new development MongoDB points at change-stream workers — which is what the app's own `relayOutbox()` (`node-ts/src/services/outbox.ts`) already is: the outbox design keeps the relay swappable (trigger, worker, or Kafka consumer) without touching the transaction.
:::

---

## At-least-once, both sides

:::live replay
Run `cd node-ts && npm test` (test/eventing-parity.test.ts and test/atlas-triggers.test.ts).
:::

:::notes
Neither platform delivers exactly once. What changes: the ledger moves into the transaction (no window, no replay risk), and the side effect carries a stable event id so the receiver can deduplicate.
:::

---

## Timers → a Scheduled Trigger over an index

:::compare
```code file=couchbase-assets/eventing/pp_grace_timers.js from="function OnUpdate(doc, meta) {" to="}" title="Legacy: one timer per open invoice"
```
```code file=atlas-assets/triggers/lapseSweep.js from="const expired = await db.collection('invoices')" lines=5 title="Target: a sweep every 5 minutes (index open_grace)"
```
:::

- Atlas has no per-document timer. A sweep every few minutes queries `{ status: OPEN|PARTIAL, graceEndsAt < today }`
- Couchbase scans timers about every 7 s and does not guarantee their order ([Eventing timers](https://docs.couchbase.com/server/current/eventing/eventing-timers.html))
- Both designs lapse the same policy on the same date (`graceEndsAt` + 1 day): the test proves it

:::notes
Consequences: (1) lapse granularity becomes the sweep interval (5 min) — a policy can stay IN_FORCE up to 5 minutes past its lapse date; the business must accept that window (it is still more orderly than Couchbase's 7 s scan with no order guarantee). (2) The sweep needs the partial index `open_grace` or it scans all invoices every 5 minutes — a background job that DDoSes your own cluster is a real operational risk. (3) The same-date proof (the test) matters because lapse dates drive reinstatement windows and dunning — a one-day drift changes customer outcomes.
:::

---

## `OnDeploy` + recurring timer → CRON

:::compare
```code file=couchbase-assets/eventing/pp_recon_kickoff.js from="function OnDeploy(action) {" lines=12 title="Legacy (8.0): register a daily timer on deploy"
```
:::col Target: Scheduled Trigger
- Schedule type **Advanced**, CRON `0 18 * * *`
- CRON is evaluated in **UTC**: 18:00 UTC is 02:00 SGT and 01:00 WIB
- The function calls the same API: `POST /reconciliation/runs` per market
- No timer state to re-arm, nothing to lose on undeploy ([Scheduled Triggers](https://www.mongodb.com/docs/atlas/atlas-ui/triggers/scheduled-triggers/))

:::notes
Consequence: CRON is evaluated in UTC — 18:00 UTC is 02:00 SGT / 01:00 WIB, so the daily recon run happens overnight in Singapore, which is desired — but a "18:00 local" assumption would run it at 10:00 SGT, mid-day. Timezone mistakes in schedules are silent: nothing fails, the job just runs at the wrong time — the recon cutoff then mismatches the bank statement date. Also: the legacy OnDeploy timer had to RE-ARM itself on deploy (state to lose); a Scheduled Trigger has none — one less stateful thing to migrate.
:::
:::
:::

---

## FTS → Atlas Search

:::compare
```code file=couchbase-assets/fts/pp_customers_sg.json from='"sg.customers": {' lines=18 title="Legacy: FTS index pp_customers_sg (excerpt)"
```
```code file=atlas-assets/search/pp_customers.json title="Target: Atlas Search index pp_customers"
```
:::

```code file=node-ts/src/adapters/mongodb/pipelines.ts from="export function searchStage" to="}" title="The FTS match query (fuzziness 1, AND) as $search compound.must"
```

:::notes
Consequence of the mapping: FTS's index-side analyzers became Atlas Search's index definition (claimType → type, per-field analyzers — the test "Atlas Search fields mirror the Couchbase FTS fields" pins it), and the match query became application code. Behaviour to verify, not assume: fuzzy matching (maxEdits 1, prefixLength 1) finds "minh" for "ming" but the scoring order can differ from FTS — search quality should be validated with the business, not assumed identical because the endpoints answer.
:::

---

## Lab 5 · Your turn

1. **Observe Eventing**
   :::option-a
   Watch the instructor's walkthrough on the shared cluster: a `SETTLED` payment fires `OnUpdate`, a grace timer lapses a policy, `OnDeploy` registers the recon timer.
   :::
   :::option-b
   ```bash
   cd node-ts
   npm run deploy:eventing -- --profile ee       # deploys pp_payment_settled, pp_grace_timers, pp_recon_kickoff
   ```
   Then settle a payment through the API and watch the ledger appear a moment later.
   :::
   - [ ] I can name the window between the payment commit and the ledger write, and what closes it on Atlas
2. **Port the UDFs** in `node-ts/src/domain/` (`refund.ts`, `billing.ts`) and pass the parity tests:
   - [ ] `npm test` passes, including `golden-parity.test.ts`
3. **Deploy the Atlas Triggers** (Atlas UI > Triggers, or the Atlas CLI), pasting the function source and editing the `DEFAULTS` constants at the top of each file:
   - [ ] `outboxRelay`: Database Trigger, `outbox`, Insert, full document on, `crmUrl` set to your CRM stand-in (inline — Values are EOL)
   - [ ] `lapseSweep`: Scheduled Trigger, every 5 minutes (defaults for `markets` and `dbPrefix` suffice)
4. **Search**: the Atlas Search indexes come with `npm run setup:atlas`. Rewrite the two search endpoints with `$search`.
   - [ ] `DATA_BACKEND=mongodb npm run test:contract` passes, including search

:::checkpoint
`lab-5-solution` has the domain services, the trigger functions and the search pipelines.
:::

:::notes
Consequence to close the lab with: after this lab, the migrated app no longer depends on ANY Couchbase-specific server-side machinery — UDFs, Eventing, timers and FTS are all application code or Atlas services. That is what makes the eventual cutover a DATA move (Module 5) instead of a logic move: the remaining question is only how to get the data across without a long outage.
:::

:::notes
The trigger configuration (watch, match, options) is in the header comment of each file in atlas-assets/triggers/. Config is inline (`DEFAULTS`), since App Services Values are end-of-life: `serviceName` is your project's linked data source (the trigger template shows it, e.g. `pru` — not the historical `mongodb-atlas`), `crmUrl` the CRM stand-in for `outboxRelay`.
:::
