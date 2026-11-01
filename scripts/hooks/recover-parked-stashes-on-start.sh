#!/usr/bin/env bash
# Refresh the read-only MAIN plan view, then inventory local dirt snapshots.
# Never apply or delete parked snapshots.
set -eu
script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
# Anchor both the implementation and repository to this registered hook, not the
# caller's cwd (SessionStart may run from a linked worktree or an unrelated dir).
if refresh_error="$(node "$script_dir/../plan-store-ref.mjs" refresh --main --repo "$script_dir/../.." 2>&1)"; then
  refresh_error="" # Successful JSON is bookkeeping, not session context.
else
  refresh_error="${refresh_error:-plan-store-ref refresh failed without diagnostic output}"
fi
refs="$(git for-each-ref --format='%(refname) %(objectname)' refs/heads/coord/parked/ 2>/dev/null || true)"
[ -n "$refs" ] || [ -n "$refresh_error" ] || exit 0
node -e 'const messages=[]; if(process.argv[1]) messages.push("MAIN plan view refresh failed; authoritative writes may already have succeeded. Preserve local/staged edits and retry plan-store-ref refresh --main.\n"+process.argv[1]); if(process.argv[2]) messages.push("Local MAIN dirt snapshots (inspect with git show <ref>):\n"+process.argv[2]); process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:messages.join("\n\n")}}))' "$refresh_error" "$refs"
exit 0
