# PremiumPay: Couchbase → MongoDB Atlas migration workshop

A one-day, hands-on workshop for application developers. It migrates **PremiumPay**, an insurance payments platform for Singapore (SGD) and Indonesia (IDR), from Couchbase Server 8.0 to MongoDB Atlas: data, code, server-side logic, search, and a CDC cutover with rollback.

The same API runs on three backends (memory reference, Couchbase, MongoDB). One contract test suite is the gate for every lab.

## Start here

| You want to | Go to |
|---|---|
| See the whole day (slides, lab guides, live demos), offline | `cd workshop-ui && npm start` → http://localhost:4173 ([README](workshop-ui/README.md)) |
| Test against real Capella and Atlas (dry run) | **[docs/TESTING.md](docs/TESTING.md)** |
| Understand the design and the decisions | [Workshop plan](docs/Couchbase%20to%20MongoDB%20Atlas%20Migration%20Workshop%20Plan.md) |
| Resume the build, or check its status | [PROJECT_CONTEXT.md](PROJECT_CONTEXT.md) |

## Quick check (no cluster needed, about 2 minutes)

Node 22.6 or later. No `npm install` is needed for the offline checks.

```bash
(cd data-generator && npm test)        # 12 tests: seeded dataset + planted traps
(cd node-ts && npm test)               # 65 tests: domain, both adapters, Eventing/Trigger parity, tools
(cd node-ts && npm run test:contract)  # 12 contract tests on the memory backend
(cd migration-toolkit && npm test)     # 33 tests: export, transform, load, validate, Lab 6 CDC
(cd workshop-ui && npm test)           # 22 tests: content, live demos, server
```

## Repository map

| Folder | What | Docs |
|---|---|---|
| `domain-spec/` | Golden outputs of the legacy UDFs | |
| `data-generator/` | Seeded dataset (profiles `tiny`, `small`, `large`) in `cbexport` layout, with the Lab 3 traps; `load:couchbase` | |
| `couchbase-assets/` | GSI, UDFs, Eventing functions, FTS indexes, SQL++ queries: the legacy server side | [FTS](couchbase-assets/fts/README.md) |
| `atlas-assets/` | Validators, indexes, Atlas Search, Triggers: the target server side | [README](atlas-assets/README.md) |
| `node-ts/` | The API: Couchbase app, MongoDB app, reference backend; setup tools | |
| `contract-tests/` | One HTTP suite for every backend and track | [README](contract-tests/README.md) |
| `migration-toolkit/` | `assess`, `export`, `migrate`, `validate`, `rehearse`, Lab 6 CDC transform and reverse sync | |
| `infra/` | Env profiles (`env/`), EE container and VMs (`ee/`, `b2/`), Lab 6 Kafka stack (`kafka/`) | [Lab 6 runbook](infra/kafka/README.md) |
| `workshop-ui/` | Presenter slides, attendee guide, speaker console, offline live demos | [README](workshop-ui/README.md) |
| `java-springboot/` | Java track | not built yet |

## Couchbase environments

Every asset runs on both; only the profile changes (`infra/env/*.env.example`).

- **Option A, Capella** (default): a personal free-tier cluster per attendee, plus one shared paid cluster for Eventing.
- **Option B, Couchbase Server Enterprise Edition 8.0**: on instructor-hosted VMs.
