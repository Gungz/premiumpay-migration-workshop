#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../../infra/lib/cb-env.sh"
for SCOPE in sg id; do
  sed "s/\${SCOPE}/${SCOPE}/g" "$HERE/indexes.sql" > "/tmp/pp-gsi-${SCOPE}.sql"
  cb_query_file "/tmp/pp-gsi-${SCOPE}.sql" "default:premiumpay.${SCOPE}"
done
cb_query_file "$HERE/default-collection.sql" "default:premiumpay._default"
