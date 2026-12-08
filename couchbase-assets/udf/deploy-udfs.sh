#!/usr/bin/env bash
# Uploads the JS library and creates the SQL++ functions in both market scopes.
# Usage: CB_PROFILE=ee|capella ./deploy-udfs.sh     (reads ../../infra/env/${CB_PROFILE}.env)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../../infra/lib/cb-env.sh"

for SCOPE in sg id; do
  echo "== JS library premiumpay_lib -> premiumpay.${SCOPE}"
  curl -fsS ${CB_CURL_OPTS[@]+"${CB_CURL_OPTS[@]}"} -X POST \
    "${CB_QUERY_URL}/evaluator/v1/libraries/premiumpay_lib?bucket=premiumpay&scope=${SCOPE}" \
    -u "${CB_USERNAME}:${CB_PASSWORD}" --data-binary @"$HERE/premiumpay_lib.js"
  echo
  echo "== SQL++ functions in premiumpay.${SCOPE}"
  sed "s/\${SCOPE}/${SCOPE}/g" "$HERE/functions.sql" | grep -v '^--' > "/tmp/pp-functions-${SCOPE}.sql"
  cb_query_file "/tmp/pp-functions-${SCOPE}.sql" "default:premiumpay.${SCOPE}"
done
echo "UDFs deployed."
