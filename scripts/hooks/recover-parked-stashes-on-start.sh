#!/usr/bin/env bash
# Inventory local dirt snapshots, report the last background MAIN plan-view refresh if it failed,
# and start the next refresh in the background. Never apply or delete parked snapshots.
#
# The refresh no longer runs on the session's clock (plan 5944): a full refresh takes tens of
# seconds and this hook has a 10 s limit, so the harness cut it off on almost every start.
# refresh-plan-view-in-background.mjs starts it detached (single flight) and returns at once; a
# failed refresh is reported on the next start.
set -eu
script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
# Anchor the implementation and the repository to this registered hook, not the caller's cwd
# (SessionStart may run from a linked worktree or an unrelated dir).
repo="$script_dir/../.."
if refresh_error="$(node "$script_dir/refresh-plan-view-in-background.mjs" --repo "$repo" 2>&1)"; then
  : # Empty unless the previous background refresh failed.
else
  refresh_error="${refresh_error:-background plan-view refresh helper failed without diagnostic output}"
fi
refs="$(git -C "$repo" for-each-ref --format='%(refname) %(objectname)' refs/heads/coord/parked/ 2>/dev/null || true)"
[ -n "$refs" ] || [ -n "$refresh_error" ] || exit 0
node -e 'const messages=[]; if(process.argv[1]) messages.push("MAIN plan view refresh failed; authoritative writes may already have succeeded. Preserve local/staged edits and retry plan-store-ref refresh --main.\n"+process.argv[1]); if(process.argv[2]) messages.push("Local MAIN dirt snapshots (inspect with git show <ref>):\n"+process.argv[2]); process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:messages.join("\n\n")}}))' "$refresh_error" "$refs"
exit 0
