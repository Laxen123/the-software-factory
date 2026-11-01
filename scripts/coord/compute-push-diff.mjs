#!/usr/bin/env node
// scripts/coord/compute-push-diff.mjs — plan 1287, range rule rewritten by plan 5282.
//
// Computes what THIS push introduces, from the standard git pre-push stdin protocol (one
// `<local-ref> <local-sha> <remote-ref> <remote-sha>` line per pushed ref).
//
// THE RANGE (plan 5282, design § 4.1): per qualifying ref the range is `<START>..<local-sha>`, where
// START is the remote sha, ALWAYS — except a first push (all-zero remote sha), which ranges once
// from `merge-base(origin/master, <local-sha>)`. There is no ancestor check, no "freshen" check and
// no merge check any more: master moving is never a reason to re-scope a push.
//
// THE COMMITS: only NON-merge commits of that range that are not already on origin/master count.
// A merge commit (a merge of master, a conflict resolution) contributes nothing, and an old remote
// tip sitting on master's line cannot sweep master's commits in. So:
//   - `--ranges` prints the range as maximal LINEAR runs of those commits, `<parent>..<tip>` each
//     (one run for an ordinary branch; a merge splits it). A tree diff of a run is exactly the
//     run's own change, so the diff-reading guards never see master's content through a merge.
//   - the default mode and `--files-for` print the files of those commits:
//     `git log --no-merges --name-only <range> --not origin/master`, deduped.
// A ref is skipped when it is a coordination ref (refs/claims/*, refs/coord/*, refs/heads/coord/*)
// or a deletion (local sha all-zero). Refs are unioned.
//
// Falls back to `<merge-base(origin/master, HEAD)>..HEAD` when stdin carries NO ref line at all (a
// manual/test invocation of the hook); never the bare two-dot `origin/master..HEAD`, which `git
// diff` reads as a tree comparison of the endpoints. When that merge-base cannot be resolved the
// fallback is the THREE-dot `origin/master...HEAD`.
//
// A real `git push` does NOT always supply a ref line: git drops every ref it already rejected
// locally or found up to date and runs the hook with empty stdin. `--preflight` (pushPreflight
// below) tells that case apart from a manual invocation, so a push that will send nothing runs
// nothing.
//
// Exits non-zero (message on stderr) on any git failure, so the hook can warn and fall back.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
// plan 2615: the shared reader (bounded EAGAIN retry + a temp-file diagnostic). Was a local
// `readFileSync(0)` in a bare catch, which made a Windows read failure indistinguishable from
// empty input — the silent-skip class this plan exists to close. Fail-open shape unchanged.
import { readStdin } from './stdin-read.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GIT_MAXBUFFER } from './coord-git.mjs';
// plan 4071 T3: RENDER_STORE_PATH_RX used to be a standalone vetapp literal. coord-config.mjs's
// `derivedShardDirs` (plan 1867) already carries the same path, so the regex is derived from it
// instead of adding a second copy that could drift — see renderStorePathRxFor below. `main()` is
// the CLI entry point (its only caller is the shell, via scripts/hooks/pre-push.sh), so per this
// plan's caller-injects rule it resolves the config ONCE, here, rather than every leaf reading it
// for itself; `repoRootFrom` never assumes a fixed `..` depth (this plan's own rule — every
// module here is one directory deeper than it used to be).
import { loadCoordConfig } from './coord-config.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
// plan 3682 review round 2 (finding 25a360): the canonical worktree-branch-name
// detector, reused below instead of a hand-rolled regex. `redgreen-lib.mjs` is a
// `scripts/` sibling (imports only `./landing-queue-lib.mjs` / `./board-lib.mjs`, neither
// of which imports this module back) so this stays legal under
// docs/coord/scripts-layout.md Rule 1 (no escape outside `scripts/`) and
// introduces no import cycle.
import { slugFromBranch } from './redgreen-lib.mjs';
// coord-refs.mjs imports nothing, so this adds no new cross-tree edge (plan 3756 step 2
// item 3). It is the JS-side OWNER of the coordination-namespace list that used to be a
// local `isCoordRef` here (plan 1287); scripts/hooks/pre-push.sh's shell `case` is the
// one remaining copy that must be kept in sync with it, since a shell pattern and a JS
// module cannot share a literal. The imported predicate also matches `refs/heads/coord/*`
// — the widening plan 3756 needs before its step 3, and inert until then because no ref
// exists in that namespace yet.
import { isCoordRef } from './coord-refs.mjs';

// Git binary + leading argv prefix, e.g. ['git'] in production. Test-only
// override: PRE_PUSH_DIFF_GIT_BIN='["node","/path/fake-git-cli.mjs"]' lets a
// test point this at an in-repo fake WITHOUT going through OS PATH-based
// executable resolution (which, on Windows, cannot run a non-.exe fake `git`
// without `shell: true` — deprecated as of the 2024 Windows batch-file
// argument-injection hardening, so this seam avoids it entirely rather than
// relying on that pattern). No override ⇒ a plain execFileSync of `git`,
// unchanged from before this seam existed.
const GIT_BIN = process.env.PRE_PUSH_DIFF_GIT_BIN
  ? JSON.parse(process.env.PRE_PUSH_DIFF_GIT_BIN)
  : ['git'];

function runGit(args) {
  const [cmd, ...prefix] = GIT_BIN;
  // plan 844/850 (scripts/coord/coord-git.mjs): a large push's diff/merge-base output
  // can exceed execFileSync's 1MB default stdout buffer (ENOBUFS) — reuse the
  // same generous constant every other git-spawning script in this toolchain
  // uses, so a large diff can't silently crash the tier computation and, via
  // the hook's swallowed-error fallback, skip every gate on exactly the push
  // most likely to carry a real regression.
  return execFileSync(cmd, [...prefix, ...args], { encoding: 'utf8', maxBuffer: GIT_MAXBUFFER });
}

function mergeBase(a, b) {
  return runGit(['merge-base', a, b]).trim();
}

const MASTER = 'origin/master';

// `--not origin/master` when origin/master resolves, else nothing (a clone with no origin/master
// reads the raw range; the hook only reaches here with origin/master present).
function notMasterArgs() {
  try {
    runGit(['rev-parse', '--verify', '--quiet', `${MASTER}^{commit}`]);
    return ['--not', MASTER];
  } catch {
    return [];
  }
}

// `<sha> <parent>...` lines, oldest first, for every commit in `range` not on origin/master.
function gitRevListParents(range) {
  return runGit(['rev-list', '--topo-order', '--reverse', '--parents', range, ...notMasterArgs()])
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

// The files of the NON-merge commits in `range` that are not on origin/master (plan 5282). NUL
// separated so a path git would otherwise quote (non-ASCII, e.g. å/ä/ö) comes back verbatim.
function gitNonMergeFiles(range) {
  const out = runGit([
    'log',
    '--no-merges',
    '--no-renames',
    '--format=',
    '--name-only',
    '-z',
    range,
    ...notMasterArgs(),
  ]);
  return out
    .split('\0')
    .map((p) => p.replace(/^\n+/, '').trim())
    .filter(Boolean);
}

function isZeroSha(sha) {
  return /^0+$/.test(sha);
}

// The no-ref-line fallback range: `<merge-base(origin/master, HEAD)>..HEAD`, which is the same
// commit set for `git log` and the same file set for `git diff`. When the merge-base cannot be
// resolved it is the THREE-dot `origin/master...HEAD`: `git diff A...B` diffs from the merge-base
// itself, so the file set stays this side's own. Never the two-dot form, which `git diff` reads
// as a tree comparison of the endpoints and so lists origin/master-only files once origin/master
// has moved past HEAD's base. (For a `git log` reader the three-dot form is the symmetric
// difference, a superset — the over-inclusive direction, and only on this already-degraded path.)
export const UNRESOLVED_FALLBACK_RANGE = 'origin/master...HEAD';

export function fallbackRange(base = mergeBase) {
  let mb = '';
  try {
    mb = base('origin/master', 'HEAD');
  } catch {
    mb = '';
  }
  return mb ? `${mb}..HEAD` : UNRESOLVED_FALLBACK_RANGE;
}

// ── Push preflight (2026-10-17 non-fast-forward incident) ───────────────────
//
// git runs the pre-push hook AFTER it has classified every ref, and it leaves OUT of the hook's
// stdin each ref it already knows it will not send: a non-fast-forward against a remote tip whose
// objects it has (always true on the shared main checkout, whose .git every sibling worktree
// pushes through), and a ref that is already up to date. Measured with git for Windows 2.x:
// `git push origin master` behind a moved remote runs the hook with EMPTY stdin and then prints
// "rejected (non-fast-forward)"; an up-to-date push does the same and prints "Everything
// up-to-date". A remote tip git has NO objects for is the other shape: git still lists the ref
// (with that unknown sha) and rejects it afterwards as "fetch first".
//
// Before this, the hook read empty stdin as a manual invocation and ran every gate over a
// two-dot origin/master..HEAD diff — the remote-only files — for a push that could not land.
//
// Exit codes for the `--preflight` CLI (the hook branches on them; any other code, a crash
// included, means "proceed" — the gates run exactly as before, the fail-open direction):
export const PREFLIGHT_PROCEED = 0;
export const PREFLIGHT_NOTHING_TO_PUSH = 10;
export const PREFLIGHT_NON_FF = 11;

const HEAL_HINT =
  'rebase onto the remote first (on the MAIN checkout: node scripts/heal-main.mjs), then re-push';

function short(sha) {
  return String(sha).slice(0, 11);
}

// True unless git positively says the commit is absent (`rev-parse --verify -q` exits 1 for a
// missing object; any other failure is not evidence of absence, so it reads as present and the
// push proceeds to the gates as before).
function gitHasCommit(sha) {
  try {
    runGit(['rev-parse', '--verify', '-q', `${sha}^{commit}`]);
    return true;
  } catch (e) {
    return e?.status !== 1;
  }
}

// Decide, before any gate runs, whether this push can land at all.
//   - No ref line, invoked by git (`invokedByGit`: the hook received git's `<remote> <url>` args):
//     git will send NOTHING — every ref in the push was either rejected locally or is already up to
//     date, and git gives no hint which ref the user named. So this NEVER blocks: it reports
//     "nothing will be sent" (the hook exits 0 and runs no gate) and git then prints its own
//     verdict ("Everything up-to-date", or its non-fast-forward rejection). Judging the checked-out
//     branch instead would mistake `git push origin <some other ref>` from a master checkout for a
//     master push and fail an up-to-date push.
//   - No ref line, not invoked by git: a manual/test run — proceed, as before.
//   - Ref lines present: only a listed `refs/heads/master` is judged (master is never force-pushed
//     in this repo; a worktree branch force-pushed after a rebase must keep working, and git lists
//     a forced ref like any other). A master line whose remote sha this clone has no object for
//     cannot be a fast-forward — every ancestor of the local tip is local — so git will reject it
//     "fetch first": blocked here, before the gates. A master line whose remote sha IS local but
//     not an ancestor is a forced push (git would have dropped a non-forced one); git accepts it,
//     so it is left to the hook, which ranges it from the remote sha like any other ref.
export function pushPreflight(stdin, { invokedByGit = false, hasCommit = gitHasCommit } = {}) {
  if (parseRefLines(stdin).length === 0) {
    if (!invokedByGit) return { code: PREFLIGHT_PROCEED, message: '' };
    return {
      code: PREFLIGHT_NOTHING_TO_PUSH,
      message: `pre-push: git is sending no refs (each is up to date or was rejected locally) — skipping gates; if git reports a rejection below, ${HEAL_HINT}.`,
    };
  }
  for (const r of qualifyingRefs(stdin)) {
    if (r.remoteRef !== 'refs/heads/master' || isZeroSha(r.remoteSha)) continue;
    if (!hasCommit(r.remoteSha)) {
      return {
        code: PREFLIGHT_NON_FF,
        message: `pre-push: BLOCKED before any gate — the remote master (${short(r.remoteSha)}) has commits this clone has never fetched, so git will reject this push as non-fast-forward (fetch first); ${HEAL_HINT}.`,
      };
    }
  }
  return { code: PREFLIGHT_PROCEED, message: '' };
}

export function parseRefLines(stdin) {
  return stdin
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split(/\s+/))
    .filter((parts) => parts.length >= 4)
    .map(([localRef, localSha, remoteRef, remoteSha]) => ({
      localRef,
      localSha,
      remoteRef,
      remoteSha,
    }));
}

export function qualifyingRefs(stdin) {
  return parseRefLines(stdin).filter((r) => !isCoordRef(r.remoteRef) && !isZeroSha(r.localSha));
}

// plan 5282: the range START. The remote sha, ALWAYS, except an all-zero one (a first push of a
// new branch), which ranges ONCE from the merge-base with origin/master. No ancestor, freshen or
// merge check: a force-push re-tests the rewritten commits (the commits themselves are filtered
// to non-merge, not-on-master ones by the readers below), and master moving changes nothing.
// `base` is called ONLY on the all-zero path (pinned by the pre-push hook's self-test).
export function resolveRangeStart(localSha, remoteSha, { base = mergeBase } = {}) {
  if (isZeroSha(remoteSha)) return base(MASTER, localSha);
  return remoteSha;
}

// Split `start..local` into maximal LINEAR runs of its non-merge, not-on-master commits, each
// `<parent>..<tip>` (plan 5282). A tree diff of a linear run is exactly the run's own change, so a
// guard that diffs a range never sees master's content arriving through a merge commit. An
// ordinary branch (no merge in the range) is ONE run equal to `start..local`; a merge commit
// ends a run, and the next commit starts a new one based on the merge. A root commit (no parent)
// has nothing to diff against and is skipped.
export function linearRuns(lines) {
  const runs = [];
  const tailIndex = new Map();
  for (const line of lines) {
    const [sha, ...parents] = line.split(/\s+/);
    if (parents.length !== 1) continue;
    const parent = parents[0];
    if (tailIndex.has(parent)) {
      const i = tailIndex.get(parent);
      tailIndex.delete(parent);
      runs[i].tip = sha;
      tailIndex.set(sha, i);
    } else {
      runs.push({ base: parent, tip: sha });
      tailIndex.set(sha, runs.length - 1);
    }
  }
  return runs.map((r) => `${r.base}..${r.tip}`);
}

// The ranges this push introduces, as linear runs (see linearRuns), deduped, in order. These go
// to the range-scoped guards as argv and back into --files-for.
export function computeRanges(stdin, { base = mergeBase, revList = gitRevListParents } = {}) {
  const allRefs = parseRefLines(stdin);
  if (allRefs.length === 0) {
    // stdin carried NO ref line at all — a manual/test invocation of the hook (a git-invoked push
    // with no ref line is stopped earlier by the hook's --preflight). See the header.
    return [fallbackRange(base)];
  }
  // A real push whose every ref is coord/delete introduces zero content: empty, never a fallback.
  const ranges = new Set();
  for (const { localSha, remoteSha } of qualifyingRefs(stdin)) {
    const start = resolveRangeStart(localSha, remoteSha, { base });
    for (const run of linearRuns(revList(`${start}..${localSha}`))) ranges.add(run);
  }
  return [...ranges];
}

export function computeChangedFiles(
  stdin,
  { files = gitNonMergeFiles, base = mergeBase, revList = gitRevListParents } = {},
) {
  return filesForRanges(computeRanges(stdin, { base, revList }), { files });
}

// ── The drain-status gate exemption (plan 3619) ─────────────────────────────
//
// A cloud drain's ONLY channel for its own state is a successful push to origin — and that channel
// sits behind the very gate that can fail, which is why a gate-blocked drain is invisible to every
// observability surface (the 2026-09-01 plan-3595 stall: 4 finished commits held ~3.5h behind a
// failing scripts-battery gate, indistinguishable from a drain that never started). The status
// channel (`scripts/drain-status.mjs`, branch `claude/status/<slug>`) fixes that only if its own
// pushes can get out while the gate is red — so the pre-push hook exempts a push whose ENTIRE diff
// is drain-status files.
//
// Exemption is by CONTENT, never by a flag or an env knob: there is nothing a push can SAY to earn
// it, only what it actually changes. `.drain-status/<slug>.json` is machine-written by that module
// alone, is never imported by app code, and never reaches master (the status branch is its own
// namespace and is deleted when the drain finishes), so a diff confined to it carries no risk the
// battery exists to catch. Anything else in the same push — one line of `scripts/**`, a doc, a
// seed shard — fails `every()` and the full gate runs, which is the property the tests pin.
export const DRAIN_STATUS_PATH_RX = /^\.drain-status\/[^/\\]+\.json$/;

export function isDrainStatusOnlyPush(files) {
  return (
    Array.isArray(files) && files.length > 0 && files.every((f) => DRAIN_STATUS_PATH_RX.test(f))
  );
}

// The whole-hook predicate behind `--drain-status-only`, fail-CLOSED at every step: an empty change
// set is not exempt, and — the one that matters — a stdin carrying NO qualifying ref line is not
// exempt either, so `computeRanges`' `origin/master..HEAD` fallback (a manual or test invocation of
// the hook, where the pushed refs are unknown) can never be the basis for skipping the battery.
export function isDrainStatusOnlyPushStdin(
  stdin,
  { files = gitNonMergeFiles, base = mergeBase, revList = gitRevListParents } = {},
) {
  if (qualifyingRefs(stdin).length === 0) return false;
  return isDrainStatusOnlyPush(computeChangedFiles(stdin, { files, base, revList }));
}

// ── The sweep-checkpoint gate exemption (plan 3682) ─────────────────────────
//
// A second content-based exemption, modeled exactly on the drain-status one above. Plan
// 3682's `--checkpoint-push` (`weekly-price-sweep.py`) commits + pushes the weekly-sweep
// render-pass checkpoint plus the render-store delta rendered so far, every ~25 targets
// across a multi-thousand-target corpus — a cadence the full battery cannot be paid on.
// Exemption is by CONTENT, never by a flag: a push is exempt only when its entire diff is
// confined to the checkpoint file(s) under `sweep-checkpoints/` and/or the render-store
// tree. Anything else in the same push fails `every()` and the full gate runs — the
// branch's real land-time push, over the WHOLE accumulated delta, still runs the full
// battery unconditionally, so this exemption only ever skips the INTERMEDIATE heartbeats,
// never the branch's actual review.
// plan 4172: the checkpoint path is coord.config.json's `sweepCheckpointPattern` (a regex SOURCE,
// null = no such batch job), resolved by the CALLER exactly like renderStoreRx below — this
// module carries no project path of its own. It supersedes plan 4071 T3's "stays a literal"
// ruling, which predates the project-word lint that made the literal a shipped leak.

// A regex that can never match a real repo-relative path — the empty/absent-row degrade for
// renderStorePathRxFor below. Never throws, never matches: a config-less repo (or one whose
// derivedShardDirs dropped its render-store row) simply never takes the render-store half of the
// checkpoint exemption, which is the safe direction (narrower coverage, not a crash and not a
// false exemption).
const NEVER_MATCH_RX = /(?!)/;

function escapeRegexLiteral(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// plan 4071 T3: RENDER_STORE_PATH_RX used to hardcode the render-store directory as a second
// copy of a path coord-config.mjs's `derivedShardDirs` (plan 1867) already carries.
// Derive it instead: find the ONE derivedShardDirs row whose basename is `render-store` and
// return a `^<dir>/` regex over it. Byte-identical on vetapp today (see the test asserting the
// derived `.source` against the pre-4071 literal); an empty list or a list with no such row
// degrades to NEVER_MATCH_RX rather than throwing — see that constant's own comment.
export function renderStorePathRxFor(derivedShardDirs) {
  const dirs = Array.isArray(derivedShardDirs) ? derivedShardDirs : [];
  const row = dirs.find((d) => typeof d === 'string' && d.split('/').pop() === 'render-store');
  if (!row) return NEVER_MATCH_RX;
  return new RegExp(`^${escapeRegexLiteral(row)}\\/`);
}

// plan 4172: the checkpoint twin of renderStorePathRxFor — compile the configured
// `sweepCheckpointPattern`, or match nothing when the project configures none.
export function sweepCheckpointRxFor(pattern) {
  if (typeof pattern !== 'string' || !pattern) return NEVER_MATCH_RX;
  return new RegExp(pattern);
}

// `renderStoreRx` follows this plan's caller-injects rule: this module carries no project
// knowledge of its own, so the CALLER (main(), the CLI entry point below) resolves
// coord.config.json's derivedShardDirs once and passes the derived regex in. Default
// NEVER_MATCH_RX is the config-less-repo posture, not a real fallback value.
export function isSweepCheckpointOnlyPush(
  files,
  { renderStoreRx = NEVER_MATCH_RX, sweepCheckpointRx = NEVER_MATCH_RX } = {},
) {
  return (
    Array.isArray(files) &&
    files.length > 0 &&
    files.every((f) => sweepCheckpointRx.test(f) || renderStoreRx.test(f))
  );
}

// plan 3682 review round 1 (finding: the exemption was not restricted to worktree
// branches): weekly-price-sweep.py's `_push_checkpoint` only ever targets its OWN
// `worktree-*` branch (it refuses to push anywhere else — see that function's branch
// check), but this hook-side predicate must independently enforce the same restriction,
// never trust the caller. Without it, a checkpoint-only-shaped diff pushed to
// `refs/heads/master` (or any non-worktree ref) would take this exemption while
// `done-worktree.mjs`'s `sweepCheckpointOnWorktreeBranch` guard — itself `worktree-*`-
// scoped — never sees it, so the checkpoint reaches master with no safeguard downstream.
//
// plan 3682 review round 2 (finding 25a360): built on the canonical `slugFromBranch`
// (scripts/coord/redgreen-lib.mjs) rather than a hand-rolled regex — a round-1
// `/^refs\/heads\/worktree-/` matched the EMPTY slug (`refs/heads/worktree-`), which
// `slugFromBranch` correctly rejects (and which the `done-worktree.mjs` land guard,
// itself `slugFromBranch`-based, does not recognize either), so an empty-slug
// destination could take this exemption with no worktree guard on the other end.
const REFS_HEADS_PREFIX = 'refs/heads/';

export function isWorktreeBranchRef(ref) {
  return (
    ref.startsWith(REFS_HEADS_PREFIX) &&
    slugFromBranch(ref.slice(REFS_HEADS_PREFIX.length)) !== null
  );
}

// The whole-hook predicate behind `--sweep-checkpoint-only`, fail-CLOSED at every step —
// same reasoning as isDrainStatusOnlyPushStdin: an empty change set is not exempt, and a
// stdin with NO qualifying ref line (computeRanges' `origin/master..HEAD` fallback, a
// manual/test invocation of the hook) can never be the basis for skipping the battery,
// because that fallback's diff cannot be trusted as "this push's actual delta". A
// non-coord ref whose DESTINATION is not a worktree branch is never exempt either,
// regardless of how checkpoint-only its content looks.
//
// plan 3682 review round 2 (finding 302d5a): the destination check runs over every
// non-coord ref line from `parseRefLines`, DELETIONS INCLUDED — `qualifyingRefs` (used
// just above, and for the content diff) drops a deletion because it carries no content,
// but that same drop used to blind this destination check to it too: a mixed push
// combining a genuine checkpoint-only worktree ref with `:refs/heads/master` saw only
// the worktree ref, took the exemption, and let the deletion through ungated. Coord refs
// (refs/claims/*, refs/coord/*) stay excluded from the destination check, unchanged from
// round 1 — they are a separate, content-free namespace this exemption was never meant
// to gate on.
//
// plan 3682 review round 3 (finding 11): round 2 stopped only the deletions whose
// DESTINATION failed `isWorktreeBranchRef`, which left `:refs/heads/worktree-<other slug>`
// — another session's branch — exempt alongside a genuine cadence ref. A deletion carries
// no content by construction, so no content check can ever vouch for it; the exemption
// therefore refuses ANY non-coord deletion outright rather than judging its destination.
export function isSweepCheckpointOnlyPushStdin(
  stdin,
  {
    files = gitNonMergeFiles,
    base = mergeBase,
    revList = gitRevListParents,
    renderStoreRx = NEVER_MATCH_RX,
    sweepCheckpointRx = NEVER_MATCH_RX,
  } = {},
) {
  const refs = qualifyingRefs(stdin);
  if (refs.length === 0) return false;
  const destinationRefs = parseRefLines(stdin).filter((r) => !isCoordRef(r.remoteRef));
  if (destinationRefs.some((r) => isZeroSha(r.localSha))) return false;
  if (!destinationRefs.every((r) => isWorktreeBranchRef(r.remoteRef))) return false;
  return isSweepCheckpointOnlyPush(computeChangedFiles(stdin, { files, base, revList }), {
    renderStoreRx,
    sweepCheckpointRx,
  });
}

// The changed-file union over ALREADY-RESOLVED ranges (plan 1289): the files of each range's
// NON-merge commits that are not on origin/master (plan 5282). The hook resolves the push's ranges
// ONCE (--ranges) and derives its file list from those SAME ranges via --files-for, so the guards
// and the test selection never scope to two different commit sets for one push. Any caller's
// range (a CI `<base>..HEAD`, a manual `origin/master..HEAD`) excludes master's commits by
// construction.
export function filesForRanges(ranges, { files = gitNonMergeFiles } = {}) {
  const changed = new Set();
  for (const range of ranges) {
    for (const f of files(range)) changed.add(f);
  }
  return [...changed].sort();
}

export function main() {
  // `--files-for <range>...` (plan 1289): no stdin — print the changed-file
  // union over the given, already-resolved ranges.
  const argv = process.argv.slice(2);
  if (argv[0] === '--files-for') {
    const files = filesForRanges(argv.slice(1));
    process.stdout.write(files.length ? files.join('\n') + '\n' : '');
    return;
  }

  const stdin = readStdin();

  // `--preflight [--invoked-by-git]` (2026-10-17): the verdict is the EXIT STATUS (PREFLIGHT_*
  // above) and the one-line reason is on stdout. Run by the hook before any gate;
  // `--invoked-by-git` is passed only when the hook received git's `<remote> <url>` args.
  if (argv[0] === '--preflight') {
    const { code, message } = pushPreflight(stdin, {
      invokedByGit: argv.includes('--invoked-by-git'),
    });
    if (message) process.stdout.write(message + '\n');
    process.exitCode = code;
    return;
  }

  // `--drain-status-only` (plan 3619): no stdout — the EXIT STATUS is the answer, so the shell
  // hook can branch on it with a bare `if node scripts/compute-push-diff.mjs --drain-status-only`.
  // Any git failure throws out of here and exits non-zero, which reads as "not exempt" — the
  // fail-closed direction: a push that cannot be proven status-only always runs the full battery.
  if (argv.includes('--drain-status-only')) {
    process.exitCode = isDrainStatusOnlyPushStdin(stdin) ? 0 : 1;
    return;
  }

  // `--sweep-checkpoint-only` (plan 3682): same no-stdout, exit-status-is-the-answer shape
  // as `--drain-status-only` above, so `scripts/hooks/pre-push.sh` can branch on it with a bare
  // `if node scripts/compute-push-diff.mjs --sweep-checkpoint-only`. Any git failure throws
  // out of here and exits non-zero — fail-closed, same as its twin.
  //
  // plan 4071 T3: this is the CLI entry point the render-store regex's caller-injects rule names
  // — its only caller is the shell — so it resolves coord.config.json ONCE here and derives the
  // regex from `derivedShardDirs`, rather than a leaf module reading the config for itself. A
  // config-load failure (like a git failure just above) propagates uncaught and exits non-zero:
  // the same fail-closed direction this flag already documents.
  if (argv.includes('--sweep-checkpoint-only')) {
    const repoRoot = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
    const cfg = loadCoordConfig(repoRoot);
    const renderStoreRx = renderStorePathRxFor(cfg.derivedShardDirs);
    const sweepCheckpointRx = sweepCheckpointRxFor(cfg.sweepCheckpointPattern);
    process.exitCode = isSweepCheckpointOnlyPushStdin(stdin, { renderStoreRx, sweepCheckpointRx })
      ? 0
      : 1;
    return;
  }

  // `--ranges` (plan 1289): print the per-ref ranges (one per line) instead of
  // the changed-file union — consumed by scripts/hooks/pre-push.sh to feed the
  // range-scoped guards AND (via --files-for) the hook's changed-file list.
  // Default (no flag) stdin mode prints the changed files of the same ranges
  // (the hook's fallback when the range computation failed, and for CI or
  // manual callers).
  const out = argv.includes('--ranges') ? computeRanges(stdin) : computeChangedFiles(stdin);
  process.stdout.write(out.length ? out.join('\n') + '\n' : '');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
