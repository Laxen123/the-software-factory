#!/usr/bin/env bash
# PreToolUse Edit|Write|MultiEdit hook — Tier 1 of plan 977. Keeps the shared MAIN
# checkout clean: DENIES an edit to a non-allowlisted, non-gitignored path on the
# main checkout (forcing it into a worktree), so loose dirt can't wedge coord/land
# ops (the plan-956 / plan-961 incidents). Worktree edits, allowlisted bookkeeping
# (plans/specs/handoff/INDEX/wiki + .claude config), and gitignored scratch are
# allowed; a deliberate one-shot fix on master is allowed via CLEAN_MAIN_AUTHORIZED=1.
#
# All logic + the single shared allowlist live in the node module (guaranteed
# present; no `jq`). The module reads the PreToolUse payload from stdin, prints the
# deny JSON to stdout on a block, and is empty + exit 0 on allow. `$(dirname "$0")`
# locates the repo so this works regardless of the hook's working directory.
#
# Plan 6928: starts no `dirname` (the folder comes from `${0%/*}` or, for a backslash-only `$0`, `${0%\\*}`; a bare `$0` is `.`,
# the same form worktree-guard.sh uses), and with CLEAN_MAIN_AUTHORIZED=1 it answers at once, with
# no process at all. The value test is the one `decide` makes first (exactly `1`; an empty stdout
# and exit 0 is its allow answer). The stdin payload goes unread on that path, which a hook may do.
if [ "${CLEAN_MAIN_AUTHORIZED:-}" = "1" ]; then
  exit 0
fi
case "$0" in
  */*) hook_dir=${0%/*} ;;
  *\\*) hook_dir=${0%\\*} ;; # a pure-backslash Windows $0 (dirname read it too)
  *) hook_dir=. ;;
esac
exec node "$hook_dir/../main-checkout-clean-guard.mjs"
