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

---

## The seam: repository interfaces

Both adapters implement the same ports. The services, the API and the contract tests never know which one is running.

```code file=node-ts/src/ports.ts from="export interface DataStore {" to="}" title="node-ts/src/ports.ts"
```

:::info
Plain SDKs on both sides (Couchbase Node SDK 4.x, MongoDB Node driver 6.x). With Spring Data, the same refactor happens at the repository layer; the Java track uses the Couchbase Java SDK 3.x and the MongoDB Java driver 5.x.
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

---

## Atomic counters

:::compare
```code file=node-ts/src/adapters/couchbase/couchbaseStore.ts from="// Binary counter document in _default.control" lines=6 title="Couchbase: binary counter"
```
```code file=node-ts/src/adapters/mongodb/mongoStore.ts from="// Atomic $inc on a counters document" lines=7 title="MongoDB: findOneAndUpdate + $inc"
```
:::

The migration seeds `counters` with the exported values (`counters.json`), so invoice numbers continue without a gap or a duplicate.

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

---

## CAS → a `version` field

:::compare
```code file=node-ts/src/adapters/couchbase/couchbaseStore.ts from="private async kvReplace<T>" to="  }" title="Couchbase: replace with the CAS that was read"
```
```code file=node-ts/src/adapters/mongodb/mongoStore.ts from="const update = async <T>(e: EntityName, id: string, v: Doc): Promise<T> => {" to="    };" title="MongoDB: version in the filter, version + 1 in the document"
```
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

---

## SQL++ → aggregation: Policy 360 (NEST → `$lookup`)

:::compare
```code file=couchbase-assets/queries/policy360.sql from="SELECT p AS policy" title="policy360.sql"
```
```code file=node-ts/src/adapters/mongodb/pipelines.ts from="export function policy360Pipeline" to="}" title="policy360Pipeline"
```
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

:::checkpoint
`lab-4-solution` has the complete adapter: the same code as the slides.
:::
