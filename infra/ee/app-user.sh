#!/usr/bin/env bash
# Lab 6 cutover (plan section 5.3): the write freeze (step 2) and "Couchbase stays read-only" (step 5).
#   CB_PROFILE=ee infra/ee/app-user.sh read-only    the app user keeps read, query and search, loses every write role
#   CB_PROFILE=ee infra/ee/app-user.sh read-write   back to the roles init-cluster.sh grants (rollback)
#   CB_PROFILE=ee infra/ee/app-user.sh show
# Needs the profile's admin user (REST /settings/rbac/users/local/<user>). Capella database credentials
# are not managed over this API: in the Capella UI, set the credential's bucket access to Read instead.
# The reverse sync (npm run cdc:reverse) writes with the admin user, so it is not affected by the freeze.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/cb-env.sh"   # CB_USERNAME / CB_PASSWORD are now the admin's
[ -n "${CB_ADMIN_USERNAME:-}" ] || { echo "infra/env/${PROFILE}.env has no CB_ADMIN_USERNAME (Capella: change the database credential in the UI)"; exit 1; }
APP_USER="$(set -a; source "$ENV_FILE"; echo "$CB_USERNAME")"
APP_PASS="$(set -a; source "$ENV_FILE"; echo "$CB_PASSWORD")"
[ "$APP_USER" != "$CB_ADMIN_USERNAME" ] || { echo "CB_USERNAME is the admin user; nothing to freeze"; exit 1; }

B=premiumpay
# Keep READ_WRITE identical to the user-manage --roles of infra/ee/init-cluster.sh.
READ_WRITE="data_reader[$B],data_writer[$B],query_select[$B],query_insert[$B],query_update[$B],query_delete[$B],query_execute_functions[$B],query_execute_external_functions[$B],query_manage_index[$B],fts_searcher[$B]"
READ_ONLY="data_reader[$B],query_select[$B],query_execute_functions[$B],query_execute_external_functions[$B],fts_searcher[$B]"
if [ "${CB_TLS:-false}" = true ]; then MGMT="https://${CB_HOST}:18091"; else MGMT="http://${CB_HOST}:8091"; fi
URL="$MGMT/settings/rbac/users/local/$APP_USER"
show() {
  curl -fsS ${CB_CURL_OPTS[@]+"${CB_CURL_OPTS[@]}"} -u "${CB_USERNAME}:${CB_PASSWORD}" "$URL" \
    | python3 -c 'import sys,json;u=json.load(sys.stdin);print(u["id"]+": "+", ".join(sorted(r["role"]+"["+r.get("bucket_name","*")+"]" for r in u["roles"])))'
}
case "${1:-}" in
  read-only) ROLES="$READ_ONLY" ;;
  read-write) ROLES="$READ_WRITE" ;;
  show) show; exit 0 ;;
  *) echo "usage: CB_PROFILE=ee $0 read-only|read-write|show"; exit 2 ;;
esac
curl -fsS ${CB_CURL_OPTS[@]+"${CB_CURL_OPTS[@]}"} -u "${CB_USERNAME}:${CB_PASSWORD}" -X PUT "$URL" \
  --data-urlencode "password=${APP_PASS}" --data-urlencode "roles=${ROLES}" >/dev/null
echo "$APP_USER is now $1"
show
