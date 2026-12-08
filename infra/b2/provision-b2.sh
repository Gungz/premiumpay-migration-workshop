#!/usr/bin/env bash
# Generates one cloud-init file per seat plus a roster CSV with credentials to hand out.
# Usage: REPO_URL=https://git.example.com/premiumpay-migration-workshop.git ./provision-b2.sh 20 [pair]
# Feed out/seat-XX.yaml to your cloud CLI as user-data, for example
#   aws ec2 run-instances --instance-type m6i.xlarge --user-data file://out/seat-01.yaml ...
#   gcloud compute instances create seat-01 --machine-type e2-standard-4 --metadata-from-file user-data=out/seat-01.yaml
set -euo pipefail
N="${1:?number of attendees}"; MODE="${2:-solo}"
: "${REPO_URL:?set REPO_URL}"
HERE="$(cd "$(dirname "$0")" && pwd)"; OUT="$HERE/out"; mkdir -p "$OUT"
SEATS=$N; [ "$MODE" = pair ] && SEATS=$(( (N + 1) / 2 ))
echo "seat,admin_password,app_password,vm_ip" > "$OUT/roster.csv"
for i in $(seq -w 1 "$SEATS"); do
  ADMIN=$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9' | head -c 16)
  APP=$(openssl rand -base64 18 | tr -dc 'A-Za-z0-9' | head -c 16)
  sed -e "s|\${REPO_URL}|${REPO_URL}|g" -e "s|\${CB_PASSWORD}|${ADMIN}|g" -e "s|\${CB_APP_PASSWORD}|${APP}|g" \
    "$HERE/cloud-init.yaml" > "$OUT/seat-$i.yaml"
  echo "seat-$i,$ADMIN,$APP," >> "$OUT/roster.csv"
done
echo "Wrote $SEATS seat files to $OUT (mode=$MODE). Fill vm_ip in roster.csv after launch. Keep roster.csv private."
