# Couchbase Search (FTS) indexes


| Index                  | Keyspace                       | Fields                                                      | Used by                                               |
| ---------------------- | ------------------------------ | ----------------------------------------------------------- | ----------------------------------------------------- |
| `pp_customers_<scope>` | `premiumpay.<scope>.customers` | `fullName` (standard), `email` (keyword), `city`            | `GET /search/customers?q=` (fuzzy match, fuzziness 1) |
| `pp_claims_<scope>`    | `premiumpay.<scope>.claims`    | `notes` (en analyzer, stored for highlighting), `claimType` | `GET /search/claims?q=` (match plus highlight)        |


These are scoped indexes, so the app calls them with `scope.search()` (Node SDK 4.x) rather than `cluster.searchQuery()`. Create them with:

```
PUT {search-host}:8094/api/bucket/premiumpay/scope/<scope>/index/<name>    (EE; Capella: port 18094 over TLS)
```

`tools/setup.ts` sends these requests. The Atlas Search equivalents are in `atlas-assets/search/`.