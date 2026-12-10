---
id: playbook
start: 16:50
end: 17:15
title: Migration playbook, Q&A, next steps
type: Discussion
kind: discussion
summary: The five-phase playbook applied to your applications, open questions, and what happens next.
---
<!-- class: title section -->
<!-- eyebrow: Wrap-up · 25 minutes · discussion -->

# Migration playbook, Q&A, next steps

:::notes
Consequence framing for the wrap-up: today was a complete rehearsal of phases 1–5 on a small dataset. The customer's next decision is which application becomes phase 2's vertical slice — everything shown today transfers, including the tooling (`assess`, the pipeline, the contract tests) and this UI's guides.
:::

---

## The playbook: what you did today, in order

| Phase | Today | For your application |
|---|---|---|
| **1. Assess** | Lab 1: inventory of data, indexes, UDFs, Eventing, FTS, top statements | Run `assess` on an export of production-like data. Every finding becomes a rule or a decision |
| **2. Proof of concept** | Labs 2, 4, 5: target model, refactored repositories, services, triggers | One vertical slice end to end, behind your existing repository interfaces |
| **3. Dry run** | Lab 3 and Module 5 rehearsals | Full-size export, timed load, validation report, cutover rehearsal including rollback |
| **4. Migrate** | Bulk (Lab 3) or CDC (Lab 6) | Choose by data size and the downtime you can accept |
| **5. Validate** | Counts, control totals, ledger balance, sample diff, contract tests | Sign-off by finance and the application owners before the flip |

:::notes
Consequence of the playbook shape: each phase produces an ARTIFACT the next phase consumes (inventory → model → rehearsal report → runbook → sign-off), so progress is measurable and a phase can be redone without restarting the project. Skipping a phase does not save its time — it moves its cost into production incidents, where it is 10× larger.
:::

---

## Your checklist

- [ ] Inventory: keyspaces, document shapes, sizes, expiry, binary values, counters
- [ ] Server-side assets: GSI, UDFs (all three kinds), Eventing (handlers, timers, cURL), FTS, Analytics, XDCR
- [ ] Target model: `_id`, Decimal128 and Date, embedding decisions, validators, ESR indexes, TTL
- [ ] Transform rules for every trap, with a reject reason for everything else
- [ ] Financial control totals agreed with finance (sums per currency, status, day)
- [ ] Repository seam in the code; contract tests that run on both databases
- [ ] Logic moved: UDFs → services with golden parity tests; Eventing → transactions + Triggers
- [ ] Concurrency: CAS → `version`; `getAndLock` → leases; transaction retries
- [ ] Cutover runbook with a rehearsed rollback, and a named owner for every side effect

:::notes
Consequence: this checklist IS the project plan — each box is a deliverable with an owner. The three that fail most often in real projects: control totals not agreed with finance BEFORE the load (the flip stalls), the repository seam not in place (the refactor becomes a rewrite), and no named owner per side effect (double or lost CRM calls after cutover).
:::

---

## Discussion

1. Which Couchbase services does your production use: Eventing, Analytics, XDCR, Mobile? Which gap matters most?
2. Where does your money live: floats, strings, minor units? Who signs off the control totals?
3. Which Eventing functions do **core writes**, and which do **side effects**?
4. How much downtime can each application accept: bulk or CDC?
5. Which application would make the best first vertical slice?

:::notes
Capture answers on the whiteboard. They feed the follow-up: scope of the POC, which modules to deepen, and the environment (Atlas project ownership, network access).
:::

---

## Next steps

- **Take the repository home**: every lab runs offline (`npm run rehearse`, this UI) or against your own clusters (`infra/env` profiles).
- **Lab 6 at home**: `infra/kafka/` and its README run the full CDC cutover and rollback in Docker.
- **POC**: pick one application, run `assess` on its data, and agree the control totals with finance.
- **Dry run** with production-sized data before any date is fixed.

References: [cbexport json](https://docs.couchbase.com/server/current/tools/cbexport-json.html) · [Couchbase Kafka connector](https://docs.couchbase.com/kafka-connector/current/) · [MongoDB Kafka sink CDC](https://www.mongodb.com/docs/kafka-connector/current/sink-connector/fundamentals/change-data-capture/) · [Atlas Triggers](https://www.mongodb.com/docs/atlas/atlas-ui/triggers/) · [TTL indexes](https://www.mongodb.com/docs/manual/tutorial/expire-data/)

:::notes
Consequence of "take the repository home": the labs keep working offline (`npm run rehearse`, the UI demos) — the customer can re-run the whole day against their own export without any cluster. The POC ask is deliberately small: ONE application, `assess` on its data, control totals agreed with finance — that is the minimum that turns this workshop into a project plan.
:::

---

<!-- class: title center -->

# Thank you

Questions now, or any time during the migration.
