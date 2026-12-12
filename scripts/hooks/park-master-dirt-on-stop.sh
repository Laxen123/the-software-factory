#!/usr/bin/env bash
# Report aged MAIN dirt at Stop; never change or publish the tree.
set -eu
# Run from this script's own checkout, never the session's folder: a session can sit in a
# worktree the land has already torn down, and a cwd-relative path then fails (plan 6551).
# The script's folder comes from parameter expansion, not `dirname` + `pwd` in a subshell:
# those cost three process starts per Stop on Windows (plan 6928, 146 ms vs 42 ms median).
# Both `/` and `\` separate, as MSYS dirname treats them.
here="${0%[/\\]*}"
[ "$here" != "$0" ] || here=.
cd "${here:-/}/../.."
out="$(node scripts/pre-yield-guard.mjs --slug stop-hook --age-ms 90000 2>&1 || true)"
[ -n "$out" ] || exit 0
node -e 'process.stdout.write(JSON.stringify({systemMessage:process.argv[1]}))' "$out"
exit 0
