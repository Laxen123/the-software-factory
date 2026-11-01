#!/usr/bin/env bash
# Report aged MAIN dirt at Stop; never change or publish the tree.
set -eu
out="$(node scripts/pre-yield-guard.mjs --slug stop-hook --age-ms 90000 2>&1 || true)"
[ -n "$out" ] || exit 0
node -e 'process.stdout.write(JSON.stringify({systemMessage:process.argv[1]}))' "$out"
exit 0
