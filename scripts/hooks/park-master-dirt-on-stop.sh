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
# Reports can exceed the Windows command line limit. Keep the heading and 30 typical
# Windows paths within the 10,000-character systemMessage cap (plan 9224).
printf '%s' "$out" | node -e '
  const lines = require("node:fs").readFileSync(0, "utf8").split("\n");
  if (lines.length > 31) {
    const more = lines.length - 31;
    lines.length = 31;
    lines.push(`  ... and ${more} more; the whole list: node scripts/pre-yield-guard.mjs`);
  }
  process.stdout.write(JSON.stringify({systemMessage: lines.join("\n")}));
'
exit 0
