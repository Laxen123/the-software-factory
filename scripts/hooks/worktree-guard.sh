#!/usr/bin/env bash
# PreToolUse Bash hook: block git merge / git push to master when worktrees
# exist under .claude/worktrees/, unless the push is limited to hook-maintenance
# or handoff-claim files, or the caller prefixes DONE_WORKTREE_AUTHORIZED=1.
#
# Auto-allow file set (handoff-claim + hook-maintenance):
#   - docs/handoff/current.md                 (pickup-plan claim lock; rolling handoff — plan 857)
#   - docs/handoff/board.md                   (plan 169 board, relocated under docs/handoff/ — plan 857)
#   - docs/handoff/sessions/**                (plan 205 per-session entries, relocated — plan 857)
#   - docs/handoff/infra-debt.md              (plan 2531 rolling debt list — one of the TWO plain-doc carve-outs from the docs/handoff/** coordWrite rule; hand-edited on master by design)
#   - docs/handoff/grammar-debt.md            (dangling-ok: documents the live ALLOWED_RE entry, inert where the optional ledger is absent; plan 3944; operator-chartered 2026-08-10 grammar/tags one-off ledger — the OTHER plain-doc carve-out, same hand-edited-on-master contract as infra-debt.md above)
#   - docs/handoff/pipeline-debt.md           (dangling-ok: documents the live ALLOWED_RE entry and the project-side runbook behind it, inert where the optional ledger is absent; plan 4335; Stage 6 pipeline-debt ledger, created at the operator's request 2026-09-28 — its routing rule, confirmed 2026-09-28, is recorded in the disposition file the project's plans-workflow runbook names — the THIRD plain-doc carve-out, same hand-edited-on-master contract as infra-debt.md / grammar-debt.md above)
#   - .claude/settings.json                   (hook config edits)
#   - docs/INDEX.md                           (pickup-plan path-pointer rewrite, atomic with CLAIM)
#   - docs/superpowers/plans/**               (claim-plan acquire projects the move to in-progress/)
#   - docs/superpowers/specs/**               (brainstorming/strategy spec docs land straight to master; sibling of plans/)
#   - docs/superpowers/batches/**             (plan-1467 batch-folder bookkeeping; doc-only, sibling of plans/ — plan 1684)
#   - docs/runbooks/ (.md files)             (procedure prose; doc-only, lands straight to master so a same-session correction isn't deferred — plan 2692. `.md` ONLY: the committed cloud-drain-setup-script.sh under runbooks is executable, not prose)
#   - wiki/**                                 (live subject-synthesis wiki; doc-only, lands straight to master — plan 934)
#   - WIKI.md                                 (wiki schema / Layer 3 — plan 934)
#   - CLAUDE.md, docs/coord/ (.md files), project pipeline and feature docs
#                                             (same-turn ruling prose; doc class in main-checkout-allowlist.mjs since plan 5079)
#
# Triggered 2026-05-23 cramped-laptop session — initial coarse guard blocked
# every push-to-master while any worktree existed; broke the pickup-plan claim
# flow which legitimately pushes handoff.md to master before creating its own
# worktree. The narrow auto-allow restores that workflow without re-opening
# the worktree-merge hole.
#
# Widened 2026-05-25 (plan 129 done-worktree carry-forward) — pickup-plan
# added a `git mv` of the plan file into `in-progress/` PLUS an
# INDEX.md path-pointer rewrite, both required to land atomically with
# the handoff.md CLAIM. The original auto-allow set (handoff.md only)
# rejected the three-file CLAIM commit, forcing every pickup to use the
# DONE_WORKTREE_AUTHORIZED=1 escape — defeats the auto-allow's purpose.
# The widened set still rejects code/test/config pushes; only plan-bookkeeping
# files pass without the explicit-authorize escape.
#
# Chained-commit fix 2026-05-27 (skill-streamline phase 2 follow-up) —
# the original auto-allow consulted `git log origin/master..HEAD` to read
# the file set. That's empty when the command is a chained
# `git add … && git commit … && git push origin master` (PreToolUse runs
# BEFORE any of the chain has executed), so chained commits even of pure
# plan-bookkeeping files fell through to deny. Added a second branch that
# parses `git add <file>` arguments out of the command text when origin
# has nothing queued. Broad adds (`-A`, `-u`, `--all`, `.`, `--update`)
# can't be scope-validated and still deny.
#
# Widened 2026-05-31 — brainstorming/strategy spec docs (docs/superpowers/specs/**)
# land straight to master per CLAUDE.md's "commit + push doc work immediately"
# rule, same as plans/**. Sibling dir, same doc-only risk profile; without this
# every spec push was forced through DONE_WORKTREE_AUTHORIZED=1 because worktrees
# (≈always present in this repo) keep the guard armed.
#
# Quoted-argument fix 2026-06-09 (plan 496) — the trigger match (`git merge` /
# `git push … master`) ran against the ENTIRE raw command string, so trigger
# TEXT inside a quoted argument — a `next-plan-id.mjs claim --blurb "…"`, a
# `git commit -m "…"` message, an `echo "…"` — falsely armed the guard even
# when the actual invocation was a self-scoping coord tool that only pushes
# bookkeeping paths. Minting a plan whose blurb described a "git push to master"
# flow was DENIED purely for its prose. Fix: anchor the trigger to a COMMAND
# BOUNDARY — start of line, or right after a separator (`&& || ; |` / `(`) or an
# env-assignment prefix — matched on the RAW command. Trigger text mid-prose
# inside a quoted arg ("… the git push to master flow …", a `git commit -m`
# message, an `echo "…"`) is not at a boundary, so it no longer arms the guard.
# The match deliberately stays on the RAW string (NOT a quote-stripped copy): an
# oddly-quoted but REAL push (`git push origin "master"`) must still be blocked,
# and stripping quotes would drop the refspec and open a fail-OPEN hole. The
# auto-allow path-set logic below still parses the ORIGINAL "$cmd".
#
# Known fail-SAFE limitation: a literal command separator INSIDE a quoted arg
# (a blurb quoting a whole `… && git push origin master` chain) still trips the
# boundary match and is over-blocked. Realistic plan summaries are prose, not
# `&&`-chains, so this is rare; reword the arg or prefix DONE_WORKTREE_AUTHORIZED=1.
# (An "early-allow the coord tools by basename" escape was prototyped and
# dropped: every variant reopened a fail-OPEN — the tool name matched inside a
# comment/arg of a real push, or a `bash -c "git push …"` wrapper slipped through.
# For a guard, a fail-safe over-block beats a fail-open bypass.)
#
# Widened 2026-06-21 (plan 934, operator-authorized) — the wiki (`wiki/**`,
# `WIKI.md`) became a live subject-synthesis layer with a "fold findings into
# the page every session" ingest rule. It is doc-only (no prod impact, exempt
# from /code-review), same risk profile as plans/specs/handoff, so it joins the
# straight-to-master auto-allow set. Otherwise every wiki edit needed a
# worktree-land or the DONE_WORKTREE_AUTHORIZED=1 escape — the exact friction
# that let the wiki rot.
#
# Widened 2026-07-10 (plan 1684) — docs/superpowers/batches/** (the plan-1467
# batch-folder surface, e.g. docs/superpowers/batches/<slug>/batch.md) had NO
# sanctioned creation path: this allow-list predated plan 1467 and omitted it,
# and coord-edit.mjs refused the new (untracked) file outright. The only batch
# folder that ever landed did so via the stop-hook auto-heal committing it as
# idle dirt — an accident, not a flow. It's coord bookkeeping doc-only, same
# risk profile as plans/**/specs/**, so it joins the straight-to-master set.
#
# Widened 2026-09-11 (plan 3944) — the grammar-debt ledger beside infra-debt.md is CLAUDE.md's
# OTHER plain-doc carve-out (alongside infra-debt.md above), hand-edited on
# master by the same standing rule since it was chartered 2026-08-10, but this
# allow-list only ever listed infra-debt.md. With a worktree alive (near-always
# true in this repo) a grammar-debt hand-edit-and-push was blocked by THIS
# guard even though it is the sanctioned way to edit it — pushing a session
# toward the DONE_WORKTREE_AUTHORIZED=1 escape for a doc-only file. This is a
# DIFFERENT mechanism from the worktree-branch wiki/ledger-diff guard in
# scripts/hooks/pre-push.sh:
# that gates what a worktree BRANCH may carry (a commit that must never ride
# one), while this guard gates a push-to-master ATTEMPT while any worktree
# exists at all — do not merge the two ideas.
#
# Widened 2026-09-28 (plan 4335) — docs/handoff/pipeline-debt.md is the Stage 6 (dangling-ok: the optional domain ledger, absent in a fresh adopter)
# twin of infra-debt.md, created at the operator's request the same day (its
# routing rule, confirmed 2026-09-28, is recorded in the disposition file docs/runbooks/plans-workflow.md names (dangling-ok: the project-side plan-policy front door)
# ), and the THIRD plain-doc carve-out from the docs/handoff/**
# coordWrite rule (alongside infra-debt.md and grammar-debt.md above). Same
# defect as the plan-3944 widening: this allow-list didn't know the file, so
# with a worktree alive
# (near-always true in this repo) a hand-edit-and-push of pipeline-debt.md was
# blocked by THIS guard even though it is the sanctioned way to edit it — the
# file's own creating commit had to use the DONE_WORKTREE_AUTHORIZED=1 escape.

set -eu

ALLOWED_RE='^(CLAUDE\.md|docs/coord/.*\.md|docs/PIPELINE\.md|docs/FEATURES\.md|docs/handoff/current\.md|docs/handoff/board\.md|docs/handoff/sessions/.*|docs/handoff/infra-debt\.md|docs/handoff/grammar-debt\.md|docs/handoff/pipeline-debt\.md|\.claude/settings\.json|docs/INDEX\.md|docs/superpowers/plans/.*|docs/superpowers/specs/.*|docs/superpowers/batches/.*|docs/runbooks/.*\.md|wiki/.*|WIKI\.md)$'

# Cheap filter FIRST (plan 6581) — the harness cuts this hook off at its 10 s limit and then
# runs the command UNCHECKED (measured 2026-11-23: 226 cut-offs in about 6,650 Bash calls, 82 in
# 100 of them on a command none of this file's rules react to). So the common call must start NO
# process: read stdin with the shell's own `read`, test the raw payload text with one `case`, and
# leave. Nothing above this point and nothing in the filter may start a process (no `$(...)`,
# no pipe, no dirname, no cat/grep/sed/tr/head, no node, no git).
#
# The filter holds every word any rule below reacts to, in any letter case (bracket classes keep
# the match in the shell's own pattern matcher): `merge` and `push` (the trigger), `lock` (the
# stale-lock deny), `pytest` (the sweep deny). A NEW rule in this file adds its word here in the
# same change; scripts/worktree-guard.test.mjs pins one command per rule in upper and mixed case. (dangling-ok: this guard's own test in the source project, the kit ships hooks without their tests)
# The fifth arm is a JSON `\uXXXX` escape: the harness writes ASCII letters as themselves, so a
# payload that escapes a character is sent down the full path instead of being judged on text
# that may hide a word.
#
# Quote-split words (plan 6922): the test also reads a copy of the payload with `\"`, `'` and `\\`
# taken out, so `git pu""sh` and `git me\rge` (the shell runs `git push` and `git merge`) reach the
# reader too. Shell parameter expansion only, no process. A git word hidden in a variable, `eval`,
# an alias or a nested shell stays out of reach, as before.
#
# `|| true` keeps `set -e` alive: `read` returns non-zero at end of input.
IFS= read -r -d '' raw || true
unquoted=${raw//\\\"/}
unquoted=${unquoted//\'/}
unquoted=${unquoted//\\\\/}
case "$raw $unquoted" in
  *[Mm][Ee][Rr][Gg][Ee]* | *[Pp][Uu][Ss][Hh]* | *[Ll][Oo][Cc][Kk]* | *[Pp][Yy][Tt][Ee][Ss][Tt]* | *\\[uU][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]*) ;;
  *)
    # Visibility (plan 683) — a payload with data but no `"command"` key is malformed; surface
    # it on stderr with a builtin rather than failing open with no trace.
    case "$raw" in
      '' | *'"command"'*) ;;
      *) echo "worktree-guard: WARNING — could not extract a command from the hook payload (JSON parse yielded empty); guard cannot evaluate this call" >&2 ;;
    esac
    exit 0
    ;;
esac

# Command extraction (plan 683, one call since plan 6581) — parse the PreToolUse JSON with `node`,
# NOT `jq`. `jq` is an UNDECLARED external; on a host without it (reproduced on
# T2021896) the old `jq -r … 2>/dev/null` swallowed the not-found error and yielded
# an EMPTY command, so the trigger never matched and the guard FAILED OPEN — every
# `git push … master` / `git merge` silently allowed, and worktree-guard.test.mjs
# went 9/9 red on the deny-cases (blocking every scripts/-touching push via the
# pre-push hook). `node` is guaranteed present in this repo (the test already shells
# it), so this is dependency-free.
#
# ONE reader call answers everything this file asks (plan 6581): hand-rolled-step-guard.mjs
# `--worktree-guard-read` prints an eight-line header (escape, stale-lock scope, pytest-sweep,
# git reader, `env -C` flag, and since plan 8482 fast-forward only, printed merge words and push
# sources), a `--` line, then the command text as the guard should judge it:
# carriage returns removed (plan 6922: also a safe variable path from a plain assignment at the
# start of the same command written out, and text no command runs blanked). It replaces the
# inline `node -e` extraction, the `grep` escape test and the two per-word `node` calls, so an
# armed call starts ONE `node` where it started one to three. A reader that throws still prints
# the plain command text with every answer quiet, so the regexes below then judge alone, as before.
# A Windows path written with backslashes only (plan 6928) is cut at its last backslash; before,
# it fell back to `.`, the reader was not found and every answer came back empty.
case "$0" in
  */*) hook_dir=${0%/*} ;;
  *\\*) hook_dir=${0%\\*} ;;
  *) hook_dir=. ;;
esac
reader_out=$(node "$hook_dir/hand-rolled-step-guard.mjs" --worktree-guard-read <<<"$raw" 2>/dev/null || true)
l_escape=""
l_lock=""
l_sweep=""
l_git=""
l_chdir=""
l_ff=""
l_printed=""
l_src=""
l_sep=""
cmd=""
{
  IFS= read -r l_escape && IFS= read -r l_lock && IFS= read -r l_sweep && IFS= read -r l_git &&
    IFS= read -r l_chdir && IFS= read -r l_ff && IFS= read -r l_printed &&
    IFS= read -r l_src && IFS= read -r l_sep && IFS= read -r -d '' cmd
} <<<"$reader_out" || true
cmd=${cmd%$'\n'}
escape_ok=${l_escape#escape=}
stale_lock=${l_lock#stale-lock=}
sweep_hit=${l_sweep#pytest-sweep=}
git_kind=${l_git#git=}
chdir_hit=${l_chdir#chdir=}
# Plan 8482. A value the guard cannot use is the quiet one, which gives the answers as before.
ff_only=${l_ff#ff=}
printed_merges=${l_printed#printed-merges=}
[[ $printed_merges =~ ^[1-9][0-9]{0,5}$ ]] || printed_merges=0
push_src=${l_src#push-src=}

# ── Fewer process starts on this slow path (plan 6928) ───────────────────────────────────────
# The rules below give the answers they gave before; only process starts go. Three means, each
# exact:
#  1. A grep whose pattern needs a word the command does not hold (`merge`, `push`, `master`, `cd`)
#     is not started: a pattern that needs a literal cannot match text without it.
#  2. When the command is ASCII only, the grep, sed, head, tail, tr and sort pipelines on the
#     command are done in the shell: `[[ =~ ]]` with the same pattern, read line by line the way
#     grep reads, grep -o's walk from match to match kept at exact offsets, and `\b` written out as
#     a test of the character before or after. Any other character runs the original pipelines,
#     because there grep and the shell part ways (an emoji is one character to grep and two to
#     bash; a bash glob range such as [A-Z] takes in ı and ſ).
#  3. Each git call runs only on the branch of the rules that reads its answer, and an answer
#     already read is not read again.
# The deny texts go out through `_emit` (the shell's `read` and `printf`), not `cat`.
case "$cmd" in
  *[![:ascii:]]*) cmd_ascii=no ;;
  *) cmd_ascii=yes ;;
esac

_emit() {  # copy stdin (a heredoc) to stdout, as `cat` did
  local _text=""
  IFS= read -r -d '' _text || true
  printf '%s' "$_text"
}

_first_match() {  # $1 = ERE, $2 = ASCII text → _m = the first match `grep -oE "$1" | head -1` prints
  local _l
  _m=""
  mapfile -t _fm_lines <<<"$2"
  for _l in "${_fm_lines[@]}"; do
    if [[ $_l =~ $1 ]]; then
      _m=${BASH_REMATCH[0]}
      return 0
    fi
  done
  return 0
}

# $1 = ERE as grep reads it, $2 = the same ERE for a start that is not a line start (without its
# `^` branch; $1 itself when it has none), $3 = ASCII text → _ms = every match `grep -oE "$1"`
# prints, in order. grep -o goes on searching where the last match ended, and a `^` branch matches
# only at the start of the line, so each match is placed at its exact offset: the first place its
# text occurs at which the anchored pattern matches. _ms_ok=no if the second reading disagrees with
# the first (never seen; the caller then runs grep).
_all_matches() {
  local _l _rest _re _m _s _c _pre _tmp _a _first
  _ms=()
  _ms_ok=yes
  mapfile -t _am_lines <<<"$3"
  for _l in "${_am_lines[@]}"; do
    _rest=$_l
    _re=$1
    _first=yes
    while [[ $_rest =~ $_re ]]; do
      _m=${BASH_REMATCH[0]}
      _s=0
      while :; do
        _tmp=${_rest:_s}
        if [[ $_tmp != *"$_m"* ]]; then
          _ms_ok=no
          return 0
        fi
        _pre=${_tmp%%"$_m"*}
        _c=$((_s + ${#_pre}))
        if [ "$_first" = yes ] && [ "$_c" -eq 0 ]; then _a="^($1)"; else _a="^($2)"; fi
        if [[ ${_rest:_c} =~ $_a ]]; then break; fi
        _s=$((_c + 1))
      done
      if [ "${BASH_REMATCH[0]}" != "$_m" ]; then
        _ms_ok=no
        return 0
      fi
      _ms+=("$_m")
      _rest=${_rest:_c+${#_m}}
      _re=$2
      _first=no
    done
  done
  return 0
}

# $1 = ERE anchored with `^` that begins with `git`, $2 = ASCII text, $3 = all|any → _ms = the
# matches of `\b` + that ERE (without its `^`) as `grep -oE` prints them; with `any`, stop at the
# first. A match may start only at a `git` whose previous character is not a word character (what
# `\b` tests; grep looks at that character even when the previous match took it).
_bgit_matches() {
  local _l _s _tmp _pre _i
  _ms=()
  mapfile -t _bg_lines <<<"$2"
  for _l in "${_bg_lines[@]}"; do
    _s=0
    while :; do
      _tmp=${_l:_s}
      [[ $_tmp == *git* ]] || break
      _pre=${_tmp%%git*}
      _i=$((_s + ${#_pre}))
      if [ "$_i" -gt 0 ] && [[ ${_l:_i-1:1} == [[:alnum:]_] ]]; then
        _s=$((_i + 1))
        continue
      fi
      if [[ ${_l:_i} =~ $1 ]]; then
        _ms+=("${BASH_REMATCH[0]}")
        [ "$3" != any ] || return 0
        _s=$((_i + ${#BASH_REMATCH[0]}))
      else
        _s=$((_i + 1))
      fi
    done
  done
  return 0
}

_count_lines() {  # $1 = text → _n: its lines that hold a character (`grep -c .` on grep -o output)
  local _l
  _n=0
  mapfile -t _cl_lines <<<"$1"
  for _l in "${_cl_lines[@]}"; do
    [ -z "$_l" ] || _n=$((_n + 1))
  done
  return 0
}
_ms=()
_ms_ok=yes

# Visibility (plan 683) — if stdin carried data but extraction yielded nothing, the
# parse failed (malformed JSON, or a future `node` break). Surface it on stderr
# (hook logs / manual runs; PreToolUse stderr is not always shown in the session UI)
# rather than failing open with no trace, like the jq-missing case this fixes.
# We still proceed (empty cmd → no trigger match → allow): blocking every bash call
# on an unparseable payload would be worse than the rare, now-traceable miss.
if [ -n "$raw" ] && [ -z "$cmd" ]; then
  echo "worktree-guard: WARNING — could not extract a command from the hook payload (JSON parse yielded empty); guard cannot evaluate this call" >&2
fi

# Explicit single-call bypass. It counts only where the shell reads an assignment: the exact
# token DONE_WORKTREE_AUTHORIZED=1 in front of a command word, or after `env` / `export`, in any
# top-level segment (hasAuthorizeEscape in scripts/hooks/lib/shell-segments.mjs, plan 6581). The
# phrase inside a commit message, a comment or an `echo` argument is no longer a free pass. It
# switches the guard off for the whole command, as before.
if [ "$escape_ok" = yes ]; then
  exit 0
fi

# ── Stale worktree LOCK: deny the raw `rm` (plan 3752, operator decision
# 2026-09-07) ────────────────────────────────────────────────────────────────
# This shape parked plan 1823's unattended cloud session THREE times: 2026-09-05
# (8h24m, two operator clicks) and 2026-09-07 04:05Z-07:53Z (3h40m). It is not a
# safety problem, it is a STALL problem: the session hand-rolls
#   GD=/home/user/vetapp/.git/worktrees/<slug>
#   rm -f "$GD"/index.lock "$GD"/next-index-*.lock
# whose FIRST token is a variable assignment, so no `permissions.allow` entry can
# ever match it (they are prefix rules anchored on a command word) and it stops
# for a prompt nobody is watching. `node scripts/clear-stale-worktree-lock.mjs`
# does the same job, is already allow-listed in the COMMITTED .claude/settings.json
# (so it auto-approves in a fresh cloud clone), and is safer: it removes a lock
# only when it is provably idle, where a blind `rm -f` also removes one a live git
# op is holding.
#
# A DENY, not a warn, because a warn does not stop the park: the companion
# scripts/hooks/hand-rolled-step-guard.mjs teaches the same pattern through
# non-blocking additionalContext, the command still reaches the prompt, and the
# session still sits on it. That hook keeps its never-deny posture; the block
# lives here, in the hook that already matches Bash, already owns worktree-path
# concerns, and already emits a deny.
#
# Scope decided EXPLICITLY (T4 required the call, either way): WORKTREE gitdirs
# only. The MAIN checkout's own `.git/index.lock` is NOT denied here — the named
# fix would be wrong for it, since clear-stale-worktree-lock.mjs deliberately
# never touches the shared main lock (docs/coord/worktrees.md § Stale index.lock
# self-heal); a MAIN wedge is heal-main.mjs's business, and
# the warn-only guard already points there. Widening is a separate decision.
#
# ONE parser, not two. The first cut of this block re-implemented the matching in
# shell regexes and promptly missed `command rm`, `/bin/rm`, a `\`-continuation
# and an `if …; then rm`, while its command-WIDE scope test denied a MAIN-checkout
# cleanup whose command merely MENTIONED a worktree path elsewhere (13 review
# findings, one root cause). The sibling hand-rolled-step-guard.mjs already parses
# shell segments, command position, quoted tokens and lock basenames for its
# warn-only twin of this rule, so it is asked instead — `--stale-lock-rm-json`
# reads the same payload and prints each rm TARGET with its own scope.
#
# Only the `worktree` scope denies. A MAIN-checkout `.git/index.lock` is
# deliberately left alone (the T4 scope call, made explicitly): the named tool
# never touches the shared main lock, so the deny would prescribe the wrong fix.
# A MAIN wedge is heal-main.mjs's business, and the warn-only guard says so.
#
# Accepted limits: (1) a lock path built by a command substitution
# (`GD=$(git rev-parse --git-dir)`) is not resolvable without running it, so it is
# a MISS — fail-safe, and the warn still fires; (2) the deny does not check WHICH
# repo the lock belongs to, so a lock cleanup in an unrelated checkout is also
# denied. That is over-blocking, but the advice holds for any git checkout and the
# DONE_WORKTREE_AUTHORIZED=1 escape is one prefix away.
#
# Pre-filter (since plan 6581 the cheap filter at the top of the file): the classifier answer
# arrives in the reader header, and only when the command mentions a lock, so the classifier
# runs on a small fraction of Bash calls. The filter's bracket classes make it case-INSENSITIVE
# in the shell's own pattern matcher — matching the classifier, which is case-insensitive
# because the Windows filesystem is. Two review rounds shaped the original per-rule `case`: an
# all-lower/all-upper pattern pair skipped a MIXED-case spelling before the classifier could
# run, and the `tr` that fixed that spawned two processes on EVERY Bash call.
if [ "$stale_lock" = worktree ]; then
  _emit <<'JSON'
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Do NOT clear a stale worktree git lock with a raw `rm`. Run `node scripts/clear-stale-worktree-lock.mjs` instead, then retry the git command. It clears ONLY a provably stale lock (a blind `rm -f` also deletes a lock a live git operation is holding), it sweeps every linked worktree when run from the main checkout, and — the reason this is a deny and not a warning — it is already in the committed .claude/settings.json allow-list, so it auto-approves. A hand-rolled `VAR=…; rm -f \"$VAR\"/index.lock` can match no allow rule at all (they are prefix rules anchored on a command word), so it stops for a permission prompt; that parked an unattended cloud drain for 8h24m on 2026-09-05 and 3h40m on 2026-09-07. See docs/coord/worktrees.md § Stale index.lock self-heal. A MAIN-checkout wedge is a different tool: `node scripts/heal-main.mjs`. A worktree lock other than `index.lock` (`HEAD.lock`, `ORIG_HEAD.lock`, `AUTO_MERGE.lock`) is cleared by `node scripts/heal-main.mjs` too, which removes it only once it is provably ownerless. To force the raw form anyway, prefix the command with DONE_WORKTREE_AUTHORIZED=1."}}
JSON
  exit 0
fi

# ── Unqueued pytest sweep: DENY (plan 3969) ──────────────────────────────────
# Measured 2026-09-12 (plan 3941): one session ran the full
# backend/scripts/data-pipeline pytest sweep FOUR times SERIALLY through a
# bare `node scripts/queued-run.mjs python -X utf8 -m pytest -q <dir>` — about
# 40 minutes each — while THIS repo's own pre-push.sh printed the parallel
# form (`-n 9 --dist loadfile`, ~8 minutes) in the push log twice in that same
# session. queued-run.mjs (plan 3969, T1) now injects those flags itself for
# any pytest sweep that names no worker/dist flag, so the serial shape can
# still only be produced by TYPING one — this deny is what stops a session
# from hand-rolling the wrapper away entirely and running pytest bare, the
# same "advice is not a fix" problem plan 3752 solved for the stale-lock `rm`.
#
# A DENY, not a warn: the companion scripts/hooks/hand-rolled-step-guard.mjs
# already teaches the wrapper via non-blocking additionalContext (WARN pattern
# 1, `heavy-test-unqueued`), and the command still ran serially anyway — a
# warning does not stop a session that is not looking for it. That hook keeps
# its never-deny posture; the block lives here, in the hook that already
# matches Bash and already emits denies (the plan-3752 pattern, twinned).
#
# ONE parser, not two, exactly as the stale-lock deny above: `--unqueued-
# pytest-sweep-json` asks hand-rolled-step-guard.mjs's `unqueuedPytestSweepHits`
# — which already has segment walking, command position, quoted tokens, the
# single-file exemption and the info-flag exemption for its WARN twin — rather
# than re-deriving a "is this a pytest sweep" test in shell regexes (plan
# 3752's first cut re-implementing its parser in shell missed four spellings).
#
# The wrapped form (`node scripts/queued-run.mjs -- python -m pytest <dir>`)
# is allowed on STRUCTURAL grounds, not a name-based exemption: `node` is not
# a recognised wrapper token, so `pytest` never reaches command position and
# the classifier reports no hit. A single `.py` file, `pytest --version`/
# `--help`, and a command that merely MENTIONS pytest in prose (an `echo`, a
# `git commit -m`) all stay allowed too — see the classifier's own doc comment
# for why. `DONE_WORKTREE_AUTHORIZED=1` still forces the raw form through, the
# same single-call escape as every other deny in this file.
#
# Pre-filter: the reader asks the classifier only when the command mentions pytest,
# case-insensitive like the lock filter above.
if [ "$sweep_hit" = yes ]; then
  _emit <<'JSON'
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Do NOT launch an unwrapped pytest sweep. Run it through the wrapper instead: `node scripts/queued-run.mjs -- python -m pytest <dir>` — it injects the `-n <workers> --dist loadfile` flags itself from scripts/pytest-workers.mjs, so do NOT type them yourself. A single `.py` file is allowed bare (not sweep-shaped, ticket-free by design). Serial is still reachable on purpose, but only through the wrapper: pass `-p no:xdist` yourself. See your project's `CLAUDE.md` § Pre-commit / pre-land checks and docs/coord/worktrees.md § Stale index.lock self-heal for the plan-3752 pattern this mirrors. To force the raw form anyway, prefix the command with DONE_WORKTREE_AUTHORIZED=1."}}
JSON
  exit 0
fi

# Boundary-anchored trigger (plan 496) on the RAW command. `git merge` /
# `git push … master` only counts at a command boundary: start of line, or
# after a separator (`; & | (`, covering `&&`/`||`) or an optional env-assignment
# prefix. Trigger text mid-prose inside a quoted arg is not at a boundary and is
# ignored; an oddly-quoted real push (`git push origin "master"`) still matches.
#
# merge-* plumbing carve-out (plan 1259) — the merge arm was `merge\b`. `\b` is a
# word boundary and there IS one between `merge` and `-`, so `merge\b` false-positived
# on `git merge-base` / `git merge-tree`: read-only plumbing (compute ancestry / a
# merged tree; touch neither HEAD, index, nor working tree) used in push diagnostics
# like `git merge-base --is-ancestor origin/master HEAD`, wrongly blocked as if a real
# merge. The fix is a fail-SAFE ALLOWLIST, NOT a blanket hyphen-wildcard: the merge arm
# `merge([^-A-Za-z0-9_]|$)|merge-[^bt]` blocks bare `git merge` (EOL), `git merge <ref>`
# (a non-hyphen, non-word char follows), AND every WRITE-capable merge plumbing form —
# the strategy backends `merge-recursive`/`merge-octopus`/`merge-resolve`/`merge-ours`/
# `merge-subtree`, plus `merge-index`/`merge-one-file`/`merge-file` (NB: `merge-file`
# OVERWRITES its first arg in place, it is NOT read-only) — because every one of those
# begins with a char OTHER than b/t after the hyphen, so `merge-[^bt]` still fires on
# them. It exempts ONLY `merge-base` / `merge-tree` (the sole real `git merge-*`
# subcommands beginning with b/t, both genuinely read-only). This is the symmetric
# END-boundary companion to plan 496's START-boundary anchor. (A blanket
# `merge([^-A-Za-z0-9_]|$)` — exclude the whole `merge-*` namespace — was rejected in
# review: it fails OPEN on the write-capable backends above.)
#
# Residual (dormant, tracked as plan 1268) — `merge-[^bt]` is an ALLOWLIST-BY-PROXY,
# exact only for git's REAL merge-* subcommands (base/tree are the only ones starting
# with b/t, both read-only). It is NOT a fully exact match: git does not always error
# on an unknown verb — for a non-builtin it execs an external `git-<verb>` from PATH
# (the git-flow/git-extras extension mechanism), so a hypothetical PATH-resident
# `git-merge-b…`/`git-merge-t…` (e.g. `git-merge-branch`) would slip the carve-out.
# No such extension exists in git core or the common suites today, so this is dormant,
# not a live bypass; tightening to an exact base/tree allowlist is parked in plan 1268.
# `-C <path>` carve-in (plan 3779) — a git-global-option prefix group is
# admitted between `git[[:space:]]+` and the verb alternation so
# `git -C <path> push … master` / `git -C <path> merge …` — the exact shape
# Windows sessions are told to use in place of a leading `cd` (a Bash command may
# not open with `cd`) — is no longer invisible to the trigger. The plan-496
# boundary anchor (start of line / after a separator or env-assignment prefix)
# and the plan-1259 merge-base/merge-tree carve-out are untouched: the option
# prefix sits strictly between `git` and the verb, so it widens WHICH commands
# reach the verb alternation without changing how that alternation itself
# decides.
#
# Review-fix (plan 3779, /gpt-review round 2) — the FIRST cut of this carve-in
# had one regression and three fail-opens, all traced to the same root cause:
# the -C grammar was written TWICE (once in the trigger, once nowhere at all —
# the push auto-allow matcher below still assumed bare `git push`), so the two
# could disagree, and the one copy that existed was narrower than real `git`
# accepts.
#   F1 (regression this diff introduced) — the trigger now fires on
#     `git -C <path> push … master`, but the auto-allow matcher below still
#     matched only `git push` immediately-adjacent, so a SANCTIONED docs-only
#     `-C`-form push (the shape coord tooling uses) fell through to the
#     default deny — a NEW false denial.
#   F2 (fail-open) — the path group `("[^"]*"|[^[:space:]]+)` didn't accept a
#     SINGLE-quoted path, so `git -C 'path with a space' push … master` split
#     on the space and missed the trigger entirely → silently ALLOWED.
#   F3 (fail-open) — the group allowed only ONE `-C`, so git's own accepted
#     `git -C a -C b push … master` (repeatable) missed the trigger too.
#   F4 (fail-open) — nothing was admitted between `-C <path>` and the verb, so
#     any OTHER git global option mixed in (`--no-pager`, `-c foo=bar`, before
#     or after `-C`) also missed the trigger.
# Fixed by factoring the whole git-global-option prefix grammar into ONE
# `git_opts_re` variable — repeatable, multi-quote-style `-C`, plus a handful
# of other common global options — reused by BOTH the trigger regex below and
# the push auto-allow matcher (search `git_opts_re` further down). One
# definition; it cannot drift out of sync with itself again.
#
# Iteration-2 review fixes (19 findings, one root cause) — `git_opts_re` above
# was reused by the trigger AND the push auto-allow matcher, but the push_dir
# extraction further down (the parser that resolves WHICH directory a push
# actually comes from — feeds both the cross-repo skip and the directory-
# scoped auto-allow judgment) was NOT updated: it still recognized only a
# single `-C` immediately after `git`, double-quoted or bare.
#   R1 — a global option BEFORE `-C` (`git --no-pager -C <dir> push …`) passed
#     the trigger but left push_dir EMPTY, so the auto-allow inspected the
#     hook's own cwd instead of the real push directory.
#   R2 — repeated `-C` (`git -C a -C b push …`) passed the trigger but
#     push_dir recorded the FIRST path; git's real semantics take the LAST.
#   R3 — a single-quoted `-C` path with a space passed the trigger, but the
#     downstream parser (bare/double-quoted only) truncated it at the first
#     space.
#   R4 — `git_opts_re` itself had no quoted-value form for `-c` (a separate-
#     token option like `-C`), so `-c user.name='A B'` couldn't be parsed as
#     one token and the WHOLE trigger failed to match → fell through to allow.
# Fixed by factoring a three-way value fragment — double-quoted / single-
# quoted / bare, concatenable so `key='quoted value'` parses as one token —
# into ONE `opt_val_re` variable, reused for BOTH `-C` and `-c` in
# `git_opts_re`, and by the push_dir extraction below (which now matches the
# full `git`+options run and takes the LAST `-C` occurrence in it). One value
# grammar, three call sites, no separate fourth parser.
opt_val_re='("[^"]*"|'"'"'[^'"'"']*'"'"'|[^[:space:]"'"'"']+)+'
git_opts_re='((-C[[:space:]]+'"$opt_val_re"'|--no-pager|--no-replace-objects|--bare|--literal-pathspecs|--paginate|-c[[:space:]]+'"$opt_val_re"'|--git-dir=[^[:space:]]+|--work-tree=[^[:space:]]+|--namespace=[^[:space:]]+)[[:space:]]+)*'
trigger_re='(^|[;&|(])[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*git[[:space:]]+'"$git_opts_re"'(merge([^-A-Za-z0-9_]|$)|merge-[^bt]|push\b[^;&|]*\bmaster\b)'

# Push arm stops at its own segment (plan 6922): `push\b[^;&|]*\bmaster\b` reads to the end of the
# push's own command, not of the line, so a work copy push followed by a later segment that names
# `origin/master` (a `git log origin/master..HEAD`) is no longer read as a push to master. Each later
# segment is still judged on its own, and the reader judges every segment.

# Cross-repo skip (2026-06-15) — this guard only protects THIS repo's master.
# When the command runs the push inside a DIFFERENT git repo (a leading
# `cd <dir>` or a `git -C <dir>`), resolve that dir's shared git dir and bail
# when it differs from this repo's. Worktrees of THIS repo share its common git
# dir, so they stay guarded; an unrelated repo (e.g. a personal Obsidian vault
# pushed via `cd ../obsidian && git push`) does not. Without this, the guard
# blocked any cross-repo push purely because THIS repo has worktrees.
_repo_common_dir() {  # $1 = dir → absolute common .git dir, or nothing
  ( cd "$1" 2>/dev/null &&
    common_dir=$(git rev-parse --git-common-dir 2>/dev/null) &&
    cd "$common_dir" 2>/dev/null && pwd ) || true
}
push_dir=""
# Reuses $git_opts_re (defined above, next to trigger_re) — same grammar as
# the trigger, not a fourth hand-rolled parser (plan 3779 iteration-2 fix).
# Extract the full `git`+options run first, THEN pull every `-C` value out of
# THAT run and take the LAST one — matching git's own repeatable-`-C`,
# last-one-wins semantics (R2) — regardless of what other global options sit
# before or after it in the run (R1, F4).
#
# Plan 6928: push_dir is pure text, read once, on the first rule that asks for it
# (`_read_push_dir`), so a command no later rule reads it for starts nothing here.
git_prefix_re='git[[:space:]]+'"$git_opts_re"
c_opt_re='-C[[:space:]]+'"$opt_val_re"
cd_re='(^|[;&|(])[[:space:]]*cd[[:space:]]+[^&|;]+'
cd_mid_re='[;&|(][[:space:]]*cd[[:space:]]+[^&|;]+'  # cd_re where the line start is not in reach
_strip_c_value() {  # $1 = a `-C <value>` match → _v, as sed "s/^-C[[:space:]]+//; s/^[\"']//; s/[\"']\$//"
  _v=${1#-C}
  _v=${_v#"${_v%%[![:space:]]*}"}
  _v=${_v#[\"\']}
  _v=${_v%[\"\']}
}
_strip_cd_value() {  # $1 = a cd match → _v, as sed "s/.*cd[[:space:]]+//; s/[[:space:]]+\$//; s/^[\"']//; s/[\"']\$//"
  local _pre
  _pre=${1%cd[[:space:]]*}  # the longest `.*cd[[:space:]]+` ends after the LAST `cd` and a blank
  _v=${1:${#_pre}+2}
  _v=${_v#"${_v%%[![:space:]]*}"}
  _v=${_v%"${_v##*[![:space:]]}"}
  _v=${_v#[\"\']}
  _v=${_v%[\"\']}
}
push_dir_read=no
_read_push_dir() {
  [ "$push_dir_read" = no ] || return 0
  push_dir_read=yes
  gp=""
  case "$cmd" in
    *git*)  # git_prefix_re needs `git`
      if [ "$cmd_ascii" = yes ]; then
        _first_match "$git_prefix_re" "$cmd"
        gp=$_m
      else
        gp=$(printf '%s' "$cmd" | grep -oE "$git_prefix_re" | head -1 || true)
      fi
      ;;
  esac
  if [ -n "$gp" ]; then
    gc=""
    if [ "$cmd_ascii" = yes ]; then
      _all_matches "$c_opt_re" "$c_opt_re" "$gp"
      if [ "$_ms_ok" = yes ]; then
        [ "${#_ms[@]}" -eq 0 ] || gc=${_ms[${#_ms[@]}-1]}
      else
        gc=$(printf '%s' "$gp" | grep -oE -- "$c_opt_re" | tail -1 || true)
      fi
    else
      gc=$(printf '%s' "$gp" | grep -oE -- "$c_opt_re" | tail -1 || true)
    fi
    if [ -n "$gc" ]; then
      # Strip the `-C` token, then a leading/trailing quote of either kind (R3:
      # opt_val_re now accepts a single-quoted value too, so this generic
      # either-quote strip — unchanged from before — finally gets exercised).
      if [ "$cmd_ascii" = yes ]; then
        _strip_c_value "$gc"
        push_dir=$_v
      else
        push_dir=$(printf '%s' "$gc" | sed -E "s/^-C[[:space:]]+//; s/^[\"']//; s/[\"']\$//")
      fi
    fi
  fi
  if [ -z "$push_dir" ]; then
    case "$cmd" in
      *cd*) ;;
      *) return 0 ;;  # cd_re needs `cd`
    esac
    if [ "$cmd_ascii" = yes ]; then
      _first_match "$cd_re" "$cmd"
      cdt=$_m
    else
      cdt=$(printf '%s' "$cmd" | grep -oE "$cd_re" | head -1 || true)
    fi
    if [ -n "$cdt" ]; then
      if [ "$cmd_ascii" = yes ]; then
        _strip_cd_value "$cdt"
        push_dir=$_v
      else
        push_dir=$(printf '%s' "$cdt" | sed -E "s/.*cd[[:space:]]+//; s/[[:space:]]+\$//; s/^[\"']//; s/[\"']\$//")
      fi
    fi
  fi
  return 0
}
# Trigger decision. A literal `master` in a push at a command boundary, or a merge, arms the
# guard. Plan 5079 T4(a): so does a push that names NO refspec, or only `HEAD`, while the push
# directory's current branch is master — `git push`, `git push origin`, `git push -u origin HEAD`
# from the main checkout push master exactly like `git push origin master` does, and the old
# literal-`master` trigger let them through unguarded. A refspec naming another branch
# (`git push origin worktree-x`) is not a master push and stays unarmed. Placed AFTER the push_dir
# parse (pure text, no side effects) so the branch is read from the directory the push runs in.
_bare_push_targets_master() {  # $1 = command; exit 0 when a refspec-less/HEAD push sits on master
  _seg_tail='[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*git[[:space:]]+'"$git_opts_re"'push([[:space:]]+[^;&|()]*)?([;&|)]|$)'
  _seg_re='(^|[;&|(])'"$_seg_tail"
  case "$1" in
    *git*push*) ;;
    *) return 1 ;;  # _seg_re needs `git` and then `push`
  esac
  _segs=""
  _seg_list=()
  if [ "$cmd_ascii" = yes ]; then
    _all_matches "$_seg_re" "[;&|(]$_seg_tail" "$1"
    if [ "$_ms_ok" = yes ]; then
      _seg_list=("${_ms[@]}")
      _segs=${_ms[*]}
    fi
  fi
  if [ "$cmd_ascii" != yes ] || [ "$_ms_ok" != yes ]; then
    _segs=$(printf '%s\n' "$1" | grep -oE "$_seg_re" || true)
  fi
  [ -n "$_segs" ] || return 1
  _hit=1
  if [ "$cmd_ascii" = yes ] && [ "$_ms_ok" = yes ]; then
    # The per-segment sed / grep / sed -n below, in the shell (ASCII text only).
    _push_head_re='^.*[[:space:]]push([[:space:]]|$)'
    _sep_tail_re='[;&|)]+[[:space:]]*$'
    for _seg in "${_seg_list[@]}"; do
      _args=$_seg
      if [[ $_args =~ $_push_head_re ]]; then _args=${_args:${#BASH_REMATCH[0]}}; fi
      if [[ $_args =~ $_sep_tail_re ]]; then _args=${_args%"${BASH_REMATCH[0]}"}; fi
      _words=()
      read -r -a _words <<<"$_args" || true  # split on blanks, never glob
      _pos=()
      for _w in "${_words[@]}"; do
        case "$_w" in
          -*) ;;
          *) _pos+=("$_w") ;;
        esac
      done
      _n=${#_pos[@]}
      _ref=""
      [ "$_n" -lt 2 ] || _ref=${_pos[1]}
      if [ "$_n" -le 1 ] || { [ "$_n" -eq 2 ] && { [ "$_ref" = HEAD ] || [ "$_ref" = +HEAD ]; }; }; then
        _hit=0
      fi
    done
  else
    while IFS= read -r _seg; do
      [ -n "$_seg" ] || continue
      _args=$(printf '%s' "$_seg" | sed -E 's/^.*[[:space:]]push([[:space:]]|$)//; s/[;&|)]+[[:space:]]*$//')
      _pos=$(set -f; printf '%s\n' $_args | grep -vE '^(-|$)' || true)  # split on blanks, never glob
      _n=$(printf '%s\n' "$_pos" | grep -c . || true)
      _ref=$(printf '%s\n' "$_pos" | sed -n 2p)
      if [ "$_n" -le 1 ] || { [ "$_n" -eq 2 ] && printf '%s' "$_ref" | grep -qE '^\+?HEAD$'; }; then
        _hit=0
      fi
    done <<EOF_SEGS
$_segs
EOF_SEGS
  fi
  [ "$_hit" -eq 0 ] || return 1
  _read_push_dir
  _dir="${push_dir:-.}"
  [ "$(git -C "$_dir" symbolic-ref --short -q HEAD 2>/dev/null || true)" = "master" ]
}
# Plan 6581: the shared command reader (git_kind, from the one reader call above) decides WITH the
# regexes, never instead of them. The trigger arms when trigger_re arms OR the reader sees a
# merge or a push naming master (a wrapper word such as `timeout` / `env` / `nohup` / `if` / `!`
# in front of git, `-P`, a separate-argument `--git-dir`, `git-merge`, `git merge-<verb>` other
# than merge-base/merge-tree). A bare push is also judged by the branch of the push directory
# when only the reader saw it. Everything downstream of the trigger is unchanged, so a newly
# armed command can only reach a rule that already exists.
_push_dir_on_master() {
  _read_push_dir
  [ "$(git -C "${push_dir:-.}" symbolic-ref --short -q HEAD 2>/dev/null || true)" = "master" ]
}
# trigger_re for the shell's own matcher (plan 6928): the same pattern with each `\b` of the push
# arm written out as the character that must follow or precede (not a word character, and here not
# `;&|` either). Asked only as yes or no, so taking that character into the match changes nothing.
trigger_shell_re='(^|[;&|(])[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*git[[:space:]]+'"$git_opts_re"'(merge([^-A-Za-z0-9_]|$)|merge-[^bt]|push([^[:alnum:]_;&|]|[^[:alnum:]_;&|][^;&|]*[^[:alnum:]_;&|])master([^[:alnum:]_]|$))'
_trigger_arms() {  # trigger_re matches a line of the command
  local _l
  case "$cmd" in
    *git*merge* | *git*push*master*) ;;
    *) return 1 ;;  # trigger_re needs `git` and then `merge`, or `git`, `push` and `master`
  esac
  if [ "$cmd_ascii" = yes ]; then
    mapfile -t _ta_lines <<<"$cmd"
    for _l in "${_ta_lines[@]}"; do
      if [[ $_l =~ $trigger_shell_re ]]; then return 0; fi
    done
    return 1
  fi
  printf '%s\n' "$cmd" | grep -qE "$trigger_re"
}
# `env -C <dir>` / `env --chdir <dir>` in front of a git merge or push (plan 6922, S5): the
# directory it runs in is not read by any rule above, so the command fails CLOSED with the
# unresolved-target refusal instead of being judged in the hook's own checkout. `git -C <dir>` is
# the shape every rule reads. Decided before the trigger, so it holds whether or not the trigger
# armed: with the directory unread, a push naming no master (or a bare push) cannot be judged.
if [ "$chdir_hit" = yes ]; then
  _emit <<'JSON'
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"This command's -C/cd target directory could not be resolved to a git checkout (missing path, not a repo, or a broken cd), so the guard cannot tell which tree the push/merge is actually coming from. `env -C <dir>` and `env --chdir <dir>` in front of git are not read: write `git -C <dir> ...` instead, which the guard reads. Failing CLOSED rather than silently judging the hook's own working directory instead (plan 3779). Prefix DONE_WORKTREE_AUTHORIZED=1 if this really is intentional."}}
JSON
  exit 0
fi

# Plan 6928: the reader's answer is asked before trigger_re (each arms the guard alone, and
# neither has a side effect), so a command the reader already calls a merge or a master push
# starts no grep here.
if [ "$git_kind" != merge ] && [ "$git_kind" != push-master ]; then
  if ! _trigger_arms; then
    if ! _bare_push_targets_master "$cmd"; then
      if [ "$git_kind" != push-bare ] || ! _push_dir_on_master; then
        exit 0
      fi
    fi
  fi
fi

_read_push_dir
this_common=""
push_common=""
if [ -n "$push_dir" ]; then
  # Plan 6928: the push directory is read first; the hook's own checkout only when the push
  # directory resolved (an unresolved one is refused below whatever this checkout is).
  push_common=$(_repo_common_dir "$push_dir")
  if [ -n "$push_common" ]; then
    this_common=$(_repo_common_dir ".")
  fi
  if [ -n "$push_common" ] && [ -n "$this_common" ] && [ "$push_common" != "$this_common" ]; then
    exit 0
  fi
  # Fail CLOSED (plan 3779, finding 2) — a -C/cd target WAS parsed out of the
  # command but does not resolve to any git checkout (missing dir, not a repo,
  # a broken `cd`). We cannot tell whether it's this repo, a worktree of it, or
  # a foreign repo, so we must not silently fall back to judging the hook's own
  # cwd below (that IS the bug this plan fixes) or silently allow the cross-repo
  # skip. This guard's whole purpose is that a missed detection is worse than an
  # extra DONE_WORKTREE_AUTHORIZED=1.
  if [ -z "$push_common" ]; then
    _emit <<'JSON'
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"This command's -C/cd target directory could not be resolved to a git checkout (missing path, not a repo, or a broken cd), so the guard cannot tell which tree the push/merge is actually coming from. Failing CLOSED rather than silently judging the hook's own working directory instead (plan 3779). Verify the path, or prefix DONE_WORKTREE_AUTHORIZED=1 if this really is intentional. A variable is read only from a plain assignment of an absolute path at the very start of the same command, made once (W=/abs/path; git -C \"$W\" ...); a variable set in an earlier call is never read: write the worktree path out instead."}}
JSON
    exit 0
  fi
fi

# Only when worktrees exist (excluding .scratch). In-process glob, NOT find(1)
# (swapped 2026-07-13): every guarded push used to spawn Git Bash find.exe here,
# and find.exe is the process implicated in all ten 2026-07 kernel 0x3B BSODs
# (concurrent NtQueryDirectoryFileEx race in Win11 26100 — claude-mgmt BSOD case
# file). The glob does one in-process readdir instead of adding a concurrent
# enumerator per push. Semantics preserved: `*/` matches directories only and
# skips dot-names, so .scratch is excluded for free (worktree slugs are
# `<planid>-…`, never dot-prefixed); with no match the pattern stays literal
# and fails the -d test, covering the missing-dir case too.
# Anchor the glob at MAIN even when the hook starts in a subdirectory or
# linked worktree. Keep the command's cwd for relative git targets.
if [ -z "$this_common" ]; then
  if [ -d .git ]; then
    this_common="$PWD/.git"
  else
    this_common=$(_repo_common_dir ".")
  fi
fi
main_dir=${this_common%/*}
wt_exists=0
for _wt in "${main_dir:-.}"/.claude/worktrees/*/; do
  if [ -d "$_wt" ]; then wt_exists=1; break; fi
done
if [ "$wt_exists" -eq 0 ]; then
  exit 0
fi

# Plan 5443: allow plan 5282's LAND_BLOCKED merge-up recovery only in a linked
# worktree of THIS repo on its own worktree-* branch. A bare git merge stays
# denied: the recovery needs an explicit target.
# The literal worktree- also lives in scripts/coord/reconcile-worktree-branches.mjs
# BRANCH_PREFIX, post-checkout-claim-guard.mjs, check-coordination-branch.mjs,
# and exec-model-stamp.mjs EXECUTION_BRANCH_PREFIXES.
# Require a single target across all cd/-C values and one explicitly scoped merge.
merge_re='\bgit[[:space:]]+'"$git_opts_re"'merge([^-A-Za-z0-9_]|$)'
merge_shell_re='^git[[:space:]]+'"$git_opts_re"'merge([^-A-Za-z0-9_]|$)'  # merge_re from a `git` its \b admits
merge_word_re='(^|[^-A-Za-z0-9_/.])merge([^-A-Za-z0-9_/.]|$)'
merge_word_mid_re='[^-A-Za-z0-9_/.]merge([^-A-Za-z0-9_/.]|$)'
push_word_shell_re='^git[[:space:]]+'"$git_opts_re"'push([^[:alnum:]_]|$)'  # `\bgit … push\b`, asked yes or no
redirect_re='--git-dir|--work-tree|GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_INDEX_FILE|core\.worktree|core\.bare|--config-env|GIT_CONFIG'

cmd_pushes=""
_cmd_pushes() {  # `\bgit[[:space:]]+…push\b` matches a line of the command; read once (two rules ask)
  if [ -z "$cmd_pushes" ]; then
    cmd_pushes=no
    case "$cmd" in
      *git*push*)  # the pattern needs `git` and then `push`
        if [ "$cmd_ascii" = yes ]; then
          _bgit_matches "$push_word_shell_re" "$cmd" any
          [ "${#_ms[@]}" -eq 0 ] || cmd_pushes=yes
        elif echo "$cmd" | grep -qE '\bgit[[:space:]]+'"$git_opts_re"'push\b'; then
          cmd_pushes=yes
        fi
        ;;
    esac
  fi
  [ "$cmd_pushes" = yes ]
}

_cmd_redirects() {  # grep -qiE "$redirect_re" on the command
  # Every branch of the pattern is a fixed word, so on ASCII text it is a case-blind search for
  # each word: written here with a bracket pair per letter. Not in a Turkic locale, where grep -i
  # folds i and I another way.
  if [ "$cmd_ascii" = yes ]; then
    case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
      tr* | az*) ;;
      *)
        case "$cmd" in
          *--[Gg][Ii][Tt]-[Dd][Ii][Rr]* | *--[Ww][Oo][Rr][Kk]-[Tt][Rr][Ee][Ee]* | \
          *[Gg][Ii][Tt]_[Dd][Ii][Rr]* | *[Gg][Ii][Tt]_[Ww][Oo][Rr][Kk]_[Tt][Rr][Ee][Ee]* | \
          *[Gg][Ii][Tt]_[Cc][Oo][Mm][Mm][Oo][Nn]_[Dd][Ii][Rr]* | \
          *[Gg][Ii][Tt]_[Ii][Nn][Dd][Ee][Xx]_[Ff][Ii][Ll][Ee]* | \
          *[Cc][Oo][Rr][Ee].[Ww][Oo][Rr][Kk][Tt][Rr][Ee][Ee]* | *[Cc][Oo][Rr][Ee].[Bb][Aa][Rr][Ee]* | \
          *--[Cc][Oo][Nn][Ff][Ii][Gg]-[Ee][Nn][Vv]* | *[Gg][Ii][Tt]_[Cc][Oo][Nn][Ff][Ii][Gg]*)
            return 0 ;;
        esac
        return 1
        ;;
    esac
  fi
  printf '%s' "$cmd" | grep -qiE -- "$redirect_re"
}

# The plan 5443 shape: every test of the original `if`, each pure text or a value already read,
# so plan 6928 asks them cheapest first and stops at the first that fails.
_merge_up_shape() {
  local _x _p _prefixes
  case "$cmd" in
    *git*merge*) ;;
    *) return 1 ;;  # merge_re needs `git` and then `merge`: no segment, so merge_count is 0
  esac
  [ -n "$push_dir" ] || return 1
  # merge_count: the `git … merge` segments.
  merge_seg_list=()
  if [ "$cmd_ascii" = yes ]; then
    _bgit_matches "$merge_shell_re" "$cmd" all
    merge_seg_list=("${_ms[@]}")
    merge_count=${#merge_seg_list[@]}
  else
    merge_segments=$(printf '%s' "$cmd" | grep -oE "$merge_re" || true)
    _count_lines "$merge_segments"
    merge_count=$_n
  fi
  [ "$merge_count" -eq 1 ] || return 1
  # merge_word_count: the word `merge` anywhere.
  _ms_ok=no
  if [ "$cmd_ascii" = yes ]; then
    _all_matches "$merge_word_re" "$merge_word_mid_re" "$cmd"
    merge_word_count=${#_ms[@]}
  fi
  if [ "$_ms_ok" != yes ]; then
    _count_lines "$(printf '%s' "$cmd" | grep -oE "$merge_word_re" || true)"
    merge_word_count=$_n
  fi
  # Plan 8482: a word an `echo` / `printf` only prints is not a second merge.
  [ $((merge_word_count - printed_merges)) -eq 1 ] || return 1
  # merge_cd_count: the `cd <dir>` segments.
  merge_cd_list=()
  merge_cds=""
  case "$cmd" in
    *cd*)  # cd_re needs `cd`
      _ms_ok=no
      if [ "$cmd_ascii" = yes ]; then
        _all_matches "$cd_re" "$cd_mid_re" "$cmd"
        merge_cd_list=("${_ms[@]}")
      fi
      if [ "$_ms_ok" != yes ]; then
        merge_cds=$(printf '%s' "$cmd" | grep -oE "$cd_re" || true)
        mapfile -t merge_cd_list <<<"$merge_cds"
        [ -n "$merge_cds" ] || merge_cd_list=()
      fi
      ;;
  esac
  merge_cd_count=${#merge_cd_list[@]}
  [ "$merge_cd_count" -le 1 ] || return 1
  # merge_targets: every cd and -C value, one line each, empty ones out, `sort -u`.
  _t_ok=no
  if [ "$cmd_ascii" = yes ]; then
    _targets=()
    for _x in "${merge_cd_list[@]}"; do
      _strip_cd_value "$_x"
      [ -z "$_v" ] || _targets+=("$_v")
    done
    _all_matches "$git_prefix_re" "$git_prefix_re" "$cmd"
    _t_ok=$_ms_ok
    _prefixes=("${_ms[@]}")
    for _p in "${_prefixes[@]}"; do
      [ "$_t_ok" = yes ] || break
      _all_matches "$c_opt_re" "$c_opt_re" "$_p"
      _t_ok=$_ms_ok
      for _x in "${_ms[@]}"; do
        _strip_c_value "$_x"
        [ -z "$_v" ] || _targets+=("$_v")
      done
    done
  fi
  if [ "$_t_ok" = yes ]; then
    merge_targets=""
    if [ "${#_targets[@]}" -gt 0 ]; then
      merge_targets=${_targets[0]}
      for _x in "${_targets[@]}"; do
        if [ "$_x" != "$merge_targets" ]; then
          # Two different values: `sort -u` decides (it may count two spellings as one).
          merge_targets=$(printf '%s\n' "${_targets[@]}" | sort -u || true)
          break
        fi
      done
    fi
  else
    [ "$cmd_ascii" != yes ] || merge_cds=$(printf '%s\n' "${merge_cd_list[@]}")
    merge_targets=$(
      {
        printf '%s\n' "$merge_cds" | sed -E "s/.*cd[[:space:]]+//; s/[[:space:]]+\$//; s/^[\"']//; s/[\"']\$//"
        printf '%s' "$cmd" | grep -oE "$git_prefix_re" |
          grep -oE -- "$c_opt_re" |
          sed -E "s/^-C[[:space:]]+//; s/^[\"']//; s/[\"']\$//"
      } | grep -v '^$' | sort -u || true
    )
  fi
  [ "$merge_targets" = "$push_dir" ] || return 1
  # A cd, or a -C inside the merge segment.
  if [ "$merge_cd_count" -ne 1 ]; then
    if [ "$cmd_ascii" = yes ]; then
      _p=no
      for _x in "${merge_seg_list[@]}"; do
        if [[ $_x =~ $c_opt_re ]]; then _p=yes; fi
      done
      [ "$_p" = yes ] || return 1
    else
      printf '%s' "$merge_segments" | grep -qE -- "$c_opt_re" || return 1
    fi
  fi
  # Fail closed on a push, or on repository, worktree, or index redirection, anywhere in the command.
  ! _cmd_pushes || return 1
  ! _cmd_redirects || return 1
  return 0
}
# Plan 8482: a command whose every merge is `merge --ff-only origin/master` creates no commit and
# publishes nothing. The reader judged the merges; a push or a git folder redirection still refuses.
if [ "$ff_only" = yes ] && ! _cmd_pushes && ! _cmd_redirects; then
  exit 0
fi
if _merge_up_shape; then
  merge_dir="${push_dir:-.}"
  # Plan 6928: _repo_common_dir of the push directory and of "." were read above (push_dir is
  # set here, and an unresolved one was refused), so they are not read again; the git dir and the
  # branch are read only when the test before them holds.
  merge_common=$push_common
  if [ -n "$merge_common" ] && [ "$merge_common" = "$this_common" ]; then
    merge_git_dir=$( ( cd "$merge_dir" 2>/dev/null && cd "$(git rev-parse --git-dir 2>/dev/null)" 2>/dev/null && pwd ) || true)
    if [ -n "$merge_git_dir" ] && [ "$merge_git_dir" != "$merge_common" ]; then
      merge_branch=$(git -C "$merge_dir" symbolic-ref --short -q HEAD 2>/dev/null || true)
      case "$merge_branch" in
        worktree-*) exit 0 ;;
      esac
    fi
  fi
fi

# Push-only auto-allow: if every file being pushed touches ONLY files in the
# auto-allow set, let it through. Merge always blocked at this point.
#
# Reuses $git_opts_re (defined above, next to trigger_re) instead of a bare
# `\bgit[[:space:]]+push\b` — review finding F1 (plan 3779): the trigger fires
# on `git -C <path> push … master` but a bare-`push` matcher here does not, so
# a sanctioned `-C`-form push used to fall through this whole block straight
# to the default deny at EOF.
#
# Plan 6928: `_all_allowed` answers `sort -u | echo | grep -v -E "$ALLOWED_RE"` printing nothing,
# in the shell when the lines are ASCII: all allowed, or one distinct line (which `echo` drops
# when it reads as its own option, `-n` and the like). Two or more distinct lines with one not
# allowed go to the original `sort -u` and grep, which may count two spellings as one line.
_all_allowed() {  # "$@" = the lines, in order, none empty
  local _x _ascii=yes _same=yes _bad=no _sorted _non
  for _x in "$@"; do
    [ "$_x" = "$1" ] || _same=no
    case "$_x" in
      *[![:ascii:]]*) _ascii=no ;;
    esac
  done
  if [ "$_ascii" = yes ]; then
    for _x in "$@"; do
      [[ $_x =~ $ALLOWED_RE ]] || _bad=yes
    done
    [ "$_bad" = yes ] || return 0
    if [ "$_same" = yes ]; then
      [[ $1 =~ $echo_option_re ]] && return 0
      return 1
    fi
  fi
  _sorted=$(printf '%s\n' "$@" | sort -u || true)
  _non=$(echo "$_sorted" | grep -v -E "$ALLOWED_RE" || true)
  [ -z "$_non" ]
}
echo_option_re='^-[neE]+$'
# Plan 8482: the branches and commits the command pushes to master, judged together with HEAD.
# `*` (every branch, a delete, a merge in the same command) gets no free pass on either path.
src_list=()
src_ok_re='^[A-Za-z0-9_./@^~{}][A-Za-z0-9_./@^~{}-]*$'
if [ "$push_src" != '*' ] && [ -n "$push_src" ]; then
  read -r -a src_list <<<"$push_src" || true  # split on blanks, never glob
  for _x in "${src_list[@]}"; do
    [[ $_x =~ $src_ok_re && $_x != ^* ]] || { src_list=(); break; }
  done
fi
broad_add_re='git[[:space:]]+add[[:space:]]+(-A|-u|--all|--update|\.)([[:space:]]|$|&|;|\|)'
add_re='git[[:space:]]+add[[:space:]]+[^&|;]+'
if [ "$push_src" != '*' ] && _cmd_pushes; then
  # Path 1 — separate commit-then-push: origin/master..HEAD has the file list.
  # Covers the canonical case where commit landed first, push follows.
  # Auto-allow: handoff lock + hook maintenance + pickup-plan plan-bookkeeping.
  # The docs/superpowers/plans/** clause covers `git mv` between subfolders
  # (root → in-progress/, in-progress/ → archive/) AND new plan files filed
  # at close-out (waiting-blocked/, waiting-trip/, waiting-date/).
  #
  # Directory-scoped (plan 3779, finding 2) — a -C/cd target was already parsed
  # above into $push_dir for the cross-repo skip; REUSE it here rather than
  # adding a second parser. When set, it is guaranteed same-repo-resolvable at
  # this point (a foreign repo already exited 0, an unresolvable one already
  # denied), so judge the directory the push is ACTUALLY coming from, not the
  # hook's own cwd — otherwise a worktree source push can be judged against a
  # docs-clean main checkout and wrongly auto-allowed. No `cd`/`-C` prefix at
  # all ($push_dir empty) legitimately pushes from the cwd, which stays correct.
  # Plan 6928: one git log for a resolved repo; the `grep -v '^$' | sort -u` and
  # the allow-set grep are `_all_allowed` over its lines that hold a character.
  log_out=""
  if [ -n "$push_dir" ]; then
    log_out=$(git -C "$push_dir" log HEAD ${src_list[@]+"${src_list[@]}"} --not origin/master --name-only --pretty=format: -- 2>/dev/null || true)
  elif [ -n "$this_common" ]; then
    log_out=$(git log HEAD ${src_list[@]+"${src_list[@]}"} --not origin/master --name-only --pretty=format: -- 2>/dev/null || true)
  fi
  changed=()
  mapfile -t _log_lines <<<"$log_out"
  for _x in "${_log_lines[@]}"; do
    [ -z "$_x" ] || changed+=("$_x")
  done
  if [ "${#changed[@]}" -gt 0 ]; then
    if _all_allowed "${changed[@]}"; then
      exit 0
    fi
  else
    # Path 2 — chained `git add … && git commit … && git push`: nothing yet in
    # origin/master..HEAD because the commit hasn't run. Parse `git add` args
    # out of the command text and validate them against the same allow set.
    # Broad-add forms (-A / -u / --all / . / --update) can't be scope-validated
    # so they intentionally fall through to deny.
    broad_add=no
    case "$cmd" in
      *git*add*)  # both patterns need `git` and then `add`
        if [ "$cmd_ascii" = yes ]; then
          mapfile -t _ba_lines <<<"$cmd"
          for _x in "${_ba_lines[@]}"; do
            if [[ $_x =~ $broad_add_re ]]; then broad_add=yes; fi
          done
        elif echo "$cmd" | grep -qE "$broad_add_re"; then
          broad_add=yes
        fi
        ;;
      *) broad_add=none ;;
    esac
    if [ "$broad_add" = no ]; then
      add_list=()
      _ms_ok=no
      if [ "$cmd_ascii" = yes ]; then
        _all_matches "$add_re" "$add_re" "$cmd"
      fi
      if [ "$_ms_ok" = yes ]; then
        # The sed, `tr -s ' ' '\n'` and `grep -vE '^(-|$)'` below, in the shell.
        for _x in "${_ms[@]}"; do
          _x=${_x#git}
          _x=${_x#"${_x%%[![:space:]]*}"}
          _x=${_x#add}
          _x=${_x#"${_x%%[![:space:]]*}"}
          _toks=()
          IFS=' ' read -r -a _toks <<<"$_x" || true
          for _t in "${_toks[@]}"; do
            case "$_t" in
              -*) ;;
              *) add_list+=("$_t") ;;
            esac
          done
        done
        if [ "${#add_list[@]}" -gt 0 ] && _all_allowed "${add_list[@]}"; then
          exit 0
        fi
      else
        add_targets=$(echo "$cmd" \
          | grep -oE "$add_re" \
          | sed -E 's/^git[[:space:]]+add[[:space:]]+//' \
          | tr -s ' ' '\n' \
          | grep -vE '^(-|$)' \
          | sort -u || true)
        if [ -n "$add_targets" ]; then
          non_allowed=$(echo "$add_targets" | grep -v -E "$ALLOWED_RE" || true)
          if [ -z "$non_allowed" ]; then
            exit 0
          fi
        fi
      fi
    fi
  fi
fi

# Default: deny
_emit <<'JSON'
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Worktree(s) detected under .claude/worktrees/. Do NOT git merge or git push to master by hand — land via the done-worktree spine (node scripts/done-worktree.mjs <slug>), which sessions self-invoke once the plan is complete and the review verdict is recorded (operator done-signal gate retired 2026-06-12). Pushes touching ONLY docs/handoff/current.md / docs/handoff/board.md / docs/handoff/sessions/** / docs/INDEX.md / docs/superpowers/plans/** / docs/superpowers/specs/** / docs/superpowers/batches/** / docs/runbooks/ (.md files) / wiki/** / WIKI.md / CLAUDE.md / docs/coord/ (.md files) / project pipeline and feature docs / .claude/settings.json are auto-allowed (pickup-plan claim lock + plan/spec/batch/runbook/wiki bookkeeping). Hook logic lives at scripts/hooks/ since plan 3765 and is ordinary review-gated app source: it lands through the spine like any other scripts/ change, and an urgent one-liner takes the explicit DONE_WORKTREE_AUTHORIZED=1 prefix rather than a silent auto-allow. To authorize anything else, prefix the bash command with DONE_WORKTREE_AUTHORIZED=1. To merge origin/master into a plan worktree (the LAND_BLOCKED recovery, plan 5443), name the worktree explicitly: git -C <worktree-path> merge origin/master (or cd <worktree-path> && git merge origin/master) — allowed on its own worktree-* branch with no prefix."}}
JSON
