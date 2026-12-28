#!/usr/bin/env node
import { isCloudSession } from './session-env.mjs';
import { recordCloudHandback, judgeCloudHandback } from './cloud-land-lib.mjs';
import { stampLocalLeg, localLegRefusal } from './cloud-exec-banner.mjs';
import {
  planStoreWrite as coordWrite,
  readPlanSnapshotForWrite,
  currentPlanIo,
  planIoOf,
  enablePlanStoreTimings,
  timedPhase,
} from './plan-store-ref.mjs';
import { validationPlanIo, forgetBoardSources } from './board-view.mjs';
import { pauseClaimIfActive } from './ref-lease.mjs';
import { planLockView, resolveRunId } from './spec-sweep-lock.mjs';
import { preserveStoredStatus, removeEmptyChoices } from './plan-body-state.mjs';
// scripts/move-plan.mjs  (plan 249, Task 4)
// ONE-GO re-file of a plan between status subfolders. Replaces the multi-step
// ritual (git mv → hand-edit Blocked-by header → hand-edit INDEX → commit →
// push) with a single invocation = a single commit. Per the plan-249 one-go
// rule: known doc/git rituals run as ONE operation, never narrated step-by-step
// across many tool calls.
//
// What it does, atomically, against origin/master (plan 5400 Phase 2 step B: one coordWrite,
// computed from the tip's blobs, never a checkout):
//   1. move docs/superpowers/plans/<from>/<basename>  →  <target>/<basename>
//   2. rewrite the **Blocked-by:** header (required for a waiting-*/ target;
//      left as historical context when promoting to ready/in-progress/archive)
//   3. publish the rename (+ board row) as ONE commit; a sibling landing first is
//      recomputed on its tip
//
// Usage:
//   node scripts/move-plan.mjs <id|basename> <target-status> [--blocked-by "<text>"] [--dry] [--no-push] [--force]
//   node scripts/move-plan.mjs <id|basename> [target-status] --rename <new-basename> [--dry] [--no-push]
//   node scripts/move-plan.mjs <id|basename> archive (--delivered | --not-built | --folded-into <id>)
//                                            --archive-note "<why>" [--dry]
//   e.g.  node scripts/move-plan.mjs 134 ready
//         node scripts/move-plan.mjs 232-DQ-... waiting-blocked --blocked-by "plan 246 landing"
//         node scripts/move-plan.mjs 2713 --rename 2713-UI-se-basta-veterinar-ratings-landing.md
//
// plan 2719 addition: `--rename <new-basename>` is the sanctioned slug-rename path for an
// UNCLAIMED plan (the plan-2329 naming carve-out, previously executable only via a
// BOARD_GUARD_OVERRIDE=1 hand-commit pair). With no positional target it is a PURE rename —
// same lane, body byte-identical; with one it renames and re-files in the SAME commit. See
// the "plan 2719: the sanctioned slug-rename path" block above mainImpl for the gates.
//
// plan 6032 additions: a move into waiting-operator/ or waiting-grill/ (a) is refused when its
// question is a plain wait on another plan (→ waiting-blocked/) or matches the plan's previous
// park in either lane; (b) states its question (--blocked-by is required for waiting-grill/ too);
// (c) asks the lane-door judge (operator-lane-judge.mjs) whether each question is the operator's,
// stamps the verdict in the plan body, and — only in coord config operatorLaneJudge.mode
// `refuse` — refuses a park the judge reads as the session's. `--operator-park "<reason>"` lets a
// park through such a verdict and writes the reason into the stamp.
//
// plan 6244 addition: `node scripts/move-plan.mjs <id> ready --local-leg "<what is left>"` is the
// cloud hand-back door for a plan whose cloud part is done and whose remainder needs only a
// session on the operator's machine. From in-progress/ to ready/ only; in ONE commit it stamps
// `cloudExec: false` (the text as its reason banner), the `cloudExecRestore: true` marker that the
// weekly re-file turns back into `cloudExec: true` (cloud-land-lib.mjs resetCloudLandState), and
// the `## Cloud hand-backs` line. Such a remainder never parks in waiting-operator/.
//
// plan 2082 additions: (a) board-row path sync — a move rewrites any board
// Plan/claim cell still naming the old status subfolder, in the SAME commit, so a
// post-claim move can never strand BOARD_SUBFOLDER_DRIFT (the 2026-07-19 plan-2077
// incident: a fleet-wide push block until hand-healed); (b) claim-holder guard — a
// plan whose refs/claims/<id> is held by ANOTHER session refuses to move (--force
// is the operator-directed override; self-held and unheld proceed).

import { parseFlags } from './parse-flags.mjs';
// plan 5728: the lane-entry gate list and the typed record it judges.
import {
  readPlanRecord,
  admissionBlockers,
  admissionWarnings,
  throwFirstBlocker,
  ADMISSION_GATE_ORDER,
  blockedByNamesPlanBlocker,
  tripConditionBlocker,
  unblockBlocker,
  blockedByAxisTagBlocker,
  spendHoldBlocker,
  costBannerBlocker,
  specReviewBlocker,
  grillQuestionsBlocker,
  grillStructureBlocker,
  grillAxisTagsBlocker,
  grillNotStaleBlocker,
  grillDuplicateBlocker,
  grillExitBlocker,
  GRILL_ANSWERED_MARKERS,
} from './plan-record.mjs';
import {
  makeLaneVerdictMemo,
  judgeRunnerFromEnv,
  stampVerdict,
  laneNote,
} from './operator-lane-judge.mjs';
export { GRILL_ANSWERED_MARKERS };
import { JUDGED_LANES as JUDGED_TARGETS } from './operator-lane-judge.mjs';
import { fileURLToPath } from 'node:url';
import {
  resolveMain,
  git,
  errText,
  assertOneOf,
  commitAvailable,
  // plan 4136 E4: the lock-free preflight's ONE bounded git primitive — never a raw `git()`
  // call against the shared MAIN checkout outside the lock (a wedged fetch/show would hang
  // the preflight forever otherwise). See runLockFreePreflight's header.
  boundedGit,
} from './coord-git.mjs';
// plan 5400 Phase 2 step B: the move reads the origin/master tip through an io (no checkout).
import { isIo, ioFromReader, overlayIo } from './tree-io.mjs';
import {
  withBody,
  cellsOf,
  isSeparator,
  ACTIVE_STATE,
  LANDING_STATE,
  splitBoard,
  dataRowsOf,
} from './board-lib.mjs';
import { extractPlanRefs } from './board-lib.mjs';
// plan 2082 (review r3): the claim-holder guard reads the claim through claim-plan's
// OWN planStatus (ref read + message parse + youAreHolder in one shared place) rather
// than a re-rolled readRemoteRefCommit/parseClaimMessage copy. Cycle-safe: nothing in
// claim-plan's import graph imports move-plan (only batches-view/edit-plan/stamp-lib
// do, none of which claim-plan touches); the pre-existing claim-plan↔release-claim
// cycle is function-level-only and documented at its site.
// planStatus carries `ref` (the namespace a held claim was found under) on the same read
// that decides held/holder/youAreHolder (plan 3973 review rounds 3-4), so the claim-holder
// guard names the ACTUAL ref without a second read or a hand-built refs/claims/<id>.
import { planStatus } from './claim-plan.mjs';
// The ONE authority for a claim ref's name (plan 3973 round-2 review fix, finding
// 438030) — never a hand-built `refs/claims/<id>` string. Used only as the fallback when
// readClaimHolderStatus's `status.ref` is unset (see claimHolderError below); the actual
// namespace shown for a held claim always comes from that field.
import { claimRef } from './coord-refs.mjs';
import {
  STATUS_ORDER,
  idClaimPattern,
  claimedIdOfBasename,
  planNestingViolation,
  classifyPlanRel,
  PLAN_FILENAME_RX,
  SEED_BANNER_ANCHOR_RX,
  assertEvidenceFloorOk,
  // plan 3975 (T2b): the shared write-side frontmatter setter — --respec's stage:
  // specced -> stage: stub withdrawal reuses it rather than a third hand-rolled
  // frontmatter splice.
  upsertFrontmatterKey,
  readFrontmatterScalar,
  IN_PROGRESS_FOLDER,
  READY_FOLDER,
  DRAFTS_FOLDER,
  PENDING_APPROVAL_FOLDER,
  WAITING_BLOCKED_FOLDER,
  WAITING_OPERATOR_FOLDER,
  WAITING_DATE_FOLDER,
  WAITING_GRILL_FOLDER,
  WAITING_TRIP_FOLDER,
  ARCHIVE_FOLDER,
  PARKED_FOLDER,
  // plan 3960 review fix: the shared configured-waiting-lane predicate — see its own comment
  // in build-index-lib.mjs. Replaces this module's own locally-built WAITING_FOLDERS Set below.
  isWaitingFolder,
} from './build-index-lib.mjs';
// Review fix round (2943+2944, R7): assertEvidenceFloorOk now lives in build-index-lib.mjs (this
// module's own readFrontmatterScalar source) — re-exported here so this module's existing export
// name (its own tests, and next-plan-id.mjs's prior direct import of this file) stays unaffected
// by the move. EVIDENCE_GATED_CATEGORIES (the module-level literal this used to also re-export)
// was removed by plan 4071 — the evidence-gated list now comes from coord.config.json's
// planCategories.evidenceGated, resolved by each caller and passed to assertEvidenceFloorOk.
export { assertEvidenceFloorOk };

// plan 2719: the rename gate validates the new slug tail with the SAME charset the
// worktree/queue slugs use (claim-plan-lib's SLUG_CHARSET_RX) rather than a stricter
// lowercase-kebab rule of its own — ~20 live plans legitimately carry camelCase code
// identifiers in the slug (`2234-Infra-centralize-findChrome-into-cdp-client`,
// `081-P12-agitura-serviceTreatments-multi-id`), so a narrower hard rule would refuse
// names the corpus proves are wanted. No cycle: claim-plan-lib imports build-index-lib,
// never move-plan.
import { SLUG_CHARSET_RX, planIdOf } from './claim-plan-lib.mjs';
import { stampArchiveMetadata } from './plan-archive-meta.mjs';
import { assertBoardInvariants } from './board-write-gate.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import {
  stampPromotedStatus,
  statusTokenForStage,
  stampArchivedStatus,
  archivedStatusWords,
  // plan 4069 (task 1/2): the raw `## Grill questions` section text — the axis-tag scan and
  // the duplicate-re-park refusal both need the text itself, not just hasGrillQuestions' bit.
  setUnblock,
  clearUnblock,
  writeWhySection,
  removeWhySection,
  readWhySection,
  missingWhyLines,
  whyFlagsError,
  whyFromFlags,
  WHY_HEADING,
  WHY_LINES,
  // plan 3975 (T2b): --respec rewrites the Status line to the stub form directly — it is
  // neither a promotion (stampPromotedStatus) nor an archive (stampArchivedStatus), so it
  // calls the shared line-setter itself rather than force-fitting one of those two shapes.
  setStatusLine,
} from './plan-body-state.mjs';
import { readOperatorSpendCeilingUsd } from './drain-run.mjs';
// plan 3111: the SHARED adopt-stamp authority — the same leaf next-plan-id --ready and
// done-worktree's promoteWaitingBlocked call, so no writer into ready/ can bypass the rule that a
// plan entering the drain's queue tells the truth about the execution branch it inherits (or does
// not). Same one-leaf-three-writers shape readyCostBannerError above already has. Never throws.
import {
  applyAdoptBranchStamp,
  resolveAdoptBranchNames,
  describeAdoptAction,
  planIdFromBasename,
  syncAdoptBranchStamp,
  // plan 3975 (T2b): the DELETE twin of upsertFrontmatterKey — --respec drops
  // specReview/specReviewBy outright rather than merely blanking them.
  removeFrontmatterKey,
} from './plan-adopt-branch.mjs';
// plan 3111: the --dry preview resolves origin for real rather than guessing — see its call site.
import { originExecutedPlanIds } from './queue-drain.mjs';
// plan 4324: the ONE writer-side authority for the blockedBy/blockedReason frontmatter mirror.
import { syncBlockedByMirror, blockedByNamesPlan, blockerSetNotes } from './blocked-by-lib.mjs';
import {
  ensureExecModelForExemptMechanical,
  EXEMPT_MECHANICAL_DEFAULT_LANE,
} from './exec-model-stamp.mjs';
// plan 3341 delta-review follow-up (keys b72e03/519625): LANE_MARKER_ALTERNATION used to
// be RECOMPUTED locally here (`LANE_SEGMENTS.map((s) => s.marker).join('|')`) instead of
// importing the shared export plan-lane-segments.mjs already builds (escaped, per review
// key caed7c) — a future escaping/normalization change to that shared derivation would
// not reach this file, and this rename grammar could silently disagree with the
// evidence-floor (build-index-lib.mjs) parser, which already imports the shared export
// directly. Imported here instead of recomputed; no cycle (plan-lane-segments.mjs has zero
// imports).
import { LANE_MARKER_ALTERNATION, LANE_MARKER_DISPLAY } from './plan-lane-segments.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';

// Exported (plan 1797) alongside statusOf below: stamp-lib.mjs builds stamp-target
// rels from it — one source of truth for the plans-folder prefix, never a re-rolled
// copy that could silently diverge.
export const PLANS_PREFIX = 'docs/superpowers/plans/';
// plan 1426: `parked` is a recognized-but-EXCLUDED target — a deliberate long-term
// freeze (alive, un-stamped, resurrectable), never a STATUS_ORDER member (it must not
// appear in docs/INDEX.md, the drain, claim, or board-pass). Unlike `archive` it gets NO
// terminal stamp/gitignore/prose treatment below — see the plain-move branches guarded
// by `target === 'parked'`.
export const VALID_TARGETS = [...STATUS_ORDER, ARCHIVE_FOLDER, PARKED_FOLDER];

// plan 2678: a move target may name an optional one-level category folder —
// `move-plan 2677 parked/denmark` files the plan at `parked/denmark/<basename>.md`.
// Bare `parked` keeps the flat default. Returns `{ status, category, path }`, where
// `path` is the status-rooted destination directory the rel is composed from; every
// gate downstream (`--blocked-by` rules, the promotion stamps, isWaitingFolder, the board
// row's own state) keys on `status` ONLY — a category carries no semantics.
//
// Validation is deliberately strict and LOCAL: an unknown status still fails
// assertOneOf with the full valid set, and a bad category fails here with its own
// message rather than being silently created as a folder nobody can lint.
export function parseMoveTarget(raw) {
  const segments = String(raw ?? '')
    .split('/')
    .filter(Boolean);
  const status = segments[0] ?? '';
  const categorySegments = segments.slice(1);
  const violation = planNestingViolation(status, categorySegments, String(raw ?? ''));
  if (violation) throw new Error(`move-plan: invalid target — ${violation}`);
  const category = categorySegments.length ? categorySegments[0] : null;
  return { status, category, path: category ? `${status}/${category}` : status };
}
// plan 3960 cluster-6 review fix: this used to be a literal `/^waiting-/` prefix TEST — a
// coord.config.json that renames a waiting-* lane to a folder not spelled "waiting-something"
// (nothing in coord-config.mjs's lane validation forbids that; a lane name is free-form) would
// silently stop needing --blocked-by / getting the operator-hold rewrite entirely, while the
// renamed folder is still, in every OTHER sense, a waiting lane. Reading the configured lane
// ROLES instead of the string prefix means the detector can never disagree with what
// coord.config.json actually calls a waiting lane, however it is spelled.
// plan 3960 review fix round: WAITING_FOLDERS/isWaitingFolder hoisted to build-index-lib.mjs
// (imported above) so done-worktree.mjs's batch close-out shares the SAME configured predicate
// instead of a second local copy or claim-plan-lib.mjs's hardcoded-prefix version.

// Kept exported (plan 3973, preserved through this plan's rebase) because stamp-lib.mjs's combined
// stamp+move classifies a move target with it in four places; dropping it here would break that
// module, which landed on master while this branch was in review. It agrees with the configured
// `isWaitingFolder` for every lane vetapp spells today (all five waiting lanes are `waiting-*`),
// so this is not a live divergence — but `isWaitingFolder` is the one that stays correct under a
// renamed lane, and stamp-lib.mjs should migrate onto it. Recorded in docs/handoff/infra-debt.md
// with the rest of the coord-core seam residue rather than widened into this plan's diff.
export const WAITING_RX = /^waiting-/;
// (The SEED-WRITE anchor banner regex moved to build-index-lib.mjs as
// SEED_BANNER_ANCHOR_RX — plan 2892 — so the pre-stamp promotability check can require
// the SAME shape this move demands. Used directly at its one call site below.)
const BLOCKED_RX = /^\*\*Blocked-by:\*\*.*$/m;
// plan 2818: the "terminal park" lanes for the self-held-claim warn below — a plan
// landing here is being handed off, not paused for a resume in the next few minutes.
const TERMINAL_PARK_TARGETS = new Set([
  WAITING_GRILL_FOLDER,
  WAITING_OPERATOR_FOLDER,
  WAITING_BLOCKED_FOLDER,
]);

// Insert/replace the Blocked-by header for a waiting-*/ target; leave the body
// unchanged for non-waiting targets (the existing line becomes historical).
//
// `seedLane` (default true): when false (config-less / non-vetapp repo), an absent
// SEED-WRITE banner is expected — anchor the Blocked-by line after the H1 instead
// of throwing. The seedLane=true throw path is byte-identical to the original
// behaviour (vetapp).
// The two arg-guards for a waiting-*/ move, in ONE place (plan 486) so main() can
// validate BEFORE the irreversible `git mv`, and rewriteBlockedByHeader reuses the
// exact same checks. No-op for a non-waiting (promotion) target. Throws on a missing
// reason, or a flag-shaped one — the parseArgs footgun where `--blocked-by --dry`
// swallows the next flag as the reason.
export function assertBlockedByOk(targetStatus, blockedBy) {
  if (!isWaitingFolder(targetStatus)) return; // promote → no --blocked-by needed
  if (!blockedBy)
    throw new Error(`move-plan: target ${targetStatus}/ requires --blocked-by "<reason>"`);
  try {
    parseFlags(['--blocked-by', blockedBy], MOVE_SPEC);
  } catch (error) {
    throw new Error(`move-plan: --blocked-by looks like a flag, not a reason. ${error.message}`);
  }
}

// Mark a validation error fatal so the top-level handler exits 2 (usage error), not 1.
const fatal = (msg) => Object.assign(new Error(msg), { fatal: true });

// plan 4069 (task 1); review round 2 (R2-9, key 79 efficiency): the axis vocabulary — AXIS_TAGS,
// AXIS_TAGS_BY_UNBLOCK, GRILL_AXIS_TAGS, and the `[axis: …]` marker regex — now lives in the
// zero-import leaf module scripts/coord/axis-tags.mjs, so a consumer that needs only this DATA
// (drain-run.mjs's park writers) never has to import this whole CLI module (node:fs,
// child_process, ~15 coordination modules) for three constants + one regex. Imported here and
// RE-EXPORTED under their existing names so every pre-existing consumer/test keeps working
// unchanged.
import { readParkedSpendFigures, withSpendYes, promotionSpendHold } from './plan-cost-banner.mjs';
import { readCloudExecStamp } from './build-index-lib.mjs';
import { computeWaitingBlockedPromotions, planIndex } from './waiting-blocked-promotion.mjs';
import { heartbeatReleaseFor } from './heartbeat-release.mjs';
import { AXIS_TAG_RX, AXIS_TAGS, AXIS_TAGS_BY_UNBLOCK, GRILL_AXIS_TAGS } from './axis-tags.mjs';
export { AXIS_TAGS, AXIS_TAGS_BY_UNBLOCK, GRILL_AXIS_TAGS };

// plan 4534: spent prerequisite go clauses advise, never refuse the park.
export function spentGoClauseNote(targetStatus, blockedBy) {
  if (targetStatus !== 'waiting-blocked' || typeof blockedBy !== 'string') return null;
  // Reuse the waiting-blocked validator's extractor (including its date exclusions).
  // Dollar amounts are spend prose, never prerequisite ids for this advisory.
  const plan = blockedByNamesPlan(blockedBy.replace(/\$\s*\d[\d,.]*/g, ' '), () => true);
  if (
    !plan ||
    !/\b(?:separate (?:execution |operator )?go|execution go|operator (?:approval|go)|never auto-promote)\b/i.test(
      blockedBy,
    )
  )
    return null;
  return 'move-plan: NOTE — under the 2026-10-05 ruling a separate-go clause does not hold a waiting-blocked plan once the prerequisite plans it waits on have landed; the land promotes it (only a cloud plan over the spend ceiling is held). If the operator wants to decide again after the land, park it in waiting-operator/ instead.';
}

// ── The lane-entry gates (plan 5728) ────────────────────────────────────────────────────
// Each gate's rule, its refusal text and the ORDER they run in now live in plan-record.mjs
// (admissionBlockers), the one place the lane-entry list is written down; every writer that
// moves a plan (this CLI, stamp-lib's combined stamp+move, next-plan-id --ready, the land's
// close-out promoter) asks that predicate. The single-gate throwers below are kept under their
// old names for the callers and tests that judge one gate on its own; each raises exactly the
// fatal Error the gate always raised, and is a no-op for a target the gate does not cover.
const one = (b) => throwFirstBlocker(b ? [b] : []);

export function assertBlockedByNamesPlanOk(targetStatus, blockedBy, basename, planRels) {
  one(
    blockedByNamesPlanBlocker(readPlanRecord('', { basename }), {
      to: targetStatus,
      blockedBy,
      planRels,
    }),
  );
}

export function assertTripConditionOk(targetStatus, content) {
  one(tripConditionBlocker(readPlanRecord(content), { to: targetStatus }));
}

export function assertUnblockOk(targetStatus, content, unblockFlag) {
  one(unblockBlocker(readPlanRecord(content), { to: targetStatus, unblock: unblockFlag }));
}

export function assertBlockedByAxisTagOk(targetStatus, blockedBy, unblockValue) {
  one(
    blockedByAxisTagBlocker(readPlanRecord(''), {
      to: targetStatus,
      blockedBy,
      unblock: unblockValue,
    }),
  );
}

export function assertPromotionSpendOk(fromStatus, targetStatus, content, basename, ceilingUsd) {
  one(
    spendHoldBlocker(readPlanRecord(content, { basename }), {
      from: fromStatus,
      to: targetStatus,
      spendCeilingUsd: ceilingUsd,
    }),
  );
}

export function assertCostBannerOk(targetStatus, content, basename) {
  one(costBannerBlocker(readPlanRecord(content, { basename }), { to: targetStatus }));
}

export function assertSpecReviewOk(targetStatus, content, basename) {
  one(specReviewBlocker(readPlanRecord(content, { basename }), { to: targetStatus }));
}

export function assertGrillQuestionsOk(targetStatus, content) {
  one(grillQuestionsBlocker(readPlanRecord(content), { to: targetStatus }));
}

export function assertGrillQuestionsStructureOk(targetStatus, content) {
  one(grillStructureBlocker(readPlanRecord(content), { to: targetStatus }));
}

export function assertGrillQuestionAxisTagsOk(targetStatus, content) {
  one(grillAxisTagsBlocker(readPlanRecord(content), { to: targetStatus }));
}

export function assertGrillQuestionsNotStaleOk(targetStatus, content) {
  one(grillNotStaleBlocker(readPlanRecord(content), { to: targetStatus }));
}

export function assertGrillExitOk(targetStatus, content) {
  one(grillExitBlocker(readPlanRecord(content), { to: targetStatus }));
}

// plan 4069 (task 2): the most recent commit this plan's file passed through waiting-grill/ —
// walked via `git log --follow` on its CURRENT path (git mv renames are exactly what --follow is
// for), reading the first post-image path that landed under waiting-grill/. Returns
// `{ sha, content }`, or null when the plan has never parked there before (nothing to compare a
// fresh park against). A `git`/`show` failure on any one candidate is treated as unreadable and
// the walk continues further back rather than refusing the move outright — this check is a
// courtesy against an exact duplicate, not a hard dependency of the move succeeding.
// plan 5400 Phase 2 step B: `rev` (optional) is the commit whose history is walked — move-plan
// passes the origin/master tip it computes the move on; without it, `mainDir`'s HEAD, as before.
export function previousGrillPark(mainDir, currentRel, { rev } = {}) {
  return previousLanePark(mainDir, currentRel, WAITING_GRILL_FOLDER, { rev });
}

// plan 6032 D2: the plan's most recent park in EACH operator lane, `[{ lane, sha, content }]`,
// for the widened re-park refusal (plan-record grillDuplicateBlocker's `previousParks`).
export function previousOperatorLaneParks(mainDir, currentRel, { rev } = {}) {
  const parks = [];
  for (const lane of JUDGED_TARGETS) {
    const p = previousLanePark(mainDir, currentRel, lane, { rev });
    if (p) parks.push({ lane, ...p });
  }
  return parks;
}

function previousLanePark(mainDir, currentRel, lane, { rev } = {}) {
  let log;
  try {
    log = git(mainDir, [
      'log',
      '--follow',
      '--name-status',
      '--format=commit %H',
      ...(rev ? [rev] : []),
      '--',
      currentRel,
    ]);
  } catch {
    return null;
  }
  let sha = null;
  for (const raw of log.split('\n')) {
    const commitMatch = raw.match(/^commit ([0-9a-f]{7,40})$/);
    if (commitMatch) {
      sha = commitMatch[1];
      continue;
    }
    if (!sha || !raw.trim()) continue;
    const parts = raw.split('\t').filter(Boolean);
    const newPath = parts[parts.length - 1];
    if (!newPath || !newPath.startsWith(`${PLANS_PREFIX}${lane}/`)) continue;
    try {
      return { sha, content: git(mainDir, ['show', `${sha}:${newPath}`]) };
    } catch {
      continue; // unreadable at that sha — keep walking further back in the log
    }
  }
  return previousLaneParkInRecords(mainDir, currentRel, lane, { rev });
}

// plan 5728 (review finding ebb0e9): on the plans store (plan 5448) a plan's history is its
// `records/<key>.json` on the plans ref, never a lane path, so the path walk above finds nothing
// there and the duplicate-park gate went silently dark. `rev` is the plans-ref tip the move is
// computed on; each historical record names its own `statusFolder`, and the newest one that sat
// in waiting-grill/ is the previous park. Same courtesy posture as the walk above: any read
// failure answers null, never a refusal.
//
// The key is found by the record's own PATH, which is unique per record (review findings
// ec07df/aaff05/b717da, 6adc51, 1b7050): the store keys a record by its bare id only when that
// id is unique, otherwise (and for an id-less legacy basename) `legacy-<hash>`, and a key sticks
// across later moves; a basename can recur across folders. The bare-id file is tried first; else
// every record whose text names the path (whitespace-tolerant, review ad78ad) is parsed, and the
// one whose `path` equals `currentRel` wins.
const ERE_SPECIAL_RX = /[.^$*+?()[\]{}|\\]/g;
function storeRecordKey(mainDir, currentRel, rev) {
  const owns = (key) => {
    try {
      return JSON.parse(git(mainDir, ['show', `${rev}:records/${key}.json`]))?.path === currentRel;
    } catch {
      return false;
    }
  };
  const id = claimedIdOfBasename(String(currentRel).split('/').pop());
  if (id && owns(id)) return id;
  let hits;
  try {
    const pathRx = JSON.stringify(currentRel).replace(ERE_SPECIAL_RX, '\\$&');
    hits = git(mainDir, [
      'grep',
      '-l',
      '-E',
      `"path"[[:space:]]*:[[:space:]]*${pathRx}`,
      rev,
      '--',
      'records/',
    ]);
  } catch {
    return null; // git grep exits 1 on no match
  }
  for (const line of hits.split('\n')) {
    const key = line.match(/records\/([A-Za-z0-9_-]+)\.json$/)?.[1];
    if (key && owns(key)) return key;
  }
  return null;
}

function previousLaneParkInRecords(mainDir, currentRel, lane, { rev } = {}) {
  if (!rev) return null;
  const key = storeRecordKey(mainDir, String(currentRel), rev);
  if (!key) return null;
  let shas;
  try {
    shas = git(mainDir, ['log', '--format=%H', rev, '--', `records/${key}.json`])
      .split('\n')
      .filter(Boolean);
  } catch {
    return null;
  }
  for (const sha of shas) {
    try {
      const rec = JSON.parse(git(mainDir, ['show', `${sha}:records/${key}.json`]));
      if (rec?.statusFolder === lane && typeof rec.text === 'string')
        return { sha, content: rec.text };
    } catch {
      continue;
    }
  }
  return null;
}

export function assertGrillQuestionsNotDuplicateOk(
  mainDir,
  currentRel,
  content,
  targetStatus,
  { rev } = {},
) {
  one(
    grillDuplicateBlocker(readPlanRecord(content), {
      to: targetStatus,
      duplicatePark: () => previousGrillPark(mainDir, currentRel, { rev }),
    }),
  );
}

// plan 3975 (T2b): --respec "<reason>" is the sanctioned way to send a SPECCED plan back
// to pending-approval/ for a fresh spec-pass — content-independent (target + flag only),
// so it validates in the same early, before-any-mutation block as assertBlockedByOk
// rather than deep in the producer. Two refusals: the flag only means anything against a
// pending-approval/ target (every other target ignores spec-review state entirely, so a
// --respec elsewhere is very likely a typo'd target, not a real request), and the reason
// is required and must not itself look like a swallowed flag (the same parseArgs footgun
// --blocked-by and --rename already guard). WITHOUT this flag, sending a specced plan to
// pending-approval/ still hits the existing plan-1371 D7 refusal (assertBoardInvariants,
// in the producer below) — --respec is the escape hatch that pairs a body rewrite with
// the move, not a bypass of the invariant it lives beside.
export function assertRespecOk(targetStatus, respecFlag) {
  if (respecFlag === undefined) return;
  if (targetStatus !== PENDING_APPROVAL_FOLDER)
    throw fatal(
      `move-plan: --respec only applies to a pending-approval/ target (got "${targetStatus}").`,
    );
  try {
    parseFlags(['--respec', respecFlag], MOVE_SPEC);
  } catch (error) {
    throw fatal(`move-plan: --respec looks like a flag, not a reason. ${error.message}`);
  }
}

// plan 3975 (T2b): the body-rewrite half of --respec — withdraws a specced plan's
// spec-pass stamps and resets it to the fresh-mint shape a spec-pass expects, in ONE
// write alongside the `git mv` (never a separate edit-plan follow-up, which would split
// an atomic re-spec into two commits and two chances for a partial state to reach
// origin). `stage: specced` -> `stage: stub` via the shared upsertFrontmatterKey (the
// same D7 predicate specReviewGateError reads, so the post-state this produces is
// EXACTLY what pending-approval/'s stage/folder invariant admits); `specReview` and
// `specReviewBy` are dropped outright via the shared removeFrontmatterKey — a stale sha
// or model pin describing a review this plan no longer carries is worse than none, not
// a harmless leftover. The Status line is rewritten to name the respec (mirrors
// stampPromotedStatus/stampArchivedStatus's own "one line names what just happened"
// shape) rather than reusing next-plan-id's bare fresh-mint line, so the audit trail
// says WHY this specced plan is back in the stub pen. Blocked-by (if any) is left
// untouched — a respec changes review state, not blocking relationships, and dropping it
// here would silently discard a genuine open dependency.
function respecToPendingApproval(content, { fromStatus, date, reason }) {
  // plan 8627: the three lines belong to the two operator lanes only.
  let body = upsertFrontmatterKey(removeWhySection(content), 'stage', 'stub');
  body = removeFrontmatterKey(body, 'specReview');
  body = removeFrontmatterKey(body, 'specReviewBy');
  const line =
    `**Status:** 📋 STUB — re-filed ${fromStatus}→pending-approval ${date} ` +
    `(--respec: ${reason}).`;
  return setStatusLine(body, line);
}

// Splice `line` in after the anchor line starting at `anchorIndex`.
//
// The `indexOf('\n', …) === -1` branch is the fix for a real bug (plan 2892 review round
// 2, CONFIRMED): when the anchor is the LAST line of an unterminated body, indexOf returns
// -1, `slice(0, -1 + 1)` is the EMPTY string, and the whole body is discarded down to a
// bare Blocked-by line prepended to the remainder — i.e. the header lands at offset zero
// and the plan body is mangled. Both anchor branches (SEED-WRITE banner and the seedLane-off
// H1 fallback) went through that arithmetic.
function insertAfterAnchorLine(content, anchorIndex, line) {
  const end = content.indexOf('\n', anchorIndex);
  if (end === -1) return `${content}\n\n${line}\n`; // anchor is the final, unterminated line
  return content.slice(0, end + 1) + `\n${line}\n` + content.slice(end + 1);
}

export function rewriteBlockedByHeader(content, targetStatus, blockedBy, { seedLane = true } = {}) {
  if (!isWaitingFolder(targetStatus)) return content; // promote → keep as-is
  assertBlockedByOk(targetStatus, blockedBy);
  const line = `**Blocked-by:** ${blockedBy}`;
  if (BLOCKED_RX.test(content)) return content.replace(BLOCKED_RX, line);
  const m = SEED_BANNER_ANCHOR_RX.exec(content);
  if (m) return insertAfterAnchorLine(content, m.index, line);
  // No SEED-WRITE banner present:
  if (seedLane)
    throw new Error('move-plan: no SEED-WRITE banner found to anchor the Blocked-by header');
  // seedLane off ⇒ no banner is expected; anchor the Blocked-by line right after
  // the H1 (or at top if none).
  const h1 = content.match(/^#\s+.+$/m);
  if (h1) return insertAfterAnchorLine(content, h1.index, line);
  return `${line}\n\n${content}`;
}

// plan 5730 Task 2: the ONE status transition's body rewrite. The two lane branches both move
// paths share — a waiting-* target (Blocked-by header, unblock marker) and a promotion
// (stampPromotedStatus) — followed by the blockedBy/blockedReason frontmatter mirror for the
// destination folder. Pure: returns `{ content, unresolvedIds }`; callers print their own
// "WARNING — blockedBy names plan id(s) …" line (each is branded with its own tool name).
//
// `combined: true` is the stamp+move caller (stamp-lib's `opts.move`): it REFUSES the targets that
// form never replicates (archive/parked/in-progress/pending-approval) with the exact text stamp-lib
// always printed, through the same `assertCombinedMoveTarget` the caller runs earlier (at produce
// time, before anything is built). move-plan's own CLI passes no `combined`, so every target it
// reaches its waiting/promotion branches with behaves exactly as before.
export const COMBINED_MOVE_TARGETS = new Set(
  STATUS_ORDER.filter((s) => s === READY_FOLDER || isWaitingFolder(s)),
);

export function assertCombinedMoveTarget(tool, rawTarget, status) {
  if (COMBINED_MOVE_TARGETS.has(status)) return;
  throw Object.assign(
    new Error(
      `${tool}: --move ${rawTarget} is not supported here — only ` +
        `${[...COMBINED_MOVE_TARGETS].join('|')} (archive/parked/in-progress/pending-approval ` +
        'carry terminal-stamp/claim-holder machinery this combined stamp+move does not ' +
        'replicate; use move-plan.mjs directly for those).',
    ),
    { fatal: true },
  );
}

export function stampOperatorExitSpendYes(content, { from, to, date, spendCeilingUsd }) {
  const unchanged = { content, stamped: [], skipped: [] };
  if (
    from !== WAITING_OPERATOR_FOLDER ||
    ![READY_FOLDER, WAITING_BLOCKED_FOLDER, WAITING_DATE_FOLDER].includes(to)
  )
    return unchanged;

  const blockedBy = readPlanRecord(content).blockedBy.text ?? '';
  const tags = blockedBy.matchAll(new RegExp(AXIS_TAG_RX.source, 'gi'));
  if (![...tags].some((tag) => tag[1].toLowerCase() === 'money')) return unchanged;

  let ceilingUsd;
  try {
    ceilingUsd = typeof spendCeilingUsd === 'function' ? spendCeilingUsd() : spendCeilingUsd;
    if (!Number.isFinite(ceilingUsd)) throw new Error('spend ceiling unavailable');
  } catch (e) {
    return { ...unchanged, spendWarning: e.message };
  }
  return withSpendYes(content, {
    ceilingUsd,
    on: date,
    approved: readParkedSpendFigures(blockedBy),
  });
}

export function printOperatorExitSpendYes(
  { stamped, skipped, spendWarning },
  { tool, dry = false },
) {
  const prefix = dry ? '[dry] ' : '';
  if (spendWarning)
    console.error(`${prefix}${tool}: WARNING — spend yes was not recorded: ${spendWarning}`);
  if (skipped.length)
    console.error(
      `${prefix}${tool}: spend yes NOT recorded for ${skipped.join(', ')} — ` +
        'the money park line names no figure for it; record it with node scripts/stamp-spend-yes.mjs if the operator said yes',
    );
  if (stamped.length)
    console.log(
      `${prefix}${tool}: ${dry ? 'would record' : 'recorded'} spend yes for ${stamped.join(', ')}`,
    );
}

export function setStatus(
  content,
  {
    from,
    to,
    blockedBy,
    unblock,
    seedLane = true,
    date,
    basename,
    planRels,
    combined,
    tool,
    rawTarget,
    spendCeilingUsd,
  },
) {
  if (combined) assertCombinedMoveTarget(tool, rawTarget ?? to, to);
  const spend = stampOperatorExitSpendYes(content, { from, to, date, spendCeilingUsd });
  // plan 8627: the three lines belong to the two operator lanes; any other target drops them.
  let body = JUDGED_TARGETS.includes(to) ? spend.content : removeWhySection(spend.content);
  if (isWaitingFolder(to)) {
    body = rewriteBlockedByHeader(body, to, blockedBy, { seedLane });
    // Plan 6923: `unblock:` belongs to waiting-operator only; any other target clears it.
    if (to === WAITING_OPERATOR_FOLDER) {
      if (unblock !== undefined) body = setUnblock(body, unblock);
    } else {
      body = clearUnblock(body);
    }
  } else {
    body = clearUnblock(stampPromotedStatus(body, { target: to, fromStatus: from, date }));
  }
  // plan 8627: a Blocked-by header written above can land between the title and the three lines;
  // put the section back right under the title.
  if (JUDGED_TARGETS.includes(to) && !missingWhyLines(body).length)
    body = writeWhySection(body, readWhySection(body));
  const mirrored = syncBlockedByMirror(body, { folder: to, basename, planRels });
  return {
    ...spend,
    content: mirrored.content,
    unresolvedIds: mirrored.mirror?.unresolvedIds ?? [],
  };
}

// Exported so edit-plan.mjs (plan 533) shares the exact same plan-listing as the
// resolvePlanRel matcher it already imports — one source of truth for PLANS_PREFIX.
// plan 5400 Phase 2 step B: `dirOrIo` is a checkout directory (its `git ls-files`, unchanged —
// legacy callers may still pass a dir) or an io (tree-io.mjs: the
// tracked `.md` blobs under the plans prefix, which is what the `*.md` pathspec matched — a
// pathspec `*` crosses `/`).
export function lsPlans(dirOrIo) {
  if (isIo(dirOrIo))
    return dirOrIo
      .list(PLANS_PREFIX.replace(/\/$/, ''), { recursive: true })
      .filter((rel) => rel.endsWith('.md'));
  return git(dirOrIo, ['ls-files', `${PLANS_PREFIX}*.md`])
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

// Resolve a plan by exact basename or by NNN id, to its current rel path.
export function resolvePlanRel(plans, idOrName) {
  const byExact = plans.find(
    (p) => p.split('/').pop() === idOrName || p.split('/').pop() === `${idOrName}.md`,
  );
  if (byExact) return byExact;
  // `\d{3,}` (not `\d{3}`) so a 4-digit id (plan 1000+) captures its full id, not a
  // truncated 3-digit prefix that collides with an unrelated 100-* plan (plan 1002).
  const idMatch = String(idOrName).match(/^(\d{3,})/);
  if (idMatch) {
    // idClaimPattern (build-index-lib.mjs) is the ONE shared "does this basename
    // genuinely claim this id" assertion, also used by next-plan-id.mjs's
    // idTakenByOther and (via claimedIdOfBasename, the derive-direction twin) the
    // claim-holder guard below — plan 2039/2082. Compiled ONCE here and reused
    // across the whole filter (review r13 — a per-basename claimedIdOfBasename call
    // recompiled ~2000 throwaway RegExps per lookup). Excludes only a dateless
    // legacy archive basename (`archive/2026-05-17-x.md`) whose leading digits
    // merely READ as a plausible id; a malformed/unrecognized basename otherwise
    // still counts as a candidate. claim-plan.mjs:708 is a separate, inverted
    // given-slug-vs-given-id check — no change needed there, but worth re-checking
    // whenever idClaimPattern changes.
    const idRx = new RegExp(`^${idClaimPattern(idMatch[1])}`, 'u');
    const hits = plans.filter((p) => idRx.test(p.split('/').pop()));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1)
      throw new Error(`move-plan: id ${idMatch[1]} is ambiguous: ${hits.join(', ')}`);
  }
  throw new Error(`move-plan: no plan matches "${idOrName}"`);
}

// Exported (plan 1362) so edit-plan.mjs shares the exact same status-folder read
// as move-plan's own gates — one source of truth for "which folder is this path in".
export function statusOf(rel) {
  return classifyPlanRel(rel.slice(PLANS_PREFIX.length)).statusFolder;
}

// plan 2678: the status-rooted directory a plan currently sits in — `ready` when flat,
// `parked/denmark` when categorised. This, not `statusOf`, is what a move compares
// against its TARGET path: re-clumping a plan inside the SAME status (`ready` →
// `ready/infra`) is a legitimate move, so the already-in-that-folder refusal has to key
// on the full location, not the status alone.
export function statusPathOf(rel) {
  const { statusFolder, category } = classifyPlanRel(rel.slice(PLANS_PREFIX.length));
  return category ? `${statusFolder}/${category}` : statusFolder;
}

// plan 2082: rewrite the subfolder segment (and, on a same-move FABLE-stamp rename,
// the basename) of every board-row Plan/claim ref pointing at the moved plan, so a
// move can never strand a stale `<old-folder>/<basename>` path in the board — the
// BOARD_SUBFOLDER_DRIFT class that lint-board raises from `.husky/pre-push` on EVERY
// master push, fleet-wide, until healed (the plan-2077 incident, commit 61c08cf29:
// a claimed plan moved in-progress/ → ready/ while its 🔄 ACTIVE row kept the
// in-progress/ path).
//
// Kept as the repath-only view of reconcileBoardForMove (mode 'active') below, so its
// pre-4514 callers and tests keep their exact { content, changed, rows } contract.
export function syncBoardPlanRefs(content, { oldBasename, newBasename, target }) {
  const r = reconcileBoardForMove(content, { oldBasename, newBasename, target, mode: 'active' });
  return { content: r.content, changed: r.changed, rows: r.repathed };
}

// The board-row projection of one move's DESTINATION (plan 4514). Before this, archive and
// parked moves skipped the board entirely and waiting moves only repathed, so a frozen plan
// kept its row (ARCHIVED_PLAN_ACTIVE_ROW / PARKED_PLAN_ACTIVE_ROW) and a parked-to-waiting
// plan kept 🔄 ACTIVE (WAITING_PLAN_ACTIVE_ROW) until somebody hand-healed the board — and
// every one of those lint errors blocks EVERY session's master push meanwhile (the
// 2026-09-28/29 drain reports: ~10 such rows across 9+ reports). `mode`:
//   - 'frozen'  (archive/, parked/): a row whose Plan/claim cell names ONLY this plan is
//     REMOVED; a row that also names another plan keeps that plan — only this plan's ref
//     text is stripped out of the cell (`stripped`). Unrelated work is never erased, and a
//     🟢 LANDING row (a live land's mutex) is never touched: it yields `refusal` instead.
//   - 'waiting' (any waiting lane): refs are repathed as for 'active', and a 🔄 ACTIVE
//     single-plan row becomes ⏸ PAUSED, keeping slug/tip/owner/resume (a resumable tree is
//     worth showing — lint-board's own WAITING_PLAN_ACTIVE_ROW hint). Other states are kept.
//     The state is ROW-wide, so an ACTIVE row that also names ANOTHER plan cannot be paused
//     without falsely pausing that plan: the result then carries `refusal` (a message naming
//     the row) and the input content unchanged — the caller refuses the move before mutation.
//   - 'active'  (everything else): repath only, the plan-2082 behaviour.
// Matching is by ref FILENAME via the same extractPlanRefs the lint uses, bare and
// subfoldered alike; a ref to `newBasename` (a same-move rename's new name) counts as the
// same plan, so repeated refs to the one plan are never a "mixed" row.
//
// Pure + git-free (the board-lib discipline). Rows are removed by INDEX inside the one
// withBody walk rather than via board-lib's removeRows, which is slug-keyed and would take
// the FIRST row with that slug — not necessarily the row whose cell matched. A repath
// applies replacements longest-ref-first so a bare-ref rename can never corrupt an
// already-rewritten subfoldered occurrence of the same file in one cell. The catch is
// NARROW (review r8/r12 of plan 2082): only splitBoard's typed sentinel-miss is the benign
// "nothing to sync" no-op; any other throw rethrows LOUDLY. No matching row → changed:false
// with the input content returned byte-identical.
// plan 5741 task 4: a row's session state is its plan CLAIM's, which the board projection
// (board-view) renders; the raw row's State cell is only a placeholder. `projectedStates`
// (slug → rendered state, from the projected board) is what every state judgement below reads,
// so the decision and the raw write agree. `paused` now counts rows whose plan the move pauses
// ON ITS CLAIM (mainImpl does that after the publish); the row itself is not written for it.
export function reconcileBoardForMove(
  content,
  { oldBasename, newBasename, target, mode, projectedStates = null },
) {
  const stateOf = (cells) => projectedStates?.get(cells[0]) ?? cells[2];
  const counts = { repathed: 0, removed: 0, stripped: 0, paused: 0 };
  const unchanged = (extra = {}) => ({
    content,
    changed: false,
    ...counts,
    refusal: null,
    ...extra,
  });
  const samePlan = (filename) => filename === oldBasename || filename === newBasename;
  const refusals = [];
  const landing = [];
  let next;
  try {
    next = withBody(content, (lines) => {
      const drop = [];
      for (let i = 0; i < lines.length; i++) {
        const cells = cellsOf(lines[i]);
        if (!cells || cells.length < 4 || isSeparator(lines[i])) continue;
        const cell = cells[3];
        const refs = extractPlanRefs(cell);
        const mine = refs.filter((r) => r.filename === oldBasename);
        if (mine.length === 0) continue;
        const mixed = refs.some((r) => !samePlan(r.filename));
        if (mode === 'frozen' && stateOf(cells) === LANDING_STATE) {
          landing.push(cells[0]);
          continue;
        }
        if (mode === 'frozen') {
          if (!mixed) {
            drop.push(i);
            counts.removed++;
            continue;
          }
          cells[3] = stripPlanRefs(cell, mine);
          lines[i] = `| ${cells.join(' | ')} |`;
          counts.stripped++;
          continue;
        }
        if (mode === 'waiting' && stateOf(cells) === ACTIVE_STATE && mixed) {
          refusals.push(cells[0]);
          continue;
        }
        let rowChanged = false;
        const repl = new Map();
        for (const ref of mine) {
          const to = ref.subfolder ? `${target}/${newBasename}` : newBasename;
          if (ref.full !== to) repl.set(ref.full, to);
        }
        let cellNext = cell;
        for (const [from, to] of [...repl.entries()].sort((a, b) => b[0].length - a[0].length))
          cellNext = cellNext.split(from).join(to);
        if (cellNext !== cell) {
          cells[3] = cellNext;
          counts.repathed++;
          rowChanged = true;
        }
        if (mode === 'waiting' && stateOf(cells) === ACTIVE_STATE) counts.paused++;
        if (rowChanged) lines[i] = `| ${cells.join(' | ')} |`;
      }
      for (const i of drop.reverse()) lines.splice(i, 1);
    });
  } catch (e) {
    if (e?.code !== 'NO_BOARD_SENTINELS') throw e;
    return unchanged(); // sentinel-less board — nothing to sync
  }
  const quote = (slugs) => slugs.map((s) => `"${s}"`).join(', ');
  const why = [];
  if (landing.length > 0)
    why.push(
      `board row(s) ${quote(landing)} for ${oldBasename} are ${LANDING_STATE} — a live land holds ` +
        'that plan claim as the landing mutex, and a frozen move must never remove it. Let the land ' +
        'finish (or release it through the landing tooling), then re-run the move.',
    );
  if (refusals.length > 0)
    why.push(
      `board row(s) ${quote(refusals)} are ${ACTIVE_STATE} and name ` +
        `${oldBasename} TOGETHER WITH another plan. Split or hand-settle the row first ` +
        `(node scripts/board.mjs update <slug> --plan-claim '…'), then re-run the move.`,
    );
  if (why.length > 0) {
    // Nothing is applied when any row refuses: a half-reconciled board is not an option.
    for (const k of Object.keys(counts)) counts[k] = 0;
    return unchanged({ refusal: why.join(' ') });
  }
  const changed = counts.repathed + counts.removed + counts.stripped > 0;
  return changed ? { content: next, changed, ...counts, refusal: null } : unchanged();
}

// Strip one plan's refs (the extractPlanRefs objects in `refs`) out of a Plan/claim cell
// that also names another plan, plus the ` · ` separator that introduced each, longest
// first. The boundary guards keep `050-Infra-foo.md` from matching inside a longer name.
function stripPlanRefs(cell, refs) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = cell;
  for (const full of [...new Set(refs.map((r) => r.full))].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(`(?<![\\w./-])\`?${esc(full)}\`?(?![\\w.-])`, 'g'), '');
  }
  return out
    .replace(/(?:\s*·\s*)+·/g, ' ·') // collapse the separator runs a removal leaves behind
    .replace(/^\s*·\s*/, '')
    .replace(/\s*·\s*$/, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

// plan 4514: which board projection a move's destination STATUS (not its category path)
// calls for — see reconcileBoardForMove's mode list.
// slug → rendered State cell of a (projected) board's data rows. A board with no sentinels
// yields an empty map (reconcileBoardForMove's own sentinel handling decides what that means).
// plan 5741 task 4: the board-reconcile decision for a move, judged on the PROJECTED board (whose
// State cells are the plan claims' states) and applied to the raw board. Shared by move-plan's
// boardSyncFor and stamp-lib's combined stamp+move, so the two cannot judge a row differently.
export function projectedBoardSync(io, board, options) {
  const projected = io.boardView?.().content ?? null;
  const opts = projected ? { ...options, projectedStates: statesBySlug(projected) } : options;
  const decision = reconcileBoardForMove(projected ?? board, opts);
  if (decision.refusal) return decision;
  return reconcileBoardForMove(board, opts);
}

function statesBySlug(content) {
  try {
    return new Map(
      [...dataRowsOf(splitBoard(content).body.split('\n'))].map(({ cells }) => [
        cells[0],
        cells[2],
      ]),
    );
  } catch {
    return new Map();
  }
}

export function boardModeFor(targetStatus) {
  if (targetStatus === ARCHIVE_FOLDER || targetStatus === PARKED_FOLDER) return 'frozen';
  return isWaitingFolder(targetStatus) ? 'waiting' : 'active';
}

// plan 4514: the one wording of what a board reconcile did, shared by the --dry preview and
// the real run's log line so the two can never describe different operations.
export function describeBoardSync(s, dest) {
  const parts = [];
  if (s.removed) parts.push(`${s.removed} row(s) removed`);
  if (s.stripped) parts.push(`${s.stripped} mixed row(s) kept with this plan's ref stripped`);
  if (s.repathed) parts.push(`${s.repathed} row(s) repathed to ${dest}`);
  if (s.paused) parts.push(`plan claim 🔄 ACTIVE → ⏸ PAUSED`);
  return parts.join(', ');
}

// plan 2082: claim-holder guard — pure verdict half over claim-plan's planStatus
// result ({ planId, held, holder|null, youAreHolder }; holder is null for a held ref
// whose claim message failed to parse — treated as held-by-unknown → refuse, since
// self-hold cannot be proven). Returns null (proceed) for unheld or self-held, else
// the refusal message naming the holder identity and the sanctioned ways forward.
// Moving a plan claimed by ANOTHER session re-files it out from under the holder —
// the coordination error this guard surfaces; a SELF-held move stays allowed (the
// plan-2077 session moved its own claimed plan; whether that workflow is wise is
// explicitly out of scope — mainImpl prints an advisory note for it instead).
// `selfIdKnown=false` (no coordination identity in the environment — a bare shell
// or headless run) cannot distinguish self from foreign, so it refuses CONSERVATIVELY
// and says so: fail-open here would disarm the guard in exactly the unattended runs
// it protects, and --force is the deliberate, visible override for that case.
// The holder-identity string, in ONE place (plan 2719 review, finding [6]): the rename
// claim gate needs the identical phrasing, and two hand-kept copies of a message about the
// same claim state is exactly the drift a future edit to one would leave silently in the
// other. Also used for a claim whose message failed to parse (holder null).
export function describeClaimHolder(status) {
  const h = status?.holder;
  return h
    ? `session ${h.sessionUuid} (host ${h.host ?? '?'}, since ${h.iso ?? '?'})`
    : 'an UNPARSEABLE claim record (holder unknown)';
}

// The truncated one-line form of a thrown git/coord error, shared by both claim reads
// (plan 2719 review, finding [6] — the second half of the same duplication).
const shortErr = (e) => (errText(e) || e.message || '').trim().slice(0, 200);

// Round-3 review fix (finding e91eef): parameterized so stamp-lib.mjs's combined
// stamp+move guard can reuse this ONE formatter instead of keeping a second copy
// (the retired combinedMoveClaimHolderError) — `tool` swaps the "move-plan:" brand,
// `hasForceOverride` drops the "--force is the sanctioned way through" tail for a
// caller with no override flag of its own, and `guidance` swaps the whole remediation
// sentence for one naming that caller's actual escape hatch. The ref text itself
// (round-3 findings f4c9b3/12ef2c/06453e) now names whichever namespace the dual-read
// ACTUALLY found the claim under — `status.ref`, set by readClaimHolderStatus below —
// rather than a hardcoded `refs/claims/<id>` (always wrong once a claim moves to the
// branch-shaped namespace) or a hardcoded `claimRef(...)` (always wrong for a claim
// still held in the legacy namespace during the migration window). The `?? claimRef(...)`
// fallback only matters for direct unit-test fixtures that omit `ref`.
export function claimHolderError(
  status,
  { basename, selfIdKnown = true, tool = 'move-plan', hasForceOverride = true, guidance } = {},
) {
  if (!status?.held) return null; // unheld
  if (status.youAreHolder) return null; // self-held
  const who = describeClaimHolder(status);
  const unprovable = selfIdKnown
    ? ''
    : ` NOTE: this environment has no coordination session identity, so a self-held claim cannot be proven yours${
        hasForceOverride ? ' — if you are the holder, --force is the sanctioned way through.' : '.'
      }`;
  const ref = status.ref ?? claimRef(status.planId);
  const remedy =
    guidance ??
    `If the move is operator-directed, re-run with --force; otherwise coordinate with the holder, or ` +
      `release a dead session's claim first: node scripts/release-claim.mjs release ${status.planId} --force`;
  return (
    `${tool}: ${basename} is CLAIMED by ${who} — refusing to move a plan out from under ` +
    `its holder (plan 2082; ${ref}).${unprovable} ${remedy}`
  );
}

// plan 3973 review fix (round 2, R1 — findings e5c145/c6fc99): the claim-holder READ
// sequence — resolve the plan's claim id (if any) via claimedIdOfBasename, then read its
// status via claim-plan's planStatus — shared by this module's own move guard (mainImpl,
// below) AND stamp-lib.mjs's combined stamp+move guard, so the two paths can never read a
// claim differently (the pre-fix duplication these findings flagged). A read failure calls
// the caller's own `warn(e, claimsId)` — each tool keeps its own WARN wording/ref-name
// spelling, never a re-rolled copy — and returns `readFailed: true`: fail-open, the exact
// contract both callers already relied on before this extraction.
//
// Message-building is deliberately NOT done here: both callers pass their own `tool`/
// `hasForceOverride`/`guidance` into the now-shared claimHolderError (round-3 review fix,
// finding e91eef) rather than this function picking a brand or a remediation sentence.
//
// Round-3 review fix (findings f4c9b3/12ef2c/06453e): this resolves which ref namespace
// actually holds the claim (`status.ref`) for every caller's message text, instead of each
// caller hand-guessing a namespace.
//
// Round-4 review (findings 6d352f/abb120/9b9f9b): `planStatus` now returns `ref` on the
// same result that decided `held`/`youAreHolder`, so this helper makes ONE read — the
// earlier second `readHolder` call (and the race between the two reads) is gone.
export function readClaimHolderStatus(mainDir, basename, { selfId, warn } = {}) {
  const claimsId = claimedIdOfBasename(basename);
  if (!claimsId) return { claimsId: null, status: null, readFailed: false };
  let status;
  try {
    status = timedPhase('claimGuard', () => planStatus(mainDir, claimsId, { selfId }));
  } catch (e) {
    warn?.(e, claimsId);
    return { claimsId, status: null, readFailed: true };
  }
  // `status.ref` (the namespace the claim was actually found in) rides on the SAME read that
  // decided held/youAreHolder — planStatus carries it since plan 3973 review round 4 — so
  // there is exactly one remote read here and no window between a verdict and its ref.
  return { claimsId, status, readFailed: false };
}

// ── plan 2719: the sanctioned slug-rename path ────────────────────────────────
//
// The plan-2329 naming rules explicitly authorize sweep-time renames of UNCLAIMED
// plans (the operator-approved carve-out, 2026-07-24) — but until this flag every
// write path refused the operation: edit-plan renames only the FABLE- segment,
// move-plan only the status folder + category, coord-edit rejects the rename's
// untracked new path, and a hand `git mv` + INDEX resync dies on the plan-1279
// coord-doc pre-commit guard (the de-facto escape was a BOARD_GUARD_OVERRIDE=1
// hand commit pair, undocumented and unaudited). So the carve-out was dead policy.
//
// Explicit basename changes share the status move commit and rollback loop.
//
// Two shapes, one code path:
//   move-plan <id> --rename <new-basename>            pure rename, stays in its lane
//   move-plan <id> <target> --rename <new-basename>   move AND rename in one commit
// A pure rename carries the body over BYTE-IDENTICAL (the `parked` plain-move branch's
// discipline): the plan is not changing lanes, so it must not collect a promotion
// stamp, a rewritten Blocked-by header, or a newly-enforced lane gate.

// The lanes a rename may touch — exactly the set the plan-2329 carve-out authorizes
// ("UNCLAIMED plans (pending-approval/ready/waiting-*) MAY be renamed to conformance").
// The three excluded folders each have their own concrete reason, not squeamishness:
//   in-progress/ — the branch, worktree dir, landing-queue slug and board row all key
//                  on the basename; renaming under a live worktree breaks all four.
//   archive/     — docs/INDEX.md's archive-narrative region is HAND-written prose, NOT
//                  regenerated, and it references archived plans by basename; a rename
//                  would strand those references with nothing to resync them.
//   parked/      — absent from STATUS_ORDER, so it has no INDEX bullet to resync and is
//                  excluded from every scan; un-park it, rename, re-park.
export const RENAMEABLE_STATUSES = STATUS_ORDER.filter((s) => s !== IN_PROGRESS_FOLDER);

// Soft-only conventions (see planRenameGrammar) — the country-token hints and the Pipe-stage
// vocabulary USED TO be module literals here (`COUNTRY_TOKEN_HINTS`, `PIPE_STAGE_TOKENS`).
// Plan 4071 (T2/D2) moved both into `coord.config.json`'s `planNaming` key (core default
// `{ countryTokenHints: [], stageTokens: { category: null, tokens: [] } }` — empty/null means
// the lint never fires) and made planRenameGrammar take them as parameters; mainImpl below
// resolves `loadCoordConfig(mainDir).planNaming` once and passes it through.

// The bracket hint used in operator-facing "expected shape" messages below, e.g.
// `[FABLE-|SOL-]` — also derived, so a fourth lane's marker shows up here for free.
// plan 3341 review round 3 (key 9b9b78): this hint is OPERATOR-FACING text, so it must use the
// RAW marker fragment, never the escaped one the regexes are built from. With today's markers the
// two are identical, but a future marker containing a regex metacharacter (say `OPUS+`) would be
// escaped to `OPUS\+` — and an operator who copied the expected shape out of the error message
// below would then submit a filename the rename grammar rejects. `LANE_MARKER_ALTERNATION` stays
// the source for RENAME_BASENAME_RX just below; only the human-readable hint changes.
const LANE_MARKER_HINT = `[${LANE_MARKER_DISPLAY}]`;

// Basename grammar for a rename target: `<id>-[FABLE-|SOL-]<Category>-<slug>.md`.
const RENAME_BASENAME_RX = new RegExp(
  `^(\\d{3,})-(${LANE_MARKER_ALTERNATION})?([A-Za-z][A-Za-z0-9]*)-(.+)\\.md$`,
);

// Pure verdict on a proposed new basename: `{ errors, warnings }`, both arrays of
// self-explaining strings. A non-empty `errors` refuses the rename; `warnings` are
// printed and the rename proceeds.
//
// What is HARD (shape the tooling actually keys on): the `.md` extension, no path
// separator (--rename takes a basename, the folder is the positional target), the
// id/category/slug shape, an id that still matches the plan being renamed (a rename
// never re-mints an id — the claim ref, INDEX bullet and every cross-reference key on
// it), a category inside the plan-2329 taxonomy, and the shared slug charset.
//
// What is SOFT, deliberately (plan 2719 judgment call): the country token and the
// `Pipe` stage token. Neither is machine-verifiable as a RULE — the runbook itself says
// the mint gate "cannot verify country scope" (only a human knows whether a plan is
// single-country), and the stage-token rule is widely unenforced in the live corpus
// (2626/2632/2666/2705 all lack it). A hard gate on either would refuse renames that
// FIX the country token while tripping over an orthogonal convention — the exact
// opposite of this tool's purpose, which is to make names MORE conformant. What can be
// judged from the string alone is a token that is definitely the wrong SPELLING of a
// country (`gb`, `sweden`) — that warns, with the code to use.
export function planRenameGrammar(
  newBasename,
  {
    expectedId,
    allowlist = [],
    countryTokenHints = [],
    stageTokens = { category: null, tokens: [] },
  } = {},
) {
  // countryTokenHints arrives as coord.config.json's array-of-rows shape (`{ token, code }`) —
  // JSON has no Map literal — rebuilt into a Map here for the same O(1) lookup the old module
  // literal gave for free.
  const countryHintMap = new Map(countryTokenHints.map((row) => [row.token, row.code]));
  const errors = [];
  const warnings = [];
  const name = String(newBasename ?? '');
  if (!name.trim()) {
    errors.push('--rename got an empty name');
    return { errors, warnings };
  }
  if (/[\\/]/.test(name))
    errors.push(
      `"${name}" contains a path separator — --rename takes a BASENAME, not a path ` +
        "(the destination folder is the positional <target-status[/category]>, or the plan's current lane).",
    );
  if (!name.endsWith('.md')) errors.push(`"${name}" must end in .md`);
  const m = RENAME_BASENAME_RX.exec(name);
  if (!m) {
    errors.push(
      `"${name}" is not a plan basename — expected <id>-${LANE_MARKER_HINT}<Category>-<slug>.md ` +
        '(plan 2329; docs/coord/plan-lanes.md § Plan naming).',
    );
    return { errors, warnings };
  }
  const [, id, , category, slug] = m;
  if (expectedId != null && id !== String(expectedId))
    errors.push(
      `"${name}" claims plan id ${id}, but the plan being renamed is ${expectedId} — a rename ` +
        'changes the SLUG, never the id (the claim ref, INDEX bullet and every cross-reference key on it).',
    );
  // plan 4071 D1: an EMPTY allowlist means "no category gate" — same degrade direction as
  // next-plan-id.mjs's mint-time check.
  if (allowlist.length && !allowlist.includes(category))
    errors.push(
      `category "${category}" is not in the plan-2329 taxonomy. ` +
        `Valid categories: ${allowlist.join(', ')} (case-sensitive).`,
    );
  if (!SLUG_CHARSET_RX.test(slug))
    errors.push(
      `slug "${slug}" must match ${SLUG_CHARSET_RX} — start alphanumeric, then ` +
        'alphanumerics/dot/underscore/hyphen only.',
    );
  const firstToken = slug.split('-')[0].toLowerCase();
  const hint = countryHintMap.get(firstToken);
  if (hint)
    warnings.push(
      `first slug token "${firstToken}" — the country token is always the CODE: use "${hint}". ` +
        '(uk, not gb, in plan names and operator-facing prose; GB survives only in machine/ISO contexts.)',
    );
  if (
    stageTokens.category &&
    category === stageTokens.category &&
    !stageTokens.tokens.includes(firstToken)
  )
    warnings.push(
      `a ${stageTokens.category} plan's FIRST slug token should be the pipeline stage ` +
        `(${stageTokens.tokens.join(' / ')}), got "${firstToken}". Advisory only — the ` +
        'convention is widely unenforced in the live corpus, so it never refuses a rename.',
    );
  // Belt-and-suspenders (plan 2719 review, finding [9]): RENAME_BASENAME_RX exists to
  // CAPTURE the four parts, which the canonical PLAN_FILENAME_RX cannot do — but the two must
  // never disagree about what a plan filename IS, or the gate could land a basename
  // build-index.mjs / lint-board.mjs refuse to SEE (the plan-1928 silent-INDEX-drop class
  // PLAN_TAG_SOURCE was consolidated to prevent). Checked LAST and only when nothing more
  // specific fired, so it stays a backstop: the taxonomy/charset messages tell the operator
  // what to change, this one only catches a future divergence between the two shapes.
  if (!errors.length && !PLAN_FILENAME_RX.test(name))
    errors.push(
      `"${name}" does not match the canonical plan-filename shape (PLAN_FILENAME_RX, ` +
        'build-index-lib.mjs) — build-index would not recognise it as a plan.',
    );
  return { errors, warnings };
}

// The lane half of the rename gate: pure, over the source and destination statuses.
// Returns a refusal message or null. Both ends are checked — a rename that MOVES a plan
// into in-progress/ is as broken as one that renames a plan already sitting there.
export function renameLaneError(fromStatus, targetStatus, basename) {
  const bad = [
    ['source', fromStatus],
    ['destination', targetStatus],
  ].find(([, s]) => !RENAMEABLE_STATUSES.includes(s));
  if (!bad) return null;
  const [side, status] = bad;
  const why = {
    [IN_PROGRESS_FOLDER]:
      'the branch, worktree directory, landing-queue slug and board row all key on the basename',
    [ARCHIVE_FOLDER]:
      "docs/INDEX.md's archive-narrative region is hand-written prose that references archived plans " +
      'by basename and is never regenerated',
    [PARKED_FOLDER]:
      'parked/ is absent from STATUS_ORDER, so it has no INDEX bullet to resync — un-park it, rename, re-park',
  };
  return (
    `--rename refuses ${basename} — its ${side} lane is ${status}/, and a rename is ` +
    `only sanctioned for ${RENAMEABLE_STATUSES.join(' / ')} (plan 2329's unclaimed-plan carve-out). ` +
    `Reason: ${why[status] ?? 'that lane is outside the carve-out'}.`
  );
}

// plan 4136 E4: the argument-only half of mainImpl's pre-mutation validation, extracted so
// main()'s lock-free preflight (runLockFreePreflight, below main()) and mainImpl itself run the
// EXACT SAME checks with identical messages/exit codes — never a second hand-copied parse.
// Reads only `argv`; every refusal is unconditional console.error (an arg-only refusal means
// mainImpl never runs, so this is the ONLY place that prints it) — except the ready/ cost-redirect
// notice (console.log), which is gated on `quiet` alone: the caller that already printed it (the
// preflight, when it ran) passes `quiet: true` into mainImpl's own re-parse so the notice is never
// printed twice; the caller-owned COORD_MAIN_DIR path (done-worktree), which skips the preflight
// entirely, gets `quiet: false` from mainImpl and so prints it exactly as before this change (see
// main()'s header comment for the full contract). Returns `{ exitCode }` on any refusal — 2,
// matching every pre-existing usage-error exit here — else the parsed/validated state both
// callers need. `target`/`targetCategory` are undefined for a pure rename (renameOnly) — same as
// the pre-extraction inline code: the producer fills them in once the plan's current location is
// resolved.
const MOVE_SPEC = {
  label: 'move-plan',
  value: [
    'blocked-by',
    'rename',
    'respec',
    'unblock',
    'archive-note',
    'folded-into',
    'operator-park',
    'local-leg',
    // plan 8627: the three lines of "## Why this waits for you" (all three or none).
    ...WHY_LINES.map((line) => line.flag),
  ],
  // `timings` (plan 5476 T0): per-phase milliseconds on stderr, same as PLAN_STORE_TIMINGS=1.
  // `mail-closeout-verified` (plan 8131): passed only by the project mail close-out command
  // after its terminal ledger check; the one door through which a mail-closeout plan archives.
  // `delivered` / `not-built` (plan 8300): with `folded-into` and `mail-closeout-verified`, the
  // outcomes an archive must name exactly one of.
  boolean: [
    'dry',
    'no-push',
    'force',
    'timings',
    'mail-closeout-verified',
    'delivered',
    'not-built',
  ],
  strict: {
    usage: 'move-plan <id|basename> [target-status] [--rename <basename>] [flags]',
    requireValues: true,
    domains: Object.fromEntries(
      [
        'blocked-by',
        'rename',
        'respec',
        'archive-note',
        'folded-into',
        'operator-park',
        'local-leg',
        ...WHY_LINES.map((line) => line.flag),
      ].map((name) => [name, { pattern: /^(?!--)/ }]),
    ),
  },
};

// plan 8300: every switch that names how an archived plan ended, with when to use it.
const ARCHIVE_OUTCOMES = [
  ['delivered', '--delivered', 'work done with no land; the --archive-note says where'],
  ['not-built', '--not-built', 'a refuted, superseded or dropped plan'],
  ['folded-into', '--folded-into <id>', 'work that another plan took over or shipped'],
  [
    'mail-closeout-verified',
    '--mail-closeout-verified',
    'passed only by the project mail close-out command',
  ],
];

// The body with the flags' section written; unchanged when the flags were not given.
function withWhyFlags(body, flags) {
  const why = whyFromFlags(flags);
  return why ? writeWhySection(body, why) : body;
}

/** The refusal text for an archive call that names no, two or an unexplained outcome, else null. */
function archiveOutcomeError(flags) {
  const named = ARCHIVE_OUTCOMES.filter(([flag]) => flags[flag] !== undefined).map(
    ([flag]) => `--${flag}`,
  );
  let what = null;
  if (named.length !== 1)
    what = `an archive takes exactly one outcome, got ${named.join(' + ') || 'none'}`;
  else if (named[0] !== '--mail-closeout-verified' && flags['archive-note'] === undefined)
    what = `${named[0]} needs --archive-note "<why>"`;
  if (!what) return null;
  const choices = ARCHIVE_OUTCOMES.map(([, usage, when]) => `  ${usage.padEnd(26)}${when}`);
  return [
    `move-plan: ${what} (nothing written). Name one:`,
    ...choices,
    'The first three also need --archive-note "<why>".',
  ].join('\n');
}

function parseAndValidateArgs(argv, { quiet = false } = {}) {
  let parsed;
  try {
    parsed = parseFlags(argv, MOVE_SPEC);
  } catch (error) {
    console.error(error.message);
    return { exitCode: 2 };
  }
  const {
    positionals: [idOrName, rawTarget],
    flags,
  } = parsed;
  const dry = flags.dry === true;
  const noPush = flags['no-push'] === true;
  // plan 2082: --force is the operator-directed override of the claim-holder guard.
  const force = flags.force === true;
  // plan 2719: --rename <new-basename>. With NO positional target it is a PURE rename —
  // the plan stays in its current lane and its body is carried over byte-identical.
  const renameRaw = flags.rename;
  const renameRequested = renameRaw !== undefined;
  const renameOnly = renameRequested && !rawTarget;
  // plan 3975 (T2b): --respec "<reason>" — see assertRespecOk's header for the contract.
  const respecRaw = flags.respec;
  const respecRequested = respecRaw !== undefined;
  if (!idOrName || (!rawTarget && !renameRequested)) {
    console.error(
      'usage: move-plan.mjs <id|basename> <target-status[/category]> [--blocked-by "<text>"] [--dry] [--no-push] [--force]\n' +
        '       move-plan.mjs <id|basename> ready --local-leg "<what is left for the local session>" [--dry] [--no-push]\n' +
        '       move-plan.mjs <id|basename> [target-status[/category]] --rename <new-basename> [--dry] [--no-push]\n' +
        '       move-plan.mjs <id|basename> archive (--delivered | --not-built | --folded-into <id>) --archive-note "<why>" [--dry]\n' +
        '       move-plan.mjs <id|basename> pending-approval --respec "<reason>" [--dry] [--no-push]',
    );
    return { exitCode: 2 };
  }
  // plan 2678: `<status>[/<category>]`. `target` stays the STATUS for every gate, stamp
  // and message below (a category carries no lifecycle semantics); `targetCategory` only
  // ever affects where the file lands and which path the board ref/INDEX bullet names.
  // plan 2719: in --rename-only mode both stay undefined here and are filled in from the
  // plan's CURRENT location inside the producer (the plan must be resolved first). Every
  // consumer below reads them through the `targetPath()` closure or after the producer ran.
  let target;
  let targetCategory;
  try {
    if (!renameOnly) {
      const parsed = parseMoveTarget(rawTarget);
      target = parsed.status;
      targetCategory = parsed.category;
      assertOneOf(target, VALID_TARGETS, { label: 'target', prefix: 'move-plan' });
    }
  } catch (e) {
    console.error(e.message);
    return { exitCode: 2 };
  }
  if (flags['archive-note'] !== undefined && target !== ARCHIVE_FOLDER) {
    console.error('move-plan: --archive-note requires an archive target');
    return { exitCode: 2 };
  }
  for (const flag of ['delivered', 'not-built']) {
    if (flags[flag] !== undefined && target !== ARCHIVE_FOLDER) {
      console.error(`move-plan: --${flag} requires an archive target`);
      return { exitCode: 2 };
    }
  }
  // plan 8131: --mail-closeout-verified is the delivery-proven archive of a mail-request plan;
  // a fold is never delivery proof, so the two never combine.
  if (flags['mail-closeout-verified'] === true) {
    if (target !== ARCHIVE_FOLDER) {
      console.error('move-plan: --mail-closeout-verified requires an archive target');
      return { exitCode: 2 };
    }
    if (flags['folded-into'] !== undefined) {
      console.error(
        'move-plan: --mail-closeout-verified cannot combine with --folded-into (a fold is not delivery proof)',
      );
      return { exitCode: 2 };
    }
  }
  // plan 6442: `--folded-into <plan id>` records a fold as the `foldedInto` frontmatter key, so a
  // dependent blocked on this plan is judged by the plan it was folded into. Archive moves only;
  // the id is checked against the plan corpus in the producer.
  if (flags['folded-into'] !== undefined) {
    if (target !== ARCHIVE_FOLDER) {
      console.error('move-plan: --folded-into requires an archive target');
      return { exitCode: 2 };
    }
    if (!/^\d{3,}$/.test(String(flags['folded-into']).trim())) {
      console.error(
        `move-plan: --folded-into takes a plan id (digits), got "${flags['folded-into']}"`,
      );
      return { exitCode: 2 };
    }
    flags['folded-into'] = String(flags['folded-into']).trim();
  }
  // plan 8300: an archive says how the plan ended. After the two checks above, so their own
  // messages come first, and before any read.
  if (target === ARCHIVE_FOLDER && !renameOnly) {
    const refusal = archiveOutcomeError(flags);
    if (refusal) {
      console.error(refusal);
      return { exitCode: 2 };
    }
  }
  // plan 6244 T1: `--local-leg "<what is left>"` is the cloud hand-back door for a plan whose
  // cloud part is done and whose remainder needs only a session on the operator's machine. It
  // is legal on a `ready` target only (checked before the cost redirect below can turn another
  // target into ready/); the in-progress/ source check runs in the producer, once the plan's
  // folder is known.
  if (flags['local-leg'] !== undefined && (renameOnly || rawTarget !== READY_FOLDER)) {
    console.error(
      'move-plan: --local-leg applies only to a `ready` move of a plan in in-progress/ ' +
        "(a cloud hand-back whose remainder needs only a session on the operator's machine)",
    );
    return { exitCode: 2 };
  }
  // Cost is never a blocker (plan 1065): an explicit `--unblock cost` into
  // waiting-operator/ is auto-routed to ready/ — spend is governed by the drain's
  // pause-on->$5, so a cost-gated plan is safe in ready/, never an operator hold.
  // (An existing `unblock: cost` body frontmatter arriving without the flag is rejected
  // by assertUnblockOk, which points the operator here.) The redirect drops the now-moot
  // --unblock so the ready/ promotion never tries to stamp it.
  if (target === WAITING_OPERATOR_FOLDER && flags.unblock?.toLowerCase() === 'cost') {
    let notice =
      'move-plan: cost is not an operator hold — the drain gates spend (pause-on->$5). ' +
      'Routing to ready/ instead of waiting-operator/ (cost is never a blocker, plan 1065). ' +
      // plan 1260: a ready/ plan MUST carry a parseable 💰 Cost forecast banner, so if this
      // plan lacks one the ready/ promotion below will refuse it — flagged here so the notice
      // and any subsequent banner refusal read as one coherent story, not a contradiction.
      'Note: a ready/ plan must carry a 💰 Cost forecast banner.';
    // A ready/ promotion drops the Blocked-by line, so a co-supplied --blocked-by would be
    // silently lost — say so rather than discarding the operator's rationale quietly.
    if (flags['blocked-by'])
      notice += ` (The supplied --blocked-by "${flags['blocked-by']}" is dropped — a ready/ plan carries no Blocked-by line.)`;
    // plan 4136 E4: printed at most once — see this function's header for the quiet contract.
    if (!quiet) console.log(notice);
    target = READY_FOLDER;
    delete flags.unblock;
    for (const line of WHY_LINES) delete flags[line.flag];
  }
  // plan 6032 D3: no default reason for waiting-grill/ any more (plan 2034 R3b retired) — a park
  // states its question, so assertBlockedByOk below requires --blocked-by for every waiting lane.
  if (flags['operator-park'] !== undefined && !JUDGED_TARGETS.includes(target)) {
    console.error(
      'move-plan: --operator-park applies only to a waiting-operator/ or waiting-grill/ park',
    );
    return { exitCode: 2 };
  }
  const whyError = whyFlagsError(flags, {
    label: 'move-plan',
    applies: !renameOnly && JUDGED_TARGETS.includes(target),
  });
  if (whyError) {
    console.error(whyError);
    return { exitCode: 2 };
  }
  // Validate the move can COMPLETE before ANY filesystem mutation (plan 486): a
  // waiting-*/ target needs a --blocked-by reason. Without this fail-fast the
  // `git mv` ran first and the downstream header-rewrite throw stranded a
  // half-applied rename (and the retry then refused "already in <target>/").
  // plan 2719: a PURE rename never touches the Blocked-by header — the plan is not
  // changing lanes, so re-supplying the reason for a lane it already rests in would be
  // pure friction (and rewriting the header a body-mutation nobody asked for).
  try {
    if (!renameOnly) {
      assertBlockedByOk(target, flags['blocked-by']);
      const note = spentGoClauseNote(target, flags['blocked-by']);
      if (note && !quiet) console.error(note);
      assertRespecOk(target, respecRaw);
    }
  } catch (e) {
    console.error(e.message);
    return { exitCode: 2 };
  }
  return {
    idOrName,
    rawTarget,
    dry,
    noPush,
    force,
    renameRaw,
    renameRequested,
    renameOnly,
    respecRaw,
    respecRequested,
    target,
    targetCategory,
    flags,
  };
}

// plan 4136 E4 (widened same-plan follow-up): the ONE list of content-only ENTRY gates,
// called from BOTH runLockFreePreflight (below) and mainImpl's in-lock producer — previously
// the producer carried its own inline copy of this same call sequence, which is exactly the
// drift the repo's minimum-tech-debt rule forbids (a gate added to one list and not the other
// silently skips the fail-fast). Every ENTRY gate that reads `(target, body, …)` is called
// with the SAME arguments and in the SAME order both callers need. Deliberately EXCLUDES the
// claim-holder guard, every --rename gate, and assertBoardInvariants — all race-sensitive or
// in-lock-only by the plan 4136 scope. `flags` is the SAME (already cost-redirect-resolved)
// flags object parseAndValidateArgs returned. Throws the SAME `fatal`-tagged Error its callee
// throws; each caller decides how to report it.
//
// Two gates the two call sites do NOT share are threaded through as options rather than
// hoisted unconditionally, so the preflight's behavior stays byte-identical to before this
// widening:
//   - `duplicateCheck`: assertGrillQuestionsNotDuplicateOk needs git history — a bounded git
//     call is fine for the fetch/show the preflight already did, but walking `git log
//     --follow` on every preflight call is a heavier ask than this gate earns, so the
//     preflight passes no callback and the check is skipped there. The producer passes
//     `() => assertGrillQuestionsNotDuplicateOk(mainDir, oldRel, body, target)`, invoked at
//     its original slot between the stale check and grill-exit.
//   - `warnCloudExec`: the READY_FOLDER-only cloudExec WARN is diagnostic stderr output the
//     producer prints once per real attempt (plan 2973) — the preflight must never print it
//     (it would fire on every lock-free pre-check, not just the attempt that proceeds), so it
//     defaults to false and only the producer opts in.
function assertContentEntryGatesOk(
  target,
  body,
  basename,
  cfg,
  flags,
  {
    previousParks,
    operatorLaneVerdict,
    warnCloudExec = false,
    planRels = null,
    fromStatus,
    mainDir,
  } = {},
) {
  return timedPhase('entryGates', () =>
    contentEntryGates(target, body, basename, cfg, flags, {
      previousParks,
      operatorLaneVerdict,
      warnCloudExec,
      planRels,
      fromStatus,
      mainDir,
    }),
  );
}
function contentEntryGates(
  target,
  body,
  basename,
  cfg,
  flags,
  { previousParks, operatorLaneVerdict, warnCloudExec, planRels, fromStatus, mainDir },
) {
  // plan 5728: the gate LIST lives in plan-record.mjs (admissionBlockers) — this composite only
  // supplies the transition payload and the config/history inputs, and raises the first refusal.
  // plan 8627: the gates judge the body as it will be written, the flags' section included.
  const record = readPlanRecord(withWhyFlags(body, flags), {
    basename,
    statusFolder: fromStatus ?? null,
  });
  const opts = {
    from: fromStatus,
    to: target,
    blockedBy: flags['blocked-by'],
    unblock: flags.unblock,
    planRels,
    evidenceGated: cfg.planCategories.evidenceGated,
    spendCeilingUsd: () => readOperatorSpendCeilingUsd(mainDir),
    previousParks,
    // plan 6032: the lane-door judge — the verdict thunk is the caller's (absent in the
    // lock-free preflight, so the preflight never makes a model call).
    operatorLaneVerdict,
    operatorLaneJudgeMode: cfg.operatorLaneJudge?.mode ?? 'off',
    operatorPark: flags['operator-park'],
    // plan 6860: the epic-key switch (coord.config.json requireEpicKey), judged by the gate.
    requireEpicKey: cfg.requireEpicKey === true,
    // plan 8627: the three-lines switch (coord.config.json requireWhySection).
    requireWhySection: cfg.requireWhySection === true,
    // plan 8131: the mail-request close-out archive door (plan-record mailCloseoutArchiveBlocker).
    mailCloseoutVerified: flags['mail-closeout-verified'] === true,
  };
  // Plan 2973: WARN-only, never a refusal; only on the producer's ready/ route (a waiting-* park
  // with the stamp still pending is the NORMAL mid-4c state). Printed before the first refusal
  // is raised, matching the order the warn always had relative to the grill gates.
  const blockers = admissionBlockers(record, opts);
  if (warnCloudExec) {
    const [first] = blockers;
    const grillOrLater =
      !first || ADMISSION_GATE_ORDER.indexOf(first.code) > ADMISSION_GATE_ORDER.indexOf('epic-key');
    if (grillOrLater)
      for (const w of admissionWarnings(record, { to: target }))
        console.error(`move-plan: WARN — ${w}`);
  }
  throwFirstBlocker(blockers);
}

// plan 5400 Phase 2 step B: the move is computed from the origin/master tip (a tree reader, no
// checkout) and published as ONE coordWrite commit. A commit message is fixed before the publish
// runs, while this move's subject names where the plan sits on the tip (its from-folder, a
// FABLE-/SOL- auto-rename), so the write runs in two passes over the same computation:
//   1. a READ pass (one plan snapshot, never a publish — plan 5476 T1) runs every
//      gate, prints every note/warning ONCE, and builds the full `{ path: content | null }` map
//      plus the subject — `--dry` stops here and prints its preview;
//   2. the WRITE pass publishes that map under that subject. On the same tip it reuses pass 1's
//      result as-is (no second gate run, no duplicate stderr); on a newer tip (a sibling landed in
//      between, or a lease rejection inside the primitive) it recomputes everything on that tip —
//      exactly what the old non-ff withRetry re-entry did. A recompute whose subject differs
//      (the plan moved under us) re-runs the write pass under the new subject.
const SUBJECT_MOVED = 'MOVE_PLAN_SUBJECT_MOVED';
const SUBJECT_TRIES = 4;

// Read a tracked path through an io; absent is an ENOENT-shaped throw like the old checkout read.
function readRequired(io, rel) {
  const content = io.read(rel);
  if (content === null) {
    const e = new Error(`ENOENT: no such file or directory, '${rel}'`);
    e.code = 'ENOENT';
    throw e;
  }
  return content;
}

// plan 3111's adopt-stamp authority (syncAdoptBranchStamp): one authority, three writers, never a
// re-rolled copy of its rule. The move has no checkout, so it hands the authority the plan's
// repo-relative destination path (the id is keyed off its basename) and the PENDING body this
// move is about to publish, and takes the stamped body back as content (plan 5476 T3). The
// authority reads no snapshot and writes nothing in this mode: the move's own commit carries it.
// Plan 6713: `originMap`, when the move already read origin's execution heads for this plan (the
// cloud hand-back's progress proof), is handed through the authority's `lsRemote` seam so a
// hand-back to ready/ makes ONE `ls-remote`. `undefined` means "not read yet": the authority reads.
function adoptStampedBody(mainDir, newRel, body, originMap = undefined) {
  const adopt = syncAdoptBranchStamp(
    mainDir,
    newRel,
    originMap === undefined ? { content: body } : { content: body, lsRemote: () => originMap },
  );
  return { adopt, body: adopt.content ?? body };
}

// Plan 6713: one origin read of this plan's execution heads (the adopt stamp's own reader).
// Never throws; null means origin unreadable, and an id-less plan reads as no branches.
function readOriginExecutionHeads(mainDir, basename) {
  const id = planIdFromBasename(basename);
  if (!id) return new Map();
  try {
    return timedPhase('adoptScan', () => originExecutedPlanIds(mainDir, { onlyPlanId: id }));
  } catch {
    return null;
  }
}

// Plan 6713: the git reader of the progress proof, over MAIN's object store and its
// already-fetched origin/master tracking ref. In a partial clone the two commits it looks at are
// fetched by id first (`commitAvailable`, plan 8561); any other clone fetches nothing. Every check
// answers false on any error.
function handbackProgressGit(mainDir) {
  const ok = (args) => {
    try {
      boundedGit(mainDir, args);
      return true;
    } catch {
      return false;
    }
  };
  const hasCommit = (id) => commitAvailable(mainDir, id, { _git: boundedGit });
  return {
    hasCommit,
    isAncestor: (prior, tip) => hasCommit(prior) && ok(['merge-base', '--is-ancestor', prior, tip]),
    ownChange: (tip, prior) => {
      try {
        const args = [
          'rev-list',
          '--no-merges',
          '--max-count=1',
          tip,
          '^refs/remotes/origin/master',
        ];
        if (prior) args.push(`^${prior}`);
        args.push('--', '.');
        return /^[0-9a-f]{7,64}$/.test(String(boundedGit(mainDir, args) ?? '').trim());
      } catch {
        return false;
      }
    },
  };
}

// Plan 6713: the branch and tip a cloud hand-back to ready/ records. The branch is the one the
// adopt stamp would name (exactly one, or the kept same-tip stamp); anything else (none, several,
// origin unreadable) is no branch, so no proof of progress.
function handbackBranchTip(basename, body, originMap) {
  const none = { branch: null, tip: null };
  const id = planIdFromBasename(basename);
  if (!id || !originMap) return none;
  const entries = originMap.get(id) ?? [];
  const resolved = resolveAdoptBranchNames(entries, body);
  const branch = resolved.keepStamp || (resolved.names.length === 1 ? resolved.names[0] : null);
  const tip = branch ? (entries.find((e) => e.name === branch)?.sha ?? null) : null;
  return branch && tip ? { branch, tip } : none;
}

// plan 8072 gap 1: a blocker closed by hand (`move-plan <id> archive`, no land) re-checks the plans
// waiting on it, in the SAME plan-store write as the archive. The shared computation
// (waiting-blocked-promotion.mjs) decides every move from the post-archive view `io` + `changes`;
// this helper only turns the moves into change-map entries and their print lines. It invokes no
// land and needs no land container. Branch synchronization is best-effort: an unreadable origin
// keeps each `adoptBranch:` stamp as it is.
//
// Returns { changes, dests, lines, warnings }: `changes` to lay over the archive's own map, the
// new paths for the board check, the lines to print once the write publishes (or in --dry), and
// warnings printed at compute time.
export function archivePromotionChanges(mainDir, io, cfg, archiveChanges, { archivedId, date }) {
  const view = overlayIo(io, archiveChanges);
  const rels = lsPlans(view);
  const { relById, statusOf } = planIndex(rels);
  const read = (rel) => {
    const content = view.read(rel);
    if (content === null) throw new Error(`ENOENT: ${rel}`);
    return content;
  };
  const warnings = [];
  let ceiling;
  let ceilingRead = false;
  let ceilingError = null;
  const result = computeWaitingBlockedPromotions({
    rels,
    read,
    archivedId,
    date,
    event: 'archived',
    evidence: null,
    releaseFor: heartbeatReleaseFor({
      readBlockerContent: (id) => (relById.has(id) ? view.read(relById.get(id)) : null),
      statusOf,
      repoRoot: mainDir,
    }),
    label: 'move-plan',
    warn: (line) => warnings.push(line),
    getEvidenceGated: () => cfg.planCategories?.evidenceGated ?? [],
    getSpendHold: (baseName, body) => {
      try {
        if (readCloudExecStamp(body) !== 'true') return null;
        if (!ceilingRead) {
          ceilingRead = true;
          try {
            ceiling = readOperatorSpendCeilingUsd(mainDir);
          } catch (e) {
            ceilingError = e;
          }
        }
        if (ceilingError) {
          warnings.push(
            `move-plan: WARNING — spend check failed for ${baseName}; no spend hold applied: ${ceilingError.message || ceilingError}`,
          );
          return null;
        }
        const spendHold = promotionSpendHold(baseName, body, ceiling);
        return spendHold ? { spendHold, ceiling } : null;
      } catch (e) {
        warnings.push(
          `move-plan: WARNING — spend check failed for ${baseName}; no spend hold applied: ${e?.message || e}`,
        );
        return null;
      }
    },
  });
  for (const baseName of result.unreadable)
    warnings.push(
      `move-plan: WARNING — could not read waiting-blocked/ plan ${baseName}; it was NOT re-checked (re-check it by hand).`,
    );
  for (const { baseName, lines } of result.tailSkipped)
    warnings.push(
      `move-plan: NOTE — ${baseName} has a **Blocked-by:** line inside a close-out-tail section, ` +
        `NOT counted toward its blocker set (plan 2446): ${lines.join('; ')}`,
    );
  for (const { baseName, why } of result.left)
    warnings.push(`move-plan: NOTE — left ${baseName} in waiting-blocked/: ${why}.`);
  const changes = {};
  const dests = [];
  const lines = [];
  // One origin read for every ready/ move (lazy: none when nothing reaches ready/).
  let originMap;
  for (const move of result.moves) {
    if (move.kind === 'error') {
      warnings.push(
        `move-plan: WARNING — could not compute the move of ${move.baseName} (left in waiting-blocked/): ${move.error?.message || move.error}`,
      );
      continue;
    }
    let body = move.body;
    if (move.kind === 'ready') {
      if (move.cloudExecWarn) warnings.push(`move-plan: WARNING — ${move.cloudExecWarn}`);
      if (body === null) {
        body = move.originalBody;
        warnings.push(
          `move-plan: WARNING — releasing ${move.baseName} to ready/ without rewriting its body: ${move.bodyError?.message || move.bodyError}`,
        );
      }
      try {
        if (originMap === undefined) {
          try {
            originMap = timedPhase('adoptScan', () => originExecutedPlanIds(mainDir));
          } catch {
            originMap = null;
          }
        }
        const stamped = adoptStampedBody(mainDir, move.dest, body, originMap);
        body = stamped.body;
        if (stamped.adopt.action !== 'noop')
          lines.push(
            `move-plan: adopt stamp — ${describeAdoptAction(move.baseName, stamped.adopt)}`,
          );
      } catch (e) {
        warnings.push(
          `move-plan: WARNING — ${move.baseName}'s adoptBranch stamp could not be synced (left as-is): ${e?.message || e}`,
        );
      }
    }
    changes[move.rel] = null;
    changes[move.dest] = body;
    dests.push(move.dest);
    const lane = move.dest.split('/').slice(-2)[0];
    const why = move.kind === 'operator' ? ` — ${move.gateText}` : '';
    lines.push(
      `move-plan: released ${move.baseName} waiting-blocked/ → ${lane}/ (last plan-blocker ${archivedId} archived)${why}`,
    );
  }
  return { changes, dests, lines, warnings, stillWaiting: result.stillWaiting };
}

// plan 6527 task 2: synchronous (it awaits nothing), so the in-process entry below is too. The
// in-process options are null for the CLI: `claimStatus` stands in for the guard's own claim
// read (the caller read and judged it seconds earlier), `bodyTransform` rewrites the tip's body
// at BOTH reads before the move rewrites it (so the gates and the publish see the same bytes),
// `requireAdoptBranch` refuses to publish a body whose adopt stamp does not name that branch,
// and `out` receives the published path and body.
function mainImpl({
  argv = process.argv.slice(2),
  quietArgParse = false,
  mainDir,
  boardSources = {},
  takeSnapshot = () => readPlanSnapshotForWrite(mainDir, { boardSources }),
  claimStatus = null,
  bodyTransform = null,
  requireAdoptBranch = null,
  requireSource = null,
  out = null,
} = {}) {
  const parsed = parseAndValidateArgs(argv, { quiet: quietArgParse });
  if (parsed.exitCode !== undefined) return parsed.exitCode;
  const {
    idOrName,
    dry,
    noPush,
    force,
    renameRaw,
    renameRequested,
    renameOnly,
    respecRaw,
    respecRequested,
    flags,
  } = parsed;
  let target = parsed.target;
  let targetCategory = parsed.targetCategory;
  // Validate before any move, including --force. Resolving inside the claim-read catch
  // would incorrectly downgrade ambiguity to “proceeding unguarded”.
  const coordinationId = coordinationSessionId();
  // The status-rooted destination directory — recomputed rather than captured, because
  // the cost redirect (inside parseAndValidateArgs) can reassign `target`, and the
  // renameOnly branch in the producer below reassigns it again once resolved.
  const targetPath = () => (targetCategory ? `${target}/${targetCategory}` : target);

  mainDir ??= resolveMain();
  const date = new Date().toISOString().slice(0, 10);

  // plan 2082: the claim-holder guard runs at most once per invocation (see its
  // comment in the producer below) — a newer tip re-runs the producer.
  let claimGuardChecked = false;
  let draftLockChecked = false;
  // plan 6032: the lane-door judge's verdict memo (built in the producer, frozen after pass 1).
  let judgeMemo = null;
  // plan 2719: the rename claim gate's own latch. Separate from claimGuardChecked because
  // the two gates ask different questions (any hold vs a FOREIGN hold) and latch on
  // different outcomes — this one only latches on a proven-free ref, so a failed read is
  // re-attempted rather than treated as settled.
  // plan 2082 (review r6): ONE computation of the board-row sync, shared by the --dry
  // preview, the producer's pre-mutation refusal check (plan 4514) and the real run, so
  // none of the three can diverge from what the run does. Each call reads the board from
  // the tip `io` the attempt is computed on — a newer tip therefore recomputes from the
  // sibling-updated board instead of replaying a stale snapshot.
  // Returns null when the board is untouched (no board file / no matching row), else
  // { content, changed, repathed, removed, stripped, paused, refusal } — `refusal`
  // set (content unchanged) when a waiting move meets a mixed-plan 🔄 ACTIVE row.
  // How the plan ended (plan 8300); the mail close-out archive is a delivery.
  const archiveOutcome = () =>
    flags['folded-into'] !== undefined ? 'folded' : flags['not-built'] ? 'not-built' : 'delivered';
  // The archive stamps (Status, archivedAt, archiveNote, foldedInto), shared by the write and
  // the --dry dependents preview (plan 8072) so both judge the same archived body.
  const archivedBodyFor = (content) =>
    stampArchiveMetadata(
      stampArchivedStatus(content, {
        date,
        via: 'move-plan',
        outcome: archiveOutcome(),
        foldedInto: flags['folded-into'] ?? null,
      }),
      {
        archivedAt: date,
        mergedSha: null,
        archiveNote: flags['archive-note'] ?? null,
        foldedInto: flags['folded-into'] ?? null,
      },
    );
  // plan 8300: after a --not-built archive, name each plan that still waits on the closed one.
  const stillWaitingLines = (promotion, basename) =>
    flags['not-built']
      ? promotion.stillWaiting.map(
          (waiter) =>
            `move-plan: ${waiter} still waits on ${planIdFromBasename(basename)} (closed, not ` +
            `built): give it a new blocker or close it too`,
        )
      : [];
  const boardSyncFor = (io, cfg, { basename, newRel }) => {
    const boardContent = io.read(cfg.paths.boardFile);
    if (boardContent === null) return null;
    const options = {
      oldBasename: basename,
      newBasename: newRel.split('/').pop(),
      // plan 2678: the FULL destination path (`parked/denmark`), not the bare status —
      // a board ref must name the file an operator can actually open, and lint-board's
      // BOARD_SUBFOLDER_DRIFT compares it against the real on-disk location.
      target: targetPath(),
      mode: boardModeFor(target),
    };
    const s = timedPhase('boardSync', () => projectedBoardSync(io, boardContent, options));
    return s.changed || s.refusal ? s : null;
  };

  // The producer: resolve the plan on the tip `io` and run every pre-mutation gate. `cfg` is
  // that tip's coord.config.json (what the old freshly-reset coord checkout read).
  const produce = (io, cfg) => {
    {
      const plans = lsPlans(io);
      const oldRel = resolvePlanRel(plans, idOrName);
      const basename = oldRel.split('/').pop();
      const fromStatus = statusOf(oldRel);
      // A caller may refuse the source on each tip, including a publish retry.
      if (requireSource) requireSource({ statusFolder: fromStatus, text: io.read(oldRel) });
      // plan 6244 T1: the local-leg door hands back a plan that is being worked, nothing else.
      if (flags['local-leg'] !== undefined && fromStatus !== 'in-progress')
        throw Object.assign(
          new Error(
            `move-plan: --local-leg hands back a plan from in-progress/ only; ${basename} is in ` +
              `${fromStatus}/ (nothing written). Use \`stamp-exec-model.mjs <id> --cloud-exec false\` ` +
              'for a plan outside in-progress/.',
          ),
          { fatal: true },
        );
      // plan 2719: a pure rename's destination IS the plan's current location — derived
      // here, after resolution, because nothing before this point knows where it sits.
      if (renameOnly) {
        const here = classifyPlanRel(oldRel.slice(PLANS_PREFIX.length));
        target = here.statusFolder;
        targetCategory = here.category;
      }
      let newRel = `${PLANS_PREFIX}${targetPath()}/${basename}`;
      // plan 2678: compare the FULL location, not just the status — re-clumping inside
      // one status (`ready/` → `ready/infra/`, or `parked/denmark/` → `parked/`) is a
      // legitimate move that a status-only check would refuse as a no-op.
      // plan 2719: exempt when a rename is requested — the file IS changing name, so
      // same-folder is the normal case, not a no-op (the no-op rename is caught below).
      if (!renameRequested && statusPathOf(oldRel) === targetPath())
        throw Object.assign(new Error(`move-plan: ${basename} is already in ${targetPath()}/`), {
          fatal: true,
        });
      // Body-state gates (plan 619) — run in the producer, BEFORE the irreversible
      // `git mv` in the pushFn, so a missing trip-condition / unblock field never
      // strands a half-applied rename (the plan-486 fail-before-mv discipline,
      // extended to the body-dependent checks). The folder is the state machine; the
      // body must be able to agree with it before we commit to the move.
      // plan 6442: a fold target must be a known plan, and not this plan itself.
      if (flags['folded-into'] !== undefined) {
        const foldId = flags['folded-into'];
        const selfFoldId = claimedIdOfBasename(basename);
        const known = plans.some((p) => claimedIdOfBasename(p.split('/').pop()) === foldId);
        if (!known || foldId === selfFoldId)
          throw Object.assign(
            new Error(
              `move-plan: --folded-into ${foldId} refused — ` +
                (known ? 'a plan cannot be folded into itself' : 'no tracked plan has that id') +
                ' (nothing written)',
            ),
            { fatal: true },
          );
      }
      let body = readRequired(io, oldRel);
      if (bodyTransform && !renameOnly) body = bodyTransform(body); // plan 6527: read 1 of 2
      // plan 6244: refuse a body the one-cycle restore could not put back as it was.
      const localLegWhy = flags['local-leg'] !== undefined ? localLegRefusal(body) : null;
      if (localLegWhy)
        throw Object.assign(new Error(`move-plan: --local-leg refused — ${localLegWhy}`), {
          fatal: true,
        });
      // plan 2719: a PURE rename runs none of them. Each is an ENTRY gate on a lane the
      // plan is not entering — it already rests there — so firing them here would turn a
      // naming fix into a retroactive lane audit and refuse, say, renaming a ready/ plan
      // whose cost banner predates that gate. A move+rename (an explicit target) is an
      // ordinary move and runs every gate unchanged.
      if (!renameOnly) {
        // plan 4136 (widened): routed through the SAME assertContentEntryGatesOk the
        // lock-free preflight calls above — this used to be a second inline copy of the
        // same 11-gate sequence, which is exactly the drift the repo's minimum-tech-debt
        // rule forbids (a gate added to one list and not the other silently skips the
        // fail-fast). `duplicateCheck` threads assertGrillQuestionsNotDuplicateOk in at its
        // original slot (needs `oldRel`'s git history at the tip, unlike its content-only
        // siblings, so it can't be a plain unconditional call inside the shared helper).
        // `warnCloudExec` opts this call site into the READY_FOLDER-only cloudExec WARN
        // (plan 2973) — runs on every producer run (a newer tip re-runs it), a harmless
        // duplicate stderr line on the rare race, never a correctness issue since this never
        // gates anything; the preflight passes neither option, so it stays silent and skips
        // the duplicate check exactly as before this change.
        // plan 6032 S4: the judge memo is built once per invocation from the first tip's
        // config; it calls the model at most once (the read pass) and is frozen before the
        // store write, so a recompute inside coordWrite never calls it again.
        judgeMemo ??= makeLaneVerdictMemo({
          runner: judgeRunnerFromEnv(cfg.operatorLaneJudge),
          model: cfg.operatorLaneJudge?.model ?? null,
          rules: cfg.operatorLaneJudge?.rules,
        });
        assertContentEntryGatesOk(target, body, basename, cfg, flags, {
          previousParks: () => previousOperatorLaneParks(mainDir, oldRel, { rev: io.sha }),
          operatorLaneVerdict: judgeMemo,
          warnCloudExec: true,
          planRels: plans,
          fromStatus,
          mainDir,
        });
      }
      // The producer must see the same ready-only Tier-0 backfill as the consumer
      // below: this copy determines newRel before git mv and records whether the dry
      // preview should describe the backfill, while the second copy writes the matching
      // frontmatter. The pure keepExisting helper is intentionally idempotent, so
      // applying it at both call sites keeps rename and body atomic.
      let exemptSolBackfill = false;
      if (target === READY_FOLDER && !renameOnly) {
        const backfilled = ensureExecModelForExemptMechanical(body);
        exemptSolBackfill = backfilled !== body;
        body = backfilled;
      }
      // plan 2082: claim-holder guard — refuse to move a plan whose refs/claims/<id>
      // is held by ANOTHER session (see claimHolderError above). Runs in the producer,
      // AFTER the cheap body gates (their failures shouldn't cost a remote read) and
      // BEFORE the irreversible `git mv`. At most one SUCCESSFUL read per invocation:
      // the flag latches only after planStatus returns (review r4/r7 — withRetry
      // re-runs the producer on every non-ff race and the verdict from a good read
      // stays valid, while a FAILED read leaves the flag unset so the next attempt
      // re-tries the guard instead of staying disarmed). The id derives via the SAME
      // shared claimedIdOfBasename resolvePlanRel uses (review r3/r9 — never a
      // re-rolled copy of the date-exclusion). A transient claim-read failure WARNS
      // and proceeds (fail-open): the guard is coordination defense-in-depth, and a
      // genuinely dead remote fails the push right after. --dry still READS (the dry
      // producer already fetches via ffMasterFromOrigin, so dry was never
      // network-free) but reports a would-refuse as a loud preview line instead of a
      // fatal throw — a preview must neither refuse nor false-clean (review r5/r10).
      if (target === DRAFTS_FOLDER && !renameOnly && !draftLockChecked) {
        draftLockChecked = true;
        const id = claimedIdOfBasename(basename);
        if (id) {
          let lock;
          try {
            lock = planLockView(mainDir, id);
          } catch (error) {
            console.error(
              'move-plan: WARN could not read spec-pass lock for ' +
                id +
                ' (' +
                error.message +
                '). Continuing.',
            );
          }
          if (
            lock?.state === 'live' &&
            (!lock.run || lock.run !== resolveRunId({ random: false }).run)
          )
            throw fatal(
              'Another run holds the spec-pass lock for ' +
                id +
                '. Wait until it is released before moving to ' +
                DRAFTS_FOLDER +
                '/.',
            );
        }
      }
      if (!force && !claimGuardChecked) {
        // plan 3973 review fix (round 2, R1): the read half now lives in the shared
        // readClaimHolderStatus (see its header) — this block keeps only what was always
        // move-plan-specific: the --force skip above, the latch, and the message/dry/
        // self-held/terminal-park handling below. Byte-identical behaviour to pre-fix.
        // plan 6527 S5: an in-process caller (cloud-land) hands in the claim status it already
        // read and judged; the guard below judges that instead of reading the ref again.
        const { claimsId, status, readFailed } = claimStatus
          ? { claimsId: claimedIdOfBasename(basename), status: claimStatus, readFailed: false }
          : readClaimHolderStatus(mainDir, basename, {
              selfId: coordinationId,
              // Round-4 review (finding 63afe7): WONTFIX — this fires only from the read-FAILURE
              // branch (planStatus itself threw), where which namespace holds the claim is
              // unknown by construction (the read that would have told us is exactly what
              // failed). `claimRef(id)` — the canonical new-namespace spelling — is the right
              // name to print here, unlike the held-claim message above, which now has a real
              // verdict (`status.ref`) to name instead.
              warn: (e, id) =>
                console.error(
                  `move-plan: WARN — claim-holder read failed for ${claimRef(id)} ` +
                    `(${shortErr(e)}); proceeding unguarded.`,
                ),
            });
        if (!claimsId) {
          claimGuardChecked = true; // no claimable id (legacy dated basename) — nothing to guard
        } else if (!readFailed) {
          claimGuardChecked = true;
          const err = claimHolderError(status, {
            basename,
            selfIdKnown: Boolean(coordinationId),
          });
          if (err) {
            if (dry) console.error(`[dry] claim guard: the real run would REFUSE — ${err}`);
            else throw fatal(err);
          } else if (status.held && status.youAreHolder && !renameRequested) {
            // plan 2719 review, finding [3]: SUPPRESSED for a rename. This note promises
            // "the move proceeds", but the stricter rename claim gate below refuses a
            // self-held claim outright — printing both produced a contradictory stderr
            // that read as success-then-failure. The rename gate owns the verdict there.
            // [dry]-prefixed in preview mode (review r11) so a scraped stderr can
            // never mistake the preview's advisory for a real move's confirmation.
            console.error(
              // Round-3 review fix (finding 06453e): name the ref namespace the dual-read
              // ACTUALLY found (status.ref, set by readClaimHolderStatus above), never a
              // hardcoded refs/claims/<id> — wrong once a self-held claim has moved to the
              // branch-shaped namespace.
              `${dry ? '[dry] ' : ''}move-plan: note — you hold ${status.ref ?? claimRef(claimsId)} yourself; ` +
                `the move ${dry ? 'would proceed' : 'proceeds'} and the claim stays held ` +
                `(release it separately if the plan is leaving your hands).`,
            );
            // plan 2818: additive WARN-only nudge, self-held claim moving into a TERMINAL
            // park lane specifically — a held claim there does not help the eventual
            // adopter (cut-worktree.mjs's --adopt gate refuses a claim held by another
            // session at any age regardless), it only leaves the plan reading 🔒 CLAIMED
            // to every drain and forces every later body edit through --claimed-override.
            // stderr only; exit code and every behavioural path stay unchanged — move-plan
            // is coordination machinery and a new failure mode here is out of scope.
            if (TERMINAL_PARK_TARGETS.has(target)) {
              console.error(
                `${dry ? '[dry] ' : ''}move-plan: WARN (plan 2818) — this is a terminal park ` +
                  `into ${target}/; a terminal park releases its claim so the plan does not ` +
                  `read 🔒 CLAIMED to every drain and the adopter does not need --force: ` +
                  `run \`node scripts/release-claim.mjs release ${claimsId}\`.`,
              );
            }
          }
        }
      }
      // plan 2719: the rename gates. All four run BEFORE the irreversible `git mv` (the
      // plan-486 fail-before-mv discipline) and are NOT waivable by --force: unlike the
      // claim-holder guard above (a coordination judgment an operator may legitimately
      // override), each of these is a mechanical breakage — a rename that lands anyway
      // leaves a branch/queue/claim keyed on a filename that no longer exists, an INDEX
      // reference nothing resyncs, or two plans fighting over one basename.
      if (renameRequested) {
        const newBasename = String(renameRaw).trim();
        const laneErr = renameLaneError(fromStatus, target, basename);
        if (laneErr) throw fatal(laneErr);
        if (newBasename === basename)
          throw fatal(
            `--rename is a no-op — ${basename} already has that name.` +
              (renameOnly ? '' : ' Drop --rename to move it without renaming.'),
          );
        // plan 2719 review, finding [2]: claimedIdOfBasename ONLY — no `/^(\d{3,})/` fallback.
        // That fallback defeated the very exclusion the helper exists to encode: a dateless
        // legacy basename like `2026-05-17-legacy-note.md` has NO plan id, and the fallback
        // read its YEAR as one, then probed the unrelated `refs/claims/2026`. A null verdict
        // here is the honest answer, and it is exactly what the message below already promised.
        const oldId = claimedIdOfBasename(basename);
        if (!oldId)
          throw fatal(
            `--rename cannot determine the plan id of "${basename}" (a legacy dated ` +
              'basename has none) — rename it by hand or leave it as historical.',
          );
        const { errors, warnings } = planRenameGrammar(newBasename, {
          expectedId: oldId,
          allowlist: cfg.planCategories.allowlist,
          countryTokenHints: cfg.planNaming.countryTokenHints,
          stageTokens: cfg.planNaming.stageTokens,
        });
        for (const w of warnings) console.error(`move-plan: WARN — ${w}`);
        if (errors.length)
          throw fatal(
            `--rename refused, the new name violates the plan-2329 naming grammar:\n` +
              errors.map((e) => `  - ${e}`).join('\n'),
          );
        const collision = plans.find((p) => p.split('/').pop() === newBasename);
        if (collision)
          throw fatal(`--rename refused — ${newBasename} already exists at ${collision}.`);
        const candidateRel = `${PLANS_PREFIX}${targetPath()}/${newBasename}`;
        // The claim gate is STRICTER than the claim-holder guard above and fails CLOSED.
        // Stricter: ANY held claim refuses, self-held included — a claim you hold yourself
        // still means a live worktree, branch and queue slug keyed on this basename, which
        // a rename would orphan (the holder-guard's self-held carve-out is about re-filing,
        // which keeps the filename intact). Fail-closed: an unreadable claim ref cannot be
        // treated as "probably free" when the cost of being wrong is another session's
        // wedged worktree, so a failed read refuses instead of warning through.
        // In --dry this reports rather than throws, matching the holder guard's r5/r10
        // contract (a preview of REMOTE state must neither refuse nor false-clean); the
        // three gates above are argument-shaped and refuse in --dry too, because there is
        // no coherent preview to print for a malformed rename.
        // DELIBERATELY UN-LATCHED, unlike the holder guard above — this block re-reads the
        // ref on EVERY producer attempt. Two review rounds landed on that: reusing the holder
        // guard's earlier result (round 2, finding [7]) and then latching after the first
        // successful read (round 3, finding [0]) each reopened the same window. withRetry
        // re-enters the producer on a non-ff push, so a latch means attempt 2 does the
        // irreversible `git mv` on attempt 1's verdict — and in between, a sibling
        // `pickup-plan` can have stood up a worktree, branch and landing-queue slug keyed on
        // the OLD basename, which the rename then silently orphans. "Immediately before the
        // mv" is the whole property; one extra ls-remote per attempt on a rare,
        // operator-driven command is its correct price. Do not add a latch back.
        {
          // Round-4 review fix (findings 60d384/052190/fb3ed5/f0edad/780ab4/92e4dc): read via
          // the shared dual-read helper (same one the holder guard above uses) instead of a
          // bare `planStatus`, so this refusal can name `st.ref` — whichever namespace the
          // read ACTUALLY found the claim under — rather than hardcoding `claimRef(oldId)`
          // (always the new `refs/heads/coord/claims/<id>` spelling, wrong for a legacy
          // `refs/claims/<id>` claim). Still a fresh call every producer attempt (the
          // DELIBERATELY-UN-LATCHED property above is about WHEN this reads, not which
          // function it calls) and still fails CLOSED on a read failure — `readFailed` maps
          // to the same refusal the old catch produced. A read-FAILURE's namespace is unknown
          // by construction (round-4 finding 63afe7's WONTFIX applies here too), so that branch
          // keeps naming the canonical `claimRef(oldId)`.
          let heldErr = null;
          let readErr = null;
          const { status: st, readFailed } = readClaimHolderStatus(mainDir, basename, {
            selfId: coordinationId,
            warn: (e) => {
              readErr = e;
            },
          });
          if (readFailed) {
            heldErr =
              `--rename cannot read ${claimRef(oldId)} ` +
              `(${shortErr(readErr)}) — refusing rather than ` +
              'renaming a possibly-claimed plan out from under its holder. Retry when the remote is reachable.';
          } else if (st.held) {
            const who = describeClaimHolder(st);
            const self = st.youAreHolder
              ? ' — that is YOU, and it still refuses: the worktree, branch and landing-queue ' +
                'slug all key on the basename'
              : '';
            const ref = st.ref ?? claimRef(oldId);
            heldErr =
              `--rename refuses ${basename} — ${ref} is HELD by ${who}${self}. ` +
              "Rename an UNCLAIMED plan (plan 2329's carve-out); release a dead session's claim first: " +
              `node scripts/release-claim.mjs release ${oldId} --force`;
          }
          if (heldErr) {
            if (dry)
              console.error(`[dry] rename claim gate: the real run would REFUSE — ${heldErr}`);
            else throw fatal(heldErr);
          }
        }
        newRel = candidateRel;
      }
      // plan 2587 re-review finding: carry the body the producer ALREADY read (and ran five
      // asserts against) through to the consumer, so the --dry preview below reads the same
      // bytes the real write will stamp instead of taking a second, independent read off disk.
      // plan 4514: a waiting move that would have to pause a 🔄 ACTIVE row ALSO naming
      // another plan is refused HERE, before the `git mv` or any write — the consumer's
      // rollback would undo it too, but a refusal that never mutated is the contract.
      // Recomputed every producer run from the tip's board; --dry reports it in the preview
      // below instead of throwing.
      if (!dry) {
        const boardCheck = boardSyncFor(io, cfg, { basename, newRel });
        if (boardCheck?.refusal)
          throw fatal(`move-plan: refusing ${basename} → ${targetPath()}/ — ${boardCheck.refusal}`);
      }
      return { oldRel, newRel, basename, fromStatus, body, exemptSolBackfill };
    }
  };

  // The consumer: the --dry preview, or the full `{ path: content | null }` change map and the
  // commit subject for this move on the tip `io`. Never writes anything itself.
  const consume = (io, cfg, plan) => {
    {
      const { oldRel, newRel, basename, fromStatus, body: srcBody, exemptSolBackfill } = plan;
      const renamedTo = newRel.split('/').pop();
      // plan 2719: a pure rename's subject says what actually happened — "move X ready/ →
      // ready/" would read as a no-op in the log. A move+rename keeps the move subject and
      // names the rename in parentheses.
      const msg = renameOnly
        ? `docs(plans): rename ${basename} → ${renamedTo} (${targetPath()}/)`
        : `docs(plans): move ${basename} ${statusPathOf(oldRel)}/ → ${targetPath()}/` +
          (renamedTo === basename ? '' : ` (renamed to ${renamedTo})`);
      if (dry) {
        console.log(`[dry] git mv ${oldRel} ${newRel}`);
        let bodyDesc;
        if (renameOnly) {
          // plan 2719: same branch order as the real write below — a pure rename is a
          // plain move, so the preview must not promise any stamp.
          bodyDesc = 'body untouched (pure rename — the plan does not change lane)';
        } else if (isWaitingFolder(target)) {
          bodyDesc = `set Blocked-by: "${flags['blocked-by']}"`;
          if (target === WAITING_OPERATOR_FOLDER && flags.unblock)
            bodyDesc += ` + set unblock: ${flags.unblock}`;
          if (flags[WHY_LINES[0].flag] !== undefined) bodyDesc += ` + write "## ${WHY_HEADING}"`;
          if (JUDGED_TARGETS.includes(target) && judgeMemo?.last)
            bodyDesc += ` + stamp the lane-door verdict (${judgeMemo.last.status})`;
        } else if (target === ARCHIVE_FOLDER) {
          const words = archivedStatusWords(archiveOutcome(), flags['folded-into']);
          bodyDesc = `Status → ${words}, drop stale Blocked-by, stamp archivedAt`;
          if (flags['archive-note'] !== undefined) bodyDesc += ' + archiveNote';
          if (flags['folded-into'] !== undefined)
            bodyDesc += ` + foldedInto ${flags['folded-into']}`;
        } else if (
          target === DRAFTS_FOLDER ||
          (fromStatus === DRAFTS_FOLDER && target === PENDING_APPROVAL_FOLDER)
        ) {
          bodyDesc =
            target === DRAFTS_FOLDER
              ? 'body untouched (still being discussed)'
              : 'remove the empty choices section, keep the rest of the body';
        } else if (target === PARKED_FOLDER) {
          bodyDesc = 'body untouched (plain move — parked/ is a freeze, not a stamp)';
        } else if (target === PENDING_APPROVAL_FOLDER && respecRequested) {
          bodyDesc =
            `Status → 📋 STUB re-spec stamp; withdraw stage: specced + specReview + ` +
            `specReviewBy (--respec: "${respecRaw}")`;
        } else {
          // plan 2587 review finding (CONFIRMED): this preview used to hardcode `📋 READY`
          // while the real write below calls the now stage-aware stampPromotedStatus, so a
          // `stage: stub` + `specReview: exempt-mechanical` promotion (which assertSpecReviewOk
          // legitimately permits) was previewed as READY and then written as STUB. Derive the
          // token from the SAME shared helper the real write uses so the two cannot diverge.
          const dryToken =
            target === IN_PROGRESS_FOLDER ? '🔄 IN PROGRESS' : statusTokenForStage(srcBody);
          bodyDesc = `Status → ${dryToken} promotion stamp, drop stale Blocked-by`;
        }
        console.log(`[dry] rewrite body: ${bodyDesc}`);
        if (!renameOnly)
          printOperatorExitSpendYes(
            stampOperatorExitSpendYes(srcBody, {
              from: fromStatus,
              to: target,
              date,
              spendCeilingUsd: () => readOperatorSpendCeilingUsd(mainDir),
            }),
            { tool: 'move-plan', dry },
          );
        if (!renameOnly && fromStatus === ARCHIVE_FOLDER && target !== ARCHIVE_FOLDER)
          console.log('[dry] frontmatter: strip archivedAt/mergedSha/archiveNote/foldedInto');
        // plan 4324: preview the frontmatter mirror the real write applies (same authority).
        if (target === WAITING_BLOCKED_FOLDER)
          console.log(
            '[dry] frontmatter: set blockedBy/blockedReason mirror of the Blocked-by line',
          );
        else if (syncBlockedByMirror(srcBody, { folder: target }).changed)
          console.log('[dry] frontmatter: strip the blockedBy/blockedReason mirror');
        if (flags['local-leg'] !== undefined)
          console.log(
            `[dry] frontmatter: cloudExec: false + cloudExecRestore: true (local leg: "${flags['local-leg']}")`,
          );
        if (exemptSolBackfill)
          console.log(
            `[dry] rewrite body: backfill execModel: ${EXEMPT_MECHANICAL_DEFAULT_LANE} for exempt-mechanical`,
          );
        // plan 3111: the preview must name the adopt-stamp sync for the same reason the board-row
        // preview below does — a preview that silently omits a body write the real run performs is
        // the plan-2587 divergence class. Resolved for REAL here (one `ls-remote`), not guessed:
        // a dry run that reported "would stamp" while the real run finds nothing on origin (or vice
        // versa) would be exactly the wrong kind of preview.
        if (!renameOnly && target === READY_FOLDER) {
          const dryId = planIdFromBasename(basename);
          const dryMap = dryId
            ? timedPhase('adoptScan', () => originExecutedPlanIds(mainDir, { onlyPlanId: dryId }))
            : new Map();
          // An UNREADABLE origin (null) is previewed as 'unavailable', never as "no branches
          // found" — the same distinction the real path is built around. Collapsing the two here
          // would preview a STRIP of a live hand-off stamp that the real run would never perform.
          // plan 3767 (gpt-review round 2): resolve through the SHARED resolver, exactly as
          // syncAdoptBranchStamp (the real run, below) does — a local map-to-names here would
          // skip the same-sha collapse and preview `ambiguous` for a pair the real run resolves,
          // which is precisely the divergence this block's own comment forbids.
          // plan 3767 (gpt-review round 3): an id-less plan (a legacy date-slugged basename) is a
          // 'noop', never an empty branch list. The real run reaches `syncAdoptBranchStamp`,
          // which has no id to look up and changes nothing — while previewing `[]` here would
          // report a STRIP of an existing `adoptBranch:` stamp that the real run never performs.
          // Same divergence this block's own comment forbids, one case further out.
          const dryResolved =
            dryMap && dryId ? resolveAdoptBranchNames(dryMap.get(dryId) ?? [], srcBody) : null;
          const dryAdopt = !dryMap
            ? { action: 'unavailable', branch: null, branches: [] }
            : !dryResolved
              ? { action: 'noop', branch: null, branches: [] }
              : dryResolved.keepStamp
                ? { action: 'noop', branch: dryResolved.keepStamp, branches: dryResolved.names }
                : applyAdoptBranchStamp(srcBody, dryResolved.names);
          console.log(`[dry] adopt stamp: ${describeAdoptAction(basename, dryAdopt)}`);
        }
        // plan 8072: preview the dependents a hand archive releases — the same computation the
        // real write runs, over the same post-archive view.
        if (target === ARCHIVE_FOLDER && !renameOnly) {
          const promotion = archivePromotionChanges(
            mainDir,
            io,
            cfg,
            { [oldRel]: null, [newRel]: archivedBodyFor(srcBody) },
            { archivedId: planIdFromBasename(basename), date },
          );
          for (const w of promotion.warnings) console.error(`[dry] ${w}`);
          for (const line of promotion.lines) console.log(`[dry] ${line}`);
          if (!promotion.lines.length) console.log('[dry] dependents: none released');
          for (const line of stillWaitingLines(promotion, basename)) console.log(`[dry] ${line}`);
        }
        // plan 2082: preview the board-row path sync — same computation as the real
        // run (boardSyncFor), so the preview can never diverge from what the run does.
        const dryBoardSync = boardSyncFor(io, cfg, plan);
        if (dryBoardSync?.refusal)
          console.error(
            `[dry] board reconcile: the real run would REFUSE — ${dryBoardSync.refusal}`,
          );
        else if (dryBoardSync)
          console.log(
            `[dry] board reconcile (${cfg.paths.boardFile}): ${describeBoardSync(dryBoardSync, `${targetPath()}/${newRel.split('/').pop()}`)}`,
          );
        console.log(`[dry] commit: ${msg}`);
        console.log(`[dry] ${noPush ? 'skip push' : 'git push origin master'}`);
        return { result: { ...plan, dry: true } };
      }

      // The move as a change map (plan 5400 Phase 2 step B): a rename is a delete plus a create,
      // and every path rides ONE commit — plan file + board row.
      // Nothing touches a working tree, so there is nothing to snapshot or roll back: a throw
      // anywhere below simply means nothing is published.
      //
      // Body-state rewrite (plan 619): make the BODY agree with the destination folder, not just
      // the path. waiting-*/ keeps its narrative + gets the Blocked-by line (+ unblock for
      // waiting-operator); a promotion drops the stale Blocked-by and stamps a fresh Status;
      // archive stamps ✅ COMPLETED. Starts from the tip's bytes for oldRel (what the old `git mv`
      // carried to newRel), not the producer's backfilled copy.
      let body = readRequired(io, oldRel);
      if (bodyTransform && !renameOnly) body = bodyTransform(body); // plan 6527: read 2 of 2
      if (!renameOnly) body = withWhyFlags(body, flags); // plan 8627
      // Plan 6713: origin's execution heads for this plan, read at most once per producer run and
      // shared with the adopt stamp below. `undefined` = not read; `null` = origin unreadable.
      // Per run, never latched: a newer tip rebuilds the body (and the hand-back line) from scratch.
      let originMap;
      if (
        !renameOnly &&
        isCloudSession() &&
        fromStatus === 'in-progress' &&
        (target === 'ready' || target.startsWith('waiting-'))
      ) {
        let branchTip = { branch: null, tip: null };
        if (target === READY_FOLDER) {
          originMap = readOriginExecutionHeads(mainDir, basename);
          branchTip = handbackBranchTip(basename, body, originMap);
        }
        // Plan 8457: one judge says whether this hand-back counts against the cloud.
        const verdict = judgeCloudHandback({
          content: body,
          target,
          localLeg: flags['local-leg'],
          ...branchTip,
          git: handbackProgressGit(mainDir),
        });
        body = recordCloudHandback(body, {
          at: new Date().toISOString(),
          session: coordinationId || process.env.CLAUDE_CODE_REMOTE_SESSION_ID || 'unknown',
          destination: `${targetPath()}/`,
          reason: flags['local-leg'] || flags['blocked-by'] || 'handed back',
          ...branchTip,
          ...verdict,
        });
      }
      if (!renameOnly && fromStatus === ARCHIVE_FOLDER && target !== ARCHIVE_FOLDER) {
        body = stampArchiveMetadata(body, {
          archivedAt: null,
          mergedSha: null,
          archiveNote: null,
          foldedInto: null,
        });
      }
      // plan 5730: setStatus (the waiting/promotion branches) folds the frontmatter mirror in;
      // every other branch falls through to the standalone mirror below. The plan listing is the
      // tree WITH this move applied (paths only — the mirror never reads contents).
      let mirrorDone = false;
      let unresolvedIds = [];
      let spend;
      const movePlanRels = () => lsPlans(overlayIo(io, { [oldRel]: null, [newRel]: '' }));
      if (renameOnly) {
        // plan 2719: a PURE rename is a plain move (the parked/ branch's discipline) —
        // the plan is not changing lane, so it collects no promotion stamp, no rewritten
        // Blocked-by header, nothing. Body carried over byte-identical.
      } else if (isWaitingFolder(target)) {
        spend = setStatus(body, {
          from: fromStatus,
          to: target,
          blockedBy: flags['blocked-by'],
          unblock: flags.unblock,
          seedLane: cfg.seedLane,
          date,
          basename: renamedTo,
          planRels: movePlanRels,
          spendCeilingUsd: () => readOperatorSpendCeilingUsd(mainDir),
        });
        ({ content: body, unresolvedIds } = spend);
        mirrorDone = true;
        // plan 6032: the judge's verdict rides the SAME commit as the move (S4).
        if (JUDGED_TARGETS.includes(target) && judgeMemo?.last)
          body = stampVerdict(body, judgeMemo.last, {
            mode: cfg.operatorLaneJudge?.mode,
            operatorPark: flags['operator-park'],
          });
      } else if (target === ARCHIVE_FOLDER) {
        body = archivedBodyFor(body);
      } else if (fromStatus === DRAFTS_FOLDER && target === PENDING_APPROVAL_FOLDER) {
        body = removeEmptyChoices(body);
      } else if (target === DRAFTS_FOLDER || target === PARKED_FOLDER) {
        // plain move (plan 1426): parked/ is a deliberate long-term freeze, not a
        // promotion/demotion — never adopt archive's ✅-COMPLETED stamp or any other
        // terminal treatment. Body is carried over byte-identical.
      } else if (target === PENDING_APPROVAL_FOLDER && respecRequested) {
        // plan 3975 (T2b): --respec — withdraw the spec-pass stamps and reset to the
        // stub shape D7 admits, in the SAME write as the move. See respecToPendingApproval's
        // header for why this is neither a promotion nor a plain move.
        body = respecToPendingApproval(body, { fromStatus, date, reason: respecRaw });
      } else {
        spend = setStatus(body, {
          from: fromStatus,
          to: target,
          date,
          basename: renamedTo,
          planRels: movePlanRels,
          spendCeilingUsd: () => readOperatorSpendCeilingUsd(mainDir),
        });
        ({ content: body, unresolvedIds } = spend);
        mirrorDone = true;
      }
      // See the producer comment above: this is the write-side half of the same
      // ready-promotion transform; the producer's flag also drives the dry preview.
      // This remains a no-op after the producer backfill.
      if (target === READY_FOLDER && !renameOnly) body = ensureExecModelForExemptMechanical(body);
      // plan 6244 T1 (S3): the local-leg stamp rides THIS commit — move, `cloudExec: false`, the
      // restore marker and the hand-back line together, so no cloud drain can claim a
      // `cloudExec: true` ready/ plan it cannot run in between.
      if (flags['local-leg'] !== undefined) body = stampLocalLeg(body, flags['local-leg']);
      const changes = { [oldRel]: null, [newRel]: body };
      // plan 4324: bring the blockedBy/blockedReason frontmatter mirror into agreement with
      // the DESTINATION folder and the (possibly just rewritten) Blocked-by line — set on a
      // waiting-blocked/ target, stripped on every other one. Runs on EVERY branch above,
      // pure rename included (a rename inside waiting-blocked/ keeps an up-to-date mirror; a
      // rename elsewhere drops a stale one). The plan listing is read lazily (only when a
      // mirror is actually written) from the tree WITH this move applied, so it sees the move.
      if (!mirrorDone) {
        const mirrored = syncBlockedByMirror(body, {
          folder: target,
          basename: renamedTo,
          planRels: movePlanRels,
        });
        body = mirrored.content;
        unresolvedIds = mirrored.mirror?.unresolvedIds ?? [];
      }
      if (spend) printOperatorExitSpendYes(spend, { tool: 'move-plan' });
      if (unresolvedIds.length)
        console.error(
          `move-plan: WARNING — blockedBy names plan id(s) no tracked plan file resolves: ` +
            `${unresolvedIds.join(', ')} (unknown ids are left out of blockedBy; plan 4357).`,
        );
      // plan 6765: print-only. Show the waits a waiting-blocked/ plan's Blocked-by line reads, so a
      // context id is visible the moment it is written. Never changes the exit code.
      if (target === WAITING_BLOCKED_FOLDER && !renameOnly) {
        try {
          for (const line of blockerSetNotes(body, {
            tool: 'move-plan',
            basename: renamedTo,
            planRels: movePlanRels,
            statusOf,
            read: (p) => overlayIo(io, changes).read(p),
          }))
            console.error(line);
        } catch {
          /* print-only */
        }
      }
      // plan 3111: writer 1 of 3 into ready/. Bring the `adoptBranch:` stamp into agreement with
      // what origin actually carries, in the SAME commit as the move — so a plan re-filed to
      // ready/ with a live unfinished branch is selectable by a cloud drain (stamped), and a plan
      // whose branch has since landed does not carry a dead pointer (stripped). Runs AFTER the
      // body rewrite above so its change is the one this commit carries.
      //
      // Deliberately NOT latched across producer runs (unlike the claim-holder guard): a newer
      // tip rebuilds the body from scratch, so the stamp would be LOST if this were skipped. One
      // `ls-remote` per run is the same order of cost as the claim read that already runs here.
      //
      // Never gates: an unreachable origin returns 'unavailable' and changes nothing (a re-file
      // must not be bricked by a blip). This path decides on the pending body (no read).
      // A missing stamp is repaired by cloud-land's verify step re-running
      // plan-adopt-branch from MAIN before it releases the claim.
      if (!renameOnly && target === READY_FOLDER) {
        const stamped = timedPhase('adoptStamp', () =>
          adoptStampedBody(mainDir, newRel, body, originMap),
        );
        body = stamped.body;
        if (stamped.adopt.action !== 'noop')
          console.error(`move-plan: adopt stamp — ${describeAdoptAction(basename, stamped.adopt)}`);
        // plan 6527 S7: the stamp is a condition of the commit for a caller that names the branch.
        // A plain error (not fatal): nothing is published, and the hand-off exits 1, claim held.
        if (requireAdoptBranch && readFrontmatterScalar(body, 'adoptBranch') !== requireAdoptBranch)
          throw new Error(
            `move-plan: adopt stamp for ${basename} is ${stamped.adopt.action}, not adoptBranch ` +
              `${requireAdoptBranch} — nothing published`,
          );
      }
      changes[newRel] = body;
      if (io.phase2Complete && target !== cfg.lanes.archive)
        changes[newRel] = preserveStoredStatus(srcBody, body);
      // plan 2082: board-row path sync — rewrite any board-row Plan/claim ref still
      // pointing at the plan's OLD subfolder (or old basename, on a same-move FABLE
      // rename) so this ONE move commit leaves board ↔ plans consistent, instead of
      // manufacturing the BOARD_SUBFOLDER_DRIFT that blocks every session's push
      // (the plan-2077 incident). plan 4514: the same seam also projects the
      // DESTINATION — archive/parked REMOVE the plan's row (strip its ref from a
      // mixed-plan row), a waiting lane pauses a 🔄 ACTIVE row — so no lint-board
      // frozen/waiting-row error is left for a later push to trip over; see
      // reconcileBoardForMove. No board file / no matching row → no board change.
      // Shared computation with the --dry preview (boardSyncFor).
      const boardRel = cfg.paths.boardFile;
      const synced = boardSyncFor(io, cfg, plan);
      // The producer already refused this shape on this same tip; kept as the write-side guard.
      if (synced?.refusal) throw fatal(`move-plan: refusing ${basename} — ${synced.refusal}`);
      if (synced) {
        changes[boardRel] = synced.content;
        console.log(
          `move-plan: board reconcile (${boardRel}) — ${describeBoardSync(synced, `${targetPath()}/`)}`,
        );
      }
      // plan 2378 step 2: board invariants against the post-mutation tree (the tip with this
      // change map laid over it), BEFORE anything is published — the publish runs no git hooks.
      // A refusal throws and nothing lands.
      //
      // This never fights move-plan's own repair role: a move INTO a waiting-*/ lane is
      // out of the LIVE bucket's folder scope by construction, and a promotion into
      // ready//in-progress/ has already run stampPromotedStatus → dropBlockedBy a few
      // lines above, so the line the gate would object to is gone before it looks. What
      // it DOES catch is a move that would park a `stage: specced` plan in
      // pending-approval/ — the same invariant the pre-push lint checks, applied here at
      // the moment the state is written instead of to whoever pushes next.
      // plan 8072 gap 1: the archive and every dependent it releases publish as ONE write over
      // the post-archive view; a newer tip recomputes both (this whole consumer re-runs).
      let promotion = null;
      if (target === ARCHIVE_FOLDER && !renameOnly) {
        promotion = archivePromotionChanges(mainDir, io, cfg, changes, {
          archivedId: planIdFromBasename(renamedTo),
          date,
        });
        for (const w of promotion.warnings) console.error(w);
        Object.assign(changes, promotion.changes);
      }
      assertBoardInvariants(validationPlanIo(io, changes), [newRel, ...(promotion?.dests ?? [])], {
        tool: 'move-plan',
      });
      return {
        result: {
          ...plan,
          pushed: true,
          releasedLines: promotion
            ? [...promotion.lines, ...stillWaitingLines(promotion, renamedTo)]
            : [],
        },
        changes,
        subject: msg,
      };
    }
  };

  // Pass 1 (the read pass, see SUBJECT_MOVED above): compute on ONE fresh snapshot (plan 5476
  // T1) — the reader shape the write pass hands `mutate` — and publish nothing. `--dry` ends here.
  const computeOn = (reader) => {
    const io = reader.io ?? ioFromReader(reader);
    const cfg = io.config();
    return { tip: reader.sha, ...consume(io, cfg, produce(io, cfg)) };
  };
  let computed;
  let readSnapshot;
  timedPhase('readPass', () => {
    readSnapshot = takeSnapshot();
    computed = computeOn(readSnapshot.reader);
  });
  judgeMemo?.freeze();
  // Pass 2: publish pass 1's change map under its subject; a newer tip recomputes.
  for (let pass = 1; !dry; pass++) {
    const subject = computed.subject;
    try {
      timedPhase('writePass', () =>
        coordWrite(mainDir, {
          tool: 'move-plan',
          message: subject,
          // plan 6083: the read pass's snapshot and board sources serve the write pass too, so a
          // move reads the store once and fetches claims and queue once.
          initialSnapshot: pass === 1 ? readSnapshot : undefined,
          boardSources,
          mutate: (reader) => {
            if (reader.sha !== computed.tip) {
              // plan 6083: another session published first; its claims may have moved too.
              forgetBoardSources(boardSources);
              computed = computeOn(reader);
            }
            if (computed.subject !== subject) {
              throw Object.assign(
                new Error(`move-plan: commit subject is now "${computed.subject}"`),
                {
                  code: SUBJECT_MOVED,
                },
              );
            }
            return computed.changes;
          },
        }),
      );
      break;
    } catch (e) {
      if (e?.code !== SUBJECT_MOVED || pass >= SUBJECT_TRIES) throw e;
    }
  }
  const { result } = computed;
  // plan 8072: dependents released by a hand archive are reported only once the write published
  // (plan 8300: so are the ones still waiting).
  if (!result.dry) for (const line of result.releasedLines ?? []) console.log(line);
  // plan 8627: the judge may find the other operator lane fits better; a note, never a refusal.
  const note = judgeMemo?.last ? laneNote(judgeMemo.last) : null;
  if (note) console.log(note);
  if (out) {
    out.result = result;
    out.body = computed.changes?.[result.newRel] ?? null;
  }

  // plan 5741 task 4: a plan parked into a waiting lane is PAUSED on its claim (only an ACTIVE
  // one; a LANDING claim is never touched). Best effort: the move already published.
  if (!result.dry && boardModeFor(target) === 'waiting') {
    try {
      const r = pauseClaimIfActive(mainDir, planIdOf(result.basename));
      if (r.paused) console.log('move-plan: plan claim 🔄 ACTIVE → ⏸ PAUSED');
    } catch (e) {
      console.error(`move-plan: could not mark the plan's claim PAUSED: ${e.message}`);
    }
  }

  const newBasename = result.newRel.split('/').pop();
  const renameNote = newBasename !== result.basename ? ` (renamed to ${newBasename})` : '';
  // plan 2719: a pure rename never left its lane, so the `from/ → to/` shape would read as
  // a no-op move. Report the rename itself.
  if (renameOnly) {
    console.log(
      result.dry
        ? `move-plan: [dry] rename ${result.basename} → ${newBasename} in ${targetPath()}/ (no changes made)`
        : `move-plan: renamed ${result.basename} → ${newBasename} in ${targetPath()}/ — committed${result.pushed ? ' + pushed' : ' (push skipped)'}`,
    );
    return 0;
  }
  if (result.dry)
    console.log(
      `move-plan: [dry] ${result.basename} ${result.fromStatus}/ → ${targetPath()}/${renameNote} (no changes made)`,
    );
  else
    console.log(
      `move-plan: ${result.basename} ${result.fromStatus}/ → ${targetPath()}/${renameNote} — committed${result.pushed ? ' + pushed' : ' (push skipped)'}`,
    );
  return 0;
}

// plan 4136 E4: runs in main() BEFORE mainImpl — a validation-only failure (a bad argument, or a
// content-entry-gate refusal readable straight off origin/master) must refuse WITHOUT any write
// machinery (operators were seeing 20–230s to report a usage error when this queued for the old
// coord-write lock; plan 5400 Phase 2 step B removed that lock, and this fast refusal stays).
// Everything here is READ-ONLY against the shared MAIN checkout: `boundedGit` fetch/ls-tree/show
// never touch `mainDir`'s working tree or HEAD. This function may only REFUSE early: a `null`
// return always falls through to the real producer, which re-runs every one of these gates again
// (and the rest it doesn't run here — the claim-holder guard, the --rename gates, board
// invariants) exactly as before this change — a pass here changes nothing about what runs next.
//
// Fails OPEN (returns null, proceed to the lock) whenever it cannot safely judge: a pure
// --rename (renameOnly — the rename gates and claim-holder guard are race-sensitive and stay
// in-lock only, per the plan 4136 scope), the fetch itself fails, the plan can't be resolved
// against origin/master, its body can't be read there, or coord.config.json can't be loaded —
// in every one of those cases the SAME in-lock gate a few seconds later is the backstop, same
// as before this preflight existed.
//
// `argv` is passed through the SAME parseAndValidateArgs mainImpl uses (never a second parse),
// with `quiet: false` — this call is the one that prints the ready/ cost-redirect notice, since
// it runs first; see that function's header for the full no-double-print contract with
// mainImpl's own (quiet) re-parse.
function runLockFreePreflight(mainDir, argv, { takeSnapshot, boardSources } = {}) {
  const parsed = parseAndValidateArgs(argv);
  if (parsed.exitCode !== undefined) return parsed.exitCode;
  const { idOrName, target, flags, renameOnly } = parsed;
  if (renameOnly) return null;

  let oldRel;
  let plans;
  let body;
  try {
    // plan 6083: the same snapshot the read pass computes on (one store read per move).
    const io = takeSnapshot
      ? planIoOf(mainDir, takeSnapshot(), { boardSources })
      : currentPlanIo(mainDir);
    plans = io
      .list(PLANS_PREFIX.replace(/\/$/, ''), { recursive: true })
      .filter((p) => p.endsWith('.md'));
    oldRel = resolvePlanRel(plans, idOrName);
    body = io.read(oldRel);
    if (body === null) return null;
  } catch {
    return null; // the actual publication surfaces snapshot or resolution failures
  }
  const basename = oldRel.split('/').pop();

  let cfg;
  try {
    cfg = loadCoordConfig(mainDir);
  } catch {
    return null;
  }

  try {
    assertContentEntryGatesOk(target, body, basename, cfg, flags, {
      planRels: plans,
      fromStatus: statusOf(oldRel),
      mainDir,
    });
  } catch (e) {
    console.error('move-plan:', e.message);
    return e.fatal ? 2 : 1;
  }
  return null; // pass — every gate re-runs again inside the lock, unchanged
}

// plan 6527 task 2: the move as an in-process call, for cloud-land's one plans-store commit.
// Runs the same mainImpl as the CLI (every lane gate, the adopt stamp, the board row, the board
// invariants, both passes) on the caller's snapshot and board sources, with the caller's claim
// status and body transform. Throws instead of printing an exit code: a gate refusal is the
// `fatal` error the CLI would exit 2 on, thrown before anything is published. Returns
// `{ path, body, fromStatus }` of the published plan (`dry`: the read pass only, body null). No
// lock-free preflight: it only repeats gates mainImpl runs anyway.
export function movePlanInProcess({
  mainDir,
  planId,
  target = READY_FOLDER,
  takeSnapshot,
  boardSources = {},
  claimStatus = null,
  bodyTransform = null,
  requireAdoptBranch = null,
  requireSource = null,
  dry = false,
  flags = [],
}) {
  const out = {};
  const code = mainImpl({
    argv: [String(planId), target, ...flags, ...(dry ? ['--dry'] : [])],
    mainDir,
    boardSources,
    takeSnapshot,
    claimStatus,
    bodyTransform,
    requireAdoptBranch,
    requireSource,
    out,
  });
  if (code !== 0 || !out.result)
    throw Object.assign(new Error(`move-plan: ${planId} ${target} refused (exit ${code})`), {
      fatal: true,
    });
  return { path: out.result.newRel, body: out.body, fromStatus: out.result.fromStatus };
}

// The standalone re-file (an operator `move-plan <id> <target>`, or a `move-plan <id> ready`
// heal). plan 5400 Phase 2 step B: mainImpl publishes through coordWrite — computed from the
// origin/master tip, never a checkout — so MAIN is never touched and a sibling session's
// transient coord dirt cannot trip it, and there is no disposable `.claude/coord-worktree`, no
// coord-write lock and no COORD_MAIN_DIR swap any more.
//
// plan 4136 E4: the lock-free preflight above still runs first, and ONLY when COORD_MAIN_DIR is
// not already set by a caller (a caller that owns COORD_MAIN_DIR keeps its pre-4136 path: no
// preflight, `quietArgParse: false`). When the preflight runs and PASSES, mainImpl's own re-parse
// is told `quiet: true` so the cost-redirect notice (if any) — already printed once by the
// preflight — is never printed a second time.
export async function main() {
  // plan 995 / plan 5400: --no-push has nothing to land in. A move is one published commit built
  // from blobs (no checkout holds an unpushed commit for anyone to push later), so it is refused
  // up front for every caller; --dry is the preview path.
  if (process.argv.includes('--no-push')) {
    console.error(
      'move-plan: --no-push is not supported — a move is published straight to origin as one ' +
        'commit, with no checkout left holding an unpushed copy (plans 995, 5400). ' +
        'Omit --no-push to land on origin, or use --dry to preview.',
    );
    return 2;
  }
  // plan 5476 T0: `--timings` is validated by parseAndValidateArgs like every other flag.
  enablePlanStoreTimings('move-plan', { force: process.argv.includes('--timings') });
  const mainDir = resolveMain();
  const preflightRan = !process.env.COORD_MAIN_DIR;
  // plan 6083: ONE snapshot of the store per move, taken on first use (an argument error never
  // pays for it) and shared by the preflight, the read pass and the write pass's first attempt.
  const boardSources = {};
  let snapshot = null;
  const takeSnapshot = () => (snapshot ??= readPlanSnapshotForWrite(mainDir, { boardSources }));
  if (preflightRan) {
    const preflightExit = timedPhase('preflight', () =>
      runLockFreePreflight(mainDir, process.argv.slice(2), { takeSnapshot, boardSources }),
    );
    if (preflightExit !== null) return preflightExit;
  }
  return mainImpl({ quietArgParse: preflightRan, mainDir, boardSources, takeSnapshot });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (c) => process.exit(c),
    (e) => {
      console.error('move-plan:', e.message);
      process.exit(e.fatal ? 2 : 1);
    },
  );
}
