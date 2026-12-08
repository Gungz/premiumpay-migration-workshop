---
id: module-5
start: 16:15
end: 16:50
title: "Module 5: Gap register, CDC cutover and rollback"
type: Slides + demo
kind: demo
summary: What has no direct equivalent and how to handle it, then a near-zero-downtime CDC cutover with a rollback path (instructor demo).
---
<!-- class: title section -->
<!-- eyebrow: Module 5 · 35 minutes · instructor demo -->

# Gap register, CDC cutover and rollback

What does not map one to one, and how to move a live system without a long outage.

---

## Gap register: no direct equivalent

| Couchbase feature | Atlas | What to do |
|---|---|---|
| Per-document Eventing timers | not available | Scheduled Trigger + indexed due-date field (Lab 5) |
| `getAndLock` (1–30 s) | no lock API | lease field via `findOneAndUpdate`, or a transaction (Lab 4) |
| Implicit CAS on every document | no implicit version | explicit `version` field, or Spring `@Version` |
| Expiry metadata, `maxTTL`, `preserveExpiry` | TTL index on a date field | materialise `expiresAt` during the migration |
| Ephemeral (memory-only) buckets | no memory-only collection | regular collection + TTL; benchmark; external cache only if the SLA needs it |
| 20 MB items | 16 MB BSON documents | split (bucket pattern), or GridFS / object storage |
| Non-JSON values | BinData (< 16 MB) or GridFS | Lab 3 receipts → GridFS |

---

## Gap register: architecture-level gaps

| Couchbase feature | Atlas | What to do |
|---|---|---|
| XDCR active-active, conflict resolution | one primary per shard | multi-region cluster or Global Clusters; redesign multi-writer flows by market ([XDCR](https://docs.couchbase.com/server/current/learn/clusters-and-availability/xdcr-conflict-resolution.html)) |
| Couchbase Lite + Sync Gateway | Atlas Device Sync reached end of life on 30 Sep 2025 | partner options (Ditto, PowerSync), or keep Couchbase Mobile for that workload ([notice](https://www.mongodb.com/docs/device-sdks-deprecation/)) |
| Analytics Service (columnar, MPP) | no MPP engine | aggregation on analytics nodes, Atlas Charts, Data Federation / SQL, or a warehouse feed |
| Read-committed transactions, async index updates | snapshot transactions, synchronous indexes | a behaviour change: retries, error labels, read-your-writes |

:::notes
Ask which of these the room actually uses. Trim the discussion to those. Mobile is explicitly out of scope for this migration.
:::

---

## Two ways to move the data

:::compare
:::col Bulk (Lab 3)
- Freeze writes, export, transform, load, validate, switch
- Simple and repeatable
- Downtime = the whole load + validation
- Right for small data or generous windows
:::
:::col CDC (Lab 6)
- Snapshot **and** a change stream, in parallel
- The target stays seconds behind until the switch
- Downtime = drain + final checks + flip: minutes
- The Couchbase DCP stream is **not a full history**: documents nobody touches never appear in it, so the snapshot is still required
:::
:::

---

## The Lab 6 pipeline

```
Couchbase ─DCP─▶ Kafka Connect: Couchbase source ─▶ premiumpay.<scope>.<collection>
                                                          │
                                         cdc-transform: transformRecord()   (the same code as Lab 3)
                                                          ▼
Atlas ◀─ replaceOne / deleteOne by _id ─ Kafka Connect: MongoDB sink ◀─ premiumpay-atlas-changes
```

```code file=infra/kafka/connectors/couchbase-source.json from='"couchbase.source.handler"' lines=5 title="Source connector: raw JSON with metadata, starting from now"
```

`docker compose -f infra/kafka/docker-compose.yml up -d --build`, then the runbook in `infra/kafka/README.md`.

---

## Demo: the cutover, step by step

:::live cdc view=timeline
`infra/kafka/README.md` has the runbook; `migration-toolkit/test/cdc.test.ts` runs the same scenario.
:::

:::notes
This is the real pipeline code (migration-toolkit/src/cdc/forward.ts) on an in-memory bucket and target. On the dry-run day, run the same steps against the B2 VM and Atlas.
:::

---

## What travels through Kafka

:::live cdc view=messages
Each Couchbase mutation, deletion and expiration becomes one record; the transform turns it into MongoDB change events.
:::

- A mutation becomes a `replace` (upsert by `_id`), a deletion or expiration a `delete`
- A document that becomes invalid goes to `migration_rejects`, and its old copy is deleted from the target
- Binary values and counters are not streamed: `migrate --binary-only` copies them after the freeze

---

## Order matters: stream first, snapshot, then the sink

:::live cdc view=compare
Applying the backlog after the snapshot converges; loading the snapshot over the stream brings back old versions.
:::

:::live cdc view=validate
Validation after the freeze.
:::

---

## The cutover runbook

| # | Step | Command | Gate |
|---|---|---|---|
| 1 | Stream first | `npm run cdc -- source` | connector RUNNING |
| 2 | Snapshot | `npm run export`, then `npm run migrate -- --fresh` | load report |
| 3 | Sink | `npm run cdc -- sink` | lag falls, DLQ = 0 |
| 4 | **Freeze writes** | `infra/ee/app-user.sh read-only` (Capella: credential → Read) | app user read-only |
| 5 | Drain | `npm run cdc -- lag --wait 300` | transform + sink lag **0** |
| 6 | Final export, top up | `npm run export`, `npm run migrate -- --binary-only` | receipts, counters |
| 7 | **Control totals** | `npm run validate` | PASS |
| 8 | Stop forward pipeline | `npm run cdc -- delete source` / `sink` | before the reverse sync |
| 9 | Move side effects | undeploy Eventing, enable Atlas Triggers | exactly one owner |
| 10 | Rollback path | `npm run cdc:reverse` | running |
| 11 | **Flip** | restart the API with `DATA_BACKEND=mongodb` | contract tests green |

Downtime is steps 4 to 11. Couchbase stays read-only for the agreed rollback window.

---

## Rollback: the reverse sync

Atlas change streams → the apps' own codecs in reverse (`fromMongo` + `toLegacy`) → Couchbase KV, in the legacy app's shape and keys.

:::live cdc view=reverse
`npm run cdc:reverse` keeps Couchbase current after the flip, resuming from a saved token.
:::

To roll back: stop the MongoDB app, let the reverse sync reach lag 0, disable the Triggers, redeploy Eventing with `--from-now` (no replay of history), make the app user read-write, flip `DATA_BACKEND=couchbase`, run the contract tests.

:::notes
Third-party option to evaluate: Adiom dsync (initial sync + CDC + reverse sync + verifiers). Confirm its Couchbase source supports Server 8.0 before recommending it.
:::
