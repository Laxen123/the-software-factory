#!/usr/bin/env bash
# PreToolUse Edit|Write|MultiEdit hook: BLOCK a write into a plan worktree owned
# by a DIFFERENT session. Plan 958.
#
# Root cause (2026-06-22 953/924 collision): a second top-level session entered an
# already-claimed worktree and wrote stray edits, because every prior guard (the
# ref-CAS `acquire`, the dirty-tree check, the 6h-stale heuristic) is ADVISORY —
# honored only if the LLM runs and reads it. This hook makes a cross-owner write
# impossible at the harness layer.
#
# Identity (verified against the Claude Code hooks docs): the PreToolUse payload
# carries a stable per-session `session_id` (distinct between two concurrent
# sessions). A SUBAGENT call carries its OWN `session_id` PLUS an `agent_id`.
# Ownership is bound one of two ways. Since plan 5741 task 3, cut-worktree.mjs stamps
# `.owner` from the plan's claim, and pre-binds `sessionUuid` when the claim's session
# equals the cutting process's CLAUDE_CODE_SESSION_ID (the same id this payload carries
# as `session_id`). Otherwise `sessionUuid` stays null and ownership is bound
# TRUST-ON-FIRST-WRITE: the first top-level write into a worktree whose `.owner` has no
# `sessionUuid` claims it. Either way, later writes by a different `session_id` are denied.
#
# Exemptions:
#   - SUBAGENT calls (payload has `agent_id`): a subagent is spawned by a session
#     already working the repo and has a different session_id from its parent, so
#     gating it would false-block the owner's own subagents. The real threat (a
#     foreign TOP-LEVEL session) carries no agent_id and IS gated.
#   - `agent-*` worktrees (subagent isolation:"worktree" checkouts): owned by the
#     dispatching session's subagents; never gated.
#   - Writes OUTSIDE any `.claude/worktrees/<slug>/` (the master checkout): allowed.
#
# Scope: Edit/Write/MultiEdit only (Bash-driven writes are out of scope — path-
# gating arbitrary shell is unreliable; the source edits that matter go through
# these tools). Like worktree-guard.sh, "deny" is the permissionDecision JSON on
# stdout (always exit 0); "allow" is empty stdout. No `jq` (undeclared external
# that fails OPEN when absent — plan 683); the payload + `.owner` are parsed with
# node, which is guaranteed present in this repo.
set -eu

# Read the payload with the `read` builtin, not `$(cat)`: no process starts here (plan 6928).
# `read` returns 1 at end of input without a NUL, hence `|| true`. Unlike `$(cat)` it keeps
# trailing newlines; JSON.parse ignores whitespace around the value, so the parse is the same.
IFS= read -r -d '' raw || true

# Fast exit with no process start (plan 6928 S4). The guard gates only a file_path holding
# `/.claude/worktrees/` (the `case` below), and in JSON text those letters appear either as
# themselves or as a `\uXXXX` escape (JSON.parse decodes `\u` only with four hex digits; any
# other `\u` is a parse error, which allows anyway). So a payload holding neither `worktrees`
# in any letter case nor such an escape cannot be gated: allow it here, as the full path would.
# Nothing that starts a process may sit above this `case`. A session working inside a work
# copy carries the word in `cwd`, so its calls still go down the full path, as they should.
case "$raw" in
  *[Ww][Oo][Rr][Kk][Tt][Rr][Ee][Ee][Ss]*) : ;;
  *\\u[0123456789ABCDEFabcdef][0123456789ABCDEFabcdef][0123456789ABCDEFabcdef][0123456789ABCDEFabcdef]*) : ;;
  *) exit 0 ;;
esac

nl='
'

# Parse session_id / agent_id / tool_input.file_path with node (never jq). node catches
# JSON errors internally and always exits 0, so `set -e` is safe. session_id and agent_id
# are opaque identifiers, never multi-line, so we STRIP any CR/LF from them: a newline
# injected into one cannot shift the line split and spoof another field (a crafted
# session_id with a "\n" must not let an attacker fake a non-empty agent_id and dodge the
# guard). file_path is emitted LAST and read as "the rest of the output", so a path that
# legitimately contains a newline is preserved rather than truncated. The payload goes in
# through a here-string, not a pipe from printf (plan 6928).
parsed=$(node -e '
let s="";process.stdin.on("data",d=>{s+=d}).on("end",()=>{
  let j={};try{j=JSON.parse(s)}catch{}
  const id=(v)=>String(v==null?"":v).replace(/[\r\n]/g,"");
  const sid=id(j&&j.session_id);
  const aid=id(j&&j.agent_id);
  const fp=String((j&&j.tool_input&&j.tool_input.file_path)||"").replace(/\r/g,"");
  process.stdout.write(sid+"\n"+aid+"\n"+fp);
})' <<<"$raw")
# Split the lines with parameter expansion, not sed/tail (plan 6928): SESSION is line 1,
# AGENT line 2, FILE everything after the second newline (empty when there is none), the
# same values `sed -n 1p`, `sed -n 2p` and `tail -n +3` gave.
SESSION=${parsed%%"$nl"*}
case "$parsed" in
  *"$nl"*) rest=${parsed#*"$nl"} ;;
  *) rest= ;;
esac
AGENT=${rest%%"$nl"*}
case "$rest" in
  *"$nl"*) FILE=${rest#*"$nl"} ;;
  *) FILE= ;;
esac

# No file path (malformed payload, or a non-file tool) → nothing to gate.
[ -n "$FILE" ] || exit 0

# Unknown writer (payload carried no session_id) → do NOT gate AND do NOT bind. Binding an
# EMPTY owner would brick the worktree (every real, non-empty session would then mismatch
# and be denied). Fail-open is safe here: a real harness call always carries session_id,
# and an identity-less call is not the cross-session collision this guards against.
[ -n "$SESSION" ] || exit 0

# A subagent call (has agent_id) is exempt (see the Exemptions note above).
[ -z "$AGENT" ] || exit 0

# Normalize Windows backslashes so the path match works regardless of slash form
# (parameter expansion, not tr: plan 6928).
norm=${FILE//\\//}

# Only gate writes that land inside some `.claude/worktrees/<slug>/<...>`. Pattern-
# matching the path directly means we depend on neither CLAUDE_PROJECT_DIR nor git.
# Plan 8482: the folder matches in any letter case (Windows ignores case), with bracket pairs as in
# the filter above, so no process starts. The folder is then taken from the path as typed, so a
# system that tells the two spellings apart reads the right owner file.
wt_folder='/.[Cc][Ll][Aa][Uu][Dd][Ee]/[Ww][Oo][Rr][Kk][Tt][Rr][Ee][Ee][Ss]/'
case "$norm" in
  *$wt_folder*/*) : ;;
  *) exit 0 ;;
esac
after="${norm#*$wt_folder}"
slug="${after%%/*}"
rest_of_path="${after#*/}"
wtdir="${norm%"/$rest_of_path"}"

# `agent-*` isolation worktrees are exempt.
case "$slug" in
  agent-*) exit 0 ;;
esac

owner_file="${wtdir}/.owner"

# Read the bound owner. "__MISSING__" = no .owner file (or unparseable); "" = a
# creator-only stamp with sessionUuid null/absent (not yet bound).
bound=$(node -e '
const fs=require("fs");
try{const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(o.sessionUuid==null?"":String(o.sessionUuid))}
catch{process.stdout.write("__MISSING__")}
' "$owner_file") || true
# Drop every CR, then the trailing newlines, in that order: the value `| tr -d '\r'` inside
# `$(...)` gave (plan 6928). `|| true` above keeps the old pipeline's exit status (tr's, 0).
case "$bound" in
  *$'\r'*)
    bound=${bound//$'\r'/}
    while :; do
      case "$bound" in
        *"$nl") bound=${bound%"$nl"} ;;
        *) break ;;
      esac
    done
    ;;
esac

# Trust-on-first-write: an unbound worktree is claimed by this writer. Known narrow
# limitation: two sessions racing to be the FIRST writer of the same fresh worktree can
# both read "unbound" and both be allowed before either binds (last write wins .owner).
# The threat model is COOPERATING parallel sessions (accidental double-pickup), not an
# adversary, and the owning session creates + first-writes the worktree before any sibling
# even knows it exists, so the window is effectively closed in practice; file-locking is
# not worth its cost here.
if [ "$bound" = "__MISSING__" ] || [ -z "$bound" ]; then
  node -e '
const fs=require("fs");const f=process.argv[1],sid=process.argv[2];
let o={};try{o=JSON.parse(fs.readFileSync(f,"utf8"))}catch{}
o.sessionUuid=sid;
fs.writeFileSync(f,JSON.stringify(o));
' "$owner_file" "$SESSION" || true
  exit 0
fi

# The owner writing into its own worktree.
[ "$bound" = "$SESSION" ] && exit 0

# A foreign top-level session: DENY. The reason is rendered through node's JSON.stringify
# (NOT a raw printf interpolation) so a slug or session id that ever contained a quote,
# backslash, or newline cannot break the JSON or inject, the way a printf-built string
# could (a malformed deny payload would fail-open: the harness ignores it and the write
# proceeds).
# The first 8 characters of each id. `${v:0:8}` equals `cut -c1-8` only for a one-line
# ASCII value (cut counts bytes and cuts every line), so an id holding anything else keeps
# the original cut (plan 6928). Session ids are UUIDs, so the expansion is the common case.
idchars='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz._:-'
case "$bound" in
  *[!"$idchars"]*) short_owner=$(printf '%s' "$bound" | cut -c1-8) ;;
  *) short_owner=${bound:0:8} ;;
esac
case "$SESSION" in
  *[!"$idchars"]*) short_self=$(printf '%s' "$SESSION" | cut -c1-8) ;;
  *) short_self=${SESSION:0:8} ;;
esac
reason="worktree-owner-guard: '${slug}' is owned by a DIFFERENT live session (owner=${short_owner}, you=${short_self}). A parallel session holds this plan worktree, so do NOT write into it. Go read-only and surface to the operator, or cut your own worktree. Ownership is bound trust-on-first-write via .claude/worktrees/${slug}/.owner (plan 958). If you legitimately TOOK OVER this plan from a dead holder, claim it with node scripts/claim-plan.mjs acquire <id> --slug ${slug} --resume, which releases this binding so your first write re-binds it (plan 4502)."
node -e 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:process.argv[1]}}))' "$reason"
exit 0
