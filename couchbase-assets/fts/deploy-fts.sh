#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../../infra/lib/cb-env.sh"
for SCOPE in sg id; do
  for KIND in customers claims; do
    NAME="pp_${KIND}_${SCOPE}"
    curl -fsS ${CB_CURL_OPTS[@]+"${CB_CURL_OPTS[@]}"} -u "${CB_USERNAME}:${CB_PASSWORD}" -X PUT -H 'Content-Type: application/json' \
      "${CB_FTS_URL}/api/bucket/premiumpay/scope/${SCOPE}/index/${NAME}" --data-binary @"$HERE/${NAME}.json"; echo
  done
done
