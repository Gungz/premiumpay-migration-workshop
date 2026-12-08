---
id: module-2
start: 10:45
end: 11:15
title: "Module 2: Data modeling for payments"
type: Slides
kind: session
summary: Types, keys, embedding versus referencing, versioning and schema validation for the PremiumPay target model.
---
<!-- class: title section -->
<!-- eyebrow: Module 2 · 30 minutes -->

# Data modeling for payments

Model for the queries the business runs, with exact money, real dates, and a schema the database enforces.

---

## Four rules for the target model

1. **Store what you query together, together**: embed what is read with its parent and stays bounded.
2. **Reference what grows without limit**: invoices, ledger lines, payments.
3. **Use real types**: Decimal128 for money, BSON Date for dates. No strings, no floats.
4. **Let the database enforce the contract**: `$jsonSchema` validators on the money collections.

:::notes
Couchbase did not stop anyone from writing `"amount": "N/A"`. That document is in the dataset (Lab 3 rejects it). With a validator, the write fails at the source.
:::

---

## Money: Decimal128, never a double

```js title="JavaScript numbers are IEEE 754 doubles"
0.1 + 0.2                    // 0.30000000000000004
153.38 * 100                 // 15337.999999999998
Math.floor(153.38 * 100)     // 15337  (a cent lost)
```

The legacy data shows all of it: floats with noise (`306.76000000000005`), strings from a CSV import (`"1840.50"`), and integer minor units from the 2022–2024 app (`amountMinor: 15338`).

```code file=node-ts/src/adapters/mongodb/mongoCodec.ts from="export function toMongo" to="}" title="One codec for every entity: Decimal128, BSON Date, version, schemaVersion"
```

:::info
Integer minor units (`int64`) are also a valid design. PremiumPay uses Decimal128 because SGD and IDR have different scales (2 and 0 digits) and reports read the amounts directly.
:::

---

## Dates: one type, whatever the source said

```code file=node-ts/src/domain/dates.ts from="export function parseDateValue" to="}" title="The tolerant reader both apps and the transformer share"
```

- `effectiveDate: "05/01/2026"` is **5 January**, not 1 May (dd/MM/yyyy)
- `paidToDate: 1772582400000` is epoch milliseconds
- Date-only fields become BSON Date at 00:00 UTC; timestamps keep their time

---

## Keys and namespaces

| Decision | PremiumPay choice | Why |
|---|---|---|
| `_id` | business id without prefix (`SG-PAY-…`) | already unique, readable, used by every API call |
| Legacy key | `legacyKey: "pay::SG-PAY-…"` | trace both systems while they run side by side |
| Market | one database per market (`premiumpay_sg`, `premiumpay_id`) **and** `market` in every document | isolation per market today; single database or zone sharding remain possible |
| Counters | `counters` collection, `{ _id: "invoice::SG", seq }` | `findOneAndUpdate` + `$inc` replaces the binary counter |

:::notes
Discuss the alternative: one database with `market` in every document and in every index prefix. It is simpler to operate and keeps zone sharding by market available. Both are in the plan; the answer key uses per-market databases and still stamps `market`.
:::

---

## Embed or reference

| Data | Decision | Reason |
|---|---|---|
| Policy billing schedule | **embed** in `policies` | always read with the policy, never on its own |
| Last 5 payments of a policy | **embed** (`recentPayments`, bounded with `$slice`) | the policy page needs them; the full history lives in `payments` |
| Invoices | **reference** (`invoices`, `policyNo`) | grow every month for decades |
| Payment allocations | **embed** in `payments` | written once, with the payment, in one transaction |
| Claim payout attempts | **embed** in `claims` | few per claim, read with the claim |
| Ledger lines | **separate** `ledger_entries`, append-only | audit trail; balanced per `txnId` |
| Reconciliation results | **separate chunks** when > 16 MB | bucket pattern (`recon_run_results`) |

```code file=node-ts/src/services/payments.ts from="policy.recentPayments =" lines=1 title="The bounded subset, kept by the service"
```

---

## Same request, documents side by side

:::live tour steps=settle auto=settle compact
The tour shows the payment (with embedded allocations) and the policy (with `recentPayments`) on both databases after a settlement.
:::

---

## Versioning and traceability

Every mutable document carries:

- `version`: optimistic concurrency, starts at 1, incremented by every update (replaces CAS)
- `schemaVersion: 2`: the shape version, so a later reshaping can run document by document
- `legacyKey`: the Couchbase key it came from

Append-only documents (ledger, outbox) and TTL documents have no `version`: they are never updated.

---

## Schema validation where the money is

```code file=atlas-assets/validators/payments.json from='"required"' lines=10 title="atlas-assets/validators/payments.json (excerpt)"
```

- Validators on `payments`, `invoices` and `ledger_entries`: `validationLevel: strict`, `validationAction: error`
- A failed write returns error **121** (`Document failed validation`)
- The migration checks every document against the same validator **before** writing it, so a bad document becomes a readable `migration_rejects` entry instead of a failed batch

---

## Indexes: one per business query, in ESR order

**E**quality fields first, then **S**ort, then **R**ange. Each index names the Couchbase GSI it replaces.

```code file=atlas-assets/indexes/indexes.json from='"invoices": [' lines=6 title="Invoices"
```

- Unique and TTL indexes are created **before** the load (they must hold during it); the rest after (faster bulk load)
- Partial indexes keep hot sets small: `open_grace` indexes only OPEN and PARTIAL invoices
- The legacy app never enforced unique invoice numbers. The target does (`invoice_number_unique`)

:::notes
Lab 2 has attendees derive these from the top statements they found in Lab 1.
:::
