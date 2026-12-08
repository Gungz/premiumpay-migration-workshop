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
:::

---

## Keys: outside the document vs `_id` inside it

A Couchbase key is metadata next to the JSON value. Applications encode the type in it (`policy::SG-POL-000123`). In MongoDB the key is the `_id` field of the document.

```code file=node-ts/src/adapters/couchbase/legacyCodec.ts from="export const KEY_PREFIX" lines=6 title="The legacy key convention"
```

- Target `_id`: the business id **without** the prefix: `SG-POL-000123`
- References lose the prefix too: `customerId: "cust::SG-000981"` → `"SG-000981"`
- Every migrated document keeps `legacyKey` for traceability while both systems run

---

## Same data, two shapes

:::live tour steps=fixtures auto=fixtures compact
The tour shows the Couchbase and MongoDB documents that the same API call wrote.
:::

:::notes
Ask the room: "which of these fields will break a naive migration?" Answers: `annualPremium` (string), `effectiveDate` (dd/MM/yyyy), `paidToDate` (epoch millis once paid), `cust::` reference, `outstanding` as a float.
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
