# Sourced by Couchbase asset scripts. Loads infra/env/${CB_PROFILE}.env and sets REST endpoints.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROFILE="${CB_PROFILE:-ee}"
ENV_FILE="$ROOT/infra/env/${PROFILE}.env"
[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE (copy ${PROFILE}.env.example)"; exit 1; }
set -a; source "$ENV_FILE"; set +a
# Admin credentials, when present, are needed for library upload and Eventing; otherwise use the app user.
CB_USERNAME="${CB_ADMIN_USERNAME:-$CB_USERNAME}"; CB_PASSWORD="${CB_ADMIN_PASSWORD:-$CB_PASSWORD}"
if [ "${CB_TLS:-false}" = true ]; then
  CB_QUERY_URL="https://${CB_HOST}:18093"; CB_FTS_URL="https://${CB_HOST}:18094"; CB_EVT_URL="https://${CB_HOST}:18096"
  CB_CURL_OPTS=(--insecure)
else
  CB_QUERY_URL="http://${CB_HOST}:8093"; CB_FTS_URL="http://${CB_HOST}:8094"; CB_EVT_URL="http://${CB_HOST}:8096"
  CB_CURL_OPTS=()
fi
# Runs every ';'-terminated statement of a file through the Query REST API.
cb_query_file() {
  local file="$1" ctx="$2"
  python3 - "$file" <<'PY' | while IFS= read -r -d $'\0' stmt; do
import sys,re
sql=open(sys.argv[1]).read()
sql="\n".join(l for l in sql.splitlines() if not l.strip().startswith("--"))
parts=[]; depth=0; cur=""; q=None
for ch in sql:
    cur+=ch
    if q:
        if ch==q: q=None
        continue
    if ch in "'\"`": q=ch
    elif ch=="{": depth+=1
    elif ch=="}": depth-=1
    elif ch==";" and depth==0:
        parts.append(cur.strip()); cur=""
if cur.strip(): parts.append(cur.strip())
for p in parts:
    if p.strip(";").strip(): sys.stdout.write(p+"\0")
PY
    # ${a[@]+"${a[@]}"}: an empty array is "unbound" under `set -u` in macOS's bash 3.2.
    curl -fsS ${CB_CURL_OPTS[@]+"${CB_CURL_OPTS[@]}"} -u "${CB_USERNAME}:${CB_PASSWORD}" "${CB_QUERY_URL}/query/service" \
      --data-urlencode "statement=${stmt}" --data-urlencode "query_context=${ctx}" | python3 -c 'import sys,json;r=json.load(sys.stdin);print(r["status"], (r.get("errors") or [""])[0])'
  done
}
