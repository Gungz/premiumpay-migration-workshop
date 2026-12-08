# Atlas assets (target design, plan section 2.5)

| Folder | Contents | Replaces |
|---|---|---|
| `validators/` | `$jsonSchema` for `payments`, `ledger_entries`, `invoices` (Decimal128 money, BSON dates, `version`, `schemaVersion`) | nothing: Couchbase has no server-side schema |
| `indexes/indexes.json` | ESR indexes per collection, each naming the GSI it replaces; TTL indexes on `expiresAt` | `couchbase-assets/gsi/indexes.sql`, collection max-ttl |
| `search/` | Atlas Search `pp_customers`, `pp_claims` | FTS `pp_customers_<scope>`, `pp_claims_<scope>` |
| `triggers/outboxRelay.js` | Database Trigger on `outbox` inserts, at-least-once delivery to the CRM | cURL from `pp_payment_settled` |
| `triggers/lapseSweep.js` | Scheduled Trigger, every 5 minutes | Eventing timers in `pp_grace_timers` |

Couchbase scopes map to databases: `premiumpay.sg.*` becomes `premiumpay_sg.*`, `premiumpay.id.*` becomes `premiumpay_id.*`.
Apply validators, indexes and search indexes with `npm run setup:atlas` in `node-ts/` (`tools/setup-atlas.ts`).
Create the triggers in the Atlas UI (App Services > Triggers) or with the Atlas CLI, pasting the function source.

`node-ts/test/atlas-triggers.test.ts` runs both trigger functions against the driver fake and checks they reach the same result as the app's `runLapseSweep()` and `relayOutbox()`.
