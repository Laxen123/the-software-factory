#!/usr/bin/env bash
# Inventory local dirt snapshots, report the last background MAIN plan-view refresh if it failed,
# and start the next refresh in the background. Never apply or delete parked snapshots.
#
# This is only the registered entry: refresh-plan-view-in-background.mjs does the whole step with
# one git call (plan 9531). Starting a program is what costs time on a busy computer, and this hook
# has a 10 s limit. The refresh itself runs detached, off the session's clock (plan 5944).
#
# On a cloud box the same background worker first completes master's history (plan 9066). This hook
# only says that it was started; `cloud-history.mjs ready` is what proves it.
set -eu
# Anchor the implementation and the repository to this registered hook, not the caller's cwd
# (SessionStart may run from a linked worktree or an unrelated dir). No `dirname`: one program less.
case "$0" in
  */*) script_dir="${0%/*}" ;;
  *) script_dir=. ;;
esac
# Its errors stay on standard error: a warning mixed into standard output would break the JSON.
node "$script_dir/refresh-plan-view-in-background.mjs" --session-start --repo "$script_dir/../.." ||
  node -e 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:"MAIN plan view refresh failed: scripts/hooks/refresh-plan-view-in-background.mjs could not run, so no refresh was started and parked MAIN changes were not listed. List them with git for-each-ref refs/heads/coord/parked/."}}))'
exit 0
