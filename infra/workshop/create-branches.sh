#!/usr/bin/env bash
# Creates the checkpoint branches from a verified main. Run AFTER section 1 of
# docs/INSTRUCTOR-RUNBOOK.md (git init + commit + push). Safe to re-run: existing
# branches are skipped; delete one to rebuild it.
#
#   lab-N-solution  (N = 1..6)  pointer at main: the verified tree, i.e. the answer key
#   lab-3-start     v1 payment shim + dd/MM/yyyy parsing removed (migration-toolkit)
#   lab-4-start     MongoDB adapter KV/transaction methods stubbed (node-ts)
#   lab-5-start     domain services refund/billing, triggers and $search staged out (node-ts)
set -euo pipefail
git rev-parse --verify main >/dev/null 2>&1 || { echo "no main branch: run docs/INSTRUCTOR-RUNBOOK.md section 1 first"; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"

for BR in lab-3-start lab-4-start lab-5-start; do
  if git rev-parse --verify "$BR" >/dev/null 2>&1; then
    echo "$BR already exists: skipping (delete it first to rebuild)"
    continue
  fi
  git checkout -q -b "$BR" main
  node "$HERE/apply-stubs.mjs" "$HERE/stubs/$BR"
  git add -A
  git commit -q -m "lab ${BR#lab-}-start: stripped start state (answer key: lab-${BR#lab-}-solution)"
  git checkout -q main
  echo "created $BR"
done

for N in 1 2 3 4 5 6; do
  git rev-parse --verify "lab-$N-start" >/dev/null 2>&1 || git branch "lab-$N-start" main
  git rev-parse --verify "lab-$N-solution" >/dev/null 2>&1 || git branch "lab-$N-solution" main
done

echo
echo "branches now:"
git branch --list 'lab-*'
echo
echo "push: git push origin \$(git for-each-ref --format='%(refname)' refs/heads/lab-*)"
