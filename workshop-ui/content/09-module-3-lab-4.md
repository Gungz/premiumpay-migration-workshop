---
id: module-3-lab-4
start: 13:50
end: 15:00
title: "Module 3 + Lab 4: Code refactor"
type: Slides + hands-on
kind: lab
summary: KV, counters, sub-document, CAS, locks, transactions and SQL++ rewritten for the MongoDB Query API, behind the same repository interfaces.
---
<!-- class: title section -->
<!-- eyebrow: Module 3 + Lab 4 · 70 minutes -->

# Code refactor

The services do not change. The repositories do: KV, counters, sub-document, CAS, locks, transactions and SQL++, one by one.

:::notes
Consequence framing: because the services sit behind the repository seam, the refactor is a set of small, independent, testable swaps — the same request produces the same response on both databases. Without that seam, this module is a rewrite of the application; with it, the contract tests are the gate that says "the swap is faithful". This is the pattern to copy in the customer's codebase.
:::

---

## The seam: repository interfaces

Both adapters implement the same ports. The services, the API and the contract tests never know which one is running.

```code file=node-ts/src/ports.ts from="export interface DataStore {" to="}" title="node-ts/src/ports.ts"
```

```code file=node-ts/src/ports.ts from="export interface DataStore {" to="}" title="node-ts/src/ports.ts"
```

:::info
Plain SDKs on both sides (Couchbase Node SDK 4.x, MongoDB Node driver 6.x). With Spring Data, the same refactor happens at the repository layer; the Java track uses the Couchbase Java SDK 3.x and the MongoDB Java driver 5.x.
:::

:::notes
Consequence: the seam is what makes the migration REVERSIBLE and testable — the contract suite runs unchanged against both databases, so "the refactor is faithful" is a machine-checked statement, not an opinion. In the customer's codebase, if data access is scattered (no repository boundary), this seam must be built FIRST — it is the single highest-leverage preparation for any database migration, and it is invisible in demos until the day it saves the project.
:::

---

## KV get → `findOne` on `_id`

:::compare
```code file=node-ts/src/adapters/couchbase/couchbaseStore.ts from="private async kvGet<T>" to="  }" title="Couchbase: get by key"
```
```code file=node-ts/src/adapters/mongodb/mongoStore.ts from="const get = async <T>(e: EntityName, id: string)" lines=1 title="MongoDB: findOne by _id"
```
:::

- The key prefix disappears (`policy::SG-POL-000123` → `{ _id: 'SG-POL-000123' }`)
- "Not found" is an exception on Couchbase and `null` on MongoDB
- The market picks the database, exactly as it picked the scope

:::notes
The first refactor establishes the method: same repository interface, new adapter, services untouched — slide 2's seam earning its keep.

Walk the bullets with stories: (1) the prefix was metadata (module 1) — MongoDB moves identity into the document, so the convention dies with the migration. (2) Couchbase is error-driven (`DocumentNotFoundError`), MongoDB value-driven (`null`) — but the ADAPTER normalizes it (`kvGet` catches and returns null), so the service layer reads identically: semantics change, business logic does not. (3) marketOf() picking the database is the scope choice by another name — and the reason a single-database + zone-sharding future stays open.

Ask the room: "what else hides behind this innocent read?" — the write token: the Couchbase read returns the CAS, the MongoDB read carries the version. Either way the READ is what authorizes the WRITE (two slides ahead).

Bridge: "reads were the warm-up — now the writes that cannot be naive, starting with invoice numbers: a binary counter in `_default.control`."
:::

---

## Atomic counters

:::compare
```code file=node-ts/src/adapters/couchbase/couchbaseStore.ts from="// Binary counter document in _default.control" lines=6 title="Couchbase: binary counter"
```
```code file=node-ts/src/adapters/mongodb/mongoStore.ts from="// Atomic $inc on a counters document" lines=7 title="MongoDB: findOneAndUpdate + $inc"
```
:::

The migration seeds `counters` with the exported values (`counters.json`), so invoice numbers continue without a gap or a duplicate.

:::notes
Both sides are atomic single-document operations — no lock needed, which is the point to make. Couchbase: a BINARY counter document in `_default.control` (not JSON — invisible to cbexport, and on Capella stored JSON-format, so read it with a plain `get`, not `RawBinaryTranscoder`). MongoDB: `findOneAndUpdate` with `$inc`, `upsert: true` and `returnDocument: 'after'` — the increment and the read of the new value are one operation.

The seeding is the migration story: the exported `counters.json` becomes `counters` documents, so the first invoice generated on Atlas CONTINUES the legacy numbering — stage 11's checkbox "invoice numbers above `counter::invoice::SG`" proves no gap, no duplicate.
:::

---

## Sub-document operations → update operators

Couchbase `mutateIn` changes several paths atomically without sending the whole document. The MongoDB equivalent is one `updateOne` with update operators.

:::compare
```js title="Couchbase SDK: mutateIn"
await policies.mutateIn('policy::SG-POL-000123', [
  couchbase.MutateInSpec.arrayPrepend('recentPayments', entry),
  couchbase.MutateInSpec.increment('paymentCount', 1),
  couchbase.MutateInSpec.replace('outstanding', 1287.18),
], { cas });
```
```js title="MongoDB driver: one update, several operators"
await policies.updateOne(
  { _id: 'SG-POL-000123', version },
  {
    $push: { recentPayments: { $each: [entry], $position: 0, $slice: 5 } },
    $inc: { paymentCount: 1, version: 1 },
    $set: { outstanding: Decimal128.fromString('1287.18') },
  },
);
```
:::

:::tip
PremiumPay settles a payment inside a transaction that already reads the policy, so both adapters replace the whole policy there. Use update operators where you change a few fields without reading the document first: they are atomic on a single document, with no transaction needed.
:::

:::notes
The mapping is one mutateIn path per update operator: `arrayPrepend` → `$push` with `$position: 0`, `increment` → `$inc`, `replace` → `$set`. Two details carry design weight: `$slice: 5` bounds `recentPayments` in the SAME write — the lab-2 "bounded embed" rule enforced by the update itself — and `$inc: { version: 1 }` rides along with the data change, which is what makes the version filter on the next write work. Note what is NOT here: no read-before-write, no lost update — a single update is atomic.
:::

---

## CAS → a `version` field

:::compare
```code file=node-ts/src/adapters/couchbase/couchbaseStore.ts from="private async kvReplace<T>" to="  }" title="Couchbase: replace with the CAS that was read"
```
```code file=node-ts/src/adapters/mongodb/mongoStore.ts from="const update = async <T>(e: EntityName, id: string, v: Doc): Promise<T> => {" to="    };" title="MongoDB: version in the filter, version + 1 in the document"
```
:::

:::notes
Module 1's CAS slide, now in code. The version filter IS the compare-and-set: `replaceOne({ _id, version }, …)` — `matchedCount: 1` means nobody intervened; `0` means stale, and the adapter re-reads to distinguish not-found, claim-lease conflicts (`LockedError`) and concurrent modification (`ConcurrencyError`). The service layer retries via `withConflictRetry` — the same loop it used around CAS mismatches on Couchbase. No history is kept on either side; the number exists only to detect lost updates. On `lab-4-start` this is one of the methods the attendees implement.
:::

---

## getAndLock → a lease

:::compare
```code file=node-ts/src/adapters/couchbase/couchbaseStore.ts from="lockForPayout: async (claimId, seconds) => {" lines=10 title="Couchbase: pessimistic lock, 30 s maximum"
```
```code file=node-ts/src/adapters/mongodb/mongoStore.ts from="lockForPayout: session" lines=19 title="MongoDB: claim a lease with findOneAndUpdate"
```
:::

A lease is an ordinary field: visible in the document, expiring by time, and released by its holder's update.

:::notes
Why a lease and not a lock API: MongoDB has no `getAndLock` — and a lease is arguably better: it is VISIBLE (you can see who holds it and until when, in the document), it expires by TIME even if a worker dies (no stuck locks), and it is released by the holder's own update. The claim: `findOneAndUpdate` on `{ lease: null } or expired` with the new token — atomic, first writer wins; losers get `LockedError`, not a block. The `seconds` cap (`Math.min(seconds, 30)`) mirrors the getAndLock maximum. The contract test that proves it: "a second worker cannot pay twice". On `lab-4-start`: also attendee work.
:::

---

## See both, live

:::live concurrency
Run `cd node-ts && npm test`: the adapter tests run the same CAS and lock scenarios.
:::

:::notes
Point out: both adapters surface the same application error (409 CONCURRENT_MODIFICATION / RESOURCE_LOCKED), so the service code and the API contract do not change.
:::

---

## Transactions

:::compare
```code file=node-ts/src/adapters/couchbase/couchbaseStore.ts from="async transaction<T>(fn: (tx: TxRepositories) => Promise<T>): Promise<T> {" to="  }" title="Couchbase: cluster.transactions().run"
```
```code file=node-ts/src/adapters/mongodb/mongoStore.ts from="async transaction<T>(fn: (tx: TxRepositories) => Promise<T>): Promise<T> {" to="  }" title="MongoDB: session.withTransaction"
```
:::

| | Couchbase | MongoDB |
|---|---|---|
| Isolation | read committed | snapshot (`readConcern: snapshot`) |
| Durability | durability level (bucket needs replicas, or 0 replicas on one node) | `writeConcern: majority` |
| Retry | the lambda is retried on conflict | `withTransaction` retries on `TransientTransactionError` |
| Rule | no side effects inside | no side effects inside |

:::notes
Consequences of the behaviour change (the warn from module 1, now concrete): retry handling must key on `TransientTransactionError`, not on Couchbase error codes — code that catches Couchbase conflicts silently stops retrying on MongoDB. Snapshot vs read-committed changes what concurrent transactions can see — business rules that depended on read committed semantics need re-verification. The rule that does NOT change, and must be stated twice: no side effects inside the transaction — the outbox (Lab 5) exists precisely because a side effect inside the transaction is either un-atomic or un-rollbackable.
:::

---

## SQL++ → aggregation: Policy 360 (NEST → `$lookup`)

:::compare
```code file=couchbase-assets/queries/policy360.sql from="SELECT p AS policy" title="policy360.sql"
```
```code file=node-ts/src/adapters/mongodb/pipelines.ts from="export function policy360Pipeline" to="}" title="policy360Pipeline"
```
:::

:::notes
Consequence: the SQL++ NEST/JOIN becomes `$lookup` stages — functionally equivalent, but the read happens on the operational cluster, so the consequence of Module 2's index design shows up HERE: an unindexed `foreignField` turns every 360 view into a collection scan per lookup. On Couchbase the same risk existed but was hidden behind the query service's index selection; on Atlas, `$lookup` performance is a direct function of the indexes chosen in Lab 2.
:::

---

## SQL++ → aggregation: aging (window functions → `$setWindowFields`)

:::compare
```code file=couchbase-assets/queries/aging.sql from="WITH aged AS (" title="aging.sql"
```
```code file=node-ts/src/adapters/mongodb/pipelines.ts from="export function agingPipeline" to="}" title="agingPipeline"
```
:::

---

## SQL++ → aggregation: collections dashboard (UNNEST + GROUP BY → `$unwind` + `$group`)

:::compare
```code file=couchbase-assets/queries/collections.sql from="SELECT SUBSTR" title="collections.sql"
```
```code file=node-ts/src/adapters/mongodb/pipelines.ts from="export function collectionsPipeline" to="}" title="collectionsPipeline"
```
:::

:::notes
Consistency: GSI is updated asynchronously, so the legacy app's read-after-payment views need `scan_consistency=request_plus` (or polling: the contract tests poll the legacy side). MongoDB indexes are updated with the write; primary reads see your own writes.
:::

---

## Lab 4 · Your turn

On `lab-4-start`, the MongoDB adapter has the KV and transaction methods stubbed out.

1. Implement the repositories in `node-ts/src/adapters/mongodb/mongoStore.ts` behind the interfaces in `ports.ts`:
   - [ ] policies, invoices, payments: `get`, `insert`, `update` with the `version` filter
   - [ ] claims: `lockForPayout` and `unlock` with a lease
   - [ ] counters: `next` with `$inc`
   - [ ] `transaction()` with `withTransaction`
2. Port the three read models in `pipelines.ts`:
   - [ ] Policy 360: `$lookup`
   - [ ] Aging: `$setWindowFields`
   - [ ] Collections dashboard: `$unwind` + `$group`
3. Run the tests:

```bash
cd node-ts
npm test                                                   # adapter tests against the driver stand-in
set -a; source ../infra/env/atlas.env; set +a              # MONGODB_URI, MONGODB_DB_PREFIX
DATA_BACKEND=mongodb npm run test:contract                 # the gate: the same suite as Couchbase
```

- [ ] The contract tests pass on MongoDB

:::option-a
Compare with the legacy app: `CB_PROFILE=capella`, `set -a; source ../infra/env/capella.env; set +a`, then `DATA_BACKEND=couchbase npm run test:contract`.
:::
:::option-b
Compare with the legacy app: `set -a; source ../infra/env/ee.env; set +a`, then `DATA_BACKEND=couchbase npm run test:contract`.
:::

### Side by side: the same API on both backends

Run one process per backend (separate terminals, one profile each — profiles leak `CB_*`/`MONGODB_*` into whatever runs next):

```bash
# terminal 1 (repo root)
set -a; source infra/env/capella.env; set +a; cd node-ts; PORT=8081 npm run start:couchbase   # http://localhost:8081
# terminal 2 (repo root)
set -a; source infra/env/atlas.env; set +a; cd node-ts; PORT=8080 npm run start:mongodb       # http://localhost:8080
```

Then the same request against both, and `/health` shows which is which:

```bash
curl -s localhost:8081/health    # backend=couchbase  settlementMode=post-commit
curl -s localhost:8080/health    # backend=mongodb    settlementMode=in-transaction
curl -s localhost:8081/policies/SG-POL-000123/360 | head -c 400; echo
curl -s localhost:8080/policies/SG-POL-000123/360 | head -c 400; echo
```

The API URL is always local; the backend is chosen by the profile, not the URL.

:::checkpoint
`lab-4-solution` has the complete adapter: the same code as the slides.
:::

:::notes
Consequence for the room: the contract tests are the gate — "the same suite passes on MongoDB as on Couchbase" is the objective definition of a faithful refactor. On `lab-4-start` the stubs throw loud "lab 4: implement …" errors, so failures guide the work. The side-by-side demo (two terminals, 8080/8081) is the payoff: the same request, answered identically by the legacy and the migrated app — that is the moment the customer sees the cutover becoming routine rather than a leap of faith.
:::
