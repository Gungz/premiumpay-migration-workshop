#!/usr/bin/env bash
# Initialises a single-node EE 8.0 cluster with every service the workshop uses, then creates the
# premiumpay bucket, market scopes and collections, and an application RBAC user. Safe to re-run.
set -euo pipefail
H="${CB_HOST:-127.0.0.1}"
CLI=/opt/couchbase/bin/couchbase-cli
until curl -fs "http://${H}:8091/ui/index.html" >/dev/null; do echo "waiting for couchbase..."; sleep 3; done

if ! curl -fs -u "${CB_USERNAME}:${CB_PASSWORD}" "http://${H}:8091/pools/default" >/dev/null; then
  $CLI cluster-init -c "${H}" --cluster-name premiumpay \
    --cluster-username "${CB_USERNAME}" --cluster-password "${CB_PASSWORD}" \
    --services data,index,query,fts,eventing \
    --cluster-ramsize "${CB_RAM_DATA}" --cluster-index-ramsize 1024 \
    --cluster-fts-ramsize 1024 --cluster-eventing-ramsize 512 \
    --index-storage-setting default
fi
A=(-c "${H}" -u "${CB_USERNAME}" -p "${CB_PASSWORD}")

$CLI bucket-list "${A[@]}" | grep -qx premiumpay || \
  $CLI bucket-create "${A[@]}" --bucket premiumpay --bucket-type couchbase \
    --bucket-ramsize $(( CB_RAM_DATA - 512 )) --bucket-replica 0 --enable-flush 1 --wait

scope() { $CLI collection-manage "${A[@]}" --bucket premiumpay --create-scope "$1" 2>/dev/null || true; }
coll()  { $CLI collection-manage "${A[@]}" --bucket premiumpay --create-collection "$1" ${2:+--max-ttl $2} 2>/dev/null || true; }

for S in sg id; do
  scope "$S"
  for C in customers policies invoices payments claims ledger recon outbox; do coll "${S}.${C}"; done
  coll "${S}.idempotency" 86400   # 24 h collection TTL (plan 2.2)
  coll "${S}.sessions" 900        # 15 min
done
coll "_default.control"
coll "_default.eventing_meta"

$CLI user-manage "${A[@]}" --set --rbac-username "${CB_APP_USERNAME}" --rbac-password "${CB_APP_PASSWORD}" \
  --auth-domain local \
  --roles "data_reader[premiumpay],data_writer[premiumpay],query_select[premiumpay],query_insert[premiumpay],query_update[premiumpay],query_delete[premiumpay],query_execute_functions[premiumpay],query_execute_external_functions[premiumpay],query_manage_index[premiumpay],fts_searcher[premiumpay]"
echo "premiumpay cluster ready on ${H}"
