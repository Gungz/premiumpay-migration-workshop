#!/usr/bin/env bash
# Provisions per-attendee Atlas clusters for the workshop (instructor/SA run).
#
#   infra/atlas/provision-atlas.sh --seats 3 --region AP_SOUTHEAST_1
#   infra/atlas/provision-atlas.sh --seats 2 --dry-run          # print the plan, change nothing
#   infra/atlas/provision-atlas.sh --teardown --seats 3         # delete the clusters + db users
#
# What it does per seat i:
#   1. creates cluster <prefix>-<i> (M10, MongoDB 8.0) unless it already exists
#   2. creates database user `premiumpay` with a generated password (skipped if the user exists)
#   3. writes infra/env/atlas-seat-<i>.env (gitignored) so the seat is lab-ready, and appends
#      seat,cluster,user,password,connection-string to out/atlas-roster.csv (gitignored, mode 600)
# The ACCESS LIST is NOT touched: add attendee IPs manually (atlas accessLists create --currentIp,
# or one CIDR per venue) — the script prints the reminder.
#
# Prereqs: atlas CLI installed and authenticated (`atlas auth login`, or API keys in the env);
# node on PATH (JSON parsing). Cost: M10 bills hourly — pause or delete after the day (TESTING.md 13).
set -euo pipefail

SEATS=2; REGION=AP_SOUTHEAST_1; TIER=M10; PROVIDER=AWS; PREFIX=premiumpay-test; MDB=8.0; PROJECT=""
WAIT=1; TEARDOWN=0; DRYRUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --seats) SEATS="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --tier) TIER="$2"; shift 2 ;;
    --provider) PROVIDER="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --mdb) MDB="$2"; shift 2 ;;
    --project) PROJECT="$2"; shift 2 ;;
    --no-wait) WAIT=0; shift ;;
    --teardown) TEARDOWN=1; shift ;;
    --dry-run) DRYRUN=1; shift ;;
    *) echo "unknown argument: $1"; exit 2 ;;
  esac
done

command -v atlas >/dev/null || { echo "atlas CLI not found: https://www.mongodb.com/docs/atlas/cli/stable/"; exit 1; }
command -v node >/dev/null || { echo "node not found"; exit 1; }
PJ=(); [ -n "$PROJECT" ] && PJ=(--projectId "$PROJECT")

# a project id must exist: verify auth + project up front
if [ "$DRYRUN" -eq 0 ]; then
  atlas clusters list ${PJ[@]+"${PJ[@]}"} >/dev/null || { echo "atlas auth/project failed: run 'atlas auth login' and check --project"; exit 1; }
fi

OUT=out; ROSTER="$OUT/atlas-roster.csv"; ENVDIR=infra/env
mkdir -p "$OUT"

if [ "$TEARDOWN" -eq 1 ]; then
  for i in $(seq 1 "$SEATS"); do
    C="${PREFIX}-${i}"
    if [ "$DRYRUN" -eq 1 ]; then echo "dry-run: atlas clusters delete $C (data is destroyed)"; continue; fi
    atlas clusters delete "$C" ${PJ[@]+"${PJ[@]}"} --force && echo "deleted cluster $C"
    atlas dbusers delete premiumpay ${PJ[@]+"${PJ[@]}"} --force 2>/dev/null && echo "deleted db user premiumpay" || true
  done
  echo "done: clusters deleted (backups per the project's retention policy)"
  exit 0
fi

run() { if [ "$DRYRUN" -eq 1 ]; then echo "dry-run: $*"; else "$@"; fi; }

echo "provisioning $SEATS cluster(s): prefix=$PREFIX tier=$TIER mdb=$MDB provider=$PROVIDER region=$REGION"
[ -n "$PROJECT" ] && echo "project: $PROJECT"

for i in $(seq 1 "$SEATS"); do
  C="${PREFIX}-${i}"
  if [ "$DRYRUN" -eq 0 ] && atlas clusters describe "$C" ${PJ[@]+"${PJ[@]}"} >/dev/null 2>&1; then
    echo "  $C exists: skipping creation"
  else
    echo "  creating $C (takes several minutes)"
    run atlas clusters create "$C" --provider "$PROVIDER" --region "$REGION" --tier "$TIER" --mdbVersion "$MDB" ${PJ[@]+"${PJ[@]}"}
  fi
done

for i in $(seq 1 "$SEATS"); do
  C="${PREFIX}-${i}"
  PW="seat$(openssl rand -hex 12)"
  if [ "$DRYRUN" -eq 0 ]; then
    if atlas dbusers list ${PJ[@]+"${PJ[@]}"} | grep -q 'premiumpay'; then
      echo "  $C: db user 'premiumpay' already exists (password unchanged — see the roster from when it was created)"
    else
      atlas dbusers create readWriteAnyDatabase --username premiumpay --password "$PW" ${PJ[@]+"${PJ[@]}"} >/dev/null
      echo "  $C: db user 'premiumpay' created"
    fi
  else
    echo "dry-run: atlas dbusers create readWriteAnyDatabase --username premiumpay --password \$(generated) "
  fi
  if [ "$DRYRUN" -eq 0 ]; then
    printf 'seat-%s,%s,premiumpay,%s,\n' "$i" "$C" "$PW" >> "$ROSTER"
  fi
done
[ "$DRYRUN" -eq 1 ] || chmod 600 "$ROSTER"

if [ "$DRYRUN" -eq 0 ] && [ "$WAIT" -eq 1 ]; then
  echo "waiting for clusters to be IDLE (M10 takes ~5-10 minutes)..."
  for i in $(seq 1 "$SEATS"); do
    C="${PREFIX}-${i}"
    for _ in $(seq 1 60); do
      STATE=$(atlas clusters describe "$C" ${PJ[@]+"${PJ[@]}"} --output json | node -e "let d='';process.stdin.on('data',(c)=>d+=c).on('end',()=>{console.log(JSON.parse(d).stateName)})")
      [ "$STATE" = "IDLE" ] && { echo "  $C: IDLE"; break; }
      sleep 15
    done
  done
fi

if [ "$DRYRUN" -eq 0 ]; then
  for i in $(seq 1 "$SEATS"); do
    C="${PREFIX}-${i}"
    SRV=$(atlas clusters connectionStrings describe "$C" ${PJ[@]+"${PJ[@]}"} | grep -m1 'mongodb+srv' | tr -d ' \r')
    HOST=${SRV#mongodb+srv://}
    PW=$(sed -n "s/^seat-$i,$C,premiumpay,\([^,]*\),.*/\1/p" "$ROSTER" | tail -1)
    ENVF="$ENVDIR/atlas-seat-$i.env"
    cat > "$ENVF" <<ENV
DATA_BACKEND=mongodb
MONGODB_URI='mongodb+srv://premiumpay:$PW@$HOST/?retryWrites=true&w=majority&appName=premiumpay'
MONGODB_DB_PREFIX=premiumpay_
ENV
    chmod 600 "$ENVF"
    sed -i '' "s|^seat-$i,$C,premiumpay,\([^,]*\),\$|seat-$i,$C,premiumpay,\1,$SRV|" "$ROSTER" 2>/dev/null || \
      sed -i "s|^seat-$i,$C,premiumpay,\([^,]*\),\$|seat-$i,$C,premiumpay,\1,$SRV|" "$ROSTER"
    echo "  $C: wrote $ENVF (connection string: $SRV)"
  done
fi

echo
echo "NEXT STEPS (manual):"
echo "  1. ACCESS LIST (not automated): add each attendee's IP — atlas accessLists create --currentIp (per seat),"
echo "     or one CIDR for the venue: atlas accessLists create <cidr>"
echo "  2. hand out seat env files: infra/env/atlas-seat-<i>.env (see docs/ATTENDEE-SETUP.md section 4)"
echo "  3. passwords: $ROSTER (gitignored) — share over a private channel, not email/chat"
echo "  4. after the workshop: pause or delete (M10 bills hourly) — infra/atlas/provision-atlas.sh --teardown --seats $SEATS"
