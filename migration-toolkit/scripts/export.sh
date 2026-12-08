#!/usr/bin/env bash
# Export step of Lab 3 and Lab 6 (plan section 5.1, step 1): a Couchbase bucket -> an export
# directory that `assess`, `migrate` and `validate` read exactly like the data generator's output.
#
#   CB_PROFILE=ee|capella scripts/export.sh [--out <dir>]
#
#   1. migration-support indexes  couchbase-assets/gsi/migration-support.sql (idempotent)
#   2. cbexport json, one run per keyspace -> export/parts/<scope>.<collection>.jsonl, then
#      concatenated into export/premiumpay.jsonl. Every line carries _cbkey, _scope, _collection.
#   3. npm run export:extras  what cbexport cannot export: expiry metadata (export/expiry.jsonl),
#                             non-JSON receipts (export/binary/), binary counters (export/counters.json)
#   4. npm run totals         source control totals (control-totals.json) for `validate`
#
# Not exported as JSON: _default.control (binary counters; step 3 reads them) and
# _default.eventing_meta (Eventing checkpoints, meaningless on Atlas).
# Needs cbexport from the Couchbase 8.0.x CLI tools on PATH (or CBEXPORT=/path/to/cbexport).
# Credentials come from infra/env/${CB_PROFILE}.env; the admin user is used when the profile has one.
# TLS (Capella): set CB_CACERT=<path to the cluster CA certificate> in the profile.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../../infra/lib/cb-env.sh"   # sets ROOT, PROFILE, CB_* and cb_query_file
TOOLKIT="$ROOT/migration-toolkit"
BUCKET="${CB_BUCKET:-premiumpay}"
CBEXPORT="${CBEXPORT:-cbexport}"

OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    *) echo "usage: CB_PROFILE=ee|capella $0 [--out <dir>]"; exit 2 ;;
  esac
done
OUT="${OUT:-$TOOLKIT/out/${PROFILE}-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT/export/parts"
OUT="$(cd "$OUT" && pwd)"   # absolute: the npm steps below run from migration-toolkit/
PARTS="$OUT/export/parts"

# Keyspaces of the legacy app (same list as infra/ee/init-cluster.sh). Edit for another bucket.
KEYSPACES=()
for S in sg id; do
  for C in customers policies invoices payments claims ledger recon outbox idempotency sessions; do KEYSPACES+=("$S.$C"); done
done
KEYSPACES+=("_default._default")

command -v "$CBEXPORT" >/dev/null || { echo "cbexport not found: install the Couchbase 8.0.x CLI tools or set CBEXPORT=<path>"; exit 1; }
TLS_ARGS=()
if [ "${CB_TLS:-false}" = true ]; then
  if [ -n "${CB_CACERT:-}" ]; then
    TLS_ARGS=(--cacert "$CB_CACERT")
  elif [ "${CB_NO_SSL_VERIFY:-false}" = true ]; then
    echo "WARNING: CB_NO_SSL_VERIFY=true, the server certificate is not verified"; TLS_ARGS=(--no-ssl-verify)
  else
    echo "CB_TLS=true: set CB_CACERT=<CA certificate path> in infra/env/${PROFILE}.env (Capella: cluster > Connect > download the certificate)"; exit 1
  fi
fi
mkdir -p "$PARTS"
echo "== export of ${BUCKET} (${PROFILE}, ${CB_CONNSTR}) -> ${OUT}"

echo "== 1/4 migration-support indexes"
cb_query_file "$ROOT/couchbase-assets/gsi/migration-support.sql" "default:${BUCKET}._default"

echo "== 2/4 cbexport json per keyspace"
# The password reaches cbexport through the CB_PASSWORD environment variable, not the command line.
export CB_PASSWORD
T0=$(date +%s)
for KS in "${KEYSPACES[@]}"; do
  "$CBEXPORT" json -c "$CB_CONNSTR" -u "$CB_USERNAME" -b "$BUCKET" -f lines -o "$PARTS/$KS.jsonl" \
    --include-key _cbkey --scope-field _scope --collection-field _collection --include-data "$KS" \
    -t "${CB_EXPORT_THREADS:-4}" -l "$PARTS/$KS.log" ${TLS_ARGS[@]+"${TLS_ARGS[@]}"}
  printf '   %-22s %9d documents\n' "$KS" "$(wc -l < "$PARTS/$KS.jsonl")"
done
# awk 1 per file: cbexport does not end its output with a newline, so plain cat would glue the
# last document of one keyspace onto the first document of the next (invalid JSON on one line).
# awk prints every record with a line terminator, which also separates the files.
for KS in "${KEYSPACES[@]}"; do awk 1 "$PARTS/$KS.jsonl"; done > "$OUT/export/premiumpay.jsonl"
printf '   %-22s %9d documents in %ss\n' "premiumpay.jsonl" "$(wc -l < "$OUT/export/premiumpay.jsonl")" "$(( $(date +%s) - T0 ))"

echo "== 3/4 export-extras (expiry, binary values, counters)"
(cd "$TOOLKIT" && npm run --silent export:extras -- --dir "$OUT")

echo "== 4/4 source control totals"
(cd "$TOOLKIT" && npm run --silent totals -- --dir "$OUT")

echo "done: ${OUT}"
echo "next: cd migration-toolkit && npm run assess -- --dir ${OUT}   (or migrate / validate / rehearse)"
