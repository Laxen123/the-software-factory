#!/usr/bin/env node
// scripts/coord/sweep-acquire-residue.mjs — garbage-collect orphaned plan-claim ACQUIRE
// residue left in the SHARED main checkout (plan 868).
//
// `claim-plan.mjs acquire` flips a plan body's **Status:** to 🔄 IN PROGRESS in the
// working tree BEFORE running move-plan. If a later step throws, that uncommitted flip
// must be reverted — projectClaim now does this (plan 868), but a session whose process
// is KILLED between the flip and the rollback (or a session running pre-868 code) can
// still leave the flip behind. One orphaned flip in the shared checkout wedges EVERY
// parallel session's coordWrite (`coordWrite(…): refusing to run — uncommitted changes …
// OUTSIDE this tool's pathspec`), so it must be GC'd, not left to rot.
//
// Residue = a plan file under ready/ or waiting-*/ whose ONLY uncommitted change is a
// **Status:** flip to 🔄 IN PROGRESS, AND which has NO live claim behind it:
//   - no `refs/claims/<id>` on origin (a held ref ⇒ a LIVE acquire mid-projection — skip,
//     never clobber it; acquireRef pushes the ref BEFORE the flip, so the ref is the gate),
//   - no `worktree-<slug>` worktree (a worktree ⇒ a real session owns it), and
//   - no row for the plan on handoff-board.md (a board row ⇒ active/paused).
// Anything we cannot classify with confidence (the diff touches more than the Status flip,
// or any liveness signal is present) is SURFACED, never auto-reverted — the safe direction.
//
// Usage:
//   node scripts/coord/sweep-acquire-residue.mjs            # act: revert clearly-orphaned residue, surface the rest
//   node scripts/coord/sweep-acquire-residue.mjs --dry-run  # report only, change nothing

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
// Reuse coord-git's `git` — it FORCES GIT_NONINTERACTIVE_ENV (so `ls-remote` can never hang
// on a GCM credential dialog, plan 810) and the large maxBuffer. A private copy would drop
// the suppression — exactly the headless-hang this tool must avoid.
import { SWEEP_SURFACED_EXIT, git, lsRemoteTimed } from './coord-git.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { claimRefCandidates } from './coord-refs.mjs';
import { splitBoard, findRowLineIndex } from './board-lib.mjs';

// ready/ + every waiting-*/ gate are the CLAIMABLE folders a flip lands in.
//
// NOT because "acquire never flips a plan already in in-progress/" — since plan 2353 it can:
// `acquire --resume` flips a takeover target in place, with no git mv. The scope is still
// correct, for a different reason: this sweep only reverts a flip that has NO live claim, and
// acquire takes the `refs/claims/<id>` ref BEFORE it projects anything. A crash mid-resume
// therefore always leaves the ref held, so such a flip is skipped on the claim check no matter
// which folder it sits in — adding in-progress/ here would widen the scan without changing a
// single verdict, while making it possible to revert a live holder's body edit.
const RESIDUE_FOLDER_RX =
  /^docs\/superpowers\/plans\/(?:ready|waiting-[a-z]+)\/(\d{3,})-[^/]+\.md$/;

// The basename ("050-Infra-foo.md") → slug ("050-Infra-foo"), the worktree/branch key.
export function slugFromRel(rel) {
  return rel.split('/').pop().replace(/\.md$/, '');
}

// True when a unified `git diff` of one plan file is EXACTLY an acquire body-flip and
// nothing else: every removed line is a `**Status:**` line, every added non-blank line is
// the IN-PROGRESS Status / its `**Previous status:**` / `**Override:**` companion, and at
// least one added line is the `🔄 IN PROGRESS` Status. Any other touched line ⇒ false
// (surface, never auto-revert). Mirrors flipStatusToInProgress's exact output.
export function isResidueDiff(diff) {
  const added = [];
  const removed = [];
  for (const line of diff.split('\n')) {
    // git's file headers are `+++ b/<path>` / `--- a/<path>` — the trailing SPACE is what
    // distinguishes them from a body line that itself starts with `++`/`--` (which the diff
    // renders as `+++`/`--…` with NO space). Without the space, such a body line would be
    // wrongly skipped and a non-flip change could pass as residue → a wrong auto-revert.
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue; // file headers
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }
  const addedContent = added.filter((l) => l.trim() !== '');
  if (addedContent.length === 0) return false;
  // Widened (plan 2415) to also accept a removed **Previous status:**/**Override:** line —
  // flipStatusToInProgress's own STATUS_RX now swallows the whole stale block on a second
  // (resume) claim, so an orphaned residue diff from THAT shape removes more than just the
  // old **Status:** line. Mirrors addedOk's shape below so the two stay in lockstep with
  // whatever flipStatusToInProgress can legitimately produce.
  const removedOk = removed.every(
    (l) =>
      /^\*\*Status:\*\*/.test(l) ||
      /^\*\*Previous status:\*\*/.test(l) ||
      /^\*\*Override:\*\*/.test(l),
  );
  const addedOk = addedContent.every(
    (l) =>
      /^\*\*Status:\*\* 🔄 IN PROGRESS/.test(l) ||
      /^\*\*Previous status:\*\*/.test(l) ||
      /^\*\*Override:\*\*/.test(l),
  );
  const hasInProgressFlip = addedContent.some((l) => /^\*\*Status:\*\* 🔄 IN PROGRESS/.test(l));
  return removedOk && addedOk && hasInProgressFlip;
}

// Modified (not added/deleted/renamed) tracked plan files under ready/ or waiting-*/, from
// `git status --porcelain --untracked-files=no`. Returns [{ rel, id }].
export function modifiedPlanFiles(statusPorcelain) {
  const out = [];
  for (const line of statusPorcelain.split('\n')) {
    if (!line.trim()) continue;
    const xy = line.slice(0, 2);
    if (!/[ MARC]M/.test(xy) && xy !== 'M ') continue; // worktree- or index-modified, not ?? / D
    const rel = line.slice(3).trim().replace(/^"|"$/g, '');
    const m = RESIDUE_FOLDER_RX.exec(rel);
    if (m) out.push({ rel, id: m[1] });
  }
  return out;
}

// Liveness probes — any TRUE means a real session owns the flip; do NOT auto-revert.
// `_git` is a test seam (the real coord-git `git` by default) so a probe's own failure
// mode can be exercised deterministically without needing a real transient git error.
function hasClaimRef(dir, id, _git = git) {
  try {
    // coord-git's shared `lsRemoteTimed` caps this at 5s (plan 1475 item 3, folded from the three
    // hand-rolled copies): heal-main's automated sweep calls this, and an offline/flaky origin would
    // otherwise block the whole sweep pass on the OS TCP/DNS timeout. On timeout the catch returns
    // true (assume-live, never clobber).
    // plan 3756 (single namespace since plan 5364): still an existence probe rather than a tip read, and
    // deliberately so: this function's contract is "assume live, never clobber" (see the
    // catch below, which returns true on timeout), and a tombstoned ref reading as live
    // errs in exactly that direction while keeping the 5s cap that stops an offline origin
    // wedging the whole sweep.
    return lsRemoteTimed(dir, claimRefCandidates(id), { _git }).trim().length > 0;
  } catch {
    return true; // can't reach origin (or timed out) → assume live (safe direction: don't clobber)
  }
}

function hasWorktree(dir, slug, _git = git) {
  let out;
  try {
    out = _git(dir, ['worktree', 'list', '--porcelain']);
  } catch {
    // F-011 (plan 1313 coord audit): a transient `git worktree list` failure must fail toward
    // "assume live" — the SAME safe direction hasClaimRef's catch already takes — not toward
    // "no owner", which biased the auto-revert (`git checkout HEAD --`, destructive) exactly
    // opposite the file's own header contract ("anything unclassifiable is surfaced, never
    // auto-reverted").
    return true;
  }
  // Match the EXACT branch line `branch refs/heads/worktree-<slug>` — a loose substring
  // (`includes('worktree-<slug>')`) would prefix-match a longer sibling slug's branch.
  return out.split('\n').some((l) => l.trim() === `branch refs/heads/worktree-${slug}`);
}

function hasBoardRow(dir, slug) {
  const p = join(dir, loadCoordConfig(dir).paths.boardFile);
  if (!existsSync(p)) return false;
  // F-010 (plan 1313 coord audit): match ONLY the row's slug cell (cell 0) via board-lib's
  // column-aware parser — the prior whole-file substring/`\b<id>-` regex false-positived on any
  // cross-reference to the slug/id in another row's prose (e.g. a Resume-column mention of a
  // sibling's queue position), wrongly marking an orphaned Status-flip as "owned" and leaving it
  // to wedge every sibling's coordWrite (safe direction, but it defeats the sweep's GC purpose).
  try {
    const { body } = splitBoard(readFileSync(p, 'utf8'));
    return findRowLineIndex(body.split('\n'), slug) !== -1;
  } catch {
    return true; // malformed board file — can't prove no row, safe direction is "assume live"
  }
}

export function sweep(dir, { dryRun = false, log = console.log, _git = git } = {}) {
  // Every git call here routes through `_git` (default: the real git) so a caller/test that
  // injects a delegate fully sandboxes sweep — INCLUDING the destructive `checkout HEAD --`
  // revert below (review 2026-07-04: previously status/diff/checkout bypassed the seam, so the
  // one operation this file's header says must never auto-apply to a non-orphan still hit the
  // real repo regardless of what `_git` was passed).
  const status = _git(dir, ['status', '--porcelain', '--untracked-files=no']);
  const candidates = modifiedPlanFiles(status);

  const reverted = [];
  const surfaced = [];
  for (const c of candidates) {
    const slug = slugFromRel(c.rel);
    let diff;
    try {
      // diff against HEAD (not the index) so a STAGED flip is seen too — modifiedPlanFiles
      // admits `M ` (staged) and a crash can leave the flip staged.
      diff = _git(dir, ['diff', 'HEAD', '--', c.rel]);
    } catch {
      surfaced.push({ ...c, slug, reason: 'could not diff' });
      continue;
    }
    if (!isResidueDiff(diff)) {
      surfaced.push({ ...c, slug, reason: 'change is more than a Status flip' });
      continue;
    }
    if (hasClaimRef(dir, c.id, _git) || hasWorktree(dir, slug, _git) || hasBoardRow(dir, slug)) {
      surfaced.push({ ...c, slug, reason: 'a live claim/worktree/board row owns this flip' });
      continue;
    }
    // clearly orphaned: a pure Status flip with no live claim behind it. `checkout HEAD --`
    // restores index AND worktree from HEAD, so it reverts a staged flip too (plain
    // `checkout -- <rel>` would only restore the worktree from the staged index).
    if (!dryRun) _git(dir, ['checkout', 'HEAD', '--', c.rel]);
    reverted.push({ ...c, slug });
  }

  if (!candidates.length) {
    log('sweep-acquire-residue: no modified plan files in ready/ or waiting-*/ — clean.');
    return { reverted: [], surfaced, dryRun };
  }
  for (const r of reverted) {
    log(`${dryRun ? '[dry-run] would revert' : 'reverted'} orphaned acquire residue: ${r.rel}`);
  }
  if (surfaced.length) {
    log('\n⚠ plan-body edits NOT auto-reverted (a live claim, or more than a Status flip):');
    for (const s of surfaced) log(`   ${s.rel} — ${s.reason}`);
    log(
      '   Inspect with `git diff <path>`; revert manually with `git checkout -- <path>` if orphaned.',
    );
  }
  return { reverted: dryRun ? [] : reverted, surfaced, dryRun };
}

export function main() {
  const dryRun = process.argv.includes('--dry-run');
  const dir = process.cwd();
  const { surfaced } = sweep(dir, { dryRun });
  // Non-zero exit if there's an edit a human must look at (it may be wedging coordWrites).
  process.exit(surfaced.length > 0 ? SWEEP_SURFACED_EXIT : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
