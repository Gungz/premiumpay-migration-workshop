---
id: welcome
start: 09:00
end: 09:20
title: Welcome, objectives, PremiumPay tour
type: Slides + demo
kind: demo
summary: What we build today, how the day runs, and the legacy PremiumPay app running on Couchbase.
---
<!-- class: title -->
<!-- eyebrow: Hands-on workshop · application developers -->

# Migrating PremiumPay from Couchbase Server 8.0 to MongoDB Atlas

An insurance payments platform: premium collection, refunds, claim payouts, a double-entry ledger and bank reconciliation, in Singapore (SGD) and Indonesia (IDR).

:::image repo-qr qr title="Scan to clone the repository"
**github.com/Gungz/premiumpay-migration-workshop** — [github.com/Gungz/premiumpay-migration-workshop](https://github.com/Gungz/premiumpay-migration-workshop)
:::

About 35% slides, 65% labs. Bring questions about **your** application.

:::notes
- Welcome. Housekeeping: Wi-Fi, breaks at 10:30 and 15:00, lunch 12:00.
- Who has Couchbase in production? Which services: Eventing, Analytics, XDCR, Mobile? Note the answers; Module 5 trims to them.
- Everything we show is in one repository. The UI you are looking at is part of it (`workshop-ui/`).
:::

---

## By the end of today you will have

1. **Inventoried** a real Couchbase app: data, indexes, SQL++, UDFs, Eventing, FTS, expiry, concurrency patterns.
2. **Redesigned the data model** for MongoDB: `_id`, Decimal128 and Date types, collection split, embedding, schema validation.
3. **Migrated the data** with a repeatable export, transform, load and validate pipeline, including financial control totals.
4. **Refactored data access**: KV, sub-document, CAS, `getAndLock`, transactions, SQL++ to the MongoDB Query API.
5. **Rebuilt server-side logic**: UDFs as services, Eventing as Atlas Triggers, timers as Scheduled Triggers, FTS as Atlas Search.
6. Learned which Couchbase features have **no direct equivalent**, and what to do about each.
7. Seen a near-zero-downtime **CDC cutover with a rollback path** (instructor demo).

:::notes
The success criterion of every lab is the same: the shared contract test suite passes on MongoDB exactly as it does on Couchbase.
:::

---

## The day

:::live agenda
| Time | Session |
|---|---|
| 09:00 | Welcome and tour |
| 09:20 | Module 1: concept mapping |
| 10:00 | Lab 1: assess |
| 10:45 | Module 2: data modeling |
| 11:15 | Lab 2: target model |
| 13:00 | Lab 3: export, transform, load, validate |
| 13:50 | Module 3 + Lab 4: code refactor |
| 15:15 | Module 4 + Lab 5: server-side logic and search |
| 16:15 | Module 5: gaps, CDC cutover and rollback |
| 16:50 | Playbook, Q&A |
:::

Every lab has checkpoint branches (`lab-N-start`, `lab-N-solution`): if you fall behind, jump ahead and keep going.

:::notes
Consequence to land: nobody can see the whole day from one lab — the labs build on each other's outputs (Lab 1's inventory feeds Lab 2's worksheet; Lab 1's export feeds Lab 3). Falling behind is normal; the branches exist so it never becomes fatal. Point at the agenda clock in the footer: it compares against this table, so the room always knows whether to speed up.
:::

---

## PremiumPay: what the business does

:::compare
:::col Money in
- **Billing**: monthly, quarterly or annual installments from each policy's schedule
- **Collection**: card, bank transfer, virtual account, QR, with an `Idempotency-Key`
- **Gateway webhooks**: asynchronous `SETTLED` / `FAILED`
- **Allocation**: oldest invoice first; overpayment becomes policy credit
- **Grace, lapse, reinstatement**
:::
:::col Money out, and control
- **Refunds**: pro-rata on cancellation (a SQL++ UDF today)
- **Claim payouts**: approve, initiate, settle, reconcile
- **Double-entry ledger**: every movement balances
- **Bank reconciliation**: daily statement matching
- **Reporting and search**: policy 360, aging, collections, fuzzy search
:::
:::

The flows were chosen so that every migration concern shows up at least once.

:::notes
Consequence of the design: nothing here is exotic — but every flow forces one migration problem to surface: money as strings/floats (Decimal128), dd/MM/yyyy dates (Date), webhook replays (idempotency), grace timers (TTL/scheduler), refunds (server-side logic), ledger (audit + transactions). When an attendee asks "does MY app have this?", the answer is usually yes for at least two of these columns — that is the takeaway to hand them.
:::

---

## The PremiumPay architecture today

:::image architecture-today title="The PremiumPay architecture today"
The CRM call is best-effort cURL, the ledger is written by Eventing after the commit, and XDCR active-active has no direct Atlas equivalent — the consequences the migration has to close.
:::

:::notes
The "before" picture — walk it top to bottom: the API's services own the business logic; the DATABASE owns the server-side machinery (SQL++, UDFs, FTS, Eventing), and that ownership is what the migration changes. Point at the two flows with consequences: the CRM call is a best-effort cURL from Eventing (a crash between commit and handler = money moved, books did not), and the ledger is written by Eventing too — asynchronously, with a window. The bottom arrow (XDCR active-active to DR) has NO direct Atlas equivalent — that is a Module 5 decision, noted here so nobody is surprised later. This slide is the first of three pictures the customer takes home: today (this), the target (Module 1), and the path between them (Module 5).
:::

---

## One API, three backends

The services and the HTTP API never change. Only the repository layer does, chosen by one switch: `DATA_BACKEND`.

```code file=node-ts/src/app.ts from="export async function createStore" to="}" title="The cutover switch"
```

- **memory**: the reference model, used by unit tests and offline demos
- **couchbase**: the legacy app (Couchbase Node SDK 4.x)
- **mongodb**: the migrated app (MongoDB Node driver 6.x)

One HTTP **contract test suite** runs against any of them, and against the Java track. It is the gate for every lab and for the final cutover.

:::notes
Plain SDKs and drivers on purpose: no Spring Data, no Mongoose. The diff between the two adapters is the lesson.
:::

---

## Tour: the same request, Couchbase and MongoDB side by side

:::live tour
Start the UI (`cd workshop-ui && npm start`) to run the tour: three copies of the real API answer the same requests.
:::

:::notes
Click through: fixtures, invoices, pay, settle, replay. Point at:
- the key prefixes and `type` field on the Couchbase side, `_id` on the MongoDB side;
- `"annualPremium": "1840.50"` (a string) and `"outstanding": 1287.18` (a float) versus `Decimal128`;
- `"effectiveDate": "05/01/2026"`: 5 January, not 1 May;
- expiry shown as metadata on Couchbase, `expiresAt` on MongoDB;
- the replayed webhook: `DUPLICATE`, no second ledger posting.
Policy 360, aging and search run on the reference backend here; on real clusters they are SQL++ / FTS versus aggregation / Atlas Search (Lab 4, Lab 5).
:::

---

## Two interchangeable Couchbase environments

Every asset (bucket setup, indexes, UDFs, Eventing, FTS, data generator, apps) runs on both. Only the connection profile changes.

| | Option A · Capella | Option B · Enterprise Edition 8.0 |
|---|---|---|
| Where | Your personal free-tier cluster, plus one shared paid cluster | Instructor-hosted VM (4 vCPU / 16 GB), nothing on your laptop |
| Profile | `CB_PROFILE=capella`, `couchbases://`, CA certificate | `CB_PROFILE=ee`, `couchbase://<vm-ip>` |
| Eventing | Instructor demo on the shared cluster | Hands-on |
| `maxTTL`, ephemeral bucket | Shared cluster only | Hands-on |

:::option-a
Your free tier runs Data, Query, Index and Search. Settlement side effects run after commit in the app (`CB_SETTLEMENT_MODE=post-commit`), because the free tier has no Eventing.
:::
:::option-b
Your VM runs Data, Query, Index, Search and Eventing. The bucket has 0 replicas, so durable writes and transactions work on a single node.
:::

Choose your option in the top bar: the guide then shows only your call-outs.

:::notes
Consequences to make explicit: on Option A (free tier) there is NO Eventing service — the app emulates it in post-commit mode (ledger written just after commit, NOT atomically), and maxTTL/ephemeral buckets cannot be shown at all. On Option B the VM has 0 replicas: single-node durability semantics, and Eventing is hands-on. Either way the labs are identical — but attendees should know which behaviours they are seeing live versus emulated, because production has neither limitation.
:::

---

## How the labs work

- [ ] I can open this guide and see my Option (A or B) in the top bar
- [ ] My Couchbase profile is in `infra/env/` (`capella.env` or `ee.env`) and my Atlas profile in `infra/env/atlas.env`
- [ ] `cd node-ts && npm test` passes on my machine (Node 22.6 or later)
- [ ] I know my checkpoint branches: `lab-N-start` and `lab-N-solution`

```bash title="Pre-work check (Lab 0)"
node --version                     # v22.6 or later
cd node-ts && npm test             # unit tests, no cluster needed
npm run test:contract              # contract tests on the memory backend
```

```bash title="Seed your Couchbase cluster (Lab 0, after npm run setup)"
set -a; source infra/env/capella.env; set +a           # or ee.env (Option B)
cd data-generator
npm run generate -- --profile small --as-of today      # today's dataset: TTL documents still alive
npm run load:couchbase -- --profile small
```

:::tip
Stuck for more than five minutes? Check out the next `lab-N-start` branch and carry on. The labs build on the repository, not on your previous answers.
:::

:::notes
Consequences for the day: the pre-work check is not optional — `npm install` downloads the Couchbase native binary, and a broken toolchain costs an attendee the first lab. The seed MUST run with `--as-of today`: yesterday's dataset has already-expired TTL documents, so the idempotency/expiry traps silently disappear from Labs 1 and 3 — the most common "my lab output differs from my neighbour's" cause.
:::
