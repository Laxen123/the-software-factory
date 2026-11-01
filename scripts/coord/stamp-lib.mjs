#!/usr/bin/env node
import { validationPlanIo, readIntentClaims } from './board-view.mjs';
import {
  planStoreWrite as coordWrite,
  readPlanSnapshot,
  storedRecordText,
} from './plan-store-ref.mjs';
// scripts/coord/stamp-lib.mjs — the ONE atomic frontmatter-axis stamp core (plan 1797).
//
// stamp-exec-model.mjs (plan 1292) and stamp-cloud-exec.mjs (plan 1781) each carried a
// verbatim copy of the same ~55-line atomic coord-checkout stamp spine: snapshot bytes →
// mutate → pathspec commit with the Coord-Write trailer → push (masterPushSpec) → on ANY
// throw, path-scoped rollback (`reset --soft HEAD~1` + per-path resets + byte-exact
// restore) with non-ff detection for withRetry. That push/rollback path has been re-fixed
// repeatedly (plans 868, 492, 989) — every fix had to be applied and tested TWICE, and the
// next `stamp-<axis>` tool (stage/specReview are candidates) would have copy-pasted a
// third time. This module extracts the spine once; the per-axis tools keep only their CLI
// surface, their pure body-mutation helpers, and their output lines, and delegate the
// atomic core here via closures.
//
// stampFrontmatterAxis(opts) — resolve the plan, stamp it, commit + push atomically.
//   tool          — the CLI's name ('stamp-exec-model' | 'stamp-cloud-exec' | a future
//                   stamp-<axis>): prefixes every error, names the Coord-Write trailer,
//                   and attributes the assertStampableStatus refusal (plan-1781 review
//                   finding [3] — the hardcoded prefix misattributed a stamp-cloud-exec
//                   refusal to stamp-exec-model).
//   idOrName      — plan id or basename, resolved via resolvePlanRel(lsPlans(...)) among
//                   pending-approval/, ready/, waiting-*/ (in-progress/ and archive/ are
//                   REFUSED — assertStampableStatus, before any filesystem mutation: the
//                   plan-486 discipline that a disallowed status must never strand a
//                   half-applied rename).
//   dry           — print the planned ops (dryPreview lines + the shared commit/push
//                   tail) and mutate nothing.
//   preflight     — optional (body, ctx) => void, THROW to refuse. A per-axis gate on the
//                   plan's own body (stamp-cloud-exec's plan-2151 `.claude/` gate). The lib
//                   owns only WHEN it runs; the rule itself stays in the axis tool. Three
//                   properties the axis tool cannot get by reading the plan itself, and the
//                   reason this hook exists rather than a pre-check in the CLI (plan 2151
//                   review, findings 1-3): it runs (a) on the origin/master tip's body, never
//                   MAIN's possibly stale working tree; (b) AFTER assertStampableStatus, so an
//                   in-progress/ or archive/ plan gets the STATUS refusal rather than a
//                   misleading axis-gate one; (c) BEFORE the --dry branch and before anything
//                   is published, so a dry run reports the same refusal a real stamp would and
//                   a refusal publishes nothing. A throw here surfaces immediately.
//   postPush       — optional (ctx, result) => void, called ONCE after master carries the stamp,
//                   never on --dry. Plan 3919 puts cross-ref mutation here because preflight is
//                   re-run whenever the tip moves: mutating there could leave "origin renamed but
//                   the plan file was not." Durable plan bytes come first; dependent remote refs
//                   follow.
//   mutateBody    — (body, ctx) => newBody. The axis's whole content edit (frontmatter
//                   upsert + any body banner work), pure string→string.
//   commitSubject — (ctx) => the one-line commit subject; the lib appends the
//                   `Coord-Write: <tool>` trailer.
//   dryPreview    — (ctx) => string[] of axis-specific `[dry]` lines (set-key lines, the
//                   git-mv/no-rename line, banner lines). The lib prints them, then the
//                   shared `[dry] commit:` / `[dry] git push` tail.
//   regenIndex    — accepted for compatibility; plan lists render on read (plan 5401).
//   healLabel     — accepted for compatibility; there is no post-push heal commit.
//
// ctx (built by the producer, re-derived fresh whenever the origin/master tip moves):
//   { oldRel, newRel, basename, newBasename, status, renamed, move, mainDir }.
// Returns that ctx plus { dry: true } or { pushed: true, stampSha } — the caller prints its
// own final summary line from it.
//
// Isolation (plan 5400 Phase 2 step B): the stamp is ONE coordWrite — computed from blobs
// against the origin/master tip, never a checkout — so it never touches MAIN, takes no
// coord-write lock and has no rollback to get wrong (it publishes whole or not at all).

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveMain } from './coord-git.mjs';
// plan 5400 Phase 2 step B: the stamp reads the origin/master tip through an io (no checkout).
import { ioFromReader, overlayIo } from './tree-io.mjs';
import { formatContents } from './format-transform.mjs';
// statusOf/PLANS_PREFIX come from move-plan.mjs too — the one source of truth for
// "which folder is this path in" (its own export rationale), never a re-rolled copy.
// plan 3973 (T2): the combined stamp+move form re-runs move-plan's OWN lane-entry gates
// and board-ref repathing rather than re-deriving them — see stampImpl's `opts.move`
// handling below and the plan's Design § T2 / Execution notes for the reuse contract.
// `assertBlockedByOk` (the --blocked-by argv-shape check) is deliberately NOT re-run
// here: it is a pure argv validation, not a body-dependent gate, and stays the CALLER's
// job (mirroring move-plan.mjs's own mainImpl, which runs it before resolveMain() even) —
// stamp-exec-model.mjs validates it in its own argv check before ever reaching this module.
import {
  lsPlans,
  resolvePlanRel,
  statusOf,
  PLANS_PREFIX,
  parseMoveTarget,
  assertTripConditionOk,
  assertBlockedByNamesPlanOk,
  assertUnblockOk,
  assertCostBannerOk,
  assertGrillQuestionsOk,
  assertGrillExitOk,
  assertSpecReviewOk,
  assertEvidenceFloorOk,
  assertInheritedPremisesOk,
  reconcileBoardForMove,
  boardModeFor,
  describeBoardSync,
  rewriteBlockedByHeader,
  WAITING_RX,
  // plan 3973 review fix (round 2, R1 — findings e5c145/c6fc99): the claim-holder READ
  // sequence (claimedIdOfBasename → planStatus) lives in ONE place, shared with
  // move-plan.mjs's own guard, instead of a hand-duplicated copy here.
  // Round-3 review fix (finding e91eef): the MESSAGE is now built by that same module's
  // claimHolderError too — parameterized (tool/hasForceOverride/guidance) instead of this
  // module keeping a second copy (the retired combinedMoveClaimHolderError) of its
  // predicate and phrasing.
  readClaimHolderStatus,
  claimHolderError,
} from './move-plan.mjs';
// The SAME coordination-identity resolver move-plan.mjs's own guard uses, so a self-held
// claim is recognized identically by both the standalone and combined move paths.
import { coordinationSessionId } from './coord-session-id.mjs';
// The ONE authority for a claim ref's name (plan 3973 review fix) — never a hand-built
// `refs/claims/<id>` string.
import { claimRef } from './coord-refs.mjs';
// plan 4324: the ONE writer-side authority for the blockedBy/blockedReason frontmatter mirror.
import { syncBlockedByMirror } from './blocked-by-lib.mjs';
// The move body-rewrite for a PROMOTION target (ready/in-progress) — the same authority
// move-plan.mjs's own promotion branch calls, imported directly from its true owner
// rather than re-exported through move-plan.mjs (no cycle: plan-body-state.mjs imports
// nothing from this file or from move-plan.mjs).
import { stampPromotedStatus, setUnblock } from './plan-body-state.mjs';
// The same board-invariant gate move-plan.mjs runs against its own post-mutation tree
// (plan 2378) — judged here against the SAME post-mutation tree, so a combined
// stamp+move can never leave a board/plan-state contradiction move-plan alone would
// have caught.
import { assertBoardInvariants } from './board-write-gate.mjs';
// The status-folder vocabulary a move target may name (never a second hand-typed list —
// VALID_TARGETS in move-plan.mjs is this plus 'archive'/'parked', which stampFrontmatterAxis's
// `opts.move` deliberately does NOT support: those two need machinery — terminal stamping,
// stale-archive-dup cleanup, and the plan-2818 "a terminal park releases its own claim" nudge —
// this combined-commit form doesn't carry. The ORDINARY claim-holder guard (plan 2082 — refuse
// a move of a plan another session holds) DOES run for every supported `opts.move` target; see
// the guard inside stampImpl's `needsPreflight` block below.
import { STATUS_ORDER } from './build-index-lib.mjs';
import { assertStampableStatus } from './exec-model-stamp.mjs';
import { resolveConfigDir } from './coord-config.mjs';

// The move targets `opts.move` (stampImpl, below) accepts: `ready` (a promotion) or any
// `waiting-*` lane. Deliberately excludes `pending-approval`/`in-progress` (a stamp+move
// never re-enters or freezes there) and `archive`/`parked` (terminal machinery this combined
// form doesn't replicate — see the STATUS_ORDER import comment above).
const SUPPORTED_MOVE_TARGETS = new Set(
  STATUS_ORDER.filter((s) => s === 'ready' || WAITING_RX.test(s)),
);

// Round-3 review fix (finding e91eef): the combined stamp+move claim-holder refusal now
// reuses move-plan.mjs's own claimHolderError (parameterized for exactly this) instead of
// keeping a second hand-duplicated predicate/phrasing copy (the retired
// combinedMoveClaimHolderError) — only the two things that genuinely differ for this
// tool are supplied at the call site below: `tool` (the actual --move companion's name,
// never "move-plan:") and this guidance sentence, since the combined form has NO claim
// override of its own (see stamp-exec-model.mjs's own header on why that escape hatch
// stays on the standalone tool) — the real way through is dropping --move and running
// move-plan.mjs directly, which DOES have --force.
function combinedMoveGuidance(planId, targetStatus) {
  return (
    `The combined --move form has no claim override of its own — if the move is ` +
    `operator-directed, drop --move and run \`node scripts/move-plan.mjs ${planId} ` +
    `${targetStatus ?? '<target>'} --force\` directly instead; otherwise coordinate with ` +
    `the holder, or release a dead session's claim first: node scripts/release-claim.mjs ` +
    `release ${planId} --force`
  );
}

// --- plan 3609: spec-pass cost capture (E1/E2) -----------------------------
//
// The session's own token spend at stamp time, read from its Claude Code transcript. Lives
// HERE (not stamp-exec-model.mjs) because it is a per-stamp-axis-agnostic env/fs read — a
// future stamp-<axis> tool wanting the same figure gets it for free — and it needs nothing
// this module doesn't already import (it does NOT touch git; the coord-checkout isolation
// stays entirely on the caller's side).
//
// Resolution (plan body § E1, verified on this machine 2026-09-01):
//   ${CLAUDE_CONFIG_DIR ?? ~/.claude}/projects/<any-slug>/${CLAUDE_CODE_SESSION_ID}.jsonl
// The harness does not hand a Bash-invoked script its transcript path (that's a hook-only
// stdin field); CLAUDE_CODE_SESSION_ID is this exact env var name — plan 958 found the prior
// name, CLAUDE_SESSION_ID, is unset (see claim-plan.mjs's own citation of that finding). The
// project-slug directory is named for the session's LAUNCH cwd, which is not derivable from
// process.cwd() (a worktree-launched session's slug differs from its own cwd) — so every slug
// directory under projects/ is scanned rather than computed; the session id is globally
// unique, so the scan is unambiguous by construction, i.e. it is the glob the plan specifies.
//
// ANY failure — CLAUDE_CODE_SESSION_ID unset, the projects dir missing/unreadable, no matching
// transcript file, an unparsable transcript — returns `null`, WARNs once, and never throws:
// the caller (stamp-exec-model.mjs) writes that straight through as the literal `specCost:
// null`. A missing cost must NEVER be recorded as zero — the same lesson the spec-pass-effort
// miner already learned with `bouncesKnown`: a silently-zeroed unknown renders as a
// clean-looking lie, worse than an honest "don't know".
//
// Every fs access is injectable for the same reason every other helper here is (mid-walk-race
// testability elsewhere in this repo) — a fixture transcript in a temp dir, pointed to via the
// `configDir`/`sessionId` params, is the whole test surface; no real $HOME touch needed.
//
// Review round 1 finding [2]: the $CLAUDE_CONFIG_DIR-else-~/.claude decision is NOT hand-rolled
// here — `resolveConfigDir()` (coord-config.mjs) is the seam built to stop exactly that, after
// orchestrator-budget/orchestrator-usage-refresh/orchestrate-dryrun/claim-plan each carried their
// own copy and could drift apart. `configDir` stays injectable for the fixture tests; it simply
// DEFAULTS through the shared seam instead of re-deriving it. No cycle: coord-config.mjs imports
// only coord-git.mjs, which this module already depends on (orchestrator-budget.mjs does the same).
export function resolveSpecPassCost({
  sessionId = process.env.CLAUDE_CODE_SESSION_ID,
  configDir = resolveConfigDir(),
  readdir = readdirSync,
  readFile = readFileSync,
  exists = existsSync,
  warn = (msg) => console.error(msg),
} = {}) {
  try {
    if (!sessionId) throw new Error('CLAUDE_CODE_SESSION_ID is not set');
    const projectsDir = join(configDir, 'projects');
    let slugs;
    try {
      slugs = readdir(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch (e) {
      throw new Error(`cannot read ${projectsDir}: ${e.message}`);
    }
    let transcriptPath = null;
    for (const slug of slugs) {
      const candidate = join(projectsDir, slug.name, `${sessionId}.jsonl`);
      if (exists(candidate)) {
        transcriptPath = candidate;
        break;
      }
    }
    if (!transcriptPath)
      throw new Error(`no transcript found for session ${sessionId} under ${projectsDir}`);
    const text = readFile(transcriptPath, 'utf8');
    let inSum = 0;
    let outSum = 0;
    let cacheReadSum = 0;
    let cacheWriteSum = 0;
    // Most-frequent `message.model` among the summed records — a session can switch models
    // mid-run (a fallback, an explicit /model), and the cumulative sum below does not
    // separate by model, so a single representative label is the honest amount of precision.
    const modelCounts = new Map();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        // A partial/corrupt line — most plausibly the file's own last line, mid-append by the
        // still-live session reading itself — is SKIPPED, not fatal to the whole read.
        continue;
      }
      if (!rec || rec.type !== 'assistant') continue;
      const usage = rec.message && rec.message.usage;
      if (!usage) continue;
      inSum += usage.input_tokens || 0;
      outSum += usage.output_tokens || 0;
      cacheReadSum += usage.cache_read_input_tokens || 0;
      cacheWriteSum += usage.cache_creation_input_tokens || 0;
      const model = rec.message.model;
      if (model) modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    }
    let model = null;
    let best = -1;
    for (const [m, c] of modelCounts) {
      if (c > best) {
        best = c;
        model = m;
      }
    }
    return {
      in: inSum,
      out: outSum,
      cacheRead: cacheReadSum,
      cacheWrite: cacheWriteSum,
      model,
      sessionId,
    };
  } catch (e) {
    warn(
      `stamp-lib: WARN — could not resolve spec-pass cost (${e.message}) — recording specCost: null`,
    );
    return null;
  }
}

// The literal frontmatter VALUE text for a `specCost:` line (E2): a single-quoted JSON string
// (the same quoting `summary:` uses) when `usage` (resolveSpecPassCost()'s return) is known, or
// the bare literal `null` when it is not — never a quoted `"null"`, which would read back as the
// STRING "null" rather than the YAML null every consumer expects. `usd` stays `null` until a
// committed per-model price table exists (out of scope for this plan — see its § Out of scope).
export function specCostFrontmatterValue(usage) {
  if (!usage) return 'null';
  const { in: inTok, out, cacheRead, cacheWrite, model, sessionId } = usage;
  return `'${JSON.stringify({
    in: inTok,
    out,
    cacheRead,
    cacheWrite,
    model,
    sessionId,
    cumulative: true,
    usd: null,
  })}'`;
}

// The `docs(plans): stamp <basename> <axis-specific text>` prefix every axis's own
// `commitSubject(ctx)` produces today. Stripped off when combining >1 axis (or an axis
// plus a move) into one subject, so the combined line names the plan basename once —
// falls back to the WHOLE string when an axis's subject doesn't match the expected
// shape (never silently drops information).
function stripCommitPrefix(subject, basename) {
  const escaped = basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`^docs\\(plans\\): stamp ${escaped} `);
  return rx.test(subject) ? subject.replace(rx, '') : subject;
}

// The combined commit subject for N axes + an optional move. A single axis with no move
// is BYTE-IDENTICAL to that axis's own commitSubject(ctx) — the plan's backward-
// compatibility contract for the pre-3973 single-axis call shape.
function buildCommitSubject(ctx, axes, move) {
  if (axes.length === 1 && !move) return axes[0].commitSubject(ctx);
  const parts = axes.map((axis) => stripCommitPrefix(axis.commitSubject(ctx), ctx.basename));
  if (move) {
    const renamedTo = ctx.newRel.split('/').pop();
    parts.push(
      `move ${ctx.status}/ → ${ctx.move.targetPath}/` +
        (renamedTo === ctx.basename ? '' : ` (renamed to ${renamedTo})`),
    );
  }
  return `docs(plans): stamp+move ${ctx.basename} — ${parts.join('; ')}`;
}

// The move's own body rewrite (T2): a waiting-*/ target gets the Blocked-by header (+
// unblock for waiting-operator/), exactly `rewriteBlockedByHeader`/`setUnblock` — the
// SAME authorities move-plan.mjs's own waiting-*/ branch calls. Any other supported
// target (today only `ready`) is a PROMOTION — `stampPromotedStatus`, the same authority
// move-plan.mjs's own promotion branch calls. Runs AFTER every axis's mutateBody, so it
// reads whatever `stage:`/frontmatter those axes just wrote (mirrors stamp-exec-model's
// own preflight, which projects its OWN stage flip before judging promotability).
//
// plan 4324: the result is then passed through syncBlockedByMirror — the same authority
// move-plan.mjs's own write uses — so a combined stamp+move INTO waiting-blocked/ carries the
// blockedBy/blockedReason frontmatter mirror of the Blocked-by line it just wrote, and a move OUT
// of it strips the mirror. `planRels` (a thunk over the tracked plan list) is read only when a
// mirror is actually written.
function applyLaneMoveBody(body, ctx, move, planRels = []) {
  const targetStatus = ctx.move.targetStatus;
  if (WAITING_RX.test(targetStatus)) {
    body = rewriteBlockedByHeader(body, targetStatus, move.blockedBy, { seedLane: true });
    if (targetStatus === 'waiting-operator' && move.unblock !== undefined)
      body = setUnblock(body, move.unblock);
  } else {
    const date = new Date().toISOString().slice(0, 10);
    body = stampPromotedStatus(body, { target: targetStatus, fromStatus: ctx.status, date });
  }
  const mirrored = syncBlockedByMirror(body, {
    folder: targetStatus,
    basename: ctx.newBasename,
    planRels,
  });
  // gpt-review dce66e: the same warning move-plan.mjs prints — never a silent bare link.
  if (mirrored.mirror?.unresolvedIds.length)
    console.error(
      `stamp-lib: WARNING — blockedBy names plan id(s) no tracked plan file resolves: ` +
        `${mirrored.mirror.unresolvedIds.join(', ')} (unknown ids are left out of blockedBy; plan 4357).`,
    );
  return mirrored.content;
}

// plan 4514: the board projection of this combined move — the SAME pure transform
// move-plan.mjs's boardSyncFor runs (repath, and a waiting lane's 🔄 ACTIVE → ⏸ PAUSED or
// mixed-row refusal), so the two move paths can never project a destination differently.
// null when there is no board file. plan 5400 Phase 2 step B: read from the tip `io` the stamp is
// computed on, with that tip's config (`cfg`).
function boardReconcileFor(io, cfg, ctx) {
  const board = io.read(cfg.paths.boardFile);
  if (board === null) return null;
  const options = {
    oldBasename: ctx.basename,
    newBasename: ctx.newBasename,
    target: ctx.move.targetPath,
    mode: boardModeFor(ctx.move.targetStatus),
    intentClaims: ctx.intentClaims,
  };
  const decision = reconcileBoardForMove(io.boardView?.().content ?? board, options);
  if (decision.refusal) return decision;
  const result = reconcileBoardForMove(board, options);
  return result.refusal && io.boardView ? null : result;
}

// The move-specific `[dry]` lines — the axis-specific lines (including the `git mv`/
// no-rename line, since ctx.oldRel/ctx.newRel already reflect the move's destination
// folder) come from each axis's own `dryPreview(ctx)`. Reads the board file for a true
// preview of the board reconcile (boardReconcileFor, the same transform) rather
// than guessing whether a row would change.
function moveDryPreview(ctx, move, io, cfg) {
  const lines = [];
  const targetStatus = ctx.move.targetStatus;
  if (WAITING_RX.test(targetStatus)) {
    lines.push(`[dry] rewrite body: set Blocked-by: "${move.blockedBy}"`);
    if (targetStatus === 'waiting-operator' && move.unblock !== undefined)
      lines.push(`[dry] rewrite body: set unblock: ${move.unblock}`);
  } else {
    lines.push(
      `[dry] rewrite body: Status → promotion stamp (${targetStatus}/), drop stale Blocked-by`,
    );
  }
  // plan 4324: name the frontmatter mirror applyLaneMoveBody's real write applies.
  if (targetStatus === 'waiting-blocked')
    lines.push('[dry] frontmatter: set blockedBy/blockedReason mirror of the Blocked-by line');
  else lines.push('[dry] frontmatter: strip any blockedBy/blockedReason mirror');
  try {
    const synced = boardReconcileFor(io, cfg, ctx);
    if (synced?.refusal)
      lines.push(`[dry] board reconcile: the real run would REFUSE — ${synced.refusal}`);
    else if (synced?.changed)
      lines.push(
        `[dry] board reconcile: ${describeBoardSync(synced, `${ctx.move.targetPath}/${ctx.newRel.split('/').pop()}`)}`,
      );
  } catch (e) {
    lines.push(`[dry] board reconcile: could not preview (${e.message})`);
  }
  return lines;
}

// plan 5400 Phase 2 step B: the stamp is computed from the origin/master tip (a tree reader, no
// checkout) and published as ONE coordWrite commit. The commit subject names the plan as it
// sits on the tip, and a publish takes its message before `mutate` runs, so — exactly like
// move-plan — the write runs in two passes over one computation: a READ pass (a coordWrite
// whose `mutate` returns `{}`, a fetch and never a push) runs every gate and preflight ONCE and
// builds the change map + subject (`--dry` stops there); the WRITE pass publishes that map under
// that subject, reusing pass 1's result on the same tip and recomputing on a newer one. A
// recompute whose subject differs re-runs the write pass under the new subject.
const SUBJECT_MOVED = 'STAMP_SUBJECT_MOVED';
const SUBJECT_TRIES = 4;

// A tracked path read through an io; absent is an ENOENT-shaped throw like the old checkout read.
function readRequired(io, rel) {
  const content = io.read(rel);
  if (content === null) {
    const e = new Error(`ENOENT: no such file or directory, '${rel}'`);
    e.code = 'ENOENT';
    throw e;
  }
  return content;
}

async function stampImpl({ mainDir, idOrName, dry, axes, move }) {
  // Pinned once before any retry; only a combined move can write PAUSED intent.
  const intentClaims = move ? readIntentClaims(mainDir) : undefined;
  const toolLabel = axes.map((a) => a.tool).join('+');

  // The producer: resolve the plan on the tip `io` (re-derived fresh whenever the tip moves).
  const produce = (io) => {
    const oldRel = resolvePlanRel(lsPlans(io), idOrName);
    const basename = oldRel.split('/').pop();
    const status = statusOf(oldRel);
    // Fail BEFORE anything is built (plan-486 discipline): a disallowed status is refused
    // before any axis runs.
    assertStampableStatus(status, basename, toolLabel);
    const newBasename = basename;
    // plan 3973 (T2): fold a lane move into the SAME rename/commit — the destination
    // folder becomes the move's target instead of the axis's origin status.
    let moveCtx = null;
    if (move) {
      const parsed = parseMoveTarget(move.target);
      if (parsed.category)
        throw Object.assign(
          new Error(
            `${toolLabel}: --move does not support a category suffix ("${move.target}") — ` +
              'pass a bare status.',
          ),
          { fatal: true },
        );
      if (!SUPPORTED_MOVE_TARGETS.has(parsed.status))
        throw Object.assign(
          new Error(
            `${toolLabel}: --move ${move.target} is not supported here — only ` +
              `${[...SUPPORTED_MOVE_TARGETS].join('|')} (archive/parked/in-progress/pending-approval ` +
              'carry terminal-stamp/claim-holder machinery this combined stamp+move does not ' +
              'replicate; use move-plan.mjs directly for those).',
          ),
          { fatal: true },
        );
      moveCtx = { targetStatus: parsed.status, targetPath: parsed.path };
    }
    const destStatus = moveCtx ? moveCtx.targetPath : status;
    const newRel = `${PLANS_PREFIX}${destStatus}/${newBasename}`;
    return {
      oldRel,
      newRel,
      basename,
      newBasename,
      status,
      renamed: newRel !== oldRel,
      move: moveCtx,
      intentClaims,
      // The publishing repository is available to axis callbacks.
      mainDir,
    };
  };

  // The consumer: the --dry preview, or the change map + subject for this stamp on the tip `io`.
  // Never writes anything itself.
  const consume = (io, cfg, ctx) => {
    const { oldRel, newRel, renamed } = ctx;
    const msg = buildCommitSubject(ctx, axes, move);
    const oldBody = readRequired(io, oldRel);

    // Axes with a `preflight` (plan 2151's `.claude/` gate) or a `move` (T2's own lane-entry
    // gates) are judged on the tip's body ahead of the --dry branch, so a dry run is gated
    // identically to a real one.
    const needsPreflight = axes.some((a) => a.preflight) || Boolean(move);
    if (needsPreflight) {
      const body = oldBody;
      for (const axis of axes) if (axis.preflight) axis.preflight(body, ctx);
      if (move) {
        // Judge the body AS IT WILL BE WRITTEN — every axis's own mutateBody projected
        // first (mirrors stamp-exec-model's own --spec-review preflight), so a plan
        // stamped `stage: specced`/`specReview:` in THIS SAME call is judged promotable
        // against the value it is about to carry, not the one it arrived with.
        let projected = body;
        for (const axis of axes) projected = axis.mutateBody(projected, ctx);
        const targetStatus = ctx.move.targetStatus;
        assertTripConditionOk(targetStatus, projected);
        assertUnblockOk(targetStatus, projected, move.unblock);
        assertCostBannerOk(targetStatus, projected, ctx.newBasename);
        assertSpecReviewOk(targetStatus, projected, ctx.newBasename);
        assertEvidenceFloorOk(
          targetStatus,
          projected,
          ctx.newBasename,
          cfg.planCategories.evidenceGated,
          toolLabel,
        );
        assertInheritedPremisesOk(targetStatus, projected, ctx.newBasename);
        assertGrillQuestionsOk(targetStatus, projected);
        assertGrillExitOk(targetStatus, projected);
        // plan 3973 review fix (finding 330895/0b905d): the SAME claim-holder guard
        // move-plan.mjs runs (plan 2082) before ANY move — a plan whose claim ref is
        // held by ANOTHER session must refuse here too, or a combined stamp+move can
        // re-file a plan out from under its holder. Re-read on every computation (a newer
        // tip recomputes), never latched.
        //
        // Round-2 review fix (R1/R2 — findings e5c145/c6fc99/8f28cd): the READ half is
        // the shared readClaimHolderStatus (move-plan.mjs), never a re-rolled copy.
        // Round-3 review fix (finding e91eef): the REFUSAL message is built by that
        // same module's claimHolderError, parameterized for this combined form (never
        // branded "move-plan:", never pointing at a --force flag this tool doesn't have)
        // instead of a second hand-duplicated copy — see combinedMoveGuidance above.
        const {
          claimsId,
          status: claimStatus,
          readFailed,
        } = readClaimHolderStatus(mainDir, ctx.basename, {
          selfId: coordinationSessionId(),
          warn: (e, id) =>
            console.error(
              `${toolLabel}: WARN — claim-holder read failed for ${claimRef(id)} ` +
                `(${(e.message || '').slice(0, 200)}); proceeding unguarded.`,
            ),
        });
        if (claimsId && !readFailed) {
          const err = claimHolderError(claimStatus, {
            tool: toolLabel,
            basename: ctx.basename,
            hasForceOverride: false,
            guidance: combinedMoveGuidance(claimStatus.planId, ctx.move.targetStatus),
            selfIdKnown: Boolean(coordinationSessionId()),
          });
          if (err) throw Object.assign(new Error(err), { fatal: true });
        }
        // plan 4357: a waiting-blocked/ park must name a real blocking plan (same gate as
        // move-plan). After the claim-holder guard so a foreign-claimed plan still reports
        // that refusal first.
        assertBlockedByNamesPlanOk(targetStatus, move.blockedBy, ctx.newBasename, lsPlans(io));
      }
    }

    if (dry) {
      for (const axis of axes) for (const line of axis.dryPreview(ctx)) console.log(line);
      if (move) for (const line of moveDryPreview(ctx, move, io, cfg)) console.log(line);
      console.log(`[dry] commit: ${msg}`);
      console.log(`[dry] git push origin master`);
      return { result: { ...ctx, dry: true } };
    }

    // plan 4514: refuse a waiting move over a mixed-plan 🔄 ACTIVE board row before anything
    // is built (move-plan.mjs's producer runs the same check).
    if (move) {
      const boardCheck = boardReconcileFor(io, cfg, ctx);
      if (boardCheck?.refusal)
        throw Object.assign(new Error(`${toolLabel}: refusing the move — ${boardCheck.refusal}`), {
          fatal: true,
        });
    }

    // The change map: a rename is a delete plus a create; everything rides ONE commit. Nothing
    // touches a working tree, so there is nothing to snapshot or roll back.
    let body = oldBody;
    for (const axis of axes) body = axis.mutateBody(body, ctx);
    const moved = renamed ? { [oldRel]: null, [newRel]: '' } : {};
    if (move) body = applyLaneMoveBody(body, ctx, move, () => lsPlans(overlayIo(io, moved)));
    const changes = renamed ? { [oldRel]: null, [newRel]: body } : { [newRel]: body };
    // Resolved only when a move is in play — a bare axis stamp never touches the board file.
    const boardRel = move ? cfg.paths.boardFile : null;
    if (move && boardRel) {
      // Board-row path sync (plan 2082's invariant, reused here): a moved plan must
      // never strand a board row pointing at its OLD subfolder/basename.
      const synced = boardReconcileFor(io, cfg, ctx);
      if (synced?.refusal)
        throw Object.assign(new Error(`${toolLabel}: refusing the move — ${synced.refusal}`), {
          fatal: true,
        });
      if (synced?.changed) {
        changes[boardRel] = synced.content;
        console.log(
          `${toolLabel}: board reconcile (${boardRel}) — ${describeBoardSync(synced, `${ctx.move.targetPath}/`)}`,
        );
      }
    }
    if (move && boardRel) {
      // Same invariant gate move-plan.mjs runs against its own post-mutation tree
      // (plan 2378) — judged here identically, so a combined stamp+move can never
      // leave a board/plan-state contradiction move-plan alone would have caught.
      assertBoardInvariants(validationPlanIo(io, changes), [newRel], { tool: toolLabel });
    }
    return { result: ctx, changes, subject: msg, body, previousBody: oldBody };
  };

  // Pass 1 (the read pass): compute on the fresh tip; `{}` publishes nothing. `--dry` ends here.
  const computeOn = (reader) => {
    const io = reader.io ?? ioFromReader(reader);
    const cfg = io.config();
    return { tip: reader.sha, ...consume(io, cfg, produce(io)) };
  };
  let computed;
  coordWrite(mainDir, {
    tool: toolLabel,
    message: `docs(plans): ${toolLabel} read pass (publishes nothing)`,
    mutate: (reader) => {
      computed = computeOn(reader);
      return {};
    },
  });
  if (dry) return computed.result;

  // Pass 2: publish pass 1's change map under its subject; a newer tip recomputes.
  let published;
  for (let pass = 1; ; pass++) {
    const subject = computed.subject;
    try {
      published = coordWrite(mainDir, {
        tool: toolLabel,
        message: subject,
        mutate: (reader) => {
          if (reader.sha !== computed.tip) computed = computeOn(reader);
          if (computed.subject !== subject) {
            throw Object.assign(
              new Error(`${toolLabel}: commit subject is now "${computed.subject}"`),
              { code: SUBJECT_MOVED },
            );
          }
          return computed.changes;
        },
      });
      break;
    } catch (e) {
      if (e?.code !== SUBJECT_MOVED || pass >= SUBJECT_TRIES) throw e;
    }
  }
  // plan 4249 (infra-debt stamp-exec-model-reports-pushed-after-lost-nonff-retry): coordWrite
  // proved origin carries the commit; also prove the plan file at that commit IS the body this
  // stamp computed, before reporting "pushed" (a no-op publish lands nothing new: the tip
  // already carries exactly this body, which the same read confirms).
  const ctx = computed.result;
  const stampSha = published.sha;
  const stored =
    published.source === 'plans'
      ? readPlanSnapshot(mainDir, {
          plansSha: stampSha,
          policyRef: published.policySha,
          fetch: false,
        })
      : readPlanSnapshot(mainDir, { historicalRef: stampSha, fetch: false });
  const committedBody = stored.io.read(ctx.newRel);
  if (committedBody === null)
    throw new Error(`${toolLabel}: published plan missing at ${ctx.newRel}`);
  // Mirror the writer using the raw body read before publication.
  const expectedBody =
    published.source === 'plans'
      ? storedRecordText({
          previousText: computed.previousBody,
          content: computed.body,
          path: ctx.newRel,
          phase2Complete: stored.manifest.phase2Complete,
          plansRoot: stored.manifest.plansRoot,
          archiveLane: stored.io.config().lanes.archive,
        })
      : formatContents(mainDir, {
          tree: stampSha,
          contents: { [ctx.newRel]: computed.body },
        })[ctx.newRel];
  if (committedBody.replace(/\r\n/g, '\n') !== expectedBody.replace(/\r\n/g, '\n'))
    throw new Error(
      `${toolLabel}: stamp ${stampSha} at ${ctx.newRel} differs from the written body`,
    );
  // Once master carries the plan-file commit it is the durable truth: a dependent postPush ref
  // mutation (plan 3919) runs after it and its failure surfaces unchanged — nothing is rolled
  // back and nothing is retried.
  const pushedResult = { ...ctx, pushed: true, stampSha };
  for (const axis of axes) if (axis.postPush) axis.postPush(ctx, pushedResult);
  return pushedResult;
}

// The public entrypoint: run the stamp from the resolved main checkout's repo (plan 5400 Phase 2
// step B: no coord-checkout shadow, no coord-write lock — the stamp is a pure-blob publish that
// never touches a working tree). Callers validate their own argv (usage errors exit 2 before any
// git work) and print their own summary from the returned ctx.
//
// plan 3973 (T2): accepts a MULTI-axis form — `opts.axes = [{ tool, preflight,
// postPush, mutateBody, commitSubject, dryPreview, regenIndex, healLabel }, …]` — applied
// to the same plan inside ONE commit, plus an optional `opts.move = { target, blockedBy,
// unblock }` that folds a lane move (ready/waiting-*) into that same commit (see stampImpl's
// `move` handling above). `opts.idOrName`/`opts.dry` stay top-level regardless of shape.
// (`regenIndex` and `healLabel` are accepted for compatibility and unused: plan lists render
// on read, and there is no post-push heal commit.)
//
// BACKWARD COMPATIBLE: the pre-3973 single-axis call shape — `opts` itself carrying `tool`/
// `preflight`/… alongside `idOrName`/`dry` — keeps working UNCHANGED. Internally
// it becomes `axes: [opts]`; with no `move`, stampImpl's combined-subject builder is
// byte-identical to that one axis's own `commitSubject(ctx)` (see buildCommitSubject above),
// so every existing caller (stamp-cloud-exec.mjs, stamp-evidence.mjs, plan-adopt-branch.mjs,
// stamp-exec-model.mjs's own non-`--move` invocations) is unaffected.
export async function stampFrontmatterAxis(opts) {
  const mainDir = resolveMain();
  const axes = opts.axes ?? [opts];
  const { idOrName, dry, move } = opts;
  return await stampImpl({ mainDir, idOrName, dry, axes, move });
}
