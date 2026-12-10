---
id: module-1
start: 09:20
end: 10:00
title: "Module 1: Concept mapping"
type: Slides
kind: session
summary: Cluster, bucket, scope, collection, key, CAS, expiry and services, mapped to Atlas.
---
<!-- class: title section -->
<!-- eyebrow: Module 1 · 40 minutes -->

# Concept mapping

Cluster, bucket, scope, collection, key, CAS, expiry and services: what each becomes on MongoDB Atlas, and where the mapping is not one to one.

:::notes
Set the expectation for the module: most concepts map, three do not (Analytics, XDCR, Mobile — Module 5). The consequence for the customer: the mapping is 80% mechanical, 20% design decisions — and the 20% is where migration projects fail.
:::

---

## Topology and services

| Couchbase Server 8.0 | MongoDB Atlas | Notes |
|---|---|---|
| Cluster of nodes, services placed per node (MDS) | Cluster = replica set (or shards of replica sets) | Atlas manages nodes, upgrades, backups |
| Data service (KV, vBuckets, replicas) | Storage engine on every node, replicas by replica set | 1 primary per shard takes writes |
| Query + Index services (SQL++, GSI) | Query engine + indexes on the same nodes | Indexes update **synchronously** with the write |
| Search service (FTS) | **Atlas Search** (`$search`) | Lab 5 |
| Eventing service | **Atlas Triggers**, change streams | Lab 5 |
| Analytics service | Analytics nodes, Atlas Charts, Data Federation | Gap register, Module 5 |
| XDCR | Multi-region cluster, Global Clusters | Gap register |

:::notes
Key message: on Atlas you do not place services on nodes. The trade-off: no independent scaling of "index nodes", but no eventually consistent indexes either.
:::

---

## The target architecture on Atlas

:::image architecture-target title="The target architecture on Atlas"
Same API, same services behind the repository seam; the ledger moves inside the transaction, the CRM becomes at-least-once via the outbox, and server-side machinery becomes application code plus Atlas services.
:::

:::notes
The "after" picture — the second of the three (today was the welcome slide; the path between them is Module 5's pipeline). Same API, same services, new repositories — the app-side differences are the ported UDFs and the codec. Consequences to point at: the ledger moves INSIDE the transaction (the Eventing window closes); the CRM call becomes an at-least-once outbox delivery — the receiver must dedupe on the Idempotency-Key; server-side machinery (GSI/UDFs/FTS) is replaced by application code plus Atlas services (mongot, Triggers, TTL monitor). The missing bottom arrow is deliberate: no XDCR — DR becomes a multi-region decision (gap register, Module 5).
:::

---

## Namespaces: bucket · scope · collection → database · collection

:::compare
:::col Couchbase
- **Bucket** `premiumpay`: memory quota, replicas, eviction, `maxTTL`
- **Scope** `sg`, `id`: one per market
- **Collection** `payments`, `policies`, …
- Legacy data still in `_default._default`, told apart by a `type` field
:::
:::col MongoDB Atlas
- **Cluster**: sizing, backup, regions
- **Database** `premiumpay_sg`, `premiumpay_id`: one per market
- **Collection** `payments`, `policies`, …, plus `ledger_entries`, `idempotency_keys`, `payment_sessions`, `outbox`, `counters`
- `_default._default` is **split by `type`** during the migration
:::
:::

| Couchbase keyspace | Atlas namespace |
|---|---|
| `premiumpay.sg.payments` | `premiumpay_sg.payments` |
| `premiumpay.id.ledger` | `premiumpay_id.ledger_entries` |
| `premiumpay._default._default` where `type = "policy"` | `premiumpay_<market>.policies` |
| `premiumpay.sg.idempotency` (collection `maxTTL` 24 h) | `premiumpay_sg.idempotency_keys` (TTL index) |

:::notes
Every document also carries `market`, so a single-database design (and zone sharding later) stays possible. We discuss the trade-off in Module 2.

Why data exists in BOTH `_default._default` and the market collections: the app predates collections (pre-7.0 it wrote everything flat, typed by key prefix + `type` field); the archived era was never moved. The generator simulates it: policies older than `archiveAfterDays` are "archived" into `_default._default` (their invoices too), plus the binary receipts and one ops junk doc. So the SAME entity type lives in two keyspaces and the migration routes on keyspace AND `type`. Line for the room: "the bucket is a crime scene — three app generations left their data in place; the inventory is how you discover it, and the reason every lab starts with assess, not code."
:::

---

## Keys: outside the document vs `_id` inside it

A Couchbase key is metadata next to the JSON value. Applications encode the type in it (`policy::SG-POL-000123`). In MongoDB the key is the `_id` field of the document.

```code file=node-ts/src/adapters/couchbase/legacyCodec.ts from="export const KEY_PREFIX" lines=6 title="The legacy key convention"
```

- Target `_id`: the business id **without** the prefix: `SG-POL-000123`
- References lose the prefix too: `customerId: "cust::SG-000981"` → `"SG-000981"`
- Every migrated document keeps `legacyKey` for traceability while both systems run

:::notes
Core idea: in Couchbase the key is a routing ADDRESS outside the JSON (CAS and expiry live in the same metadata envelope); in MongoDB identity moves INSIDE the document as `_id`. That shift touches every lookup, reference and join.

The ten prefixes are a de-facto type discriminator — the same fact as the `type` field, which is why `_default._default` can be split (previous slide). Ask: "what breaks if we keep the prefix in `_id`?" (every lookup concatenates, every foreign key carries it).

Safety nets to call out: every migrated document is stamped `legacyKey` (validate fails the "target shape" check without it), and the transformer REJECTS rather than guesses — a key that does not match the entity prefix (`KEY_PATTERN`) or disagrees with the id in the body (`ID_MISMATCH`) goes to `migration_rejects` with the raw document. Lab 1's "1 document with no application type" is this rule in action.

Keys are case-sensitive and prefixes exact: a wrong prefix is a silent routing error in Couchbase, and only the migration — which reads key and body together — can catch it.

Bridge: "next slide writes the same API call to both databases — watch what happens to the key and the references."
:::

---

## Same data, two shapes

:::live tour steps=fixtures auto=fixtures compact
The tour shows the Couchbase and MongoDB documents that the same API call wrote.
:::

:::notes
Ask the room: "which of these fields will break a naive migration?" Answers: `annualPremium` (string), `effectiveDate` (dd/MM/yyyy), `paidToDate` (epoch millis once paid), `cust::` reference, `outstanding` as a float.

Optional live demo on the real clusters (both must be up): run the same API twice on different ports, one terminal per profile —
`load_env capella; cd node-ts; PORT=8081 npm run start:couchbase` and `load_env atlas; cd node-ts; PORT=8080 npm run start:mongodb`.
Then `curl -s localhost:8081/health` (`backend=couchbase`, `settlementMode=post-commit`) versus `:8080/health` (`backend=mongodb`, `in-transaction`): any endpoint answers identically on both. The API URL is always local — the backend is chosen by the profile, not the URL.
:::

---

## CAS: implicit on Couchbase, explicit on MongoDB

Every Couchbase mutation returns a new **CAS**, and any write can require the CAS it read. MongoDB has no implicit document version: the application keeps a `version` field and puts it in the filter.

:::compare
```code file=node-ts/src/adapters/couchbase/couchbaseStore.ts from="const r = await this.coll(e, marketOf(id)).replace(keyOf(e, id)" lines=2 title="Couchbase: replace with CAS"
```
```code file=node-ts/src/adapters/mongodb/mongoStore.ts from="const filter: Doc = { _id: id, version: ver };" lines=1 title="MongoDB: version in the filter"
```
:::

Lab 4 runs both side by side, together with `getAndLock` and its lease-based replacement.

:::notes
Say it out loud — this slide is easy to misread: CAS is NOT version history. It is a single opaque token on the CURRENT revision, changed by every mutation, used as a compare-and-swap guard: "replace only if the CAS is still the one I read". Only the latest value exists — no chain, no snapshots, nothing to read back. Think etag / change counter, not versioning. It exists so a writer can detect "someone modified this between my read and my write" and retry, instead of silently losing an update.

MongoDB twin (our adapter): no implicit token — one explicit integer `version` field in the filter does the same job (`replaceOne({ _id, version }, …)`; `matchedCount: 0` → stale → `ConcurrencyError`), claims additionally carry a lease (`_rev: { v, lease }`) instead of `getAndLock`. Neither platform keeps document history — the difference is only who maintains the token: the database (Couchbase, automatic) or the application schema (MongoDB, one field). Lab 4 shows both failing the same way: "stale CAS is a ConcurrencyError" and "stale version is a ConcurrencyError".
:::

---

## Expiry: metadata vs a date field

:::compare
:::col Couchbase
- Expiry is **document metadata**, not part of the JSON
- Set per write (`expiry`) or by collection `maxTTL`
- `cbexport` does not export it: read `META().expiration` with SQL++
- Expired documents are invisible immediately
:::
:::col MongoDB Atlas
- A **date field** (`expiresAt`) plus a **TTL index**
- A background task deletes expired documents, about once a minute
- Reads that must never see expired data filter on `expiresAt`
- Migration: materialise `expiresAt`, skip already-expired documents
:::
:::

```code file=atlas-assets/indexes/indexes.json from='"idempotency_keys"'  lines=6 title="TTL indexes replace the collection maxTTL"
```

:::notes
Consequences, in order of danger: (1) expiry is INVISIBLE to cbexport and to any JSON dump — a naive export loses every TTL document silently; that is why the migration reads META().expiration and materialises expiresAt. (2) Couchbase hides expired documents IMMEDIATELY; MongoDB's TTL monitor deletes about once a minute — a read that must never see expired data has to filter on expiresAt (the adapter does; idempotency would break otherwise). (3) A fixed `expireAfterSeconds` from createdAt only models a collection maxTTL — per-document expiry needs the per-document date. Getting this wrong means either double-charging (idempotency window too long) or rejecting live payments (too short).
:::

---

## Durability, consistency, transactions

| Couchbase | MongoDB Atlas |
|---|---|
| Durability levels (`majority`, `persistToMajority`) per write | Write concern `w: "majority"` (Atlas default) |
| GSI is eventually consistent; `scan_consistency=request_plus` waits for the index | Indexes are updated with the write: read your own writes from the primary |
| Distributed ACID transactions, read committed | Multi-document transactions, snapshot isolation |
| `DurabilityImpossible` on a single node with 1 replica | Replica set of 3 by default |

:::warn
Transactions behave differently: retry semantics, error labels (`TransientTransactionError`) and isolation level. Teach this as a behaviour change, not a syntax change (Module 3).
:::

:::notes
The consequences customers actually hit: (1) Couchbase GSI is eventually consistent — legacy code that reads right after a write needs `scan_consistency=request_plus` or polling; on MongoDB, primary reads see their own writes, so that workaround code can be DELETED — but it also means tests that passed via polling can hide read-your-own-write bugs. (2) Retry logic must change: Couchbase retries the lambda on CAS conflict; MongoDB surfaces `TransientTransactionError` and `withTransaction` retries — error handling keyed on Couchbase error codes silently stops firing. (3) Snapshot isolation vs read committed: a re-read inside the transaction sees the transaction's own writes on both, but concurrent commits are invisible differently — expect to re-verify any business rule that depends on it.
:::

---

## The PremiumPay feature map

| # | Couchbase feature | PremiumPay uses it for | Atlas target | Lab |
|---|---|---|---|---|
| 1–3 | KV, counters, sub-document | lookups, invoice numbers, `recentPayments` | `findOne`, `$inc`, `$push` + `$slice` | 4 |
| 4–5 | CAS, `getAndLock` | invoice transitions, payout worker | `version` filter, lease | 4 |
| 6–7 | Transactions, durability | apply a payment | `withTransaction`, `w: majority` | 4 |
| 8–10 | SQL++ JOIN/NEST/UNNEST, window functions | 360, aging, dashboard | `$lookup`, `$setWindowFields`, `$unwind` | 4 |
| 11–12 | SQL++ and JavaScript UDFs | refund, installments, allocation | domain services | 5 |
| 13–15 | Eventing `OnUpdate`, timers, `OnDeploy` | settlement side effects, lapse, daily recon | transaction + Database / Scheduled Triggers | 5 |
| 16–17 | Expiry, `maxTTL`, ephemeral bucket | idempotency keys, sessions | TTL index | 2, 3 |
| 18 | FTS | fuzzy customer and claim search | Atlas Search | 5 |
| 19–21 | Analytics, XDCR, Mobile | finance reporting, DR, field agents | see the gap register | 5 (module) |

:::notes
This table is the spine of the day: every row is a lab step. Rows 19–21 have no direct equivalent and are covered in Module 5.
:::
