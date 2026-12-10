# Lab 6: CDC cutover and rollback (instructor runbook)

Plan sections 5.2 and 5.3. Status: built and tested offline (`migration-toolkit/test/cdc.test.ts`,
`export.test.ts`); **not yet run against a live cluster**. Verify every step in the Phase 5 dry run.

```
Couchbase 8.0 (B2 EE VM or shared Capella)                          Atlas
  │ DCP                                                                ▲ replaceOne / deleteOne by _id
  ▼                                                                    │
connect: kafka-connect-couchbase ──► premiumpay.<scope>.<collection> ──► cdc-transform ──► premiumpay-atlas-changes ──► connect: mongo-kafka-connect
         RawJsonWithMetadataSourceHandler                     transformRecord (same code as      ChangeStreamHandler,
         stream.from SAVED_OFFSET_OR_NOW                      the bulk loader) -> MongoDB        FieldPathNamespaceMapper (ns.db, ns.coll),
                                                              change events (Extended JSON)      DLQ premiumpay-atlas-dlq
Rollback: npm run cdc:reverse   Atlas change streams ──► fromMongo + toLegacy ──► Couchbase KV (legacy shapes and keys)
```

| Path | What |
|---|---|
| `docker-compose.yml` | Kafka 3.9 (KRaft, 1 broker), Kafka Connect with both connectors, the `cdc-transform` service, optional Kafka UI (`--profile ui`, port 8088) |
| `connect/` | Connect image: Couchbase connector 4.3.8 and MongoDB connector 3.1.3 on Apache Kafka 3.9.1 |
| `connectors/*.json` | Connector templates; `${UPPER_CASE}` values come from `infra/env/*.env` (`npm run cdc -- render source\|sink`) |
| `../../migration-toolkit/src/cdc/` | `forward.ts` (transform), `forward-service.ts`, `reverse.ts` + `reverse-service.ts`, `cdc-cli.ts` |
| `../ee/app-user.sh` | Write freeze: app user read-only / read-write (EE) |

## What the CDC path carries, and what it does not

| Data | Carried by | Notes |
|---|---|---|
| JSON documents (all app keyspaces + `_default._default`) | snapshot, then the stream | Same `transformRecord` as Lab 3, so both paths give identical documents (tested) |
| Deletions and expirations | stream | Routed by key prefix: a deletion has no body |
| A document that becomes invalid | stream | Recorded in `migration_rejects`, and its old target version is deleted |
| Expiry | snapshot (`expiry.jsonl`), stream (DCP `expiration`) | Becomes `expiresAt` |
| Non-JSON receipts | `migrate --binary-only` after the freeze | The source handler drops non-JSON values |
| Binary counters (`_default.control`) | `migrate --binary-only` after the freeze | Not streamed. Must be copied **after** the freeze, or invoice numbers repeat |
| Transaction records (`_txn:...`), Eventing metadata | nothing | Couchbase internals: skipped on both paths |

## Prerequisites

* `infra/env/ee.env` (or `capella.env`) and `infra/env/atlas.env`. The source connector, the export and the reverse sync use `CB_ADMIN_*` when present (DCP and the freeze need it). The app user is used only by the app.
* The Docker host can reach Couchbase (8091-8096, 11210, or the TLS ports) and Atlas (add the host to the Atlas IP access list).
* Atlas: dedicated cluster, `npm run setup:atlas` done. Triggers `outboxRelay` and `lapseSweep` are created but **disabled**. While the sink is syncing, they would send outbox events again and lapse policies on the copy.
* `cd migration-toolkit && npm install` (kafkajs, mongodb, couchbase) and the Couchbase 8.0.x CLI tools (`cbexport`).
* Kafka retention (168 h) must outlast the time between steps 2 and 4.

## Runbook

Commands run from `migration-toolkit/` unless shown otherwise; `CB_PROFILE=ee` (or `capella`).

**1. Stack up.** `docker compose -f infra/kafka/docker-compose.yml up -d --build`, then `npm run cdc -- status`.

**2. Stream first.** `npm run cdc -- source --cb-profile ee`
The connector starts at *now*. Every change from here on lands in Kafka. `cdc-transform` converts each change at once, and the result waits in `premiumpay-atlas-changes`. The sink does not exist yet.
*Why first:* `cbexport` is not a point-in-time snapshot. Changes made while it runs must be in the stream.

**3. Snapshot.** `npm run export -- --out out/lab6-snapshot`, then `npm run migrate -- --dir out/lab6-snapshot --fresh`
*Why a snapshot at all:* DCP from *now* only carries changes, so documents nobody touches never appear (field guide caveat). The snapshot also brings expiry, receipts and counters, and it loads in bulk with indexes built after the load.

**4. Sink second.** `npm run cdc -- sink`, then `npm run cdc -- lag`
The sink replays the backlog in order on top of the snapshot. The order matters: had the sink run before or during the snapshot load, an older snapshot version would overwrite newer changes. The test "the wrong order ... leaves stale documents" shows this. From now on, writes in the Couchbase app reach Atlas within seconds. The DLQ must stay at 0.

**5. Cutover window (writes frozen):**

| Step | Command | Check |
|---|---|---|
| a. Freeze | Stop the Couchbase-backed API, then `CB_PROFILE=ee ../infra/ee/app-user.sh read-only` (Capella: set the database credential to Read in the UI) | `app-user.sh show` |
| b. Drain (plan 5.3 step 1) | `npm run cdc -- lag --wait 300` | `settled`: transform and sink lag 0, source topics quiet for 10 s, DLQ 0 |
| c. Final export | `npm run export -- --out out/lab6-final` | Consistent: nothing writes now |
| d. Top up | `npm run migrate -- --dir out/lab6-final --binary-only` | Receipts into GridFS, counters at their frozen values |
| e. Control totals (plan 5.3 step 3) | `npm run validate -- --dir out/lab6-final` | PASS: counts, financial totals, ledger balance, sample, receipts, counters, rejects |
| f. Stop the forward pipeline | `npm run cdc -- delete source`, then `npm run cdc -- delete sink` | Must happen before step h. Otherwise every reverse write comes back to Atlas as `version 1` |
| g. Move side effects | `cd node-ts && npm run deploy:eventing -- --profile ee --undeploy`; enable the Atlas Triggers | From now on, Atlas Triggers own CRM calls and lapses |
| h. Rollback path (plan 5.3 step 6) | `npm run cdc:reverse -- --cb-profile ee` (keep it running) | It refuses to start while the source connector exists |
| i. Flip (plan 5.3 step 4) | Restart the API with `DATA_BACKEND=mongodb` | Downtime is steps a to i |

Couchbase stays read-only for the app (plan 5.3 step 5). The reverse sync writes with the admin user and keeps Couchbase current for the agreed number of days. Its log shows `applied N, lag Xs`.

The contract tests are the **code** gate (Lab 4, already passed on MongoDB). They create fixtures, so do not run them against the migrated production copy in step e. The **data** gate is `validate`.

## Rollback (any time during the window)

1. Stop the MongoDB-backed API.
2. Wait until the reverse sync log shows lag 0, then stop it with Ctrl-C (this saves the resume token).
3. Disable the Atlas Triggers. Redeploy Eventing **from now** so it does not replay history: `npm run deploy:eventing -- --profile ee --from-now`.
4. `../infra/ee/app-user.sh read-write`
5. Restart the API with `DATA_BACKEND=couchbase` and run the contract tests.

The reverse sync writes the legacy app's own shapes: key prefixes, `type`, float money, `dd/MM/yyyy`, `cust::` references, expiry from `expiresAt`, and binary counters. Each document goes to the app's canonical keyspace (`<market>.<collection>`). A document migrated from `_default._default` that changes after the flip is written to its market collection; the old `_default` copy is not updated.

## Teaching points for the demo

* DCP is a deduplicated change feed, not a history. That is why the demo uses snapshot plus stream, in the order stream, snapshot, sink.
* One transform serves both paths (`transformRecord`), and rejects go to `migration_rejects` on both paths.
* Everything synced arrives as `version: 1`. Optimistic concurrency starts at the flip. This is also why the forward pipeline must be stopped before the reverse sync starts.
* Couchbase transactions reach DCP one document at a time, so during sync Atlas can briefly show half a transaction. Only the frozen, settled state is validated.
* Side-effect ownership moves exactly once: Couchbase Eventing (or the Capella app's post-commit emulation) before the flip, Atlas Triggers after it.

## Troubleshooting

* **`status` shows `UNASSIGNED`** — the connector's config exists but no worker holds its task. Benign for ~30 s after a config apply or worker restart (a rebalance is in flight). If it persists: `docker compose -f infra/kafka/docker-compose.yml ps` (is the `connect` worker up and healthy?) and `docker compose logs connect --tail 50` (look for rebalance/session-timeout errors — laptop sleep causes exactly this). Then re-apply the config: `npm run cdc -- source` (or `sink`), or remove and re-apply (`delete` + re-apply). Note: `npm run cdc -- restart` only restarts **FAILED** tasks (`onlyFailed=true`) — it does not rescue `UNASSIGNED`.
* **`lag` never settles, DLQ > 0** — inspect the DLQ records before the cutover; the trace line under `status` names the failure.

## Open items for the dry run

* Pull and boot the Connect image. Confirm both plugins load (`GET :8083/connector-plugins`) and that the sink parses the canonical Extended JSON.
* Couchbase node addresses: the connector must reach the addresses in the cluster map. If it does not, set `couchbase.network` in `connectors/couchbase-source.json`.
* Capella credentials for DCP (source connector) and for `cbexport`. Check how `cbexport` writes binary values and `_txn:` documents into `premiumpay.jsonl` (the readers skip both).
* Whether `POST /api/v1/functions/<name>` works on an existing, undeployed function (rollback redeploy).
* kafkajs is used with Kafka 3.9 on purpose. Re-check before moving to Kafka 4.x.
