# Contract tests

One HTTP test suite for every PremiumPay backend and track. It is the cutover gate in plan section 5.3: the migrated app must pass the same tests as the legacy app.

```
cd node-ts
npm run test:contract                                   # in-process, DATA_BACKEND=memory
DATA_BACKEND=couchbase CB_...=... npm run test:contract # in-process against Couchbase (Option A or B2)
DATA_BACKEND=mongodb MONGODB_URI=... npm run test:contract
CONTRACT_BASE_URL=http://localhost:8080 npm run test:contract   # any running API, including the Java track
```

* Every run uses fresh, format-valid IDs, so the suite can be re-run on a shared cluster without cleanup.
* Results that are asynchronous on the legacy side are polled for up to `CONTRACT_EVENTUAL_MS` (default 15 s): the settlement ledger in Eventing mode, and FTS / Atlas Search indexing.
* The API needs `ADMIN_ENABLED=true` (fixtures and job endpoints).
* Aging and collections assertions are structural, because a shared cluster holds other attendees' data.
