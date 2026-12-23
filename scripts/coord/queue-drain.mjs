#!/usr/bin/env node
import {
  cloudHandbacksExhausted,
  readCloudHandbacks,
  lastCloudHandbackReason,
} from './cloud-land-lib.mjs';
import { currentPlanIo, planEntries, readPlanText } from './plan-reader-io.mjs';
import { blockerIdsOfLine } from './blocker-ids.mjs';
// scripts/queue-drain.mjs — read-only eligibility oracle for the autonomous
// `ready/`-queue drain (plan 231, Phase 1).
//
// The drain runs ONE plan at a time (serial autonomy — no concurrent plan
// execution; see plan 231 "Mode clarity"). This oracle answers a single
// question for the driver (scripts/drain-run.mjs): "what is the next eligible
// plan to pick up, if any?" It parses each `ready/` plan's coordination
// metadata (SEED-WRITE banner, Blocked-by line, operator-gating language, Cost
// forecast) and applies the same gates a human picker would:
//
// SELECTION is read-only — nothing below writes to a plan, the INDEX, or the
// queue. The ONE exception (plan 3443) is the board REAPER: a 🟢 LANDING row
// proven dead on all three staleness axes (dead session, no live queue entry,
// no branch progress) is flipped to ⏸ PAUSED, so a killed land cannot leave a
// stranded row that still refuses queue steals and `landing-held` bails until a
// human notices (the ~9 h outage of 2026-08-24/25). See reapStaleLandingRows
// below. `--no-heal` restores the strictly read-only behaviour for a consumer
// that needs it.
//
//   - cross-plan-blocked plans (a Blocked-by line naming another plan id) are
//     excluded — their upstream hasn't landed.
//   - operator-gated plans (need an operator-supplied export / decision /
//     green-light) are excluded — the drain can't satisfy them.
//   - an in-flight 🟥 land does NOT withhold 🟥 candidates (plan 4532 retired
//     that start-time drop): lands already serialize at land time, through the
//     FIFO landing queue (plan 504): only the head merges, and the merge push is
//     refused if master moved (plan 5398 retired the shard-scoped seed lock).
//   - (cloud path, plan 5741 R1 / S26) a plan that already has an execution
//     branch on origin (`claude/drain-<id>-…` / `worktree-<id>-…`) is SELECTED
//     with that branch as `adoptBranch`, so the run adopts the existing work
//     instead of cutting fresh over it. The claim, not this oracle, keeps two
//     runs off one plan.
//   - survivors sort 🟩-before-🟥, then cost ascending (cheapest forecast first;
//     an unknown-cost plan sorts last since the drain pauses on it anyway), then
//     plan-id ascending as the final tiebreak.
//
// Output (stdout, always JSON):
//   exit 0:  { next: {slug,path,seedWrite,cost}, eligible: [ … ], runnableBatches: [ … ] }
//   exit 1:  { reason: empty|all_blocked|all_need_operator|all_fable_or_stub|
//             all_not_cloud_eligible|all_cloud_handbacks|all_batch_held|
//             all_batch_held_none_runnable|all_overlap_in_flight,
//             excluded: [ … ], runnableBatches: [ … ], skippedBatches: [ … ] }
//             (no SINGLE plan runnable right now)
//
// `all_batch_held` vs `all_batch_held_none_runnable`: both mean every excluded plan is held
// by a runnable batch, but only the FIRST promises a takeable train. A member can be
// batch-held AND blocked underneath the hold (the batch gate is checked above Blocked-by),
// so the second says "held, but nothing to take" — see `skippedBatches` for which train and
// which member.
//   exit 2:  hard error (printed to stderr)
//
// `runnableBatches` (plan 2556) rides BOTH shapes: the takeable execution BATCHES, one
// entry per batch ({slug, members, memberSlugs, memberPaths, seedWrite}), lowest
// smallest-member-id first. It is a SEPARATE unit kind from `eligible`, never folded
// into it — `eligible` is the solo-claimable set and a batch-held member appearing there
// would re-open the plan-2459 leak-B hold (the fastest claimer dissolves the train).
// The EXIT CODE is unchanged and still keys on the single-plan pool only: exit 1 means
// "no single plan runnable", which is compatible with a non-empty `runnableBatches`
// (reason `all_batch_held` is exactly that state). A consumer able to run a train
// therefore checks `.runnableBatches` REGARDLESS of the exit code, and treats exit 1 as
// terminal only when that array is empty too. Consumers that cannot (drain-run.mjs,
// queue-drain local view, orchestrate-dryrun.mjs — all of which read exit 0 as "`.next`
// exists") are unaffected by construction.
//
// `--cloud` (plan 1781, Gap 2): the CLOUD-drain eligibility mode. An unattended
// cloud routine cannot run a plan whose work needs local-only tooling (the price
// pipeline's Playwright/Chrome), an unlisted external key, or the seed sandbox —
// yet "is this cloud-safe" used to be re-derived inside EACH cloud routine prompt
// from a fragile grep of `execModel`/seed/external-key keywords, mis-firing both
// ways. In `--cloud` mode this oracle instead reads the dedicated `cloudExec:
// true|false` frontmatter axis (stamped at spec-pass time by
// scripts/stamp-cloud-exec.mjs) and EXCLUDES any plan not explicitly stamped
// `cloudExec: true` — a plan stamped `false` (reason in its body banner) OR one
// not yet stamped at all (conservative: forward-only adoption, an unstamped plan
// is never auto-run in the cloud). The cloud routine calls `queue-drain.mjs
// --cloud` and lands whatever `next` names; local drains omit the flag and see
// the unchanged full pool.
//
// `--lane claude` (plan 1810, one lane since plan 4551): composable with `--cloud`. The
// pool is the CLAUDE lane — every plan whose `execModel` is `claude`, the legacy `sonnet` /
// `fable`, or absent — plus `sol` plans, which have no `--lane` value of their own and ride
// the claude pool (plan 3461). With no `--lane` the pool is the same claude pool. `--lane
// sonnet` and `--lane fable` are accepted ALIASES for `--lane claude` (live routine bodies
// written before plan 4551 still pass them). Until 2026-10-06 (plan 4551) there were two
// pools, sonnet and fable, each excluding the other's plans. Every eligible claude-lane item
// carries `dispatch: { mode, reason }` (claude-lane-dispatch.mjs): whether the orchestrator
// may hand the whole plan to one Sonnet worker or must hold it. Every other gate
// (stage/specReview, blocked-by, operator-gating, cloudExec-first precedence under
// `--cloud`, 🟩-before-🟥 + cost sort) is untouched and order-identical.
//
// `--env full` (plan 1925, superset since plan 2003): composable with `--cloud`
// (and REQUIRES it — the `cloudEnv` axis routes between CLOUD environment kinds;
// local drains run on the operator's full-egress machine and never read it). The
// second cloud axis, `cloudEnv: trusted | full` (stamped via
// `stamp-cloud-exec.mjs <id> true --env full`), declares which network policy the
// runner's environment must have: `full` = the plan's work needs Full-egress
// (live fetches from third-party hosts, a WebKit install for the mobile gate);
// absent (or `trusted`) = drainable by any cloud runner. In plain `--cloud` mode
// a `cloudEnv: full` plan is excluded as `exclude: 'full-env'` (a Trusted drain
// would proxy-403 the very work the plan exists to do). `--cloud --env full` is a
// strict SUPERSET lane (plan 2003) — a Full-egress environment can run anything a
// Trusted one can, plus the fetch/WebKit work, so it excludes NOTHING on the
// cloudEnv axis and admits both `cloudEnv: full` AND `cloudEnv: trusted`/absent
// plans. The old plan-1925 'trusted-env' exclusion (full lane rejecting the
// trusted pool) is retired; the end state is full-only draining (trusted drains
// disabled), and the claim CAS keeps any transient two-lane overlap
// safe-but-wasteful. Every other gate is untouched and order-identical;
// `--env`-less behaviour is byte-identical to pre-1925. The full-lane routines
// call `queue-drain.mjs --cloud --env full [--lane claude]`
// (the full-lane routine prompt for this project).
//
// `--env browser` (plan 2250): a THIRD cloudEnv value, one level above `full` on
// the same superset ladder — `cloudEnv: browser` means the plan's acceptance needs
// live headless-BROWSER egress (a real Chromium TLS handshake against a live host),
// not just the fetch/WebKit-install egress `full` already covers. The distinction is
// load-bearing: plan 2241's cloud drain (Full-egress lane) found `curl`/Node `https`
// succeed against live hosts from the SAME container where headless Chromium fails
// every TLS handshake (`net::ERR_CONNECTION_RESET`) — Full-egress network policy does
// NOT imply working browser-engine egress. `--cloud --env browser` is a strict
// SUPERSET of `--env full` (which is itself a superset of the trusted default): it
// excludes NOTHING on the cloudEnv axis, admitting `browser`/`full`/`trusted`/absent
// plans alike. As of plan 3754 (operator 2026-09-06) the lane decision is TAKEN, and
// plan 3823 made the browser body the FLEET DEFAULT rather than a single-account exception:
// the account registry marks every live account's claude-lane drain slot
// `browser`, so the reconciler renders a generated `--env browser` body for all six
// (the browser-lane routine prompts for this project). WHICH of
// those bodies is actually PUSHED onto its live trigger, and which routines are
// ENABLED to run it, are both LIVE state — read the routine live
// and ask the project's own trigger-body sync tool (`--dry-run`);
// never assert either here. The
// chromium-egress PASS behind the rung was measured on ONE env (one account, run
// `cse_012Fc6JeHtjvuh4zkdMMPq3e`), and the operator decided on 2026-09-08 that a box
// measured green for one account is taken to work for all, so there is no per-account
// probe verdict to cite for the others. Evidence + probe recipe + lane status:
// `docs/coord/cloud-drains.md` § The cloudEnv axis.
//
// `cloudEnv: webkit` (plan 2313): a FOURTH rung on the same ladder, slotting between
// `full` and `browser` — the plan's acceptance needs a live BROWSER-RENDERED page but
// consumes only DOM/HTML/anchors/`http_status` from it (never pixels, crops, vision
// grades, or structural hashes — those stay `browser`, Chromium-pinned: swapping
// engines there would invalidate the cached shot corpus and change what the vision
// judges see). WebKit satisfies the DOM-only class, and WebKit live egress WORKS in
// a Full-egress environment — production fact, not hope: the plan-2206 NO/DK booking
// sweep rendered ~328 live third-party pages through HTTPS_PROXY on cloud WebKit, and plan
// 2269's shared render core ships `engine="webkit"` for exactly this (WebKit's
// soup/GnuTLS stack tunnels cleanly through the egress relay that resets every
// Chromium ClientHello — the 2241 defect is engine-specific). So there is NO new
// `--env webkit` CLI value: `--env full` admits `cloudEnv: webkit` directly (a
// separate lane flag would be identical to `--env full`), `--env browser` admits it
// as the top rung, and only the plain-`--cloud` Trusted lane excludes it (`exclude:
// 'webkit-env'` — a Trusted env can neither install WebKit nor reach live hosts).
// Positive per-lane verification: the project's own WebKit-egress probe tool (the
// probe-chromium-egress sibling). Split rule + evidence:
// `docs/coord/cloud-drains.md` § The cloudEnv axis.
//
// Blocked-by / archive check (plan 1819): a Blocked-by line naming another plan is
// trusted at face value UNLESS that named plan is archived — a landed-and-archived
// blocker leaves a stale line an operator never gets around to hand-editing (the
// 1790/1794 incident), so the oracle instead resolves the named id against
// `docs/superpowers/plans/archive/<id>-*.md` (read from disk the same way `ready/`
// itself is — no git-show; the CLI always reads the checked-out working tree of the
// resolved main worktree, so "the ref being judged" IS that on-disk snapshot). An
// archived blocker does NOT exclude — the plan is included and a `staleBlockedBy`
// warning is attached (surfaced in the oracle JSON) so a sweep/human can clean the
// body. Anything else (blocker still in flight, or the id matches no plan file at
// all) keeps today's conservative `exclude: 'blocked'`.
//
// Plan 2496: "archived" alone is NOT "shipped" (plan 1836's ARCHIVE_COMPLETED_RX
// distinction, below) — a blocker can sit in `archive/` 🗄️ SUPERSEDED or abandoned
// without the blocking WORK ever landing. Before 2496 that case fell all the way
// through to the generic `exclude: 'blocked'` bucket, indistinguishable from a
// blocker that is simply still open in `ready/`. It now gets its OWN named reason,
// `exclude: 'blocker_archived_unshipped'` — see the classification block in
// parseDrainMeta and readArchivedIds's `unshipped` Set below.
//
// Runnable-batch hold (plan 2459 Task 2, leak B): a member of a `status: proposed,
// gate: null` batch (docs/superpowers/batches/<slug>/batch.md) must not be claimable
// SOLO — the fastest single-plan claimer was silently dissolving proposed trains (~7
// recorded "landed/claimed solo before any train ran" dissolutions,
// docs/superpowers/batches/README.md). `readReadyMetas` precomputes the held-by map ONCE
// per scan (batch-paths.mjs's `readRunnableBatchMembers`, the shared helper claim-plan.mjs's
// single-claim path also consumes) and threads it through `parseDrainMeta`'s options bag —
// same shape as the `archivedIds` precompute below — so parseDrainMeta itself stays pure (no
// fs read inside it). A `gate:` non-null batch's members are NEVER in the map (a gate must
// never freeze them); a stale roster whose members have all long since moved on never
// excludes anything either, by construction — this oracle only ever consults the map for
// ids it is ACTUALLY scanning in ready/, never iterates a roster's membership independently.
// Excluded as `exclude: 'batch'`, checked AFTER the stage/specReview stub gate (a stub still
// needs a spec-pass regardless of batch membership) and BEFORE Blocked-by (a batch hold
// names an alternative claim PATH, not an upstream dependency).
//
// The pure functions (parseDrainMeta / selectEligible / parseCost) take strings (plus,
// for the archive check, a precomputed `archivedIds` Set, and for the batch-hold check, a
// precomputed `batchHeldBy` Map — no fs read inside the pure function itself), touch no
// fs/git, and carry the unit tests (queue-drain.test.mjs).

// plan 4534: expose the canonical stamp reader to the land dependency container.
export { readCloudExecStamp } from './build-index-lib.mjs';
import { readFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { atomicWriteJsonSync } from './atomic-write.mjs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findScriptsDir } from './scripts-anchor.mjs';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import {
  resolveMain,
  parseFlags,
  deadSeedVerdict,
  tipsOnMasterSet,
  git as coordGit,
  DEAD_SEED_MIN_AGE_MS,
} from './coord-git.mjs';
import { DRAIN_STATUS_REF_GLOB, parseStatusHeads, readDrainStatuses } from './drain-status.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { parseCost, costFromBody } from './plan-cost-banner.mjs';
import { readPlanRecord } from './plan-record.mjs';
export { parseCost };
import {
  readFrontmatterScalar,
  readSeedWriteValue,
  specReviewGateErrorFromValues,
  // plan 4202: distinguishes the 'stub' exclude code from the new 'provenance' one — see
  // the specGateCode comment at its call site (parseDrainMeta) for why this can't drift.
  specReviewGateCode,
  stripFrontmatter,
  HEADING_LEVEL_RX,
  FENCE_DELIM_RX,
  readPriorityTier,
  // plan 8131: the attribution check behind the overlap waiver and the close-out phase test.
  priorityStampProblem,
  isMailCloseoutPhase,
  MAIL_CLOSEOUT_PHASE,
  PRIORITY_SORT_WEIGHT,
  walkPlanStatusDir,
  // plan 3816: the ONE plans-root-relative-path classifier (statusFolder/category/basename,
  // including the plan-2678 one-level category subfolder) — reused so the origin-mode ready/
  // listing (readyEntriesFromOrigin below) derives the SAME shape walkPlanDir yields from the
  // local tree, instead of hand-rolling a second path-splitting rule that could drift from it.
  classifyPlanRel,
  // plan 3960 cluster-6 review fix: the configured lane names — a renamed ready/archive folder
  // used to be invisible to this module's own hardcoded 'ready'/'archive' literals.
  READY_FOLDER,
  ARCHIVE_FOLDER,
} from './build-index-lib.mjs';
import {
  readCloudExecStamp,
  readFrontmatterKey,
  UNSET,
  NO_FRONTMATTER,
} from './build-index-lib.mjs';
// plan 4255: the land-phase axis a /cloud-land hand-off stamps (landCloudExec).
import { isLandHandoff, cloudWontLand, missingHandoffParts } from './cloud-land-lib.mjs';
import {
  lazyBatchRoster,
  canonicalPlanId,
  batchHoldFor,
  readArchivedPlanIds,
  dissolvedBatchReason,
  // plan 4246 review fix (b35525): the ONE ls-tree / cat-file --batch pair, now shared with the
  // batch roster's origin read; readBlobsBatched moved there from this file and is re-exported
  // below so its export surface is unchanged.
  lsTreeBlobs,
  readBlobsBatched,
  // plan 4246 review round 3 (ca651e/9adfd7): the ONE archive filename -> canonical id parser
  // (shared claimedIdOfBasename + canonicalPlanId), used by both Blocked-by archive readers.
  planIdOfFilename,
} from './batch-paths.mjs';
// plan 3962 P1: was `import { parseCloudRepos } from './cloud-repos-lib.mjs'` — that project
// module (the vetapp EXTRA-REPO registry, hardcodes the project's own extra-repo values) is not importable from
// here once this file moves under the generic scripts/coord/** core (Rule 3,
// assert-scripts-self-contained.mjs). The generic parse/validate half moved to
// token-list-lib.mjs (a pure, zero-import leaf); the valid-key set is now a parameter
// (`validCloudRepoKeys`, threaded from main()'s already-loaded coord.config.json `cloudRepos`
// rows — see main() below), never looked up here.
import { parseAndValidateTokenList } from './token-list-lib.mjs';
// plan 3443 / plan 5741 task 4: the reaper's pure verdict and the landing-held line grammar (the
// LANDING state is on the plan claims; board.mjs prints it) — board-lib.mjs carries no import
// cycle with landing-queue-lib.mjs below, so reading the writer's own grammar here is safe.
import { landingRowReapVerdict, parseLandingHeldLine } from './board-lib.mjs';
// plan 3443: the ONE freshness predicate + its default staleness bound (matches
// `landing-queue.mjs steal --confirm-holder-gone`'s own default) — the reaper's queue-side
// staleness input is computed through the SAME rule `steal`/`demote`/`reap` themselves use,
// never a re-rolled copy.
import { ageIsFresh, DEFAULT_STEAL_STALE_MIN, sharedChangedPaths } from './landing-queue-lib.mjs';
import { parseFilesThisPlanChanges } from './plan-file-list.mjs';
// plan 8138: the merge driver's own strict base-to-side check, so the drain proves a branch's
// change is copy-only with exactly the reader the land's merge will use.
import {
  COPY_REFRESH_DRIVER_COMMAND,
  copyOnlyChange,
  matchCopyRefreshPath,
} from './copy-refresh-merge-driver.mjs';
// resolveExecLane / EXEC_LANE_TABLE (plan 3341): the ONE fail-closed lane lookup —
// claude/sol since plan 4551 ('' | null | undefined and the legacy `sonnet` / `fable` -> the
// claude entry; `sol` -> its entry; anything else -> throws). Never re-implement the table
// here: a second copy is exactly the drift plan 3341 exists to prevent.
import { resolveExecLane, EXEC_LANE_TABLE } from './claim-plan-lib.mjs';
// canonicalExecLane (plan 4551): canonicalises the `--lane` CLI value, so `sonnet` / `fable`
// stay accepted aliases of `claude` through the one canonicalizer.
import { canonicalExecLane } from './exec-model-default-lib.mjs';
// claudeLaneDispatch (plan 4551): the per-plan run-time dispatch verdict every eligible
// claude-lane item carries (`whole-plan-worker` | `orchestrator-held`).
import { claudeLaneDispatch } from './claude-lane-dispatch.mjs';

// --- pure: gating language ----------------------------------------------------

// Plan needs an operator-supplied input / decision before it can run.
// Mirrors plan 231's regex set, widened slightly: `[\s\S]{0,40}` (bounded,
// crosses newlines) instead of `.*` so an "operator" early in the doc can't
// match a "supply" thousands of chars later, and `suppl` catches both
// "supply" and "supplies" (e.g. 221's "Operator supplies the volume export").
export const OPERATOR_GATE_RX =
  /operator[\s\S]{0,40}suppl|account-gated|operator[\s\S]{0,40}green-light/i;

// Plan needs hands-on operator interaction DURING execution that an unattended
// `claude -p` worker cannot provide: driving the operator's logged-in browser
// (claude-in-chrome / Google Flow image-gen) or a mandatory operator-approval
// checkpoint mid-run. Distinct from OPERATOR_GATE_RX (a one-time operator-supplied
// input BEFORE the plan runs) — but it lands in the same `exclude='operator'`
// bucket: the drain can satisfy neither, so it SKIPS the plan and lists it at
// closing. This is the class that was halting the loop (437 Google Flow image-gen,
// 438 claude-in-chrome): both sort 🟩-first to the front of ready/, a headless
// worker returns `blocked`, and the driver's plan_blocked path stopped the whole
// run. Fail-safe by design — a false positive only defers an auto-drainable plan
// to the operator (the conservative direction). (plan 443)
export const OPERATOR_INTERACTIVE_RX =
  /claude-in-chrome|google flow|logged-in chrome|operator['’]?s\s+logged-in|operator[\s\S]{0,30}approval checkpoint/i;

// A `##`+ heading opening a CLOSE-OUT TAIL section — the repo's `split-don't-sink`
// convention (the 1810/1819 pattern): operator-needing follow-up work is carved out
// of the plan's acceptance into its own named section so the REMAINING body can be
// drained unattended. Shapes in the live corpus:
//   ## Close-out follow-up (operator-local tail — split-don't-sink)
//   ## Close-out follow-up (machine-local tail — split-don't-sink)
//
// Two deliberate tightenings (review findings, both the same class as the bug):
//
// - The tail phrase must OPEN the heading text, not merely appear in it. A first cut
//   that accepted the phrase anywhere matched "### Second live instance: the heuristic
//   defeats the split-don't-sink convention" (plan 2368's own heading — one that
//   DISCUSSES the convention) and dropped the rest of the plan from every gate scan;
//   an unanchored `\w+-local tail` would likewise swallow "## Fixing the
//   per-client-local tail latency bug". Same "describing a thing is not being the
//   thing" trap the gates themselves fall into, one level up.
// - `#{1,6}`, not `#{2,}`: nothing enforces H2 for the convention, and an H1 tail that
//   silently bypassed the scan would restore 2403's false exclusion exactly.
export const CLOSEOUT_TAIL_HEADING_RX = /^#{1,6}\s+(?:close-?out follow-up|\w+-local tail)\b/i;

// The plan body split into the SPANS the operator-gate regexes may scan: every run of
// lines outside a close-out-tail section (a tail heading through to the next heading of
// the SAME-or-shallower level). Without this scoping, the very convention that makes a
// plan drainable is what marks it undrainable: a tail says "the operator does this
// LATER, it does not block the body", yet describing that tail is textually
// indistinguishable from depending on it — the gates scanned the whole file and
// excluded the plan anyway (live case: plan 2403's "operator's logged-in" inside
// exactly such a section, whose next sentence reads "the unit-test acceptance below is
// the cloud-drainable body"). Scoping past the tail is the structural read of the
// convention, not a heuristic softening: the section's contract IS "not part of the
// drainable body".
//
// SPANS, not one spliced string (review finding): both gate regexes have a bounded
// cross-newline window (`[\s\S]{0,40}` / `{0,30}`), so deleting a section and rejoining
// its neighbours with a single '\n' can make text that was never adjacent in the real
// plan adjacent enough to match — fabricating an exclusion in the false-POSITIVE
// direction, and (symmetrically) tearing a genuine straddling phrase apart in the
// dangerous false-negative one. Scanning each retained run separately cannot invent
// either adjacency.
//
// Fence state and heading depth both come from build-index-lib's shared literals
// (plan 2052/2083): a heading-shaped line inside a ``` fenced example — a plan quoting
// the convention, which real plans do — is not a section boundary.
export function closeoutTailSpans(body) {
  const spans = [];
  let cur = [];
  let dropDepth = null; // heading depth of the tail section currently being dropped
  let inFence = false;
  const flush = () => {
    if (cur.length) spans.push(cur.join('\n'));
    cur = [];
  };
  for (const line of body.split('\n')) {
    if (FENCE_DELIM_RX.test(line)) {
      // Tracked even inside a dropped tail — a fence opened there still governs the
      // lines that follow it. Never itself a heading.
      inFence = !inFence;
      if (dropDepth === null) cur.push(line);
      continue;
    }
    if (!inFence) {
      const h = HEADING_LEVEL_RX.exec(line);
      if (h) {
        const depth = h[1].length;
        if (dropDepth !== null && depth <= dropDepth) dropDepth = null; // section ended
        if (dropDepth === null && CLOSEOUT_TAIL_HEADING_RX.test(line)) {
          dropDepth = depth;
          flush();
          continue;
        }
      }
    }
    if (dropDepth === null) cur.push(line);
  }
  flush();
  return spans;
}

// The two gate reads, both over `closeoutTailSpans` — one place, so
// OPERATOR_GATE_RX and OPERATOR_INTERACTIVE_RX can never scan different scopes.
export function operatorGatedByText(body) {
  return closeoutTailSpans(body).some((span) => OPERATOR_GATE_RX.test(span));
}

// Human-readable reason for an operator-interactive exclusion — the matched
// marker (whitespace-collapsed, capped) so the closing skip-list says WHAT the
// operator must do. Returns null when no marker matches.
//
// Takes text and strips nothing itself: `operatorInteractiveReasonInBody` below is the
// body-scoped entry point parseDrainMeta uses, and other callers may pass text that is
// already scoped.
export function operatorInteractiveReason(content) {
  const m = content.match(OPERATOR_INTERACTIVE_RX);
  if (!m) return null;
  const marker = m[0].replace(/\s+/g, ' ').trim().slice(0, 50);
  return (
    `operator-interactive: needs the operator's live browser/session (matched "${marker}")` +
    '; if the plan needs no live operator: reword the line, stamp cloudExec: true through the spec pass, or stamp operatorGated: false'
  );
}

// First operator-interactive marker in any scannable span of `body`, as a reason
// string — the span-wise twin of operatorGatedByText. Null when no span matches.
export function operatorInteractiveReasonInBody(body) {
  for (const span of closeoutTailSpans(body)) {
    const reason = operatorInteractiveReason(span);
    if (reason) return reason;
  }
  return null;
}

export function cloudStampSilencesBrowserWords({ cloudExec, loop }) {
  return (
    cloudExec === 'true' &&
    String(loop ?? '')
      .trim()
      .toLowerCase() !== 'hitl'
  );
}

// Plan ids are read through `blockerIdsOfLine` (blocker-ids.mjs, plan 6923), the ONE reader the
// promoter in blocked-by-lib.mjs uses too, so the two cannot disagree about what a Blocked-by line
// names. plan 1836 parity: only EXTRACTION is shared; grounding stays separate on purpose. The
// lib grounds every id against a full id->folder corpus, which this oracle does not build (it reads
// only `ready/` and, on demand, the archive, for perf), so here an id no plan claims is treated as
// still blocking (the bare-id "009-common-services-backfill-v2" case in queue-drain.test.mjs has no
// matching plan file and must still classify as 'blocked'). The shipped-vs-closed content test
// (readArchivedIds below) is kept in sync with blocked-by-lib.mjs's `isShippedArchiveContent`; tests
// pin the two regexes identical.

// A Blocked-by clause that points at the operator rather than a sibling plan.
const BLOCKED_OPERATOR_RX = /operator|green-light|account|export|supply|decision/i;
// A Blocked-by value that explicitly declares NO upstream block — an informational
// "Blocked-by: none (…)" / "n/a" / bare-dash line on a ready/ plan. Without this,
// such a line falls through to `malformed` and the plan is conservatively excluded,
// silently vanishing from the drain (plan 407 was dropped this way).
const BLOCKED_NONE_RX = /^(none|n\/?a)\b|^[—–-]\s*$/i;
// A struck-then-annotated Blocked-by line whose CLEARED remainder is judged ONLY
// after ID extraction and the operator check have both already failed to find
// anything live in it (plan 2174 review fix, sonnet-review CONFIRMED finding). This
// must NOT be folded into BLOCKED_NONE_RX above: testing `^cleared\b` up front, before
// extraction ever runs, would wrongly admit a multi-blocker line whose FIRST clause
// clears but a LATER un-struck clause names a genuinely open blocker —
// "~~2123~~ CLEARED (spec-sweep) — 2123 landed. Still blocked by plan 2200." — since
// the whole classification block would short-circuit before blockerIdsOfBody
// ever sees the "plan 2200" reference. Checking it last, only once extraction+operator
// both come back empty, keeps that reference live.
const BLOCKED_CLEARED_RX = /^cleared\b/i;
// plan 2180: this stays a SEPARATE literal from blocked-by-lib.mjs's own
// `BLOCKED_BY_LINE_RE` on purpose (the same tandapp-sibling-adopt constraint as
// `ARCHIVE_COMPLETED_RX` below — this file cannot import blocked-by-lib.mjs), ported
// verbatim rather than merely widened: the prior single-line, bold-only
// `BLOCKED_BY_LINE_RX` (`content.match(...)`, non-global) read only the FIRST
// `**Blocked-by:**` line in a body, silently dropping a second line naming a
// genuinely open blocker — a real, if rare, shape (a spec-sweep/board-pass can leave
// a struck-then-cleared first line behind a second, un-struck line, `move-plan.mjs`'s
// own single-line-replace insertion can do the same). `blocked-by-lib.mjs`'s
// `blockedByLines`/`blockedByText` already join ALL such lines correctly (used by
// done-worktree.mjs's promoteWaitingBlocked and lint-stale-blocked.mjs), so this
// oracle adopts the SAME wider, global regex (accepts `>`-quoted and un-bolded forms
// too) instead of just adding `/g` to the narrower literal. Exported so a test can
// assert this stays byte-identical to blocked-by-lib.mjs's own `BLOCKED_BY_LINE_RE`
// — the two literals are independently maintained but must never drift apart.
// plan 2378 step 7: the trailing `:` / `**` delimiter is MANDATORY (the prior
// `(?=[:*\s]|$)` lookahead let a bare line-initial `Blocked-by ` + prose parse as a
// declaration — THIS oracle is what excluded plan 2378 as `malformed` on exactly that
// shape), and an optional parenthetical qualifier (`**Blocked-by (CLEARED):**`) is
// consumed before it so the 14 corpus plans using that form keep parsing. Full
// rationale on blocked-by-lib.mjs's copy; edit the two literals in lockstep.
export const BLOCKED_BY_LINE_RE =
  /^[ \t]*>?[ \t]*\*{0,2}Blocked-by(?:[ \t]*\([^)\n]*\))?(?:\*{1,2}:?|:\*{0,2})[ \t:]*(.*)$/gim;

import { CLOUD_ENV_RUNGS, CLOUD_ENV_TIERS } from './cloud-env-rungs.mjs';
export { CLOUD_ENV_RUNGS };

// The lane side of the admission gate (plan 2387, the other half of plan 2323):
// the CLI-flag-advertised `--env` LANES, table-driven the same way CLOUD_ENV_RUNGS
// tables the RUNG side. Each row is one legal `--env` CLI value and the highest
// rung rank a drain running that lane may admit. `trusted` (the flagless default,
// rank 0) is deliberately NOT a row here — it is the floor every lane admits, not
// a CLI value to validate — so this table only lists the lanes an operator can
// actually pass. Adding a hypothetical intermediate lane is one row here (its CLI
// value + rank) — `cloudEnvLaneRank` and the CLI's `--env` validation below both
// derive from it; neither needs an edit. `browser`'s rank is `Infinity`, not a
// literal max-of-today number (sonnet-review CONFIRMED finding on this same diff):
// browser is the TOP of the whole superset ladder by definition — it must admit
// every CLOUD_ENV_RUNGS rung, including one a later plan adds ABOVE today's
// highest rank, with no edit here. A finite literal (even one that happens to
// equal today's max rung rank) would silently re-exclude a future higher rung the
// moment CLOUD_ENV_RUNGS grew past it. WHY each lane sits where it does (the
// 2206/2269 WebKit-in-Full-egress proof, the 2241 Chromium-TLS evidence, and why
// no separate `webkitEnv` flag exists) is documented ONCE, on the CLOUD_ENV_RUNGS
// owner cloud-env-rungs.mjs — not restated here. Plan 5364: this table is DERIVED from
// CLOUD_ENV_TIERS (every tier above the implicit trusted floor); plan 2387's mirror-only
// constraint is retired; this file imports the module.
export const CLOUD_ENV_LANES = CLOUD_ENV_TIERS.filter((t) => t.rank > 0).map(({ value, rank }) => ({
  value,
  rank,
}));

// `lane` is `undefined` (the flagless trusted default) | 'full' | 'browser' — the
// literal `flags.env` value, validated against CLOUD_ENV_LANES by the CLI parser
// below. An unrecognized value (shouldn't reach here past that validation, but
// kept conservative) ranks as the trusted floor rather than throwing.
function cloudEnvLaneRank(lane) {
  if (!lane) return 0;
  const found = CLOUD_ENV_LANES.find((l) => l.value === lane);
  return found ? found.rank : 0;
}

// The set of exclude codes any CLOUD_ENV_RUNGS row can produce (excluding the
// `null` trusted-floor row) — derived once so selectEligible's "lifecycle, not
// blocked" membership check (below) never drifts from the table: a future rung
// automatically joins this set without a new `||` clause.
const CLOUD_ENV_EXCLUDE_CODES = new Set(CLOUD_ENV_RUNGS.map((r) => r.exclude).filter(Boolean));

// Find the rung for a plan's parsed `cloudEnv` value (already lower-cased by the
// caller), or `undefined` when it's absent/unrecognized (a typo, or the literal
// `trusted`) — both cases the pre-2323 behavior left ungated (read as the
// trusted floor). Returns `null` (not the rung) when the rung IS admitted by
// the lane, so callers can do a single truthy check for "should exclude".
function cloudEnvExclusion(cloudEnv, { lane }) {
  const rung = CLOUD_ENV_RUNGS.find((r) => r.value === cloudEnv);
  if (!rung || !rung.exclude) return null; // absent/unknown/trusted — never gated
  if (rung.rank <= cloudEnvLaneRank(lane)) return null; // lane admits it
  return rung;
}

// SOL_FULL_EGRESS_CLOUD_SUPPORTED (plan 3341): whether a `sol`-lane plan's codex
// transport is PROVEN to work in a Full-egress cloud env. MEASURED 2026-08-22
// (plan 3377, env env_01XtbDomijQ4uMBXXk7tQCBo, session cse_0156b66b6jFMCCyztNX8n8Hg):
// transport itself is fine (`codex exec` authenticates off the configured codex-auth secret and
// round-trips a probe prompt cleanly), but `~/.codex/config.toml` — the file that
// holds the `[projects...]`/`[hooks.state...]` trust entries — does not exist at
// all in the sandbox, only `auth.json`. With zero trust entries, codex's
// hook-driven context injection (the project + umbrella CLAUDE.md, the wiki page)
// fires untrusted and silently does nothing: both a positive and a negative
// control prompt came back NOT_IN_MY_CONTEXT.
//
// LIFTED 2026-08-22 (plan 3380), which fixed the cause and re-measured the same
// differential IN a full-egress drain sandbox. `ensureCodexProjectTrust` in
// scripts/gpt-review.mjs now seeds the missing `~/.codex/config.toml` with a
// `[projects."<main checkout>"] trust_level = "trusted"` entry, and
// `codexHookTrustArgs` passes `--dangerously-bypass-hook-trust` per invocation;
// BOTH halves are required (measured: either alone fires zero hooks). Controls on
// the fixed sandbox: inside the checkout the injected wiki page answered COUNT=419,
// a byte-identical prompt from outside it returned NOT_IN_MY_CONTEXT, and the
// pre-fix baseline returned NOT_IN_MY_CONTEXT — so injection is live and the trust
// state is what moves it. This constant governs ONLY the environment axis below
// (solEnvExclusion) — the lane gate is a SEPARATE axis (plan 3461 made `sol`
// drain-claimable in the claude pool; see EXEC_LANE_TABLE.sol in
// scripts/coord/claim-plan-lib.mjs), so flipping this constant lifts the environment
// refusal (and the more specific footnote a `--cloud --env full` render shows)
// without touching lane admission at all.
//
// The seeding is deliberately FAIL-OPEN (an unresolvable checkout, an unwritable home dir,
// a config that already trusts something else) — so "supported" here asserts the environment
// is CAPABLE, not that every future run is guaranteed injected. That asymmetry is safe
// because of the paragraph above: this constant routes nothing on its own, so a bootstrap
// that fails degrades to a dark-but-working codex seat, never to a plan being admitted
// somewhere it cannot run. A seat that must PROVE injection runs the differential control in
// docs/coord/rule-tiers.md § The multi-runtime mirroring problem rather than trusting this flag.
const SOL_FULL_EGRESS_CLOUD_SUPPORTED = true;

// solEnvExclusion (plan 3341): the `sol` lane's OWN environment ladder — driven off
// the SAME CLOUD_ENV_LANES rank the cloudEnv axis above uses (cloudEnvLaneRank),
// never a parallel ladder, per this plan's explicit instruction. It is deliberately
// NOT keyed off CLOUD_ENV_RUNGS the way cloudEnvExclusion is: that table answers
// "which cloudEnv rung does THIS PLAN'S OWN stamp need", and a `sol` plan carries no
// such stamp — what gates it here is which environment THIS DRAIN INVOCATION is
// running in, i.e. exactly the `lane` value cloudEnvLaneRank already ranks (0 =
// trusted/limited-egress, the flagless --cloud default; 1 = full/webkit; Infinity =
// browser). Ladder (operator-specified, plan 3341 item 4): LOCAL admits
// unconditionally (cloudOnly is false there, so this function is never even
// called); trusted cloud (rank 0) is a HARD, PERMANENT refusal — codex exec cannot
// reach api.openai.com from a trusted/limited-egress env at all, independent of the
// constant above; Full-egress-or-above (rank >= 1) is refused only behind
// SOL_FULL_EGRESS_CLOUD_SUPPORTED, because whether codex exec's hook-driven context
// injection (the project + umbrella CLAUDE.md + wiki page a `sol` dispatch needs)
// actually FIRES inside a full-egress sandbox is unproven — codex hook trust keys on
// the main checkout's `.codex/hooks.json` path plus a per-event content hash, and an
// UNTRUSTED hook fires SILENTLY rather than loudly, so a false "it worked" is the
// failure mode a probe must rule out before this constant can flip (see
// docs/coord/rule-tiers.md § The multi-runtime mirroring problem, roughly :65-84). Returns null when
// admitted, else an { exclude, excludeReason } pair in the same shape
// cloudEnvExclusion returns, so both feed the same downstream branch shape.
// The two exclude codes solEnvExclusion below can produce, named ONCE here so its return
// statements and SOL_ENV_EXCLUDE_CODES further down reference the SAME string rather than
// two independently-typed literals that could drift apart on a rename (plan 3341 review —
// mirrors CLOUD_ENV_EXCLUDE_CODES's derived-not-duplicated intent for the cloudEnv axis).
// Not table-derived the way CLOUD_ENV_EXCLUDE_CODES is: solEnvExclusion's two branches carry
// genuinely different guard shapes (an unconditional rank-0 refusal vs. a
// SOL_FULL_EGRESS_CLOUD_SUPPORTED-gated one), so folding them into a CLOUD_ENV_RUNGS-style
// iterable table would contort the logic for two branches with no shared shape to iterate —
// naming the two codes once and referencing them from both call sites removes the actual
// drift risk (a typo'd/renamed code silently falling out of sync) without that contortion.
const SOL_ENV_EXCLUDE_TRUSTED = 'sol-env-trusted';
const SOL_ENV_EXCLUDE_FULL_UNPROVEN = 'sol-env-full-unproven';

function solEnvExclusion(lane) {
  const rank = cloudEnvLaneRank(lane);
  if (rank === 0) {
    return {
      exclude: SOL_ENV_EXCLUDE_TRUSTED,
      excludeReason:
        "execModel: sol — needs codex exec's transport (reachability of api.openai.com), which a " +
        'trusted/limited-egress cloud env cannot reach at all; route to LOCAL or a full-egress ' +
        'cloud env instead (a full-egress env clears this environment axis since plan 3380, and ' +
        'sol is drain-claimable there since plan 3461)',
    };
  }
  if (!SOL_FULL_EGRESS_CLOUD_SUPPORTED) {
    return {
      exclude: SOL_ENV_EXCLUDE_FULL_UNPROVEN,
      excludeReason:
        'execModel: sol — Full-egress cloud codex transport is PROVEN WORKING (measured 2026-08-22, ' +
        'plan 3377) and hook-driven context injection was PROVEN DARK there, but plan 3380 fixed the ' +
        'cause (scripts/gpt-review.mjs seeds the missing ~/.codex/config.toml project-trust entry and ' +
        'passes --dangerously-bypass-hook-trust) and re-measured injection LIVE in a full-egress ' +
        'sandbox; this branch is therefore unreachable while SOL_FULL_EGRESS_CLOUD_SUPPORTED is true ' +
        'and survives only for a deliberate re-pin (see docs/coord/rule-tiers.md § The multi-runtime mirroring problem) ' +
        '— route to LOCAL for now',
    };
  }
  return null;
}

// SOL_ENV_EXCLUDE_CODES (plan 3341): the two exclude codes solEnvExclusion can
// produce — mirrors CLOUD_ENV_EXCLUDE_CODES's role for the cloudEnv axis, so
// selectEligible's "lifecycle, not blocked" membership check below never drifts
// from this ladder either. DERIVED from the two named constants above, not a second
// pair of hand-typed literals (plan 3341 review).
const SOL_ENV_EXCLUDE_CODES = new Set([SOL_ENV_EXCLUDE_TRUSTED, SOL_ENV_EXCLUDE_FULL_UNPROVEN]);

// `~~struck text~~` spans in a Blocked-by line are semantically DELETED prose — a
// spec-sweep / board-pass "clears" a stale blocker by striking it through rather than
// erasing it (plan 2174). Strip every such span before classification so a struck
// plan id can never feed blockerIdsOfBody (which would resurrect the plan-1819
// archived-blocker path with noisy `staleBlockedBy` warnings) and a struck bare-id
// line's remainder is judged on its own, un-struck text instead of being counted as
// unparseable. Any UN-struck plan reference in the remainder still extracts normally
// and still blocks — this only removes what the author already marked as deleted.
export const STRIKETHROUGH_RX = /~~[^~]*~~/g;
function stripStrikethrough(text) {
  return text.replace(STRIKETHROUGH_RX, ' ').trim();
}

// The raw **Blocked-by:** line text(s), ALL matched lines joined by ' ' (mirroring
// blocked-by-lib.mjs's `blockedByText`, plan 2180), or null when the plan carries no
// such line at all. Shared by parseDrainMeta and readReadyMetas's archive-scan
// pre-check below (plan 1819 review fix) so the two can never disagree about what
// counts as "this plan has a Blocked-by line". Joining (rather than reading only the
// first match) means a second Blocked-by line naming a still-open blocker is never
// invisible to classification just because an earlier line already cleared.
//
// Takes the BODY, never raw content (plan 2368 — same frontmatter-shadow class as the
// banner parses): the `^`-anchored per-line regex used to scan the frontmatter too, so
// a `summary:` written as a YAML block scalar containing a line starting "Blocked-by:"
// was picked up as the plan's own Blocked-by clause and wrongly excluded it as
// cross-plan-blocked. Both callers pass a `stripFrontmatter`ed body.
//
// plan 2446: also scoped to `closeoutTailSpans` — a `**Blocked-by:**` line inside a
// close-out tail declares a dependency of the deferred operator-local follow-up, not
// of the drainable body (same split-don't-sink reading this file's own
// operatorGatedByText/operatorInteractiveReasonInBody already apply, plan 2368).
// Splicing the retained spans back into one string is safe for THIS regex only
// (single-line-anchored, no cross-newline window) — unlike the two operator-gate
// regexes, which is why closeoutTailSpans returns spans rather than one string.
// blocked-by-lib.mjs applies the identical rule; it imports THIS function (plan
// 2446) plus tailOnlyBlockedByLines below (plan 2543) rather than keeping either as
// an independent copy — the tandapp-adopt constraint is one-directional (queue-
// drain.mjs cannot import FROM blocked-by-lib.mjs, see BLOCKED_BY_LINE_RE above),
// not mutual, so blocked-by-lib.mjs importing FROM this already-adopted module is
// safe and is exactly the pattern it already uses for closeoutTailSpans. Only
// `BLOCKED_BY_LINE_RE` itself stays a ported literal, pinned byte-identical by
// blocked-by-lib.test.mjs. Exported (plan 2543) for that import; callers in THIS
// file that scan the same body twice (parseDrainMeta) compute it once and pass the
// result to extractBlockedByLine/tailOnlyBlockedByLines instead of recomputing.
export function tailScopedBody(body) {
  return closeoutTailSpans(body).join('\n');
}
// plan 2543 review fix: named `…QD` (not the bare `rawBlockedByLines` blocked-by-lib.mjs
// already exports) so the two are never mistaken for a SHARED helper that quietly needs
// to stay in lockstep — they aren't shared, by the same one-directional tandapp-adopt
// constraint as `BLOCKED_BY_LINE_RE` above: this one-liner scans over THIS file's own
// ported `BLOCKED_BY_LINE_RE` copy, blocked-by-lib.mjs's scans over ITS OWN copy, and
// the two literals (not this loop) are what a cross-module test pins byte-identical.
// Not new duplication either: before this plan, the identical 3-line matchAll+trim loop
// was already written out THREE separate times inline in this file (once in
// extractBlockedByLine, twice in tailOnlyBlockedByLines) — this factors those three
// copies into the one function below, it does not introduce a new cross-file copy.
function rawBlockedByLinesQD(text) {
  const out = [];
  for (const m of text.matchAll(BLOCKED_BY_LINE_RE)) out.push(m[1].trim());
  return out;
}
// Takes the ALREADY tail-scoped body (tailScopedBody's output), not raw body — the
// caller computes it once and threads it here and into tailOnlyBlockedByLines below
// (plan 2543) instead of each callee re-deriving it from body.
function extractBlockedByLine(scopedBody) {
  const lines = rawBlockedByLinesQD(scopedBody);
  return lines.length ? lines.join(' ') : null;
}

// plan 6923: the plan ids a body's Blocked-by line(s) name, read PER LINE through the shared reader
// (struck spans removed first), then concatenated and deduplicated in order. Per line, never on
// joined text: the leading-id case and the `unblock:` cut both need one line at a time. Feeds ONLY
// id extraction; the none/operator/cleared checks and every message keep the raw `blockedBy` text.
function blockerIdsOfBody(scopedBody) {
  const ids = [];
  for (const line of rawBlockedByLinesQD(scopedBody)) {
    for (const id of blockerIdsOfLine(stripStrikethrough(line))) {
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

// plan 2446: the tail-scoping's unsafe direction (a real blocker mis-parked in a
// close-out tail silently never gates) is answered with VISIBILITY, not silence — a
// `**Blocked-by:**` line present in the raw body but dropped by the tail scope above
// is surfaced as a loud per-plan note (`tailBlockedBySkipped` on the returned meta,
// carried into the oracle JSON the same way `staleBlockedBy` already is) instead of
// vanishing. Multiset diff (not a plain array subtract) so a line duplicated
// verbatim both inside and outside a tail is still counted correctly on each side.
// Exported (plan 2543) so blocked-by-lib.mjs imports this instead of keeping an
// independent copy of the same multiset-diff — see tailScopedBody above.
// `scopedBody` defaults to a fresh tailScopedBody(body) call so an external caller
// (blocked-by-lib.mjs, or a test) can still call this with just `body`; a caller
// that already computed it (parseDrainMeta) passes it to skip the recompute.
export function tailOnlyBlockedByLines(body, scopedBody = tailScopedBody(body)) {
  const all = rawBlockedByLinesQD(body);
  if (all.length === 0) return [];
  const retained = rawBlockedByLinesQD(scopedBody);
  const remaining = new Map();
  for (const l of retained) remaining.set(l, (remaining.get(l) || 0) + 1);
  const out = [];
  for (const l of all) {
    const n = remaining.get(l) || 0;
    if (n > 0) remaining.set(l, n - 1);
    else out.push(l);
  }
  return out;
}

// --- pure: per-plan metadata --------------------------------------------------

// Parse one plan file's coordination metadata. `filename` is the basename
// (e.g. "231-Other-autonomous-ready-queue-drain.md"); `content` is its body.
//
// exclude is the gate decision: null (eligible) | 'operator' | 'blocked' |
// 'blocker_archived_unshipped' | 'malformed' | 'cloud'. operator-gating (body
// language) takes precedence over a Blocked-by line, since a ready/ plan can be
// operator-gated without ever having been filed into waiting-operator/ (e.g. 221).
//
// `cloudOnly` (plan 1781): when true (the CLI's --cloud mode), a plan not
// explicitly stamped `cloudExec: true` is excluded FIRST (exclude='cloud'),
// ahead of every other gate — in the cloud, cloud-safety is the primary
// admission question. Off by default, so the local drain's selection is
// byte-identical to the pre-1781 behaviour.
//
// `archivedIds` (plan 1819, narrowed to shipped-only by plan 1836): a Set of plan-id
// STRINGS (e.g. "1760") found under `docs/superpowers/plans/archive/` AND carrying the
// `**Status:** ✅ COMPLETED` stamp — precomputed once by the caller (readReadyMetas) so
// this function stays pure (no fs read here). Defaults to an empty Set, so omitting it
// is byte-identical to pre-1819 behaviour (every plan-shaped Blocked-by excludes, as
// before).
// `archivedUnshippedIds` (plan 2496): the sibling Set — plan-id STRINGS found under
// `archive/` WITHOUT the shipped stamp (🗄️ SUPERSEDED, abandoned, or no terminal
// `**Status:**` line at all). Disjoint from `archivedIds` by construction (readArchivedIds
// below partitions one archive/ scan into the two sets). Used ONLY to give the
// archived-but-not-shipped case its own named exclude reason
// (`blocker_archived_unshipped`) instead of falling into the same generic 'blocked'
// bucket as a blocker that is simply still open in ready/ — see the classification
// block below. Defaults to an empty Set, so omitting it is byte-identical to
// pre-2496 behaviour (such a blocker still excludes, just under the older generic
// 'blocked' reason).
// `batchHeldBy` (plan 2459 Task 2): a Map of plan-id STRING -> the slug of the RUNNABLE
// batch holding it (batch-paths.mjs's readRunnableBatchMembers), precomputed once by
// readReadyMetas — same shape as archivedIds above. Defaults to an empty Map, so
// omitting it never gates (byte-identical to pre-2459 behaviour).
// `lane` (plan 1925, superset since plan 2003; extended 2250/2313; generalized to
// a data-driven RUNG ladder by plan 2323, and to a data-driven LANE table by plan
// 2387): the single CLI-advertised `--env` lane value (`undefined` | 'full' |
// 'browser') gating the `cloudEnv` axis, applied via `cloudEnvExclusion`/
// `cloudEnvLaneRank`. Inert without `cloudOnly` (the axis routes between CLOUD
// environment kinds only). Which rungs each lane admits, and why, lives on the
// `CLOUD_ENV_RUNGS` table above; which CLI values are legal lanes, and their
// ranks, lives on `CLOUD_ENV_LANES` — the single places that rationale is written.

// THE plan-basename id shape (plan 3111 round-3 findings 4/5/6 — CONFIRMED by three angles).
// `\d{3,}-(?=[A-Za-z])`: accepts 4-digit ids (plan 1000+) while keeping a full-date legacy plan
// ("2026-05-16-…") id-less (plan 1002) — the same discipline `ORIGIN_EXECUTED_BRANCH_RXS` below
// applies to BRANCH names, and the two must agree by construction: this module derives a plan's id
// from its FILENAME and the branch id from origin's HEADS, then compares them. Exported because
// `plan-adopt-branch.mjs` needs exactly this predicate to decide whether a plan it is about to
// stamp is one the origin map can even represent — round 2 gave it a local copy of this regex,
// which is a fourth spelling of a rule that must never have two. Change it here and every
// consumer follows.
export const PLAN_BASENAME_ID_RX = /^(\d{3,})-(?=[A-Za-z])/;

export function parseDrainMeta(
  filename,
  content,
  {
    cloudOnly = false,
    adoptHeadSha = null,
    requestedLane: rawRequestedLane = 'claude',
    lane = undefined,
    archivedIds = new Set(),
    archivedUnshippedIds = new Set(),
    batchHeldBy = new Map(),
    // plan 2543 review fix: readReadyMetas' needsArchiveCheck pass already computes
    // this exact plan's tail-scoped body (to decide whether its Blocked-by line names
    // a plan id) before calling parseDrainMeta for the SAME content — without this,
    // parseDrainMeta always re-derives it from scratch, so the corpus scan below still
    // ran closeoutTailSpans twice per ready/ file, the exact cross-function duplication
    // this plan's own comment at readReadyMetas flagged but left unfixed. Optional and
    // unvalidated against `content` (like `archivedIds` above, callers are trusted) —
    // omitted by every OTHER caller (direct parseDrainMeta calls in tests, etc.), which
    // fall back to computing it themselves exactly as before.
    precomputedScopedBody = null,
    // plan 2678: the optional one-level category subfolder this plan sits in below its
    // status folder (`ready/infra/…` → `'infra'`), or null when flat. Carried purely so
    // `toItem` can emit the plan's REAL path — the drain reads that path to open the file.
    category = null,
    // plan 3962 P1: the cloudRepos axis's valid-key set, supplied by the CALLER (main()
    // derives it from coord.config.json's `cloudRepos` rows; direct callers/tests supply
    // their own) — this module carries no project registry of its own. Default `[]` means
    // every cloudRepos token is unknown and gets dropped, the same as an unconfigured repo.
    validCloudRepoKeys = [],
  } = {},
) {
  const base = filename.replace(/\.md$/, '');
  const idM = base.match(PLAN_BASENAME_ID_RX);
  const id = idM ? Number(idM[1]) : Infinity;

  // Frontmatter-shadow guard (plan 2360): a plan's YAML `summary:` can quote a
  // banner verbatim (SEED-WRITE — plan 723 — or, as of this round, Cost
  // forecast), so BOTH banner parses below scan the BODY, never the leading
  // frontmatter block. Computed once and threaded through — stripFrontmatter
  // is a cheap line-split, but re-running it twice per plan scanned across the
  // whole ready/ pool is pure duplicated work for no benefit (review finding).
  const body = stripFrontmatter(content);

  // THE shared seed-banner parse (build-index-lib.mjs, plan 1324) — the same
  // single authority docs/INDEX.md renders from, so the oracle and the INDEX
  // bullet can never disagree about a banner (the 2026-07-02 1278/1282 drift).
  // 'yes' | 'no' | 'maybe' | null; null = banner missing, which isSeedWrite
  // below still treats conservatively as seed-write (it sorts with the 🟥
  // group) — the one deliberate divergence from the 🟩 display default,
  // documented at readSeedMarker.
  const seedWrite = readSeedWriteValue(content, body);

  // plan 2543: computed once (or reused from the caller via precomputedScopedBody
  // above) and threaded through both calls below (extractBlockedByLine needs the
  // scoped body; tailOnlyBlockedByLines needs both the raw and the scoped body to
  // diff) instead of each independently re-deriving it from `body` — halves the
  // closeoutTailSpans work per plan in this hot corpus-scanning path.
  const scopedBody = precomputedScopedBody ?? tailScopedBody(body);
  const blockedBy = extractBlockedByLine(scopedBody);
  // plan 2174: computed once here (not per-branch) so the classification block below
  // never has to call stripStrikethrough twice on the same string (sonnet-review
  // simplification finding) — `null` when there is no Blocked-by line at all.
  const strippedBlockedBy = blockedBy ? stripStrikethrough(blockedBy) : null;
  // plan 2446: a loud note (never a gate) for a **Blocked-by:** line the tail scope
  // above dropped — see tailOnlyBlockedByLines. `null` when nothing was dropped.
  const tailSkipped = tailOnlyBlockedByLines(body, scopedBody);
  const tailBlockedBySkipped = tailSkipped.length
    ? `close-out-tail Blocked-by line(s) NOT counted toward the drainable body (plan 2446): ${tailSkipped.join('; ')}`
    : null;

  // Primary match: the 💰-anchored banner line. Fall back to the pre-2360
  // loose phrase match ONLY when no anchored banner line exists anywhere in
  // the body — scoped to the body too (review finding: the fallback used to
  // still scan raw `content`, so a legacy plan with no real banner but a
  // frontmatter `summary:` mentioning the phrase was still shadowed via this
  // path), so pre-banner-era legacy plans keep parsing by the same rule, just
  // never against metadata.
  const cost = costFromBody(body);

  // Operator-gating (plan 2368 — two changes, both in the frontmatter-shadow class
  // plan 2360 opened):
  //
  // 1. SCOPE. Both regexes scan the body's `closeoutTailSpans` — no frontmatter, no
  //    close-out tails — never raw `content`. Before this, a frontmatter `summary:`
  //    combining "operator" with a "suppl*" word inside OPERATOR_GATE_RX's 40-char
  //    window (which crosses newlines, so it can even span frontmatter→body) silently
  //    dropped the plan from BOTH drain lanes, and a `split-don't-sink` close-out tail
  //    marked its own drainable body undrainable (live: 2403). See
  //    stripCloseoutTailSections for why the tail scope-out is structural.
  //
  // 2. A DECLARED-INTENT STAMP beats the text heuristic. `operatorGated: false` in
  //    frontmatter means "this plan needs no operator" even if its prose *describes*
  //    operator-gating; `operatorGated: true` forces the gate on. This stamp
  //    separates a plan that NEEDS an operator from one that TALKS ABOUT
  //    operator-gating — plan 2368's own Background sentence quotes the gate
  //    phrases to describe the defect, i.e. writing down what the bug is trips the
  //    bug, and no amount of regex narrowing fixes that class.
  //
  //    Deliberately NOT done: stripping fenced/inline-code and double-quoted spans
  //    before scanning (the middle option in 2368's scope list). It reads well for
  //    OPERATOR_GATE_RX but is a FALSE-NEGATIVE hazard for OPERATOR_INTERACTIVE_RX in
  //    the dangerous direction: real plans that genuinely need the operator's browser
  //    write the tool name in backticks (`claude-in-chrome`), so code-span stripping
  //    would let operator-dependent plans into an unattended drain. A wrong stamp is
  //    at least a deliberate, auditable act; a silently-stripped span is not.
  //
  //    `false` suppresses BOTH gates, the interactive one included — that is the point
  //    (this plan's own prose trips both), but it means the stamp asserts "no
  //    live-session dependency either", a stronger claim than it looks. So it is
  //    SURFACED on the meta (and from there into the oracle JSON via toItem) rather
  //    than applied silently: a wrong stamp reads as `operatorGated: "false"` beside a
  //    plan a human can check, instead of a plan that inexplicably drains (review
  //    finding). Nothing writes this key today; the runbook records that it is a
  //    deliberate per-plan act.
  //
  // 3. CLOUD STAMP (plan 7011). `cloudExec: true` silences the browser reader unless
  //    the plan says `loop: hitl`. Keep the skipped reason on the meta and oracle item
  //    for audit. The gate reader still checks for operator-supplied inputs or decisions.
  const operatorGatedFm = readFrontmatterScalar(content, 'operatorGated');
  const operatorGatedStamp = operatorGatedFm ? operatorGatedFm.toLowerCase() : null;
  const operatorGated =
    operatorGatedStamp === 'false'
      ? false
      : operatorGatedStamp === 'true' || operatorGatedByText(body);
  const browserWordsReason =
    operatorGatedStamp === 'false' ? null : operatorInteractiveReasonInBody(body);

  // Plan-lifecycle stage/execModel gates (plan 1292). These are read from the
  // YAML FRONTMATTER ONLY — never the filename. The `NNNN-FABLE-…` filename
  // segment (work item 4b) is a display convenience for the operator's file
  // tree; the frontmatter `execModel:`/`stage:` fields are the single source of
  // truth the drain enforces. readFrontmatterScalar returns '' when the
  // frontmatter block or key is absent (and strips a trailing YAML inline
  // comment — plan 1292 bugfix: a raw readFrontmatterKey read left a comment,
  // e.g. plan 1015's `execModel: fable # umbrella tracker…`, embedded in the
  // value, so it never equalled the bare 'fable' this gate compares against and
  // the plan silently escaped the fable exclusion), which we normalize to null
  // below.
  //
  // Grandfather (must hold, per the plan's Conventions): a plan minted before
  // this gate landed has no `execModel`/`stage` fields at all — absent execModel
  // reads as the claude lane (eligible; 'sonnet' before plan 4551) and absent stage is
  // treated as 'specced'
  // (eligible), so the existing ready/ pool is never bounced by this change.
  // plan 5730: stage / execModel / specReview / specReviewBy / cloudExec are lifecycle facts, read
  // through the typed plan record (same `|| null` semantics; the drain adds its own lowercasing).
  const record = readPlanRecord(content, { basename: filename });
  const execModelFm = record.execModel;
  const execModel = execModelFm ? execModelFm.toLowerCase() : null;
  // execLaneInfo / execLaneMalformed (plan 3341): resolveExecLane throws on an
  // unrecognized execModel value BY DESIGN — the whole point of a fail-closed
  // lookup is that a typo can never silently fall into the claude pool. But
  // letting that throw escape here would crash the WHOLE ready/ scan over one
  // plan's typo — the exact "one bad plan takes down every other plan's
  // selection" failure mode the malformed-Blocked-by handling below (and
  // cloudEnv's unrecognized-value handling above) both deliberately avoid.
  // Caught once, right where execModel is read, into a `null`-on-bad-value pair
  // the exclude chain below consumes — the malformed branch excludes THIS plan
  // only, conservatively, same as an unparseable Blocked-by line does.
  let execLaneInfo = null;
  let execLaneMalformed = null;
  try {
    execLaneInfo = resolveExecLane(execModel);
  } catch (err) {
    execLaneMalformed = err && err.message ? err.message : String(err);
  }
  const stageFm = record.stage;
  const stage = stageFm ? stageFm.toLowerCase() : null;
  const specReview = record.specReview;
  // plan 4202: the provenance-of-the-spec-pass axis (plan 3943/3004) — read here so the
  // shared gate below (specReviewGateErrorFromValues) can refuse a real specReview sha
  // stamped with specReviewBy: undeclared the same way the claim gate already does.
  const specReviewBy = record.specReviewBy;
  // plan 1781: the cloud-safety axis. Read from frontmatter ONLY (like execModel/
  // stage). 'true' | 'false' | null (absent — never stamped). In --cloud mode
  // anything but an explicit 'true' is excluded (see the gate below); off-cloud
  // the value is carried for reporting but gates nothing.
  // plan 2421 (sonnet-review fix [2]): the ONE normalization — read ONCE via the shared
  // readCloudExecStamp (the richer enum: 'true' | 'false' | 'unset' | 'no-frontmatter' | a
  // verbatim-lowercased typo). `cloudExec` (this function's own exclusion-gate value, and every
  // caller's pre-existing null-means-absent contract) is DERIVED from it rather than an
  // independent second readFrontmatterScalar call + frontmatter-fence rescan — the two-read
  // shape review found here duplicated the exact same parse this line already does.
  const cloudExecStamp = record.cloudExec;
  const cloudExec =
    cloudExecStamp === UNSET || cloudExecStamp === NO_FRONTMATTER ? null : cloudExecStamp;
  const browserWordsSilenced =
    browserWordsReason && cloudStampSilencesBrowserWords({ cloudExec, loop: record.loop })
      ? browserWordsReason
      : null;
  const interactiveReason = browserWordsSilenced ? null : browserWordsReason;
  // plan 1925 (values extended by plans 2250/2313): the cloud ENV-routing axis.
  // 'trusted' | 'full' | 'webkit' | 'browser' | null (absent — reads as trusted,
  // the stamp-tool contract). Only the literal ladder values route upward; any
  // other value (explicit 'trusted', a typo) stays in the trusted pool — the
  // same stall-not-damage failure mode an unstamped cloudExec has. Gates only
  // under cloudOnly; carried for reporting otherwise.
  const cloudEnvFm = readFrontmatterScalar(content, 'cloudEnv');
  const cloudEnv = cloudEnvFm ? cloudEnvFm.toLowerCase() : null;
  // The rung this plan's cloudEnv is excluded by, given the CURRENT `lane` value
  // — `null` when the lane admits it (or cloudEnv is absent/unrecognized).
  // Computed once here (not per-branch) for the same reason `strippedBlockedBy`
  // is precomputed above: the gate below and this value must never re-derive
  // independently.
  // plan 3111's adopt stamp, read here (hoisted by plan 4255) because the land-phase axis below
  // needs it before the cloudEnv rung is computed. See the plan-3111 comment further down.
  const adoptBranch = readFrontmatterScalar(content, 'adoptBranch') || null;
  // plan 4255 (S1): the LAND-PHASE axis. A `/cloud-land` hand-off (cloud-land-lib.mjs) stamps
  // `landCloudExec: true` on a plan whose branch is BUILT, reviewed and pushed.
  // `landHandoff` is true only for a COMPLETE hand-off — the carrier, the adopt stamp AND the
  // hand-off note — and then the taker lands the branch, never re-executes the plan
  // (`item.landOnly`). `landPhaseAdmit` is the narrower case where the carrier is the ONLY thing
  // letting the plan into a cloud drain (cloudExec is not 'true'); selectEligible then also
  // requires the branch to actually be on origin, so a vanished branch can never turn into a
  // from-scratch cloud execution of a plan whose build needs the local box.
  const landHandoff = isLandHandoff(content, adoptBranch);
  const landPhaseAdmit = cloudOnly && cloudExec !== 'true' && landHandoff;
  // plan 4398 C1: a plan the cloud will not land — a completed hand-off stamped
  // `landCloudExec: false` by hand (review 5f6704 / 4e97de: plan 4342's flip) — was taken by
  // nothing: the local drain dropped it for its `cloudExec: true`. In a LOCAL view it is a
  // land-only entry — its build is done and pushed on `adoptBranch` — which queue-drain local view
  // admits. Review ee9610: the flip requires a COMPLETED hand-off (cloud-land-lib's cloudWontLand),
  // never a bare `landCloudExec: false` beside an adoptBranch that may name a half-built branch.
  // plan 5282: the bounce-cap and fit-route causes are retired — a stale `landBounces:` or fit note
  // no longer keeps a plan from a cloud drain (cloudWontLand ignores both).
  const cloudHandbacksHere = cloudHandbacksExhausted(content);
  const cloudWontLandHere = cloudWontLand(content, adoptHeadSha);
  const localLandOnly = !cloudOnly && Boolean(adoptBranch) && cloudWontLandHere;
  // Every completed land hand-off routes to the full environment.
  const routedCloudEnv = landHandoff ? 'full' : cloudEnv;
  const cloudEnvRung = cloudOnly ? cloudEnvExclusion(routedCloudEnv, { lane }) : null;
  // solEnvRung (plan 3341): the sol lane's OWN environment refusal (see
  // solEnvExclusion above) — `null` when admitted (every LOCAL invocation,
  // where cloudOnly is false, never reaches this) or when the plan isn't a
  // `sol`-lane plan (`execLaneInfo` is null on a malformed execModel, guarded
  // here too — that case excludes earlier via `execLaneMalformed` instead).
  // Precomputed once for the same reason cloudEnvRung is: the gate below and
  // this value must never re-derive independently.
  const solEnvRung =
    cloudOnly && execLaneInfo && execLaneInfo.needsCodexTransport ? solEnvExclusion(lane) : null;
  // requestedLane (plan 3341, canonical since plan 4551): the lane the drain asks for, through
  // the one canonicalizer, so a caller passing the legacy `sonnet` / `fable` gets the claude
  // pool. `sol` is never requestable here — no --lane sol exists, and plan 3461 deliberately
  // did not add one (see the requestedLane comment above): a `sol` plan is lane-agnostic and
  // rides the claude pool.
  canonicalExecLane(
    ['sonnet', 'fable'].includes(String(rawRequestedLane).trim().toLowerCase())
      ? 'claude'
      : rawRequestedLane,
  );
  // plan 4551: the claude lane's run-time dispatch verdict, read off the plan body here (the
  // one place the body is in hand) and carried to `toItem`, so every eligible claude-lane item
  // tells the drain whether it may go whole to one Sonnet worker or stays orchestrator-held.
  // Null for a non-claude lane (and for a malformed execModel, which is excluded anyway).
  const dispatch =
    execLaneInfo && execLaneInfo.dispatchVerdict ? claudeLaneDispatch({ body: content }) : null;
  // plan 2577: the extra-repo axis — which registered repos beyond vetapp the drain must
  // clone to work this plan (`cloudRepos: hobby-main`). SURFACED, never GATED (decision
  // D4): the oracle cannot see which secrets a given drain environment holds, and a lane
  // flag whose value would be identical on all four routines buys nothing — so the
  // capability check belongs where the environment is actually visible, in the drain
  // session at runtime, before it claims. Parsed non-strict: an unknown key is dropped
  // rather than thrown, because one typo in one plan body must never take the whole
  // selection down (the same report-don't-die posture cloudEnv's unrecognized values get).
  const cloudRepos = parseAndValidateTokenList(
    readFrontmatterScalar(content, 'cloudRepos'),
    validCloudRepoKeys,
  );
  // plan 3111: the adopt-hand-off axis — the branch a taker must CONTINUE rather than restart,
  // written by scripts/plan-adopt-branch.mjs at every entry into ready/ and read here so
  // selectEligible's carve-out (see its `gated` block) can match it against what origin carries.
  // Parsed unconditionally (not only under cloudOnly) so a non-cloud caller still SURFACES it on
  // the item — the stamp is the plan's own declaration that a branch exists to inherit, and the
  // local drain driver hands the same adopt instruction to its worker (drain-run.mjs). Empty
  // string ⇒ null, matching every other optional scalar on this record.
  // (`adoptBranch` itself is read above, beside the cloudEnv axis — plan 4255 needs it there.)
  // plan 2328: the operator priority stamp — `priority: high` (stamped via edit-plan.mjs,
  // spec 2026-07-24). It is a SORT key only (first key in selectEligible, ahead of the
  // 🟩/🟥-cost-id chain) — it never gates: an excluded priority plan stays excluded, and the
  // pause-on-unknown-cost behaviour is untouched.
  // plan 2520: three legal tiers now — `high` / `medium` / `low`, `medium` the DEFAULT (byte-
  // equivalent to unstamped). `priorityTier` feeds the sort comparator's 3-way split below;
  // `priority` (the pre-2520 boolean the oracle JSON's `item.priority` field and every OTHER
  // consumer already key on) stays a `high`-only flag, byte-identical to before — routed through
  // the ONE shared normalization (build-index-lib.mjs) so this can never re-drift from the INDEX
  // ⚡ marker / board row flag / done-worktree's queue-priority check again.
  const priorityTier = readPriorityTier(content);
  const priority = priorityTier === 'high';
  // plan 8131: true only for a `high` tier whose `priorityBy:` stamp is valid (attributed). A
  // malformed, absent, medium/low or unattributed value is never valid, so applyOverlapInFlight
  // waives the file-overlap stamp for exactly the attributed-high case and nothing else.
  const priorityValid = priority && priorityStampProblem(content) === null;
  const mailCloseout = isMailCloseoutPhase(content);
  // Same shared gate move-plan.mjs's assertSpecReviewOk uses (build-index-lib.mjs;
  // plan 1292 bugfix — this used to be an inline `stage === 'stub' && !specReview`
  // compare that couldn't drift from move-plan's rule, and now literally can't).
  // Calls the FromValues variant (not specReviewGateError) — stage/specReview
  // are already parsed above for this record, so this avoids re-parsing the
  // same content's frontmatter a second time just to run the gate.
  const specGateMsg = specReviewGateErrorFromValues(
    stage,
    specReview,
    filename,
    'queue-drain: excluding',
    { specReviewBy },
  );
  // plan 4202: which of the two lifecycle gates specGateMsg actually fired — 'stub' (no
  // spec-pass at all) or 'provenance' (a spec-pass ran, but of undeclared provenance) —
  // so the exclude code below can tell the operator which fix applies, rather than
  // collapsing both into the older 'stub' code (specReviewGateCode is the SAME
  // classification specReviewGateErrorFromValues is built on, so the two cannot drift).
  const specGateCode = specReviewGateCode(stage, specReview, specReviewBy);

  // exclude is the gate; excludeReason is a human string surfaced in the drain's
  // closing skip-list (plan 443). Precedence (first match wins): in --cloud mode the
  // cloudExec gate is checked FIRST (plan 1781 — cloud-safety is the primary cloud
  // admission question), then the cloudEnv routing gate (plan 1925/2003 — the
  // trusted lane is a strict subset that excludes cloudEnv: full; the full lane is
  // a superset that excludes nothing on this axis); then operator-gating language,
  // then operator-interactive markers, then the stage/execModel gates, then a
  // Blocked-by line.
  let exclude = null;
  let excludeReason = null;
  // plan 1819: set when a Blocked-by line names a plan that turns out to be
  // archived (stale line, plan stays eligible) — see the branch below. Surfaced
  // on the returned meta (and from there into the oracle JSON via toItem) so a
  // sweep/human can clean the body; null in every other case.
  let staleBlockedBy = null;
  // plan 2556: set ONLY on a plan the batch hold excludes — `{ slug, otherwise }`,
  // where `slug` is the holding batch and `otherwise` is what this plan would have
  // been excluded for BUT FOR the hold (`null` meaning "otherwise eligible"). Null on
  // every plan the hold does not touch.
  //
  // Both halves are load-bearing for selectEligible's runnableBatches pass:
  //   • `otherwise` — the batch gate sits ABOVE Blocked-by in the chain (deliberately:
  //     a hold names an alternative claim path, not an upstream dependency), so
  //     `exclude === 'batch'` alone does NOT prove a member is runnable. A member that
  //     is BOTH batch-held and blocked-by an open upstream reports 'batch' and would
  //     otherwise read as ready to train. Every gate ABOVE the batch position (cloud,
  //     cloudEnv, operator, lane, stub) needs no equivalent probe: a plan failing one
  //     of those never reaches this branch at all, which is what makes runnableBatches
  //     automatically lane- and cloud-correct under every flag combination.
  //   • `slug` — batch-paths.mjs resolves a (data-error) double listing first-match-
  //     wins, so on a malformed roster only ONE batch actually holds the member.
  //     Carrying the winner lets the runnableBatches pass honour that same tiebreak
  //     instead of reporting BOTH batches runnable off a bare `exclude === 'batch'`.
  let batchHold = null;

  // The Blocked-by classification, extracted (plan 2556) so the batch branch can ask
  // "what would this member be excluded for but for the hold?" without a second,
  // drifting copy of the same ladder. Closes over the already-computed `blockedBy` /
  // `strippedBlockedBy` / archive sets; pure, no fs. Callers decide what to do with
  // the result — the batch branch keeps only `.exclude`, the Blocked-by branch adopts
  // all three fields, which is exactly the pre-2556 behaviour of each.
  const classifyBlockedBy = () => {
    // plan 2174: the guard tests RAW `blockedBy` truthiness (a Blocked-by line exists
    // at all), never `strippedBlockedBy` — a bare struck-only line ("~~2123~~") strips
    // to an EMPTY string, which is falsy; guarding on the stripped value would skip
    // this whole block and silently leave `exclude = null` (eligible) for a line that
    // is genuinely unparseable, the dangerous direction. Classification itself still
    // runs on the STRIPPED remainder (struck spans deleted, computed once above
    // alongside `blockedBy`) — a struck plan id must not resurrect as a blocker.
    // `blockedBy` stays the raw original for every message below, so the reader sees
    // exactly what the plan body says.
    //
    // plan 2180 review fix: id-extraction runs BEFORE the BLOCKED_NONE_RX check now
    // (previously the outer guard tested the whole joined text against
    // BLOCKED_NONE_RX first — `^(none|n\/?a)\b`, start-anchored only — so a joined
    // multi-line Blocked-by whose FIRST line is an explicit "none" idiom made the
    // WHOLE string read as "no blocker" and skipped extraction entirely, even when a
    // SEPARATE, later Blocked-by line named a real, still-open blocker: "none" +
    // "plan 1055 (still pending)" joins to "none plan 1055 (still pending)", which
    // still matches `^none\b`. This was a live gap the multi-line join itself
    // introduced — sonnet-review CONFIRMED finding on this same diff. A named plan id
    // anywhere in the joined text now always wins over a leading none/n-a/dash idiom.
    // plan 6765: ids come from the context-stripped per-line text, and a plan never blocks itself.
    const namedIds = blockerIdsOfBody(scopedBody);
    const blockedIds = namedIds.filter(
      (bid) => !idM || canonicalPlanId(bid) !== canonicalPlanId(idM[1]),
    );
    // Review rounds 1-2 (02c4ad, 2mugqt): a line that names ONLY this plan falls through to the
    // none/operator/cleared checks like a line naming no plan; where it would read 'malformed' it
    // is a stale line instead (nothing left to wait on), included with a warning.
    const selfOnly = namedIds.length > 0 && blockedIds.length === 0;
    if (blockedIds.length > 0) {
      // plan 1819 (review fix): resolve EVERY named id against archivedIds — a
      // multi-blocker line ("plan 1055 and plan 1541") is stale only when ALL of
      // them have landed; a single still-open blocker keeps the whole line
      // 'blocked' even if an earlier-named sibling already archived.
      // plan 4246 review round 3: the archive readers key their Sets by canonicalPlanId, so the
      // lookup canonicalizes too (`plan 029` and `029-2026-…md` both mean 29). The ids shown in
      // the messages below stay exactly as the Blocked-by line wrote them.
      const isShipped = (bid) => archivedIds.has(canonicalPlanId(bid));
      const isArchived = (bid) => isShipped(bid) || archivedUnshippedIds.has(canonicalPlanId(bid));
      if (blockedIds.every(isShipped)) {
        // Archived AND shipped ⇒ STALE line: every named upstream has already
        // landed. Do not exclude — include the plan and warn instead of silently
        // vanishing it from the drain (the 1790/1794 incident).
        return {
          exclude: null,
          excludeReason: null,
          staleBlockedBy: `blocked-by ${blockedIds.length > 1 ? `plans ${blockedIds.join(', ')}` : `plan ${blockedIds[0]}`} — all archived (landed) — stale Blocked-by line: "${blockedBy}"`,
        };
      }
      if (blockedIds.every(isArchived)) {
        // plan 2496 (candidate 3, "surface, don't reconcile"): every named blocker IS
        // in archive/, but NOT every one of them is shipped (else the branch above
        // would have already fired) — at least one sits there 🗄️ SUPERSEDED or
        // abandoned, never having landed the blocking work. Before this branch
        // existed, this case fell through to the generic 'blocked' exclude below,
        // indistinguishable from a blocker that is simply still open in ready/ — the
        // drain would then offer the plan (staleBlockedBy path required ALL-shipped)
        // only for the write-time board gate (blocked-by-lib.mjs's classifyBlocked,
        // which applies the SAME shipped-stamp test) to hard-refuse it at claim,
        // every run, deterministically (the divergence this plan is about). Naming it
        // here instead means the plan never reaches the gate and the operator sees
        // WHY at selection time, without re-narrowing plan 1819's archived-AND-shipped
        // widening (candidate 1, explicitly not chosen — see this plan's Execution
        // notes).
        return {
          exclude: 'blocker_archived_unshipped',
          excludeReason: `blocked-by an archived-but-not-shipped plan: ${blockedBy} (archived without the ✅ COMPLETED stamp — the blocking work may not have landed; see plan 1836)`,
          staleBlockedBy: null,
        };
      }
      // At least one named blocker is still in flight (or matches no plan file
      // anywhere — conservative/malformed reference): unchanged from pre-1819
      // behaviour.
      return {
        exclude: 'blocked',
        excludeReason: `blocked-by another plan: ${blockedBy}`,
        staleBlockedBy: null,
      };
    }
    if (BLOCKED_NONE_RX.test(strippedBlockedBy)) {
      // No plan id anywhere in the joined text, and it reads as an explicit
      // none/n-a/bare-dash idiom — eligible, leave exclude = null.
      return { exclude: null, excludeReason: null, staleBlockedBy: null };
    }
    if (BLOCKED_OPERATOR_RX.test(strippedBlockedBy)) {
      return {
        exclude: 'operator',
        excludeReason: `blocked-by operator: ${blockedBy}`,
        staleBlockedBy: null,
      };
    }
    if (BLOCKED_CLEARED_RX.test(strippedBlockedBy)) {
      // plan 2174: a struck-then-annotated line ("~~2123~~ CLEARED (spec-sweep) — …
      // Executable now.") whose remainder named no other plan id and no operator —
      // eligible, leave exclude = null. Reached ONLY after the checks above find
      // nothing live, so a still-open reference elsewhere in the same line (caught by
      // blockedIds/BLOCKED_OPERATOR_RX first) still blocks as usual.
      return { exclude: null, excludeReason: null, staleBlockedBy: null };
    }
    if (selfOnly) {
      return {
        exclude: null,
        excludeReason: null,
        staleBlockedBy: `blocked-by names only this plan itself — stale Blocked-by line: "${blockedBy}"`,
      };
    }
    return {
      exclude: 'malformed', // present but unparseable → conservative exclude
      excludeReason: `unparseable Blocked-by line: ${blockedBy}`,
      staleBlockedBy: null,
    };
  };
  if (mailCloseout) {
    // plan 8131: a delivered mail-request plan in its close-out-only phase is continued locally by
    // the project mail close-out command and never built again. First in the chain so it
    // beats the land-handoff admits and every cloud, batch, local and rebuild selection below.
    exclude = MAIL_CLOSEOUT_PHASE;
    excludeReason =
      'mail-closeout: delivered mail-request plan in its close-out-only phase; continued locally ' +
      'by the project mail close-out command, never built again';
  } else if (cloudOnly && cloudWontLandHere) {
    // plan 4398 (review 30e490 / 8653e2): a completed hand-off flipped to `landCloudExec: false`
    // by hand — with `cloudExec: true` it would otherwise be admitted and a cloud drain would re-run
    // a build that is already done and waiting for a local land. Local views never reach this branch.
    exclude = 'land-local-only';
    excludeReason =
      'a completed /cloud-land hand-off stamped `landCloudExec: false` — the cloud will not land it; ' +
      'land it locally with done-worktree';
  } else if (cloudOnly && cloudHandbacksHere) {
    exclude = 'cloud-handbacks';
    excludeReason = `${readCloudHandbacks(content)} cloud hand-backs — ${lastCloudHandbackReason(content) || 'handed back'}; needs a local claim`;
  } else if (cloudOnly && cloudExec !== 'true' && !landPhaseAdmit) {
    // plan 1781: in the cloud, cloud-safety is the FIRST admission question.
    // plan 4255: a COMPLETE land hand-off is the one way past it (landPhaseAdmit); an incomplete
    // one says which part it lacks, so a half-run /cloud-land is visible rather than silent.
    const missing = missingHandoffParts(content, adoptBranch);
    exclude = 'cloud';
    excludeReason =
      missing.length > 0
        ? `landCloudExec: true but the land hand-off is incomplete (missing ${missing.join(' and ')}) — ` +
          're-run node scripts/cloud-land.mjs, or land it locally'
        : cloudExec === 'false'
          ? 'cloudExec: false — not cloud-safe (needs local tooling/keys or the seed sandbox); route to a local drain'
          : 'cloudExec unset — not yet stamped cloud-eligible (spec-pass has not marked it); route to a local drain or stamp it';
  } else if (cloudEnvRung) {
    // plan 1925/2003/2250/2313, generalized by plan 2323: the cloudEnv routing
    // gate against the ordered CLOUD_ENV_RUNGS ladder (trusted < full == webkit <
    // browser — see the table comment above). A rung the lane doesn't advertise
    // (rank-compared via cloudEnvLaneRank) excludes with that rung's own code —
    // 'full-env' / 'webkit-env' / 'browser-env' — so a future rung slotting
    // anywhere on the ladder needs no new branch here, only a new table row.
    exclude = cloudEnvRung.exclude;
    excludeReason = cloudEnvRung.excludeReason;
  } else if (execLaneMalformed) {
    // plan 3341: an execModel value resolveExecLane doesn't recognize — present but
    // unparseable, the exact same posture the Blocked-by 'malformed' exclude below
    // takes on its own axis. Conservative exclude rather than a silent fall-through
    // into the sonnet pool (which is what a pre-3341 typo used to do — see the
    // requestedLane doc comment above) or a scan-wide crash (which letting the
    // resolveExecLane throw escape unguarded would do).
    exclude = 'exec-lane-malformed';
    excludeReason = `unrecognized execModel: "${execModel}" (${execLaneMalformed})`;
  } else if (solEnvRung) {
    // plan 3341 item 4: the sol lane's own environment axis (solEnvExclusion above),
    // checked here — before the operator gate below — so a
    // CLOUD refusal of a `sol` plan always carries the more specific, named
    // environment reason (codex transport unreachable/unproven) rather than the
    // generic "not drain-claimable" one. Inert on every LOCAL invocation (cloudOnly
    // is false there, so solEnvRung is always null) and on every non-sol plan.
    exclude = solEnvRung.exclude;
    excludeReason = solEnvRung.excludeReason;
  } else if (operatorGated && !landHandoff) {
    // plan 4255: a land hand-off's build is DONE — its operator inputs were consumed building the
    // branch, and the land itself needs none — so the build-phase operator gates below do not hold
    // it back. Every later gate (lane, spec, batch, Blocked-by) still applies.
    exclude = 'operator';
    excludeReason = 'operator-gated: needs an operator-supplied input / decision / green-light';
  } else if (interactiveReason && !landHandoff) {
    exclude = 'operator';
    excludeReason = interactiveReason;
  } else if (specGateMsg) {
    // plan 4202: 'provenance' (a spec-pass ran, undeclared) is a DIFFERENT operator action
    // from 'stub' (no spec-pass at all) — never reuse 'stub' for it (design 3).
    exclude = specGateCode === 'provenance' ? 'provenance' : 'stub';
    excludeReason = specGateMsg;
  } else if (!landHandoff && batchHeldBy.has(canonicalPlanId(id))) {
    // plan 4255 (review r4 c35d3b): a complete land hand-off is past building — it is landed
    // alone as `landOnly`, never boarded onto a train that would re-execute it.
    // plan 2459 Task 2 (leak B): this plan is a member of a RUNNABLE batch
    // (status: proposed, gate: null) — refuse the solo claim path here rather than
    // let the fastest claimer dissolve the train. Checked BEFORE Blocked-by: a batch
    // hold names an ALTERNATIVE claim path, not an upstream dependency.
    //
    // Evaluated HERE rather than hoisted above the chain (plan 2518 item 3): `batchHeldBy`
    // may be the lazy façade, so touching it is what triggers the batches walk — a plan
    // already excluded by an earlier gate must never pay for it.
    //
    // The wording comes from batchHoldFor (plan 2518 item 1) — the same helper
    // claim-plan-lib.mjs's checkBatchSoloClaimGate calls — so the drain's exclusion reason
    // and the claim path's refusal can never drift into two different sentences.
    const hold = batchHoldFor(id, batchHeldBy);
    exclude = 'batch';
    excludeReason = hold.reason;
    // plan 2556: the hold WINS (unchanged), but record which batch won it and what the
    // plan would have been excluded for underneath it, so selectEligible can tell a
    // member that is merely waiting for its train from one that is ALSO blocked-by an
    // open upstream. Only `.exclude` is adopted from the classifier — `staleBlockedBy`
    // deliberately stays null on a batch-held plan, byte-identical to the pre-2556
    // output for every pre-existing field.
    batchHold = { slug: hold.slug, otherwise: blockedBy ? classifyBlockedBy().exclude : null };
  } else if (blockedBy) {
    const blocked = classifyBlockedBy();
    exclude = blocked.exclude;
    excludeReason = blocked.excludeReason;
    staleBlockedBy = blocked.staleBlockedBy;
  }
  // a "Blocked-by: none/n-a/—" line (with no plan id anywhere in the joined text)
  // leaves exclude = null (eligible).

  return {
    id,
    slug: base,
    category,
    seedWrite,
    blockedBy,
    cost,
    execModel,
    // plan 6902: the record fields this plan declares it writes (null = undeclared = every field);
    // read by applyOverlapInFlight to free a plan from a shared record file it never touches.
    seedFields: record.seedFields,
    // plan 3461 round 2: the plan's OWN resolved lane ('claude' | 'sol' since plan 4551 — a
    // legacy `sonnet` / `fable` stamp resolves to 'claude'; `execModel` above keeps the raw
    // value), read straight off `execModel` via the one fail-closed resolver — never inferred
    // by a consumer from which pool/oracle-run happened to report the plan. `execLaneInfo` is
    // null only when execModel is malformed (caught above), in which case `exclude` is set
    // to 'exec-lane-malformed' and this meta never reaches `candidates`/`toItem` at all; the
    // `?? null` here is defense-in-depth for the few direct `parseDrainMeta` callers (tests)
    // that read a raw, still-excluded meta.
    lane: execLaneInfo ? execLaneInfo.lane : null,
    // plan 4551: the claude lane's dispatch verdict (null for any other lane) — see above.
    dispatch,
    stage,
    specReview,
    cloudExec,
    cloudExecStamp,
    cloudEnv,
    cloudRepos,
    adoptBranch,
    // plan 4255: see the land-phase axis block above.
    landHandoff,
    landPhaseAdmit,
    cloudHandbacksHere,
    localLandOnly, // plan 4398 C1
    priority,
    priorityTier,
    priorityValid,
    operatorGatedStamp,
    browserWordsSilenced,
    exclude,
    excludeReason,
    staleBlockedBy,
    batchHold,
    tailBlockedBySkipped,
  };
}

// --- pure: selection ----------------------------------------------------------

function readyPlanPath(m) {
  return `docs/superpowers/plans/${READY_FOLDER}/${m.category ? `${m.category}/` : ''}${m.slug}.md`;
}

function toItem(m) {
  // plan 3461 round 2: the plan's OWN resolved lane, carried on every `eligible[]` entry so a
  // consumer never has to infer it from which oracle run (or which pool) happened to report
  // this plan — that inference is exactly what let a single-sighting `sol` plan misroute to
  // Claude (round 1's `queue-drain local view` dedup only relabeled a SECOND cross-pool
  // sighting, so a `sol` plan seen in only one pool kept the raw sonnet/fable pool label).
  // Every candidate reaching `toItem` has a non-null `execLaneInfo` by construction (an
  // unresolvable execModel is excluded as 'exec-lane-malformed' before `candidates` is built —
  // see the exclude chain above, where the malformed branch runs BEFORE the two branches that
  // dereference `execLaneInfo` directly), so `m.lane` is always a real lane string here.
  //
  // plan 3461 round 3: this used to read `m.lane ?? 'sonnet'` as "defense-in-depth". That
  // default is exactly backwards for what it is defending against: if the invariant above ever
  // breaks and `m.lane` really is falsy, silently stamping `'sonnet'` hands a `sol` (or any
  // non-sonnet) plan to a Claude worker instead of `codex exec` — the precise failure round 2
  // closed, reintroduced as the "safe" fallback. Worse, `queue-drain local view` falls back to
  // the POOL label whenever `e.lane` is not a non-empty string, so an `undefined` lane here
  // would silently resurrect round 1's inferred-from-pool bug on the consumer side too. An
  // unreachable branch is not a place to guess — it is a place to fail loudly, so a future
  // regression that makes this reachable is caught at the source instead of laundered into a
  // plausible-looking wrong value three layers away.
  // plan 3461 round 4 (review finding): a bare truthiness check (`!m.lane`) only catches an
  // ABSENT lane — a garbage string (a typo like 'sonnett', or a stale value from a future lane
  // rename) is truthy and would sail straight through as if it were a real lane, reaching every
  // consumer as though it had been resolved. Checking membership in EXEC_LANE_TABLE (the ONE
  // lane vocabulary, claim-plan-lib.mjs) instead of a hand-typed list keeps this guard from
  // silently drifting out of sync with the table if a lane is ever added, renamed, or removed —
  // own-property lookup, never a bare `EXEC_LANE_TABLE[m.lane]`, for the same prototype-pollution
  // reason `resolveExecLane` documents (an `m.lane` of 'constructor'/'toString'/'valueOf' would
  // otherwise resolve to a truthy but nonsensical "lane" instead of hitting the throw below).
  //
  // plan 3461 round 5 (finding 186aba, CONFIRMED): `hasOwnProperty.call(EXEC_LANE_TABLE, m.lane)`
  // coerces its second argument to a property key BEFORE the lookup — so a non-string `m.lane`
  // whose `toString()` happens to return a real lane name (e.g. `{ toString: () => 'sol' }`, or
  // any object the invariant above never anticipated) passes this check outright. It then rides
  // through as an OBJECT everywhere downstream that expects a string: it serializes into the
  // oracle JSON as `"lane": {}`-shaped garbage, and `queue-drain local view`'s
  // `typeof e.lane === 'string' && e.lane ? e.lane : poolLane` fallback (partitionPools) does not
  // recognize it as a usable lane either — it falls back to the REQUESTED POOL label instead,
  // which can dispatch a Sol plan to a Sonnet or Fable worker. That is exactly the misrouting
  // this whole invariant chain exists to prevent, so `typeof m.lane === 'string'` is required
  // explicitly rather than trusted to the coercing membership check alone.
  if (
    typeof m.lane !== 'string' ||
    !m.lane ||
    !Object.prototype.hasOwnProperty.call(EXEC_LANE_TABLE, m.lane)
  ) {
    throw new Error(
      `queue-drain internal invariant violated: candidate ${m.slug} reached toItem() with an ` +
        `unrecognized lane (m.lane is ${JSON.stringify(m.lane)}, typeof ${typeof m.lane}, must ` +
        `be a STRING that is one of ${Object.keys(EXEC_LANE_TABLE).join(' / ')}). Every ` +
        `candidate is supposed to carry a non-null execLaneInfo by construction — refusing to ` +
        `default to 'claude' or pass the value through unchecked, since either would silently ` +
        `misroute this plan to the wrong worker tier.`,
    );
  }
  // plan 4551: every claude-lane item carries the run-time dispatch verdict parseDrainMeta read
  // off the plan body. Missing on a claude-lane candidate is the same class of broken invariant
  // as an unrecognized lane above — fail loud rather than let the drain guess, since a guess of
  // `whole-plan-worker` would hand a spine plan to a Sonnet worker.
  // plan 5364: "claude-lane" is the table's `dispatchVerdict` flag (m.lane is a validated own key
  // of EXEC_LANE_TABLE here), never a lane-name compare.
  const laneHasDispatchVerdict = EXEC_LANE_TABLE[m.lane].dispatchVerdict;
  if (
    laneHasDispatchVerdict &&
    (!m.dispatch || typeof m.dispatch.mode !== 'string' || typeof m.dispatch.reason !== 'string')
  ) {
    throw new Error(
      `queue-drain internal invariant violated: claude-lane candidate ${m.slug} reached toItem() ` +
        `without a dispatch verdict (m.dispatch is ${JSON.stringify(m.dispatch)}). parseDrainMeta ` +
        'computes it from the plan body via claudeLaneDispatch for every claude-lane plan.',
    );
  }
  const item = {
    slug: m.slug,
    path: readyPlanPath(m),
    seedWrite: m.seedWrite ?? 'unknown',
    cost: m.cost,
    // plan 2421: the richer cloudExec enum ('true'|'false'|'unset'|'no-frontmatter'|typo),
    // already computed while parsing this plan — carried here so `/local-drain`'s filter can
    // trust it instead of re-reading and re-normalizing the same file a second time.
    cloudExec: m.cloudExecStamp,
    lane: m.lane,
  };
  // plan 4551: `{ mode: 'whole-plan-worker' | 'orchestrator-held', reason }` — claude lane only.
  if (laneHasDispatchVerdict) item.dispatch = { mode: m.dispatch.mode, reason: m.dispatch.reason };
  // plan 1819: only present when the plan's Blocked-by line named an archived
  // (stale) blocker — the field a sweep/human greps the JSON for to know which
  // ready/ bodies need a Blocked-by cleanup.
  if (m.staleBlockedBy) item.staleBlockedBy = m.staleBlockedBy;
  // plan 2328: only present when stamped — a driver/human reading the oracle JSON
  // sees WHY this plan jumped the cost/lane ordering.
  if (m.priority) item.priority = true;
  // plan 8131: set by applyOverlapInFlight when a valid high-priority plan skipped the overlap
  // stamp; the board prints the note from here and never re-decides.
  if (m.overlapWaived) {
    item.overlapWaived = m.overlapWaived;
    item.overlapWaivedReason = m.overlapWaivedReason;
  }
  // plan 2368: only present when stamped. A `false` stamp OVERRODE the operator-gate
  // text heuristics for this plan, so it must be visible next to the plan that drained
  // — a wrong stamp should be auditable, not silent (review finding).
  if (m.operatorGatedStamp) item.operatorGated = m.operatorGatedStamp;
  if (m.browserWordsSilenced) item.browserWordsSilenced = m.browserWordsSilenced;
  // plan 2446: only present when a **Blocked-by:** line sat in a close-out tail and
  // was NOT counted — the plan still drains (the tail rule is skip, not gate), but a
  // human/sweep reading the oracle JSON needs to see that an author may have parked
  // the plan's REAL blocker somewhere this drain does not look.
  if (m.tailBlockedBySkipped) item.tailBlockedBySkipped = m.tailBlockedBySkipped;
  // plan 2577: only present when the plan names extra repos. The drain reads this field
  // on the plan it picked and clones each listed repo BEFORE claiming — see the § Extra
  // repos section of the routine prompts and docs/coord/cloud-drains.md § The autonomy axis.
  if (m.cloudRepos?.length) item.cloudRepos = m.cloudRepos;
  // plan 3111: only present when the plan carries the hand-off stamp. Its meaning to a consumer is
  // "there is committed work on this branch — CONTINUE it, do not restart": cut the worktree with
  // `cut-worktree.mjs <slug> --adopt=<branch>` and re-derive done-ness from the branch. Carried
  // whenever the stamp exists rather than only when verified against origin, deliberately — the
  // non-cloud oracle call (drain-run.mjs's driver) never reads origin at all, and gating the field
  // on that read would make the whole adopt instruction dead code in the local lane. Consumers are
  // told what to do if the branch turns out to be gone (the stamp is stale ⇒ cut normally), which
  // is the one state a present-but-unverified stamp can be in. When origin WAS read, selectEligible
  // has already replaced a stamp origin does not carry with the branch it does (plan 5741 S26).
  if (m.adoptBranch) item.adoptBranch = m.adoptBranch;
  // plan 5741 S26: only present when origin carried more than one execution branch for the id
  // (after the same-tip collapse) — the branches the run did NOT adopt, for its report to name.
  if (m.adoptAlternatives?.length) item.adoptAlternatives = m.adoptAlternatives;
  // plan 5741 S26: only present when the plan's `adoptBranch:` stamp named a branch origin no
  // longer carries while origin carried another one; `adoptBranch` is then the derived target.
  if (m.adoptStaleStamp) item.adoptStaleStamp = m.adoptStaleStamp;
  // plan 4255: only present on a COMPLETE /cloud-land hand-off. It means "the build is DONE —
  // adopt `adoptBranch` and LAND it; never re-execute the plan". queue-drain local view routes it
  // away from a local drain (the whole point of the hand-off is that the land leaves the box).
  if (m.landHandoff) item.landOnly = true;
  // Exhausted builds must survive the local view's cloudExec:true filter too.
  if (m.cloudHandbacksHere) item.cloudHandbacksExhausted = true;
  // plan 4398 C1: a completed hand-off requiring a local land is land-only too.
  if (m.localLandOnly) {
    item.landOnly = true;
    item.landLocalOnly = true;
  }
  return item;
}

// Shape an excluded meta for the driver's skip-list (plan 443): slug + why.
function toExcluded(m) {
  const excluded = {
    slug: m.slug,
    exclude: m.exclude,
    reason: m.excludeReason ?? null,
    cloudExec: m.cloudExecStamp,
    // plan 3955: mirrors `toItem()`'s `cost: m.cost` — an excluded plan still carries its own
    // cost-forecast banner, and the `/ready-plans` Cost column renders every ready/ row
    // (eligible or excluded), not only the takeable ones.
    cost: m.cost,
  };
  // plan 2446: surfaced for an excluded plan too — same rationale as toItem above.
  if (m.tailBlockedBySkipped) excluded.tailBlockedBySkipped = m.tailBlockedBySkipped;
  // plan 8138: one record per blocking in-flight plan (additive; `reason` keeps its legacy text)
  if (m.overlapDetail) excluded.overlap = m.overlapDetail;
  return excluded;
}

// A null SEED-WRITE banner is treated as 🟥 for sort purposes and for a train's
// `seedWrite` flag (conservative: an unknown-seed-status plan is never presented as 🟩).
function isSeedWrite(m) {
  return m.seedWrite !== 'no';
}

// THE ordering over plans — extracted (plan 2556) so a runnable BATCH can be ranked by its
// BEST member using the exact comparator single plans are ranked by, per the operator ruling
// "a batch rides the priority of its best member". Two hand-written copies of this chain
// would drift the moment either is touched, and the drift would be invisible: a batch would
// quietly sort into the wrong queue position rather than fail.
//
// plan 2328: `priority` is the FIRST sort key — a higher-tier plan beats a
// cheaper/greener lower-tier one, while the whole pre-2328 chain (🟩→🟥,
// cost-asc, id-asc) is preserved unchanged WITHIN each priority tier (so two
// same-tier plans fall back to the normal ordering between themselves). Sort-only:
// the hard gates above never see this field.
// plan 2520: three tiers now — `high` (0) > `medium`/unstamped (1) > `low` (2) — via the
// ONE shared weight map (build-index-lib.mjs), so this can never disagree with what
// `priorityTier` itself normalizes a bad/escaped value to (`medium`, warn-not-crash).
function planRank(seedy) {
  return (a, b) => {
    const pa = PRIORITY_SORT_WEIGHT[a.priorityTier] ?? PRIORITY_SORT_WEIGHT.medium;
    const pb = PRIORITY_SORT_WEIGHT[b.priorityTier] ?? PRIORITY_SORT_WEIGHT.medium;
    if (pa !== pb) return pa - pb; // ⚡ high first, low sinks below the unstamped bulk
    const sa = seedy(a) ? 1 : 0;
    const sb = seedy(b) ? 1 : 0;
    if (sa !== sb) return sa - sb; // 🟩 (0) before 🟥 (1)
    // then cheapest first within the group. An unknown-cost plan (usd null) sorts
    // LAST — the drain pauses on it anyway (cost.unknown / shouldPauseForCost), so
    // it must never jump ahead of a plan with a known, cheap forecast.
    const ca = a.cost?.usd ?? Infinity;
    const cb = b.cost?.usd ?? Infinity;
    if (ca !== cb) return ca - cb; // cost ascending (cheap first)
    return a.id - b.id; // stable final tiebreak: plan-id ascending
  };
}

function computeRunnableBatches(metas, batchRoster, { seedLane, dissolvedBatches }) {
  const dissolvedSkips = dissolvedBatchSkips(dissolvedBatches);
  if (!batchRoster || batchRoster.length === 0) {
    return { runnable: [], skipped: sortSkipped(dissolvedSkips) };
  }
  const seedy = (m) => seedLane && isSeedWrite(m);
  const byId = new Map(metas.map((m) => [canonicalPlanId(m.id), m]));
  const runnable = [];
  const skipped = [...dissolvedSkips];
  for (const batch of batchRoster) {
    if (!batch.members || batch.members.length === 0) {
      skipped.push({ slug: batch.slug, reason: 'roster lists no members', blockers: [] });
      continue;
    }
    // Per-member verdict, so the skip reason can NAME the member and its cause. The
    // all-or-nothing rule falls out of this being an `every`: one blocker withholds the
    // whole train, and the train is never partially offered.
    const blockers = [];
    const members = [];
    for (const mid of batch.members) {
      const m = byId.get(canonicalPlanId(mid));
      if (!m) {
        // Not in this scan's ready/ pool at all: claimed or re-filed since the roster was
        // written (an ARCHIVED member never gets here — plan 4246 drops it from the roster's
        // live members upstream) — never a runnable train, all-or-nothing.
        blockers.push({ id: String(mid), cause: 'not-in-ready-pool' });
        continue;
      }
      members.push(m);
      if (m.exclude !== 'batch') {
        // Excluded by a gate ABOVE the batch gate — cloud-safety, cloudEnv, operator,
        // lane, stub. THIS is the all-or-nothing cloud-eligibility case the ruling pins:
        // in `--cloud [--env X]` mode a member that is not cloud-eligible for this
        // environment reads `cloud` / `full-env` / `browser-env` here, so the train is
        // withheld from this environment and left for one that can take it.
        blockers.push({ id: String(m.id), cause: m.exclude ?? 'unexpectedly-eligible' });
      } else if (!m.batchHold || m.batchHold.slug !== batch.slug) {
        // Held by a DIFFERENT batch — batch-paths.mjs resolves a double-listed id
        // first-match-wins, so on a malformed roster only one batch really holds it.
        blockers.push({
          id: String(m.id),
          cause: `held-by-other-batch:${m.batchHold?.slug ?? 'unknown'}`,
        });
      } else if (m.batchHold.otherwise !== null) {
        // Something underneath the hold: the batch gate sits ABOVE Blocked-by, so this is
        // the only way to see a member that is blocked as well as batch-held.
        blockers.push({ id: String(m.id), cause: `${m.batchHold.otherwise}-under-hold` });
      }
    }
    // The train's SEED-WRITE flag, read off the MEMBERS' own parsed banners, never batch.md's
    // `lane:` glyph — the roster's glyph is a human summary, the banners are the truth. It is
    // reported, never gated on: an in-flight 🟥 land does not withhold a 🟥 train (plan 4532).
    const seedWrite = members.some(seedy);
    if (blockers.length > 0) {
      skipped.push({
        slug: batch.slug,
        reason:
          `not every member is takeable here: ` +
          blockers.map((b) => `${b.id} (${b.cause})`).join(', ') +
          `. All-or-nothing by ruling — never claim a train partially; if the cause is ` +
          `cloud-eligibility, leave it for a lane that can take every member.`,
        blockers,
      });
      continue;
    }
    // Operator ruling 2: a batch rides the priority of its BEST member. Ranked with the
    // SAME comparator single plans use, so a train can never sort into a different queue
    // position than the plan that earned it would have.
    const best = members.slice().sort(planRank(seedy))[0];
    runnable.push({
      slug: batch.slug,
      members: members.map((m) => String(m.id)),
      memberSlugs: members.map((m) => m.slug),
      memberPaths: members.map(readyPlanPath),
      // The ALREADY-COMPUTED per-member cloudExec stamps, in member order (plan 2556 review
      // finding 6) — the same optimization plan 2421 applied to `eligible[]` entries, for the
      // same consumer: local view's batch partitioner would otherwise re-read and
      // re-parse every member file that parseDrainMeta just read on this very scan.
      memberCloudExec: members.map((m) => m.cloudExecStamp),
      memberCloudHandbacksExhausted: members.map((m) => m.cloudHandbacksHere),
      // Same treatment for the plan-2577 extra-repo axis, and for the same reason: without it
      // a drain taking a train had to re-grep every member body for `cloudRepos:` to learn
      // whether it must clone a second repo — a hand-rolled frontmatter read the standing
      // "call the oracle, never grep plan frontmatter" rule exists to prevent (sonnet-review
      // finding, plan 2577). parseDrainMeta already computed this on this very scan.
      memberCloudRepos: members.map((m) => m.cloudRepos),
      seedWrite: seedWrite ? 'yes' : 'no',
      // The member whose rank the train inherits — surfaced so a drain (or a human reading
      // the JSON) can see WHY a train sits where it does, rather than trusting the order.
      rankedBy: { slug: best.slug, id: String(best.id), priorityTier: best.priorityTier },
      priority: best.priorityTier === 'high',
      priorityTier: best.priorityTier,
      cost: best.cost,
      _rank: best,
    });
  }
  // Hoisted once (review finding 7) — the same shape `candidates.sort(planRank(seedy))` uses.
  // Building the comparator inside the callback re-allocated a closure per PAIRWISE comparison.
  const rank = planRank(seedy);
  runnable.sort((a, b) => rank(a._rank, b._rank));
  for (const b of runnable) delete b._rank; // internal ranking handle, never part of the contract
  return { runnable, skipped: sortSkipped(skipped) };
}

function sortSkipped(skipped) {
  return skipped.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

// plan 4246: the `skippedBatches` entry for each dissolved batch — shared by computeRunnableBatches
// and selectEligible's empty-ready fast path (review finding 23b124/4e915b: that path returned
// `skippedBatches: []` before the dissolved batches were merged in, so a dissolved batch vanished
// from the log exactly when ready/ yielded nothing).
function dissolvedBatchSkips(dissolvedBatches) {
  return (dissolvedBatches ?? []).map((b) => ({
    slug: b.slug,
    reason: dissolvedBatchReason({ live: b.members, archived: b.archivedMembers }),
    blockers: b.archivedMembers.map((id) => ({ id: String(id), cause: 'archived' })),
  }));
}

// ─── The already-executed-on-origin gate (plan 2863) ─────────────────────────
// WHY this exists at all. On 2026-08-05 four independent cloud drain firings each executed plan 2855
// end-to-end inside ~70 minutes, producing four finished, separately-reviewed branches, none of which
// knew the others existed; the same shape reproduced on 2858, 2860, 2857 and 2861 the same day —
// 9+ redundant full plan executions (worktree, implementation, two review rounds, full pytest suite).
//
// The trigger was a transport failure that made claiming impossible in the FULL-egress envs (fixed
// upstream in ensure-coord-reroute.mjs + the routine's probe-retry), but the DUPLICATION was this
// oracle's blind spot: eligibility gated purely on plan frontmatter and never asked origin whether a
// branch for the slug already existed. The only place in the whole toolchain that reads origin
// branches for a slug is `cut-worktree.mjs --adopt` — at CONSUMPTION time. Adoption caught the rival
// branch; nothing caught it BEFORE the work was redone.
//
// So this gate is generic duplication defense, deliberately NOT coupled to the claim mechanism: it
// closes the gap for ANY future claim failure, not just the one that motivated it.
//
// IT IS NOT A MUTEX, and must not be read as one. The origin read here and the marker push a firing
// makes later are two separate operations with a window between them, so two firings that both read
// origin before either has staked its marker will both proceed — the check narrows the race, it does
// not close it. The MUTEX is and remains `refs/claims/<id>` (an atomic ref-CAS, `claim-plan.mjs`);
// this gate exists for exactly the case where that mutex is unreachable, and it turns "four firings
// over ~70 minutes" into "at most the few firings that overlap inside one selection window". Do not
// try to make it atomic — fix the claim transport instead, which is the other half of this plan.
//
// The branch shapes a prior execution leaves on origin. `claude/drain-<id>-…` is the unclaimed
// escape-hatch branch; `worktree-<id>-…` is the ordinary claimed-execution branch.
//
// The id must be followed by `-<letter>` or by end-of-branch — the SAME discipline `parseDrainMeta`'s
// own `/^(\d{3,})-(?=[A-Za-z])/` applies to plan FILENAMES, and it is load-bearing, not cosmetic.
// A bare `\d{3,}` prefix also matches the LEGACY date-prefixed slugs (`worktree-2026-05-17-vetpris-…`)
// and would add `2026` to the id-set — while `parseDrainMeta` gives those same legacy plans
// `id = Infinity`, so the two sides disagree about what "2026" means. The live consequence is a FALSE
// EXCLUSION: `docs/superpowers/plans/archive/2026-FABLE-Price-…` is a real plan whose id IS 2026, and
// one unrelated date-slugged branch on origin would have withheld it from every cloud firing.
// `worktree-batch-<date>-<slug>` never matches either way (it starts with letters).
export const ORIGIN_EXECUTED_BRANCH_RXS = [
  /^claude\/drain-(\d{3,})(?:-(?=[A-Za-z])|$)/,
  /^worktree-(\d{3,})(?:-(?=[A-Za-z])|$)/,
];

// The sha-keeping pure parser for the two execution-branch namespaces. `planIdsFromRemoteHeads`
// folds this output; shas remain here so the dead-seed predicate can run once per origin head.
export function parseExecutionHeads(stdout) {
  const heads = [];
  const seenNames = new Set();
  for (const raw of String(stdout).split('\n')) {
    // ls-remote emits `<sha>\trefs/heads/<name>`; ignore anything else (blank lines, warnings).
    const line = raw.trim();
    const m = /^([0-9a-f]{7,})\s+refs\/heads\/(.+)$/.exec(line);
    if (!m || seenNames.has(m[2])) continue;
    for (const rx of ORIGIN_EXECUTED_BRANCH_RXS) {
      const hit = rx.exec(m[2]);
      if (hit) {
        // De-duped: repeated names must not inflate the plan-3111 ambiguity count — "how many
        // branches does origin carry for this id" is a decision input, not a report field.
        seenNames.add(m[2]);
        heads.push({ sha: m[1], name: m[2], id: canonicalPlanId(hit[1]) });
        break;
      }
    }
  }
  return heads;
}

function executionHeadsByPlanId(heads) {
  const byId = new Map();
  for (const head of heads) {
    const { id, name } = head;
    // Strict `=== true` lets this fold serve both callers: `originExecutedPlanIds` attaches a real
    // verdict-derived `fresh`, while `planIdsFromRemoteHeads` has no `fresh` field and lands false.
    // plan 3619: `gateBlocked`/`status` ride alongside `fresh` on the same strict-`=== true`
    // terms — a caller with no status reader attaches neither, and the fold lands false/null.
    // plan 3767: `sha` rides along too — `parseExecutionHeads` always carries one for a real
    // `ls-remote` head, but a hand-built test list (or any future caller that never resolved a
    // sha) legitimately omits it, so this folds it through as `null` rather than requiring it.
    // `collapseSameShaBranches` below is the ONE consumer that reads it, and it treats a missing
    // sha as "never collapse" — the discriminator this plan needs (N branches, one finished tip)
    // depends on sha equality, and a null sha can prove nothing about equality either way.
    const branch = {
      name,
      sha: head.sha ?? null,
      fresh: head.fresh === true,
      // plan 3767 (gpt-review round 2): carried through so `collapseSameShaBranches` can refuse a
      // head whose liveness probe threw — dropping it here would restore the exact ambiguity the
      // boolean `fresh` cannot express.
      livenessUnknown: head.livenessUnknown === true,
      gateBlocked: head.gateBlocked === true,
      status: head.status ?? null,
    };
    const list = byId.get(id);
    if (list) list.push(branch);
    else byId.set(id, [branch]);
  }
  return byId;
}

// plan 3767: N execution branches sitting at ONE sha are one finished branch, not an unresolved
// rival. An override adopt's normalization push (`cut-worktree.mjs`) leaves its SOURCE branch on
// origin whenever the cloud sandbox proxy refuses the retirement delete (plan 3756), so a plan can
// carry e.g. `claude/drain-<id>-…` AND `worktree-<id>-…` at the IDENTICAL tip with nothing left to
// decide between them — the plan-3652 incident this plan fixes: `plan-adopt-branch.mjs` hit its
// `ambiguous` arm and wrote no stamp, and `selectEligible` below excluded the plan `already-on-origin`
// with a "decide which one is the truth" NOTE, even though there was nothing to decide.
//
// Collapses ONLY when every entry's `sha` is present (non-null) AND all of them are equal —
// otherwise the list is returned UNCHANGED with `duplicates: []`, byte-for-byte identical to
// pre-3767 behaviour. A missing sha never collapses: `planIdsFromRemoteHeads`'s pure parser and a
// hand-built test list both legitimately carry no sha, and a null value can prove nothing about
// equality — the genuinely-divergent case (plan 2855: three branches, three different tips) keeps
// every branch, so `selectEligible` names the ones it did not pick as `adoptAlternatives`.
//
// `worktree-` beats `claude/drain-` among equal-sha candidates: the canonical spine branch name is
// always the one worth keeping (cut-worktree.mjs's normalization push already made it the
// fast-forwarded superset — an override adopt's whole point). Among further ties (two names in the
// same namespace, unreached in practice — a branch name is unique per id within either namespace —
// but decided rather than left unspecified) the first in list order survives.
export function collapseSameShaBranches(list) {
  if (!Array.isArray(list) || list.length < 2) return { branches: list, duplicates: [] };
  if (!list.every((b) => b.sha != null)) return { branches: list, duplicates: [] };
  // gpt-review fix (plan 3767): a FRESH head is a LIVE session, and same-sha is NOT evidence of
  // equivalence for one. The plan-2863 marker writer stakes a branch with
  // `push origin origin/master:refs/heads/claude/drain-<slug>` — the origin/master tip, no commits
  // of its own — so two rival firings that both staked for one id are same-sha BY CONSTRUCTION
  // while being exactly the "two sessions racing" case the ambiguity guard exists to catch.
  // Folding one away would hand a taker a branch another session is still executing on. Same-sha
  // means "one finished branch" only among DEAD heads; a live stake is never collapsed, so its
  // twin stays visible as an `adoptAlternatives` entry (plan 5741 S26).
  // gpt-review round 2 (plan 3767): the same refusal for a head whose liveness probe THREW.
  // `originExecutedPlanIds` renders that as `fresh: false`, which is indistinguishable from a
  // genuinely finished head — collapsing on it would read a failed probe as proof of death.
  if (list.some((b) => b.fresh === true || b.livenessUnknown === true))
    return { branches: list, duplicates: [] };
  const firstSha = list[0].sha;
  if (!list.every((b) => b.sha === firstSha)) return { branches: list, duplicates: [] };
  const preferredIdx = list.findIndex((b) => b.name.startsWith('worktree-'));
  const idx = preferredIdx === -1 ? 0 : preferredIdx;
  const duplicates = list.filter((_, i) => i !== idx);
  return { branches: [list[idx]], duplicates };
}

// Parse `git ls-remote --heads origin` stdout into a MAP of plan id → the execution branch NAMES
// origin carries for it. Pure (a string in, a Map out) so the whole extraction is unit-testable
// without a remote. Ids are canonicalised the same way every other plan-id comparison in this
// toolchain is (`canonicalPlanId`), so `0912` and `912` can never miss each other.
//
// plan 3111 widened this from `Set<id>` to `Map<id, string[]>`. The plan-2863 gate below only ever
// asked "does this id have ANY branch?", which a Set answered; the adopt carve-out has to compare a
// plan's STAMPED branch name against what origin actually carries, and the ambiguous arm has to
// name every branch it found. `map.size > 0` / `map.has(id)` behave exactly as the Set's did, so
// the pre-existing gate is byte-equivalent — only the extra `.get(id)` capability is new.
//
// plan 3583 widened each value again from `string` to `{name, fresh}` so the gate can tell a fresh
// marker stake from real work. The same `.size` / `.has` equivalence still holds.
export function planIdsFromRemoteHeads(stdout) {
  // This pure parser has no git access, so every head gets `fresh: false`. That is conservative:
  // it renders today's carries-work wording rather than hands-off wording, and only tests consume it.
  return executionHeadsByPlanId(parseExecutionHeads(stdout));
}

// `fresh` is an empty marker provably younger than DEAD_SEED_MIN_AGE_MS. `age-unknown` is an
// empty marker whose tip is an ancestor of origin/master with an EMPTY `<tip>..origin/master`
// ancestry path: a marker sitting AT the current tip. That is the COMMON fresh stake produced by
// the plan-2863 writer before master next moves, not an edge case. `carries-work` and `git-error`
// are not fresh. An age-unknown head is never dead, so this changes no dead-head dropping. Since
// plan 5741 R1 the `fresh` bit no longer excludes anything (the claim keeps two runs off one plan);
// it still stops `collapseSameShaBranches` from folding a live stake into a twin.
//
// plan 3619 adds `status-heartbeat`: an empty marker whose drain is publishing a FRESH heartbeat on
// the gate-exempt status channel — the session actively saying it is alive and holding work it
// cannot push. Its `gateBlocked` bit keeps the branch in flight for the overlap check (plan 4340).
export const GATE_BLOCKED_VERDICT_REASON = 'status-heartbeat';
export const HANDS_OFF_VERDICT_REASONS = new Set([
  'fresh',
  'age-unknown',
  GATE_BLOCKED_VERDICT_REASON,
]);

// plan 3767 (gpt-review round 2): the verdicts that mean "the probe could not TELL", as opposed to
// the ones that mean "this head is finished". Both land as `fresh: false`, which is correct for the
// hands-off axis — neither is evidence a session is still alive — but `collapseSameShaBranches`
// asks a DIFFERENT question, "is this head provably a dead duplicate?", and for that a failed probe
// is not a yes. `git-error` is the returned form (ancestry unreadable for that sha); a THROWN
// `_deadSeed` is the other, marked at its own call site. Deliberately NOT a hands-off reason: this
// changes nothing about which heads are dropped or rendered — only what may collapse.
export const UNKNOWN_LIVENESS_VERDICT_REASONS = new Set(['git-error']);

// plan 5741 S26: the branch a selected plan adopts, given its `adoptBranch:` stamp (or null) and the
// execution branches origin carries for its id (non-empty). Returns the fields to merge onto the
// meta: `adoptBranch` always, `adoptAlternatives` when origin carried more than one branch after
// the same-tip collapse, `adoptStaleStamp` when a stamp named a branch origin does not carry.
//   1. the stamp, when origin carries that exact name or a same-tip duplicate folded into one
//      (the stamp value is kept unchanged, never rewritten to the collapsed name);
//   2. otherwise the first `worktree-` branch — the spine's canonical name, the one a fresh cut
//      would collide with;
//   3. otherwise the first branch in list order.
function adoptTargetFor(stamped, branches) {
  const { branches: collapsed, duplicates } = collapseSameShaBranches(branches);
  const names = collapsed.map((b) => b.name);
  let pickedIdx = -1;
  let adoptBranch = null;
  if (stamped) {
    pickedIdx = names.indexOf(stamped);
    // A duplicate exists only when the whole set collapsed to ONE branch, so the match is index 0.
    if (pickedIdx === -1 && duplicates.some((b) => b.name === stamped)) pickedIdx = 0;
    if (pickedIdx !== -1) adoptBranch = stamped;
  }
  if (pickedIdx === -1) {
    pickedIdx = names.findIndex((n) => n.startsWith('worktree-'));
    if (pickedIdx === -1) pickedIdx = 0;
    adoptBranch = names[pickedIdx];
  }
  const fields = { adoptBranch };
  if (names.length > 1) fields.adoptAlternatives = names.filter((_, i) => i !== pickedIdx);
  if (stamped && adoptBranch !== stamped) fields.adoptStaleStamp = stamped;
  return fields;
}

// Given parsed plan metas, return either the
// ordered eligible set ({ next, eligible }) or a { reason, … } when nothing is
// runnable. Pure — no fs, no git.
//
// plan 2556: BOTH shapes additionally carry `runnableBatches` (see
// computeRunnableBatches above). It is deliberately present on the exit-1 payload too —
// `all_batch_held` is precisely the state where no SINGLE plan is runnable but a train
// is, and the exit CODE is left unchanged (exit 1 keeps meaning "no single plan
// runnable") because drain-run.mjs, queue-drain local view and orchestrate-dryrun.mjs
// all read exit 0 as "`.next` exists". Consumers that can take a train check
// `.runnableBatches` regardless of the exit code, and only stop when it is empty too.
//
// `onOriginIds` (plan 2863, widened by plans 3111/3583): `Map<id, {name, sha, fresh, …}[]>` — the
// execution branches origin carries per plan id — or `null` when the caller could not (or does not)
// read origin. A non-null map gives each plan with branches there its adopt target (plan 5741 S26)
// and feeds the land-only hand-off check; `null` derives nothing. A `Set` is NOT accepted.
//
// `seedLane` (default true): when false (config-less / non-vetapp repo), the
// SEED-WRITE sort split (🟩 before 🟥) is disabled and nothing is flagged seed-write.
// No SEED-WRITE value ever GATES selection (plan 4532 retired the start-time
// landing-mutex drop): an in-flight 🟥 land is the landing queue's business.
export function selectEligible(
  metas,
  {
    seedLane = true,
    batchRoster = null,
    dissolvedBatches = null,
    onOriginIds = null,
    // plan 4340: `{ prefixes, inFlight: Map<id,{branch,paths}>, surfaceById: Map<id,string[]> }` from
    // buildOverlapContext, or null (check off — the fail-open default).
    overlap = null,
  } = {},
) {
  if (metas.length === 0)
    return {
      reason: 'empty',
      excluded: [],
      runnableBatches: [],
      skippedBatches: sortSkipped(dissolvedBatchSkips(dissolvedBatches)),
    };

  const { runnable: runnableBatches, skipped: skippedBatches } = computeRunnableBatches(
    metas,
    batchRoster,
    { seedLane, dissolvedBatches },
  );

  // plan 5741 R1 / S26 — a plan with execution branch(es) on origin is SELECTED, never excluded,
  // and carries the branch to adopt (`adoptTargetFor` above: stamp if origin carries it, else the
  // `worktree-` branch, else the first), so the run adopts (`cut-worktree <slug> --adopt=<branch>`)
  // instead of cutting fresh over existing work. The pre-R1 exclusions (plans 2863/3111/3583/3619/
  // 3767) were the only duplication defence while drains ran unclaimed; now every run claims first,
  // so a live run's plan is not in ready/ and `claim-plan acquire` refuses a second taker.
  //
  // Pure: the derived fields land on a COPY of the meta. `onOriginIds` null (origin unreadable, or a
  // non-cloud caller) derives nothing and passes the stamp through. A stamp whose id has NO branch on
  // origin is not in the map, so it is likewise inert. Single-plan candidates only; batch trains keep
  // their own adoption path.
  const gated =
    onOriginIds && onOriginIds.size > 0
      ? metas.map((m) => {
          if (m.exclude) return m;
          const branches = onOriginIds.get(canonicalPlanId(m.id));
          if (!branches || branches.length === 0) return m;
          return { ...m, ...adoptTargetFor(m.adoptBranch ?? null, branches) };
        })
      : metas;

  // plan 4255: a plan admitted to a cloud drain ONLY through the land-phase carrier (its
  // cloudExec is not 'true') must have its built branch on origin right now. The adopt dispatch
  // above treats a stamp naming a branch origin no longer carries as INERT (the plan is handed out
  // for a normal, from-scratch execution) — correct for a cloud-safe plan, wrong for one whose
  // build needs the local box. So here an unreadable or branch-less origin excludes it instead.
  //
  // Review fix (gpt-review r1, c0d8db/0ccdde/04487a): a CLOUD-SAFE hand-off (cloudExec: true) whose
  // branch is gone is no longer a hand-off at all — nothing is left to land — so it drops the
  // land-only flag and falls back to the adopt axis's stale-stamp path (execute from scratch).
  // Pinning `landOnly` there sent the drain to adopt a missing branch, refuse, release, and leave
  // the plan in ready/ to fail the same way on every firing.
  const landChecked = gated.map((m) => {
    if (m.exclude || !m.landHandoff) return m;
    // plan 5741 S26: a stale stamp (`adoptStaleStamp`) means the BUILT branch the hand-off names is
    // not on origin, even though origin carries another branch for the id. The adopt derivation
    // above re-targets execution to that other branch; a land must never merge a branch the
    // hand-off did not name, so for this check the built branch counts as absent.
    const onOrigin = onOriginIds
      ? (onOriginIds.get(canonicalPlanId(m.id)) || []).length > 0 && !m.adoptStaleStamp
      : null;
    if (!m.landPhaseAdmit) return onOrigin === false ? { ...m, landHandoff: false } : m;
    if (!onOriginIds)
      return {
        ...m,
        exclude: 'cloud',
        excludeReason:
          'land-only hand-off (landCloudExec: true) but the oracle could not read origin to confirm ' +
          `the built branch ${m.adoptBranch} — its build is not cloud-safe, so it is never run from scratch`,
      };
    if (!onOrigin)
      return {
        ...m,
        exclude: 'cloud',
        excludeReason:
          `land-only hand-off (landCloudExec: true) but its built branch ${m.adoptBranch} is not on ` +
          'origin — its build is not cloud-safe, so it is never run from scratch; route to a local drain',
      };
    return m;
  });
  // plan 4340: AFTER the adopt derivation and land-only check, BEFORE the sort; single-plan candidates only.
  const overlapChecked = applyOverlapInFlight(landChecked, overlap);
  const excluded = overlapChecked.filter((m) => m.exclude);
  const candidates = overlapChecked.filter((m) => !m.exclude);

  // seedy(): treat a plan as seed-write only when the lane is active — a SORT key only.
  // seedLane off ⇒ nothing is seedy → the 🟩/🟥 split drops out of the sort.
  const seedy = (m) => seedLane && isSeedWrite(m);

  if (candidates.length === 0) {
    let reason;
    if (excluded.every((m) => m.exclude === 'operator')) reason = 'all_need_operator';
    // plan 1781: a --cloud run whose ready/ pool holds NOTHING stamped cloudExec:true —
    // distinct from 'all_blocked' so the cloud routine reports "no cloud-eligible plan"
    // (the expected steady state until spec-pass backfills the axis) rather than hunting
    // for a phantom upstream.
    else if (excluded.length > 0 && excluded.every((m) => m.exclude === 'cloud'))
      reason = 'all_not_cloud_eligible';
    // plan 4340: a pool excluded purely by overlap-in-flight — the action is "wait for the in-flight
    // plan to land" (re-evaluated every pass), neither adopt nor route; in a MIXED pool it joins the
    // lifecycle set below.
    else if (excluded.length > 0 && excluded.every((m) => m.exclude === 'overlap-in-flight'))
      reason = 'all_overlap_in_flight';
    // plan 2459 Task 2: a pool excluded ONLY by the runnable-batch hold gets its OWN
    // reason, deliberately NOT folded into all_fable_or_stub below — "take the train"
    // is a different operator action than a lifecycle stub (route to /spec-pass or a
    // Fable session), so conflating the two would misdirect whoever reads this reason.
    //
    // plan 2556 (review finding 1): SPLIT IN TWO, because `all_batch_held` stopped implying
    // "a train is takeable" the moment `batchHold.otherwise` existed. A member can be
    // batch-held AND blocked underneath the hold (the batch gate sits above Blocked-by), so
    // a pool that is entirely batch-held can still have NO runnable train — and reporting
    // `all_batch_held` there tells the reader to go take a train that is not on offer,
    // contradicting this file's own header contract. The two states now say which they are.
    else if (excluded.length > 0 && excluded.every((m) => m.exclude === 'cloud-handbacks'))
      reason = 'all_cloud_handbacks';
    else if (excluded.length > 0 && excluded.every((m) => m.exclude === 'batch'))
      reason = runnableBatches.length > 0 ? 'all_batch_held' : 'all_batch_held_none_runnable';
    else if (
      excluded.length > 0 &&
      excluded.every(
        (m) =>
          m.exclude === 'other-lane' ||
          m.exclude === 'stub' ||
          // plan 4202: an undeclared-provenance refusal is the SAME "lifecycle, not blocked"
          // class as a bare stub — the fix (re-run /spec-pass and stamp --provenance) is a
          // routing action, never a cross-plan block, so an all-'provenance' pool must not
          // misreport as all_blocked either.
          m.exclude === 'provenance' ||
          m.exclude === 'cloud' ||
          m.exclude === 'cloud-handbacks' ||
          m.exclude === 'sol' ||
          m.exclude === 'overlap-in-flight' ||
          m.exclude === MAIL_CLOSEOUT_PHASE ||
          CLOUD_ENV_EXCLUDE_CODES.has(m.exclude) ||
          SOL_ENV_EXCLUDE_CODES.has(m.exclude),
      )
    )
      reason = 'all_fable_or_stub';
    else reason = 'all_blocked'; // 'blocked' + 'malformed' (and any lifecycle code MIXED with those)
    return {
      reason,
      excluded: excluded.map(toExcluded),
      // plan 2556: present on the NOTHING-RUNNABLE shape too. `all_batch_held` is
      // exactly the state where no single plan is takeable but a train is, so a
      // consumer that can run a batch must be able to see it without the exit code
      // changing underneath every consumer that cannot.
      runnableBatches,
      skippedBatches,
    };
  }

  candidates.sort(planRank(seedy));

  // `excluded` is returned on the success path too (not just the no-runnable
  // path) so the driver can accumulate the skip-list across iterations and report
  // it at closing — what was skipped and why (plan 443).
  return {
    next: toItem(candidates[0]),
    eligible: candidates.map(toItem),
    excluded: excluded.map(toExcluded),
    // plan 2556: a runnable train and a runnable single plan coexist routinely — the
    // batch check runs BEFORE `.next` in every routine prompt, so this must ride the
    // success path too, not only the all_batch_held one. Empty [] when no batch is
    // takeable, so the shape is stable across both branches.
    runnableBatches,
    skippedBatches,
  };
}

export function overlapIgnorePrefixes(land) {
  return [...(land?.coordinationOnlyPathPrefixes ?? []), ...(land?.overlapIgnorePaths ?? [])];
}

const OVERLAP_IN_PROGRESS_PREFIX = 'docs/superpowers/plans/in-progress/';
// A tip dated further in the future than ordinary clock skew (a machine clock error) has an
// unknowable age — fail open rather than read a negative age as "live" until that date arrives.
const OVERLAP_TIP_CLOCK_SKEW_MS = 10 * 60 * 1000;

// The IO half, once per drain pass. `onOriginIds` is the map originExecutedPlanIds already built
// (so no second ls-remote); in-flight = plans in `in-progress/` at `ref` that ALSO carry a branch
// on origin. Returns `{ prefixes, inFlight: Map<id,{branch,paths}>, surfaceById: Map<id,string[]> }`
// for selectEligible's `overlap` option, or `null` (check off) when there is nothing to compare or
// anything at all goes wrong. A branch that cannot be fetched/diffed contributes no paths.
// plan 6263: `planIo` (a plan reader from ./plan-reader-io.mjs, pinned to the plan-store snapshot
// readReadyMetas read) supplies the in-progress listing and the ready bodies — since the Phase 2
// cutover master carries no plan files, and the plan store holds records, not plan-file paths, so
// neither can be read with `git` at a ref. `ref` then only bases the branch diff (branches are
// cut from master). Without `planIo` (legacy pre-Phase-2 read, fixture mode) the git reads run.
// plan 6316: the two halves are separate exports so `--board` builds the branch half (fetch, tip
// ages, diffs) ONCE and applies it to each view's own candidates. This composition is unchanged.
export function buildOverlapContext(repoRoot, metas, onOriginIds, prefixes, opts = {}) {
  const branches = buildOverlapInFlight(repoRoot, onOriginIds, prefixes, opts);
  return branches ? overlapSurfaces(branches, repoRoot, metas, opts) : null;
}

// plan 6316: the overlap diff cache. A three-dot diff `<master>...<tip>` is a function of the merge
// base and the tip alone, so its file list is stored under `<merge-base> <tip>` and an unchanged tip
// is neither fetched nor diffed again. Keyed on the merge base, not the master sha: master moves
// many times a day and a master-keyed entry would never hit. `mergeBases` memoises
// `<master sha> <tip>` -> merge base, so a run at the same master as an earlier one needs no
// `git merge-base` either. Only a SUCCESSFUL diff is ever stored (a failed one contributes no
// paths this pass, exactly as before, and stays uncached). Lives in MAIN's gitignored `.scratch/`
// beside the plan store's own disk cache; any unreadable, unparsable or foreign file is a miss, and
// a write is atomic and best-effort (two sessions racing lose at most one write's entries).
// No size cap: a write keeps exactly the entries the pass used (the live in-flight tips), so the
// file holds one pass's worth and an entry for a moved or landed tip simply drops out.
const OVERLAP_DIFF_CACHE_VERSION = 1;
const OVERLAP_SHA_RX = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const OVERLAP_PAIR_RX = /^[0-9a-f]{40}([0-9a-f]{24})? [0-9a-f]{40}([0-9a-f]{24})?$/;

export function overlapDiffCachePath(repoRoot) {
  return join(repoRoot, '.scratch', 'queue-drain', 'overlap-diff-cache.json');
}

function readOverlapDiffCache(file) {
  const empty = () => ({
    diffs: new Map(),
    mergeBases: new Map(),
    shardFields: new Map(),
    copyVerdicts: new Map(),
  });
  if (!file) return empty();
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value?.version !== OVERLAP_DIFF_CACHE_VERSION) return empty();
    // plan 6902: a sibling map, same `<merge-base> <tip>` key — the RAW changed top-level fields
    // per record shard path (bookkeeping not yet dropped, so a changed table needs no flush). A
    // cache written before this key existed simply has none and measures afresh.
    // An entry also carries `keys` (every top-level key either blob has, per shard) so a typo'd
    // declared field name can be told from a real one; an entry without them is a cache miss.
    // Older measurements folded verification names into value changes. Measure them again.
    const shardFields = new Map();
    const isNameMap = (o) =>
      o &&
      typeof o === 'object' &&
      !Array.isArray(o) &&
      Object.values(o).every((f) => Array.isArray(f) && f.every((x) => typeof x === 'string'));
    for (const e of Array.isArray(value.shardFields) ? value.shardFields : []) {
      if (
        OVERLAP_PAIR_RX.test(e?.key ?? '') &&
        isNameMap(e.shards) &&
        isNameMap(e.keys) &&
        isNameMap(e.named)
      )
        shardFields.set(e.key, { fields: e.shards, keys: e.keys, named: e.named });
    }
    const diffs = new Map();
    for (const e of Array.isArray(value.diffs) ? value.diffs : []) {
      if (
        OVERLAP_PAIR_RX.test(e?.key ?? '') &&
        Array.isArray(e.paths) &&
        e.paths.every((p) => typeof p === 'string')
      )
        diffs.set(e.key, e.paths);
    }
    const mergeBases = new Map();
    for (const e of Array.isArray(value.mergeBases) ? value.mergeBases : []) {
      if (OVERLAP_PAIR_RX.test(e?.key ?? '') && OVERLAP_SHA_RX.test(e?.base ?? ''))
        mergeBases.set(e.key, e.base);
    }
    // plan 8138: a sibling map, same key — the copy-refresh verdict per matching path, with the
    // spec it was judged under (another spec is a miss). A file without this key (an older
    // writer) simply measures afresh; the version stays 1 so the other maps keep hitting.
    const copyVerdicts = new Map();
    for (const e of Array.isArray(value.copyVerdicts) ? value.copyVerdicts : []) {
      if (
        OVERLAP_PAIR_RX.test(e?.key ?? '') &&
        typeof e.spec === 'string' &&
        e.verdicts &&
        typeof e.verdicts === 'object' &&
        !Array.isArray(e.verdicts) &&
        Object.values(e.verdicts).every(isCopyVerdict)
      )
        copyVerdicts.set(e.key, { spec: e.spec, verdicts: e.verdicts });
    }
    return { diffs, mergeBases, shardFields, copyVerdicts };
  } catch {
    return empty();
  }
}

// plan 8138: one stored copy-refresh verdict: `{ ok: true, changedRows }` or `{ ok: false, reason }`.
function isCopyVerdict(v) {
  return (
    !!v &&
    typeof v === 'object' &&
    ((v.ok === true && Number.isInteger(v.changedRows)) ||
      (v.ok === false && typeof v.reason === 'string'))
  );
}

// Keeps only the entries this pass used; nothing is written when the pass learned nothing new.
function writeOverlapDiffCache(
  file,
  cache,
  { usedDiffs, newDiffs, usedBases, newBases, usedShards, newShards, usedCopy, newCopy },
) {
  if (
    !file ||
    (newDiffs.size === 0 && newBases.size === 0 && newShards.size === 0 && newCopy.size === 0)
  )
    return;
  const kept = (map, used) => [...used].filter((k) => map.has(k)).map((k) => [k, map.get(k)]);
  try {
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteJsonSync(file, {
      version: OVERLAP_DIFF_CACHE_VERSION,
      diffs: kept(cache.diffs, usedDiffs).map(([key, paths]) => ({ key, paths })),
      mergeBases: kept(cache.mergeBases, usedBases).map(([key, base]) => ({ key, base })),
      shardFields: kept(cache.shardFields, usedShards).map(([key, m]) => ({
        key,
        shards: m.fields,
        keys: m.keys,
        named: m.named,
      })),
      copyVerdicts: kept(cache.copyVerdicts, usedCopy).map(([key, m]) => ({
        key,
        spec: m.spec,
        verdicts: m.verdicts,
      })),
    });
  } catch {
    // best effort: a lost write only means the next pass diffs that branch again
  }
}

// plan 6902: the field-aware half of the overlap check. `overlapSeedConfig(cfg)` turns the project's
// config (seedShardDir + shardIdPattern + the seedShardFields table, all project data) into
// `{ shardRx, table }`, or null when any of the three is absent (= every shared shard counts, today's
// behaviour). A record shard is a `.json` under the seed dir matching the pattern; its `.sidecar`
// sibling counts as the same shard. order.json, chains.json and derived dirs never match.
export function overlapSeedConfig(cfg) {
  const dir = cfg?.seedShardDir;
  const pattern = cfg?.shardIdPattern;
  const table = cfg?.seedShardFields;
  if (!dir || !pattern || !table) return null;
  const escaped = String(dir)
    .replace(/\/+$/, '')
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    return { shardRx: new RegExp(`^${escaped}/${pattern}$`), table };
  } catch {
    return null;
  }
}

// The record shard `.json` path a changed path belongs to (`.sidecar` -> its `.json`), or null.
function seedShardJsonPath(path, seed) {
  const json = path.endsWith('.sidecar') ? `${path.slice(0, -'.sidecar'.length)}.json` : path;
  return seed.shardRx.test(json) ? json : null;
}

// Measure which top-level fields differ between the merge-base and branch-tip blob of each shard
// path, in ONE `git cat-file --batch`. Returns `{ fields: Map<path, string[]>, complete }`: a path
// whose blobs cannot be read or parsed is simply absent (unmeasured -> the check defers, fail open).
// A shard added or removed by the branch changes every key it has. Key-by-key deep compare, so a
// field present on only one side counts as changed. `error` is the first such path's error (null
// when complete), for the caller's warning line. Also returns `keys`: every top-level key either
// blob has, so a declared name no shard carries (a typo) can be told from a real field.
// `named` tracks fields named by a changed verification entry without a value change.
function measureShardFields(repoRoot, paths, baseSpec, tipSpec, _exec) {
  const fields = new Map();
  const keys = new Map();
  const named = new Map();
  if (paths.length === 0) return { fields, keys, named, complete: true, error: null };
  const blobs = readBlobsBatched(
    repoRoot,
    [...paths.map((p) => `${baseSpec}:${p}`), ...paths.map((p) => `${tipSpec}:${p}`)],
    { _exec },
  );
  let complete = true;
  let error = null;
  const parse = (text) => {
    if (text === null) return {};
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  };
  paths.forEach((p, i) => {
    try {
      const [b, t] = [blobs[i], blobs[paths.length + i]];
      if (b === null && t === null) throw new Error('both blobs missing');
      const [base, tip] = [parse(b), parse(t)];
      const allKeys = [...new Set([...Object.keys(base), ...Object.keys(tip)])];
      const changed = new Set(allKeys.filter((k) => !isDeepStrictEqual(base[k], tip[k])));
      const names = verificationNamesChanged(base[VERIFICATIONS], tip[VERIFICATIONS]);
      named.set(p, [...new Set(names.filter((name) => !changed.has(name)))].sort());
      fields.set(p, [...changed].sort());
      keys.set(p, allKeys.sort());
    } catch (e) {
      complete = false;
      error ??= e;
    }
  });
  return { fields, keys, named, complete, error };
}

// plan 8138: the copy-refresh half of the overlap check. For each changed path matching
// `land.copyRefresh`, read its merge-base and tip blobs in ONE `git cat-file --batch` (the same
// pinned commits the branch diff named) and judge base -> tip with the merge driver's own
// `copyOnlyChange`. Returns `{ verdicts: Map<path, verdict>, complete }`, one verdict per path:
// `{ ok: true, changedRows }` or `{ ok: false, reason }`. A file the branch added or deleted, an
// unreadable blob and any throw are a not-ok verdict for that path alone. `complete` is false when
// any blob could not be read (a read failure is retried next pass, never cached).
function measureCopyRefresh(repoRoot, paths, baseSpec, tipSpec, spec, _exec) {
  const verdicts = new Map();
  if (paths.length === 0) return { verdicts, complete: true };
  let blobs;
  try {
    blobs = readBlobsBatched(
      repoRoot,
      [...paths.map((p) => `${baseSpec}:${p}`), ...paths.map((p) => `${tipSpec}:${p}`)],
      { _exec },
    );
  } catch (e) {
    for (const p of paths)
      verdicts.set(p, { ok: false, reason: `blobs unreadable (${e.message})` });
    return { verdicts, complete: false };
  }
  let complete = true;
  paths.forEach((p, i) => {
    try {
      const [b, t] = [blobs[i] ?? null, blobs[paths.length + i] ?? null];
      if (b === null || t === null) {
        // `missing` and an unframed read both arrive as null, so neither is cached
        complete = false;
        verdicts.set(p, {
          ok: false,
          reason:
            b === null && t === null
              ? 'both blobs unreadable'
              : b === null
                ? 'added by the branch (or base blob unreadable)'
                : 'deleted by the branch (or tip blob unreadable)',
        });
        return;
      }
      const v = copyOnlyChange(b, t, p, spec);
      verdicts.set(
        p,
        v?.ok === true && Number.isInteger(v.changedRows)
          ? { ok: true, changedRows: v.changedRows }
          : { ok: false, reason: String(v?.reason ?? 'no verdict') },
      );
    } catch (e) {
      complete = false;
      verdicts.set(p, { ok: false, reason: `measurement failed (${e?.message ?? e})` });
    }
  });
  return { verdicts, complete };
}

// plan 8138: the path matches `land.copyRefresh` (false on a null spec or a bad pattern).
function isCopyRefreshPath(path, spec) {
  if (!spec) return false;
  try {
    return matchCopyRefreshPath(path, spec) !== null;
  } catch {
    return false;
  }
}

// plan 8138: the two once-per-pass proofs that a land's merge of a matching path really runs the
// configured driver: the merge attribute of each path (`git check-attr --stdin -z merge`, ONE call)
// and the driver's registration (`git config --get merge.<driver>.driver`, which must equal the
// driver command; Git's default text merge is never proof). Any failure reads as unproven.
// The exact command ensure-merge-drivers.mjs registers; a value that merely names the script (a
// no-op wrapper, a missing argument) is not proof Git runs the driver.
function copyRefreshMergeProof(git, paths, spec) {
  const attrs = {};
  if (paths.length > 0) {
    try {
      const out = String(
        git(['check-attr', '--stdin', '-z', 'merge'], {
          input: paths.join('\0') + '\0',
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      ).split('\0');
      // -z output: `<path> NUL <attribute> NUL <value> NUL` per path
      for (let i = 0; i + 2 < out.length; i += 3) {
        if (out[i + 1] === 'merge') attrs[out[i]] = out[i + 2];
      }
    } catch {
      // no attributes read -> no path is proven
    }
  }
  let driverRegistered = false;
  try {
    const cmd = String(git(['config', '--get', `merge.${spec.driver}.driver`])).trim();
    driverRegistered = cmd === COPY_REFRESH_DRIVER_COMMAND;
  } catch {
    driverRegistered = false;
  }
  return { attrs, driverRegistered };
}

// plan 6902 S11: the shard's verification list is the one bookkeeping field whose entries are hand
// locks and trust claims on the fields they name. Mirrors seed-shard-merge.mjs entryNames: the
// strings of verifiedFields and retractedFields plus the keys of priorValues, each cut at the first
// `.` or `[`. (scripts/coord imports no project code, so the rule is restated here.)
const VERIFICATIONS = 'verifications';
function verificationEntryNames(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
  const names = [];
  for (const list of [entry.verifiedFields, entry.retractedFields])
    if (Array.isArray(list)) names.push(...list.filter((n) => typeof n === 'string'));
  if (
    entry.priorValues &&
    typeof entry.priorValues === 'object' &&
    !Array.isArray(entry.priorValues)
  )
    names.push(...Object.keys(entry.priorValues));
  return names.map((n) => n.split(/[.[]/)[0]).filter(Boolean);
}

// Names of every entry present in only one of the two lists (multiset difference both ways).
function verificationNamesChanged(baseList, tipList) {
  const rest = Array.isArray(tipList) ? [...tipList] : [];
  const oneSided = [];
  for (const entry of Array.isArray(baseList) ? baseList : []) {
    const at = rest.findIndex((e) => isDeepStrictEqual(e, entry));
    if (at >= 0) rest.splice(at, 1);
    else oneSided.push(entry);
  }
  oneSided.push(...rest);
  return oneSided.flatMap(verificationEntryNames);
}

// A declared name is KNOWN when the table names it (a group member or a bookkeeping field) or a
// measured shard blob of the in-flight branch carries it as a top-level key. An unknown name is
// most likely a typo, and the drain must not free a shared shard on a name nothing can collide with.
function seedFieldsKnown(declared, table, keySets) {
  const known = new Set(Object.keys(table.bookkeeping ?? {}));
  for (const g of table.groups ?? []) for (const f of g.fields) known.add(f);
  for (const ks of keySets) for (const k of ks) known.add(k);
  return declared.every((f) => known.has(f));
}

// The declared field a measured in-flight field collides with: the same field, or one of the same
// group (S2: tied fields are one fact). Verification names collide only on the same field.
// Bookkeeping fields never collide.
function seedFieldsCollide(declared, measured, named, table) {
  const groupOf = new Map();
  for (const g of table.groups ?? []) for (const f of g.fields) groupOf.set(f, g.name);
  const keyOf = (f) => (groupOf.has(f) ? `group:${groupOf.get(f)}` : `field:${f}`);
  const live = (f) => !Object.hasOwn(table.bookkeeping ?? {}, f);
  const mine = new Set(declared.filter(live).map(keyOf));
  return (
    measured.some((f) => live(f) && mine.has(keyOf(f))) ||
    named.some((f) => live(f) && declared.includes(f))
  );
}

// The branch half: which in-progress plans are in flight on origin, and the paths each one's live
// branches change. Returns `{ prefixes, inFlight }`, or null when the check is off (nothing to
// compare, or any error). `cacheFile` (plan 6316) defaults to the MAIN cache on a real run and to
// none under an injected git, so fixture tests never touch the disk unless they ask to.
export function buildOverlapInFlight(
  repoRoot,
  onOriginIds,
  prefixes,
  {
    ref = 'origin/master',
    planIo = null,
    _exec = execFileSync,
    log = console.error,
    nowMs = Date.now(),
    cacheFile = _exec === execFileSync && repoRoot ? overlapDiffCachePath(repoRoot) : null,
    // plan 6902: `{ shardRx, table }` from overlapSeedConfig, or null = today's check (no fields)
    seed = null,
    // plan 8138: the resolved `land.copyRefresh` spec, or null = no copy-refresh exemption
    copyRefresh = null,
    // plan 8138: how the board counts a shared path, `{ recordRx, dataRoots }` (see
    // overlapClassifyConfig); null = every path not matching the seed rule counts as code
    classify = null,
  } = {},
) {
  if (!repoRoot || !onOriginIds || onOriginIds.size === 0) return null;
  try {
    const git = (args, extra = {}) =>
      _exec('git', ['-C', repoRoot, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
        maxBuffer: 1e8,
        ...extra,
      });
    // `-z`: paths come back NUL-separated and UNQUOTED — without it git C-quotes a non-ASCII
    // path ("d\303\266/…") and the in-progress plan filenames below would never match.
    const nulList = (out) => String(out).split('\0').filter(Boolean);
    const tracked = planIo
      ? planIo.list(OVERLAP_IN_PROGRESS_PREFIX.slice(0, -1), { recursive: true })
      : nulList(git(['ls-tree', '-r', '-z', '--name-only', ref]));
    const inProgressIds = new Set();
    for (const p of tracked) {
      if (!p.startsWith(OVERLAP_IN_PROGRESS_PREFIX)) continue;
      // the module's ONE plan-filename id rule: a date-slugged legacy `2026-05-16-foo.md` has no id
      const hit = PLAN_BASENAME_ID_RX.exec(p.slice(p.lastIndexOf('/') + 1));
      if (hit) inProgressIds.add(canonicalPlanId(hit[1]));
    }
    // plan 6263: branches are on origin but nothing reads as in progress — a wrong source (master
    // after the plan-store cutover) looked exactly like "nothing in flight"; say the check is off.
    if (inProgressIds.size === 0) {
      const at = planIo ? `${planIo.source ?? 'plans'} ${String(planIo.sha ?? '?')}` : `git ${ref}`;
      log(
        `queue-drain: WARNING — overlap-in-flight check is OFF for this pass (no plan in progress at ${at.slice(0, 60)}).`,
      );
      return null;
    }
    // LIVENESS BOUND: an in-flight branch defers others only while it is LIVE. `deadSeedVerdict`
    // reports `carries-work` (`fresh: false`) for EVERY branch with commits of its own, so `fresh`
    // cannot be the signal. Live = a fresh gate-blocked heartbeat (`gateBlocked`), OR (liveness
    // known AND the branch TIP commit is younger than DEAD_SEED_MIN_AGE_MS, the dead-seed gate's own
    // 6h clock). A stale in-flight branch (no commit for 6h, no fresh heartbeat), a
    // `livenessUnknown` head, or a tip age that cannot be read contributes NO paths (fail open), so
    // a dead in-flight plan stops deferring overlapping ready plans instead of starving them.
    const candidateBranches = new Map();
    for (const [id, branches] of onOriginIds) {
      if (!inProgressIds.has(canonicalPlanId(id))) continue;
      const cand = (branches ?? []).filter(
        (b) => b.gateBlocked === true || b.livenessUnknown !== true,
      );
      if (cand.length > 0) candidateBranches.set(id, cand);
    }
    if (candidateBranches.size === 0) return null;
    const allNames = [...new Set([...candidateBranches.values()].flat().map((b) => b.name))];

    // plan 6316: the local pass (cache mode only). A branch whose ls-remote tip is already a local
    // commit needs no fetch: its age is read from that commit object (the ls-remote sha IS the
    // remote tip, so it is the date the fetched ref would carry) and its diff, if it is live, comes
    // from the cache or runs locally against that sha. A dead tip is then judged without a fetch
    // as well, so an unchanged board run fetches nothing. Any doubt in this pass (a git error, a
    // missing date) leaves the branch to today's fetch path.
    const cache = readOverlapDiffCache(cacheFile);
    const refSha = OVERLAP_SHA_RX.test(String(ref)) ? String(ref) : null;
    const used = {
      usedDiffs: new Set(),
      newDiffs: new Set(),
      usedBases: new Set(),
      newBases: new Set(),
      usedShards: new Set(),
      newShards: new Set(),
      usedCopy: new Set(),
      newCopy: new Set(),
    };
    const copySpecKey = copyRefresh ? JSON.stringify(copyRefresh) : null;
    const mergeBaseOf = (tip) => {
      const memoKey = refSha ? `${refSha} ${tip}` : null;
      if (memoKey && cache.mergeBases.has(memoKey)) {
        used.usedBases.add(memoKey);
        return cache.mergeBases.get(memoKey);
      }
      const base = String(git(['merge-base', ref, tip])).trim();
      if (!OVERLAP_SHA_RX.test(base)) throw new Error(`unreadable merge base for ${tip}`);
      if (memoKey) {
        cache.mergeBases.set(memoKey, base);
        used.usedBases.add(memoKey);
        used.newBases.add(memoKey);
      }
      return base;
    };
    const tipAgeMs = new Map();
    const tipOf = new Map(); // branch name -> the exact commit its diff names
    const local = new Set(); // names judged from a local tip object, never fetched
    if (cacheFile) {
      // plan 6316 review round 4: the tips are read FRESH here, in one ls-remote of exactly these
      // branches, not taken from the pass's opening ls-remote. Before the cache this pass fetched,
      // which saw any commit pushed since that opening read (the dead-seed pass sits in between and
      // can take tens of seconds); judging the older sha would miss such a commit. A failed or
      // partial read sends the unread branches to today's fetch path.
      const tipByName = new Map();
      try {
        const out = git(['ls-remote', 'origin', ...allNames.map((n) => `refs/heads/${n}`)], {
          timeout: 20000,
        });
        const wanted = new Set(allNames);
        for (const line of String(out).split('\n')) {
          const [sha, refname] = line.trim().split(/\s+/);
          const name = refname?.startsWith('refs/heads/')
            ? refname.slice('refs/heads/'.length)
            : null;
          if (name && wanted.has(name) && OVERLAP_SHA_RX.test(sha ?? '')) tipByName.set(name, sha);
        }
      } catch {
        tipByName.clear(); // no fresh tips -> every branch takes the fetch path
      }
      if (tipByName.size > 0) {
        try {
          const present = new Set();
          for (const line of String(
            git(['cat-file', '--batch-check'], {
              input: [...new Set(tipByName.values())].map((t) => `${t}\n`).join(''),
              stdio: ['pipe', 'pipe', 'pipe'],
            }),
          ).split('\n')) {
            const [sha, type] = line.trim().split(/\s+/);
            if (type === 'commit') present.add(sha);
          }
          const presentTips = [...new Set([...tipByName.values()].filter((t) => present.has(t)))];
          if (presentTips.length > 0) {
            const dates = new Map();
            for (const line of String(
              git(['log', '--no-walk', '--format=%H%x00%ct', ...presentTips]),
            ).split('\n')) {
              const [sha, unix] = line.trim().split('\0');
              const t = Number(unix);
              if (sha && unix && Number.isFinite(t)) dates.set(sha, t);
            }
            for (const [name, tip] of tipByName) {
              if (!present.has(tip) || !dates.has(tip)) continue;
              local.add(name);
              tipOf.set(name, tip);
              tipAgeMs.set(name, nowMs - dates.get(tip) * 1000);
            }
          }
        } catch {
          for (const n of local) {
            tipOf.delete(n);
            tipAgeMs.delete(n);
          }
          local.clear(); // any doubt -> every branch takes today's fetch path
        }
      }
    }

    // ONE fetch for every in-flight branch the local pass did not answer (explicit refspecs); on
    // failure fall back to the per-branch fetch, each still fail-open.
    const fetchNames = allNames.filter((n) => !local.has(n));
    const refspec = (n) => `+refs/heads/${n}:refs/remotes/origin/${n}`;
    const fetched = new Set();
    if (fetchNames.length > 0) {
      try {
        git(['fetch', '--quiet', 'origin', ...fetchNames.map(refspec)]);
        for (const n of fetchNames) fetched.add(n);
      } catch {
        for (const n of fetchNames) {
          try {
            git(['fetch', '--quiet', 'origin', refspec(n)]);
            fetched.add(n);
          } catch {
            // this branch contributes nothing (fail open)
          }
        }
      }
    }
    // Tip ages (committer time of origin/<name>) in ONE call, after the fetch. A name missing from
    // the output or a thrown read leaves the age unknown -> only a gate-blocked head still counts.
    // plan 6316: the same call reports each fetched tip's sha, so the diff below names that exact
    // commit (a concurrent fetch moving the ref in between can no longer mismatch the cache key).
    const fetchedNames = fetchNames.filter((n) => fetched.has(n));
    if (fetchedNames.length > 0) {
      try {
        const out = git([
          'for-each-ref',
          '--format=%(refname:strip=3)%00%(committerdate:unix)%00%(objectname)',
          ...fetchedNames.map((n) => `refs/remotes/origin/${n}`),
        ]);
        for (const line of String(out).split('\n')) {
          const [n, unix, tip] = line.split('\0');
          const t = Number(unix);
          if (n && unix && Number.isFinite(t)) tipAgeMs.set(n, nowMs - t * 1000);
          if (n && OVERLAP_SHA_RX.test(String(tip ?? '').trim())) tipOf.set(n, String(tip).trim());
        }
      } catch {
        // ages unreadable -> no non-gate-blocked head counts (fail open)
      }
    }
    const known = (name) => fetched.has(name) || local.has(name);
    const liveBranches = new Map();
    for (const [id, branches] of candidateBranches) {
      const live = branches.filter(
        (b) =>
          known(b.name) &&
          (b.gateBlocked === true ||
            (tipAgeMs.has(b.name) &&
              tipAgeMs.get(b.name) >= -OVERLAP_TIP_CLOCK_SKEW_MS &&
              tipAgeMs.get(b.name) < DEAD_SEED_MIN_AGE_MS)),
      );
      if (live.length > 0) liveBranches.set(id, live);
    }
    const inFlight = new Map();
    for (const [id, branches] of liveBranches) {
      const paths = new Set();
      // plan 6902: path -> raw changed top-level fields, for the record shards this id's branches
      // changed and could be measured; `unmeasured` holds a shard path any branch could not read.
      const shardFields = new Map();
      const shardNamed = new Map();
      const shardKeys = new Map(); // path -> every top-level key either blob carries
      const unmeasured = new Set();
      // plan 8138: matching path -> one verdict per branch that changed it, `{ branch, ok, ... }`
      const copyVerdicts = new Map();
      const branchNames = []; // every branch whose diff contributed paths, in order
      const branchPaths = {}; // plan 8138: branch -> the paths its own diff changed
      let branchName = null;
      for (const b of branches) {
        if (!known(b.name)) continue;
        try {
          const tip = tipOf.get(b.name) ?? null;
          // plan 6316: the cache key, when this run can name one (cache mode and a known tip)
          let key = null;
          if (cacheFile && tip) {
            try {
              key = `${mergeBaseOf(tip)} ${tip}`;
            } catch {
              key = null; // no merge base -> neither looked up nor stored
            }
          }
          let changed;
          if (key && cache.diffs.has(key)) {
            changed = cache.diffs.get(key);
            used.usedDiffs.add(key);
          } else {
            changed = nulList(
              git([
                'diff',
                '-z',
                '--no-renames',
                '--name-only',
                `${ref}...${tip ?? `origin/${b.name}`}`,
              ]),
            );
            // plan 6316: store only a diff that succeeded, under the exact tip it named
            if (key) {
              cache.diffs.set(key, changed);
              used.usedDiffs.add(key);
              used.newDiffs.add(key);
            }
          }
          for (const t of changed) paths.add(t);
          if (seed) {
            const shardPaths = [
              ...new Set(changed.map((t) => seedShardJsonPath(t, seed)).filter(Boolean)),
            ];
            if (shardPaths.length > 0) {
              // its own try: a measure failure must never drop the branch's paths (fail open to
              // today's deferral for these shards only)
              let measureError = null;
              let measuredNow = null;
              try {
                const tipSpec = tip ?? `origin/${b.name}`;
                let measured = key ? cache.shardFields.get(key) : null;
                if (
                  measured &&
                  shardPaths.every(
                    (p) => Object.hasOwn(measured.fields, p) && Object.hasOwn(measured.named, p),
                  )
                ) {
                  used.usedShards.add(key);
                } else {
                  const base = tip
                    ? mergeBaseOf(tip)
                    : String(git(['merge-base', ref, tipSpec])).trim();
                  if (!OVERLAP_SHA_RX.test(base)) throw new Error('unreadable merge base');
                  const m = measureShardFields(repoRoot, shardPaths, base, tipSpec, _exec);
                  measureError = m.error;
                  measured = {
                    fields: Object.fromEntries(m.fields),
                    keys: Object.fromEntries(m.keys),
                    named: Object.fromEntries(m.named),
                  };
                  // only a COMPLETE read is stored (a failed read is retried next pass)
                  if (key && m.complete) {
                    cache.shardFields.set(key, measured);
                    used.usedShards.add(key);
                    used.newShards.add(key);
                  }
                }
                measuredNow = measured;
                for (const p of shardPaths) {
                  if (!Object.hasOwn(measured.fields, p)) unmeasured.add(p);
                  else {
                    shardFields.set(p, [
                      ...new Set([...(shardFields.get(p) ?? []), ...measured.fields[p]]),
                    ]);
                    shardNamed.set(p, [
                      ...new Set([...(shardNamed.get(p) ?? []), ...measured.named[p]]),
                    ]);
                    shardKeys.set(p, [
                      ...new Set([...(shardKeys.get(p) ?? []), ...(measured.keys[p] ?? [])]),
                    ]);
                  }
                }
              } catch (e) {
                measureError = e;
                for (const p of shardPaths) unmeasured.add(p);
              }
              // plan 8296: say what could not be measured; the plan is deferred either way
              const missed = shardPaths.filter(
                (p) => !measuredNow || !Object.hasOwn(measuredNow.fields, p),
              ).length;
              if (missed > 0) {
                const why = String(measureError?.message ?? measureError)
                  .replace(/\s+/g, ' ')
                  .trim();
                log(
                  `queue-drain: WARNING — ${b.name}: ${missed} of ${shardPaths.length} record ` +
                    `file(s) not measured (${why}).`,
                );
              }
            }
          }
          if (copyRefresh) {
            const copyPaths = [
              ...new Set(changed.filter((t) => isCopyRefreshPath(t, copyRefresh))),
            ];
            if (copyPaths.length > 0) {
              // every branch that changed a path gets a verdict for it, failure included, so a
              // branch can never go unmeasured; its own try keeps the branch's paths and the
              // other measurements whatever happens here
              const mine = new Map(
                copyPaths.map((p) => [p, { ok: false, reason: 'not measured' }]),
              );
              try {
                // the SAME pinned commits the diff named: an unpinned tip proves nothing
                if (!tip) throw new Error('branch tip not pinned');
                const cached = key ? cache.copyVerdicts.get(key) : null;
                let verdicts;
                if (
                  cached &&
                  cached.spec === copySpecKey &&
                  copyPaths.every((p) => Object.hasOwn(cached.verdicts, p))
                ) {
                  used.usedCopy.add(key);
                  verdicts = cached.verdicts;
                } else {
                  const base = mergeBaseOf(tip);
                  const m = measureCopyRefresh(repoRoot, copyPaths, base, tip, copyRefresh, _exec);
                  verdicts = Object.fromEntries(m.verdicts);
                  // only a COMPLETE read is stored (a failed read is retried next pass)
                  if (key && m.complete) {
                    cache.copyVerdicts.set(key, { spec: copySpecKey, verdicts });
                    used.usedCopy.add(key);
                    used.newCopy.add(key);
                  }
                }
                for (const p of copyPaths) if (isCopyVerdict(verdicts[p])) mine.set(p, verdicts[p]);
              } catch (e) {
                for (const p of copyPaths)
                  mine.set(p, { ok: false, reason: `measurement failed (${e?.message ?? e})` });
              }
              for (const [p, v] of mine)
                copyVerdicts.set(p, [...(copyVerdicts.get(p) ?? []), { branch: b.name, ...v }]);
            }
          }
          if (changed.length > 0) {
            branchNames.push(b.name);
            branchPaths[b.name] = [...changed];
          }
          // plan 6263 review: name a branch only once its diff actually contributed paths
          if (paths.size > 0) branchName ??= b.name;
        } catch {
          // this branch contributes nothing (fail open); another branch of the id may still
        }
      }
      if (paths.size > 0) {
        const entry = {
          branch: branchName,
          branches: branchNames,
          paths: [...paths],
          branchPaths,
        };
        if (copyVerdicts.size > 0) entry.copyRefresh = Object.fromEntries(copyVerdicts);
        if (unmeasured.size > 0) entry.unmeasured = [...unmeasured];
        for (const p of unmeasured) {
          shardFields.delete(p);
          shardKeys.delete(p);
          shardNamed.delete(p);
        }
        if (shardFields.size > 0) {
          entry.shardFields = Object.fromEntries(shardFields);
          entry.shardKeys = Object.fromEntries(shardKeys);
          entry.shardNamed = Object.fromEntries(shardNamed);
        }
        inFlight.set(canonicalPlanId(id), entry);
      }
    }
    writeOverlapDiffCache(cacheFile, cache, used);
    if (inFlight.size === 0) return null;
    const result = seed ? { prefixes, inFlight, seed } : { prefixes, inFlight };
    if (classify) result.classify = classify;
    if (copyRefresh) {
      // plan 8138: the attribute and driver proofs, once per pass, for every measured path
      const measuredPaths = [
        ...new Set([...inFlight.values()].flatMap((e) => Object.keys(e.copyRefresh ?? {}))),
      ].sort();
      result.copyRefresh = {
        spec: copyRefresh,
        ...(measuredPaths.length > 0
          ? copyRefreshMergeProof(git, measuredPaths, copyRefresh)
          : { attrs: {}, driverRegistered: false }),
      };
    }
    return result;
  } catch (e) {
    log(`queue-drain: WARNING — overlap-in-flight check is OFF for this pass (${e.message}).`);
    return null;
  }
}

// plan 8138: a section-level declaration error. A plan carrying one gets no new exemption: its
// whole union counts for overlap (possible paths included) and no copy-refresh path is freed.
const OVERLAP_SECTION_ERRORS = [
  'possible-without-definite',
  'annotation-in-possible-section',
  'duplicate-section',
];
// plan 8138: a bullet with several paths: its recovered extra paths are declarations whose
// annotation cannot be read, so they never vouch for a copy refresh.
const OVERLAP_SEVERAL_PATHS = 'several-paths-on-one-bullet';

// plan 8138: one parsed file list -> the overlap surface (the DEFINITE paths; possible paths never
// enter the overlap decision) and the copy-refresh intent `{ entries, granted }`: `entries` is one
// `{ path, refreshCopiesOnly }` per definite declaration (recovered extra paths read as
// unannotated), `granted` is false when an invalid declaration forbids any exemption.
function overlapSurfaceOf(parsed) {
  const invalid = Array.isArray(parsed.invalid) ? parsed.invalid : [];
  const has = (prefix) => invalid.some((x) => String(x?.reason ?? '').startsWith(prefix));
  const sectionError = OVERLAP_SECTION_ERRORS.some(has);
  const definite = Array.isArray(parsed.definite) ? parsed.definite : parsed.paths;
  const surface = sectionError ? parsed.paths : definite;
  const entries = Array.isArray(parsed.definiteEntries) ? [...parsed.definiteEntries] : [];
  const declared = new Set(entries.map((e) => e.path));
  for (const p of definite)
    if (!declared.has(p)) entries.push({ path: p, refreshCopiesOnly: false });
  return { surface, intent: { entries, granted: !sectionError && !has(OVERLAP_SEVERAL_PATHS) } };
}

// plan 8138: why the candidate's own declarations do or do not vouch for a copy refresh of `path`:
// null when every covering definite declaration (the exact file, or a folder it sits under) carries
// the annotation, else the reason the wait stays.
function copyIntentRefusal(intent, path) {
  if (!intent) return 'no file list read for this plan';
  if (!intent.granted) return 'an invalid file-list declaration grants no exemption';
  const covering = intent.entries.filter(
    (e) => e.path === path || (e.path.endsWith('/') && path.startsWith(e.path)),
  );
  if (covering.length === 0) return 'no definite declaration covers this path';
  if (!covering.every((e) => e.refreshCopiesOnly === true))
    return covering.some((e) => e.refreshCopiesOnly === true)
      ? 'mixed intent: not every covering declaration is marked refresh-copies only'
      : 'not declared refresh-copies only';
  return null;
}

// The candidate half: each not-excluded candidate's declared file surface, read from its body, over
// a branch half `buildOverlapInFlight` returned. Per view under `--board` (each view has its own
// candidates); `buildOverlapContext` above composes the two for every other caller.
export function overlapSurfaces(
  branches,
  repoRoot,
  metas,
  { ref = 'origin/master', planIo = null, _exec = execFileSync, log = console.error } = {},
) {
  if (!branches) return null;
  try {
    const surfaceById = new Map();
    // ONE `git cat-file --batch` for every candidate body (a vanished blob -> null -> empty surface)
    const cands = metas.filter((m) => !m.exclude);
    let bodies = [];
    try {
      if (planIo) {
        // plan 6263: read each candidate at its exact path in the plan-store snapshot (the same
        // path the legacy read names), so two records sharing an id never swap bodies.
        const paths = cands.map(readyPlanPath);
        planIo.prefetch?.(paths);
        bodies = paths.map((p) => planIo.read(p));
      } else {
        bodies = readBlobsBatched(
          repoRoot,
          cands.map((m) => `${ref}:${readyPlanPath(m)}`),
          { _exec },
        );
      }
    } catch {
      // unreadable bodies -> empty surfaces -> never deferred
    }
    // plan 8138: the copy-refresh intent per candidate, only when the exemption is configured
    const copyIntentById = branches.copyRefresh ? new Map() : null;
    cands.forEach((m, i) => {
      if (typeof bodies[i] !== 'string') return;
      const { surface, intent } = overlapSurfaceOf(parseFilesThisPlanChanges(bodies[i]));
      const id = canonicalPlanId(m.id);
      if (surface.length > 0) surfaceById.set(id, surface);
      if (copyIntentById && surface.length > 0) copyIntentById.set(id, intent);
    });
    return {
      prefixes: branches.prefixes,
      inFlight: branches.inFlight,
      surfaceById,
      ...(branches.seed ? { seed: branches.seed } : {}),
      ...(branches.classify ? { classify: branches.classify } : {}),
      ...(branches.copyRefresh ? { copyRefresh: branches.copyRefresh, copyIntentById } : {}),
    };
  } catch (e) {
    log(`queue-drain: WARNING — overlap-in-flight check is OFF for this pass (${e.message}).`);
    return null;
  }
}

// plan 8138: the copy-refresh exemption for one candidate against one in-flight plan. A shared path
// matching `land.copyRefresh` is EXEMPTED only when all hold: its merge attribute is the configured
// driver, that driver is registered (naming the driver script), every covering definite declaration
// of the candidate is marked `refresh-copies only` with no invalid declaration, and EVERY branch of
// the in-flight plan that changed the path has a measured copy-only verdict for it. Anything else
// keeps the path, with the first reason found. Returns `{ exempted, kept: [{ path, reason }] }`, or
// null when no shared path matches.
function copyRefreshVerdicts(shared, inf, overlap, intent) {
  const { spec, attrs = {}, driverRegistered = false } = overlap.copyRefresh;
  const exempted = [];
  const kept = [];
  for (const p of shared) {
    if (!isCopyRefreshPath(p, spec)) continue;
    const verdicts = inf.copyRefresh?.[p] ?? [];
    const failed = verdicts.find((v) => v?.ok !== true);
    let reason = copyIntentRefusal(intent, p);
    if (reason) {
      // the candidate's own declarations decide first
    } else if (attrs[p] !== spec.driver)
      reason = `merge attribute is ${attrs[p] ?? 'unknown'}, not ${spec.driver}`;
    else if (!driverRegistered) reason = `merge driver ${spec.driver} is not registered`;
    else if (verdicts.length === 0) reason = 'no measured branch change';
    else if (failed) reason = `${failed.branch ?? 'a branch'}: ${failed.reason ?? 'not copy-only'}`;
    if (reason) kept.push({ path: p, reason });
    else exempted.push(p);
  }
  return exempted.length + kept.length > 0 ? { exempted, kept } : null;
}

// plan 8138: how a shared path is counted for the explanation. Config only, no project path in kit
// code: a seed record is a `.json` under `seedShardDir` matching `shardIdPattern` (its `.sidecar`
// sibling too); other data is anything under a configured data root; the rest counts as code.
function overlapClassifyConfig(cfg) {
  if (!cfg) return null;
  const dataRoots = [
    cfg.seedShardDir,
    ...(cfg.derivedShardDirs ?? []),
    ...(cfg.derivedGlobalFiles ?? []),
    ...(cfg.jobOutputPrefixes ?? []),
    ...(cfg.land?.overlapDataRoots ?? []),
  ].filter((r) => typeof r === 'string' && r.length > 0);
  let recordRx = null;
  const dir = cfg.seedShardDir;
  const pattern = cfg.shardIdPattern;
  if (dir && pattern) {
    const escaped = String(dir)
      .replace(/\/+$/, '')
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      recordRx = new RegExp(`^${escaped}/${pattern}$`);
    } catch {
      recordRx = null;
    }
  }
  return { recordRx, dataRoots };
}

// 'record' | 'data' | 'code' for one shared path
function classifyOverlapPath(path, overlap) {
  const p = String(path).replaceAll('\\', '/');
  const rx = overlap.classify?.recordRx ?? overlap.seed?.shardRx ?? null;
  const json = p.endsWith('.sidecar') ? `${p.slice(0, -'.sidecar'.length)}.json` : p;
  if (rx?.test(json)) return 'record';
  for (const root of overlap.classify?.dataRoots ?? []) {
    const r = root.replace(/\/+$/, '');
    if (p === r || p.startsWith(`${r}/`)) return 'data';
  }
  const spec = overlap.copyRefresh?.spec;
  if (spec) {
    try {
      if (matchCopyRefreshPath(p, spec)) return 'data';
    } catch {
      // a bad pattern classifies nothing
    }
  }
  return 'code';
}

// plan 8138: one readable line for one blocking plan of an `overlap` row (the excluded-row key
// `overlapDetailOf` builds). Only the stderr list of a run with nothing to take prints it; the
// ready board names just the blocking plan (plan 8381).
export function overlapBlockerLine(b) {
  const n = b.paths ?? {};
  const branches = b.branches?.length ? ` (${b.branches.join(', ')})` : '';
  const code = b.codePaths?.length
    ? `; code: ${b.codePaths.join(', ')}${b.codeMore > 0 ? ` +${b.codeMore} more` : ''}`
    : '';
  const unmeasured = b.unmeasured > 0 ? `; ${b.unmeasured} record file(s) not measured` : '';
  return (
    `blocked by in-flight plan ${b.planId}${branches}: ${n.code ?? 0} code, ` +
    `${n.record ?? 0} record, ${n.data ?? 0} data${code}${unmeasured}`
  );
}

// The structured explanation of one blocking in-flight plan (plan 8138): its contributing
// branches, the counts per class and the first five code paths.
function overlapDetailOf(hit, overlap) {
  const counts = { code: 0, record: 0, data: 0 };
  const codePaths = [];
  for (const p of hit.shared) {
    const cls = classifyOverlapPath(p, overlap);
    counts[cls] += 1;
    if (cls === 'code') codePaths.push(p);
  }
  return {
    planId: hit.inId,
    branches: hit.branches,
    paths: counts,
    codePaths: codePaths.slice(0, 5),
    codeMore: Math.max(0, codePaths.length - 5),
    ...(hit.unmeasured > 0 ? { unmeasured: hit.unmeasured } : {}),
  };
}

// Stamp `overlap-in-flight` onto a COPY of each single-plan candidate whose declared surface shares
// a non-coordination path with an in-flight plan's branch diff (selectEligible stays pure). Batch
// members are already `exclude: 'batch'` and a land-only hand-off has nothing left to build, so
// neither is touched. ANY throw returns the input unchanged — the pre-plan eligibility set.
function applyOverlapInFlight(metas, overlap) {
  if (!overlap || !overlap.inFlight || overlap.inFlight.size === 0 || !overlap.surfaceById)
    return metas;
  try {
    const inFlight = [...overlap.inFlight].sort((a, b) => Number(a[0]) - Number(b[0]));
    return metas.map((m) => {
      if (m.exclude || m.landHandoff) return m;
      const id = canonicalPlanId(m.id);
      const surface = overlap.surfaceById.get(id);
      if (!surface || surface.length === 0) return m;
      const hits = [];
      for (const [inId, inf] of inFlight) {
        if (inId === id) continue;
        let shared = sharedChangedPaths(surface, inf.paths, overlap.prefixes);
        // plan 6902: a shared record shard (or its sidecar) the in-flight branch changed only in
        // fields this plan never declared writing, nor shares a group with, is not a clash. A shard
        // whose fields could not be measured, any other shared path, and a plan with no
        // `seedFields` all keep today's verdict.
        // A declared name nothing knows (not in the table, in no measured shard of that branch) is
        // treated as no declaration at all for this pair: the land cannot vouch for a typo.
        if (
          shared.length > 0 &&
          overlap.seed &&
          m.seedFields?.length > 0 &&
          seedFieldsKnown(m.seedFields, overlap.seed.table, Object.values(inf.shardKeys ?? {}))
        )
          shared = shared.filter((p) => {
            const json = seedShardJsonPath(p, overlap.seed);
            const measured = json ? inf.shardFields?.[json] : null;
            const named = json ? inf.shardNamed?.[json] : null;
            return !(
              measured &&
              !seedFieldsCollide(m.seedFields, measured, named ?? [], overlap.seed.table)
            );
          });
        // plan 8138: then the copy-refresh gate (copyRefreshVerdicts above); every path it cannot
        // prove keeps the wait, and the per-path decisions ride the hit for the board.
        const hit = { inId, branch: inf.branch, branches: inf.branches ?? [inf.branch] };
        if (shared.length > 0 && overlap.copyRefresh) {
          const decided = copyRefreshVerdicts(
            shared,
            inf,
            overlap,
            overlap.copyIntentById?.get(id),
          );
          if (decided) {
            shared = shared.filter((p) => !decided.exempted.includes(p));
            hit.copyRefresh = decided;
          }
        }
        if (shared.length > 0) {
          // only the branches whose own diff changed a still-shared path are named
          const set = new Set(shared);
          const named = inf.branchPaths
            ? hit.branches.filter((b) =>
                (inf.branchPaths[b] ?? []).some((q) => set.has(String(q).replaceAll('\\', '/'))),
              )
            : hit.branches;
          // plan 8296: only a declaring plan is told, since the read changes no other verdict
          if (m.seedFields?.length > 0 && inf.unmeasured) {
            const shards = new Set(shared.map((p) => seedShardJsonPath(p, overlap.seed)));
            hit.unmeasured = inf.unmeasured.filter((p) => shards.has(p)).length;
          }
          hits.push({ ...hit, branches: named.length > 0 ? named : hit.branches, shared });
        }
      }
      if (hits.length === 0) return m;
      const [first, ...rest] = hits;
      // plan 8131: an attributed high-priority plan starts despite shared files. ONLY this stamp
      // is waived: every earlier gate (operator, batch, claim, dependency, seed, land) already ran
      // and landing order is untouched. The note rides the item so the board can say why.
      if (m.priorityValid) {
        return {
          ...m,
          overlapWaived: { inId: first.inId, branch: first.branch ?? null, shared: first.shared },
          overlapWaivedReason:
            `overlap waived: valid high priority, shares ${first.shared.length} path(s) with ` +
            `in-flight plan ${first.inId}${first.branch ? ` (${first.branch})` : ''} ` +
            `(${first.shared.slice(0, 5).join(', ')}${first.shared.length > 5 ? ', …' : ''})` +
            `${rest.length ? ` and ${rest.length} more in-flight plan(s)` : ''}`,
        };
      }
      return {
        ...m,
        // plan 8138: the structured hits (in-flight id, contributing branches, shared paths and the
        // copy-refresh decisions), kept for the explanation the board prints
        overlapHits: hits,
        overlapDetail: hits.map((h) => overlapDetailOf(h, overlap)),
        exclude: 'overlap-in-flight',
        excludeReason:
          `overlap-in-flight: declared file surface overlaps in-flight plan ${first.inId}` +
          `${first.branch ? ` (${first.branch})` : ''} on ${first.shared.length} path(s) ` +
          `(${first.shared.slice(0, 5).join(', ')}${first.shared.length > 5 ? ', …' : ''})` +
          `${rest.length ? ` and ${rest.length} more in-flight plan(s)` : ''} — deferred until ` +
          'it lands, re-evaluated every pass',
      };
    });
  } catch {
    return metas;
  }
}

// --- CLI: fs + board.mjs wiring ----------------------------------------------

// The real scripts/ directory, NOT this module's own: every spawn below runs `board.mjs` or
// `landing-queue.mjs`, and neither moved to scripts/coord/ with this module (plan 3962 Phase 2).
const SCRIPTS_DIR = findScriptsDir(dirname(fileURLToPath(import.meta.url)));

// plan 2863: the ONE origin read per firing that feeds the already-executed-on-origin gate. A single
// `ls-remote --heads` scoped to the two execution-branch namespaces, not one call per candidate:
// cheaper than N calls AND it reports the whole picture in one shot (the mint's open question,
// resolved at spec-pass).
//
// NOT `coord-git.mjs`'s `lsRemoteTimed`: that helper takes ONE required positional ref and returns
// raw stdout, so it cannot express the two-pattern query this needs. Widening its signature for one
// caller would change a helper every `refs/claims` consumer shares; a direct `execFileSync` here —
// the same idiom reapStaleLandingRows below already uses in this file — is the smaller change.
//
// Fails OPEN (returns null ⇒ gate off) with a LOUD warning, never closed. The gate is duplication
// defense; bricking every drain firing on a transient network blip would be a worse failure than the
// duplicate it exists to prevent. The warning goes to stderr, so it reaches the routine's transcript
// without corrupting the JSON on stdout that every consumer parses.
//
// plans 3111/3583: returns `Map<id, {name, fresh}[]>` rather
// than the old `Set<id>` — the adopt carve-out compares a stamped branch name against it, and
// `plan-adopt-branch.mjs` reuses this exact function as its origin reader instead of re-rolling the
// `ls-remote`. `null` on failure is unchanged and load-bearing in BOTH consumers: here it means
// "gate off", and in the stamp authority it means "change nothing" — never "no branches found".
export function originExecutedPlanIds(
  repoRoot,
  {
    _exec = execFileSync,
    log = console.error,
    now = Date.now,
    // plan 3619: `_deadSeed` takes the head's status heartbeat as a second argument. Kept
    // positional-optional so every existing caller and test that injects a one-arg stub is
    // unaffected — an injected stub that ignores it simply behaves as it did before.
    // plan 6155: left null, the default verdict below runs, and it first answers "is this tip on
    // master" for every judged head with two git calls (`tipsOnMasterSet`) instead of one
    // `merge-base` per head. An injected stub skips that batch entirely.
    _deadSeed = null,
    // plan 6155: the git runner of the DEFAULT verdict path (the batch and the per-tip verdicts), so
    // a test can count the spawns. Unused when `_deadSeed` is injected.
    _git = coordGit,
    _readStatuses = readDrainStatuses,
    // plan 6083: a caller that needs ONE plan's branches (move-plan's adopt stamp) names it, and
    // the per-head liveness verdicts (one git call each, ~60 open heads on 2026-11-13) run only
    // for that plan's heads. The result for that id is the same as from the full scan.
    onlyPlanId = null,
  } = {},
) {
  const only = onlyPlanId == null ? null : canonicalPlanId(String(onlyPlanId));
  try {
    // Ask origin for ONLY the two execution-branch namespaces rather than every head. Same single
    // round trip, but the server filters instead of us: on a repo carrying hundreds of heads (this
    // one does) that is most of the payload saved, and an unrelated branch can never even reach the
    // parser. The patterns are refspec globs, matched by git against the full ref name.
    const out = _exec(
      'git',
      [
        '-C',
        repoRoot,
        'ls-remote',
        '--heads',
        'origin',
        'refs/heads/claude/drain-*',
        'refs/heads/worktree-*',
        // plan 3619: the drain status namespace rides the SAME single ls-remote. It is a third
        // pattern, not a third round trip — the one-call property plan 2863 established is intact,
        // and `parseExecutionHeads`/`parseStatusHeads` each ignore what is not theirs. The
        // namespace deliberately does not match `claude/drain-*`, so no execution-branch parser can
        // mistake a status branch for work.
        DRAIN_STATUS_REF_GLOB,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 20000,
        maxBuffer: 1e8,
      },
    );
    // Read the published statuses ONCE per firing, keyed by plan id. Normally this map is empty
    // (nobody is gate-blocked) and the reader short-circuits without touching the network at all.
    let statusesByPlanId = new Map();
    try {
      // Re-keyed through `canonicalPlanId`, the same normaliser `parseExecutionHeads` runs its ids
      // through, so a zero-padded slug (`0912-…`) and a bare head id (`912`) cannot miss each other
      // — the identical trap plan 3111 called out for the branch map.
      const statusHeads = parseStatusHeads(out).filter(
        (h) => only === null || (h.planId != null && canonicalPlanId(String(h.planId)) === only),
      );
      const raw = _readStatuses(repoRoot, statusHeads, { log }) ?? new Map();
      for (const [planId, status] of raw) statusesByPlanId.set(canonicalPlanId(planId), status);
    } catch (e) {
      // Fail OPEN in the SAME direction as the enclosing gate: an unreadable status channel must
      // degrade to the pre-3619 behaviour (the ordinary dead-seed age test), never brick selection.
      log(
        `queue-drain: WARNING — drain statuses unreadable (${e.message}); dead-seed clock unchanged.`,
      );
    }
    const heads = parseExecutionHeads(out).filter((head) => only === null || head.id === only);
    let deadSeed = _deadSeed;
    if (!deadSeed) {
      // plan 6155: one batched answer for the heads about to be judged (onlyPlanId respected). Any
      // failure leaves `onMasterTips` null, which is the old one-call-per-tip path for this run —
      // never "dead": calling a branch dead frees its plan for a second drain to redo the work.
      let onMasterTips = null;
      if (heads.length > 0) {
        try {
          onMasterTips = tipsOnMasterSet(
            repoRoot,
            heads.map((h) => h.sha),
            { _git },
          );
        } catch (e) {
          log(
            `queue-drain: WARNING — batched ancestry check failed (${String(e.message).split('\n')[0]}); ` +
              'checking each branch on its own.',
          );
        }
      }
      deadSeed = (sha, statusHeartbeatMs = null) =>
        deadSeedVerdict(repoRoot, sha, { nowMs: now(), statusHeartbeatMs, onMasterTips, _git });
    }
    const survivors = [];
    const verdictsBySha = new Map();
    for (const head of heads) {
      const status = statusesByPlanId.get(head.id) ?? null;
      // The memo key is (sha, heartbeat), not sha alone: the verdict now depends on the status too,
      // and two heads can share a sha while belonging to different plan ids with different statuses
      // (a marker and a worktree branch staked at the same tip is the ordinary case). Keying on sha
      // alone would let the first head's status decide the second head's verdict.
      const verdictKey = `${head.sha}\0${status?.heartbeatMs ?? ''}`;
      let cached = verdictsBySha.get(verdictKey);
      if (!cached) {
        try {
          cached = { verdict: deadSeed(head.sha, status?.heartbeatMs ?? null), threw: false };
        } catch {
          cached = { verdict: null, threw: true };
        }
        verdictsBySha.set(verdictKey, cached);
      }
      if (cached.threw) {
        // plan 3767 (gpt-review round 2): `fresh: false` here means "the liveness probe FAILED",
        // not "this head is finished" — the two are indistinguishable in that boolean, and
        // `collapseSameShaBranches` must not read a probe failure as evidence that a same-sha
        // twin is a dead duplicate. Mark it explicitly so the collapse can refuse; every other
        // reader ignores the field and keeps the pre-3767 behaviour.
        survivors.push({ ...head, fresh: false, livenessUnknown: true });
        continue;
      }
      const verdict = cached.verdict;
      if (verdict?.dead === true) {
        const ageMs = Number.isFinite(verdict.ageMs) ? verdict.ageMs : DEAD_SEED_MIN_AGE_MS;
        const hours = Math.floor(Math.max(0, ageMs) / (60 * 60 * 1000));
        log(
          `queue-drain: ignoring DEAD SEED ${head.name} (no commits of its own, staked ≥${hours}h ago) — ` +
            `delete it: git push origin --delete ${head.name}`,
        );
      } else {
        survivors.push({
          ...head,
          fresh: HANDS_OFF_VERDICT_REASONS.has(verdict?.reason),
          livenessUnknown: UNKNOWN_LIVENESS_VERDICT_REASONS.has(verdict?.reason),
          gateBlocked: verdict?.reason === GATE_BLOCKED_VERDICT_REASON,
          status,
        });
      }
    }
    return executionHeadsByPlanId(survivors);
  } catch (e) {
    log(
      `queue-drain: WARNING — could not list origin heads (${e.message}). The adopt-target and ` +
        `overlap gate is OFF for this firing: a plan whose work already exists on origin is handed ` +
        `out with no branch to adopt. Check connectivity/credentials before trusting this selection.`,
    );
    return null;
  }
}

// plan 3816 fix round (review Fix 1): the authoritative origin/master LISTING of ready/, now
// returning BLOB SHAS rather than bare paths — mirroring in-progress-board.mjs's
// listPlansFromOrigin (the plan-3247 shape this fix was told to mirror). The pre-fix listing
// (`--name-only`) plus a PER-FILE `git show origin/master:<path>` had two problems: (1) a
// concurrent fetch could advance `origin/master` between the listing and a later file's content
// read (before plan 6316 ready-board.mjs ran TWO oracles concurrently, each fetching; concurrent drains still do), so the oracle could
// list one snapshot and read contents from another, or throw when a listed file had since
// vanished from the ref it re-resolves at each `git show`; (2) it was one subprocess per ready
// file, not one for the whole scan. A blob sha names an IMMUTABLE git object — reading its
// content later by sha (readBlobsBatched below) can never be affected by any later ref move, so
// the snapshot is stable BY CONSTRUCTION rather than by hoping no fetch lands mid-scan.
//
// `git ls-tree -r <commitSha> -- docs/superpowers/plans/ready` (no `--name-only`) on a path
// that is simply ABSENT at that ref exits 0 with empty stdout (the same absent-vs-fault
// distinction batch-paths.mjs's resolveManifestAtRefTri documents for `git ls-tree` generally)
// — never confused with a git-command fault, which still throws through `_exec`. Each line is
// `<mode> <type> <sha>\t<path>` — split on the FIRST tab (a path can itself contain no tab, but
// splitting on the first one rather than assuming a fixed prefix width is the robust read), and
// the sha is the 3rd whitespace-separated token in the part before it.
//
// `ref` (plan 3816 fix round 2, Fix A): an explicit, already-resolved COMMIT SHA — never the
// mutable `origin/master` ref name. Passing the ref lets the caller resolve `origin/master` to
// one immutable sha ONCE (readReadyMetas below) and reuse it here and in readBlobsBatched, so a
// concurrent `git fetch` landing between this call and the caller's earlier resolve can no
// longer make the listing and the resolved/reported sha name two different commits.
export function listReadyBlobsFromOrigin(repoRoot, ref, { _exec = execFileSync } = {}) {
  if (!repoRoot) throw new Error('listReadyBlobsFromOrigin: no repoRoot available');
  if (!ref) throw new Error('listReadyBlobsFromOrigin: no ref (commit sha) available');
  // plan 4246 review fix: the listing itself is batch-paths.mjs's lsTreeBlobs (same argv shape,
  // same first-tab split), shared with the batch roster and archive reads at the same sha.
  return lsTreeBlobs(repoRoot, ref, `docs/superpowers/plans/${READY_FOLDER}`, { _exec }).filter(
    (e) => e.path.endsWith('.md'),
  );
}

// plan 3816's `readBlobsBatched` (ONE `git cat-file --batch` for a whole set of blob shas) moved to
// batch-paths.mjs in plan 4246's review fix so the batch roster's origin read shares it; it is
// re-exported here so every existing importer of it from this module keeps working.
export { readBlobsBatched };

// plan 3443 Fix 1: minutes since `iso`, or null on an absent/unparseable stamp — the same
// arithmetic excl-lock.mjs's ageMinutes uses, inlined rather than imported so this file
// pulls in only the two named landing-queue-lib exports the execution notes call for.
function ageMinFromIso(iso, nowMs) {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : (nowMs - t) / 60000;
}

// plan 3443 Fix 1: the reaper's QUEUE input for one held slug — does a live landing-queue
// entry exist, and if so is its heartbeat still fresh? `position === 0` (landing-queue.mjs's
// positionOf) means no entry at all. Any throw or unparseable JSON fails toward "unknown"
// (never toward reaping) — matches landingRowReapVerdict's own fail-open contract for a null
// queueEntryPresent.
export function queueStateFor(scriptsDir, slug, nowMs, { _exec = execFileSync } = {}) {
  try {
    const out = _exec('node', [join(scriptsDir, 'landing-queue.mjs'), 'status', slug, '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const payload = JSON.parse(out);
    if (payload.position === 0) return { queueEntryPresent: false, queueHeartbeatFresh: null };
    const ageMin = payload.heartbeatIso ? ageMinFromIso(payload.heartbeatIso, nowMs) : null;
    // plan 3443 review Fix 1: `ageMin === null` (an absent OR unparseable heartbeatIso) must
    // resolve to `queueHeartbeatFresh: null` ("unknown"), never `ageIsFresh(null, …)` —
    // `ageIsFresh` reads `ageMin != null && ageMin <= staleMin`, so a null age comes back
    // `false`, which THIS caller's downstream (`landingRowReapVerdict`) reads as "heartbeat gone
    // stale" — a WRITE-decision input, where fail-open means unknown must never masquerade as
    // proof of staleness. Passing null straight through made the verdict's own
    // `queueHeartbeatFresh === null` branch unreachable from production and pushed a present-
    // but-unreadable heartbeat toward reaping — the opposite of the documented fail-open
    // contract.
    return {
      queueEntryPresent: true,
      queueHeartbeatFresh: ageMin == null ? null : ageIsFresh(ageMin, DEFAULT_STEAL_STALE_MIN),
    };
  } catch (e) {
    console.error(
      `queue-drain: reaper — landing-queue status check errored for "${slug}" (${e.message}); ` +
        'queue state unknown',
    );
    return { queueEntryPresent: null, queueHeartbeatFresh: null };
  }
}

// plan 3443 Fix 1: the reaper's BRANCH input — has the plan's execution branch moved since
// the LANDING time (the claim's `stateAt`; it was the row's `landing@` stamp)? Two candidate
// origin refs (worktree-<slug> / claude/drain-<slug>); neither resolving is "no progress"
// (false), a git error other than "ref doesn't exist" is "unknown" (null, never toward
// reaping), and a resolved ref's tip committer time strictly after the stamp is "progress" (true).
export function branchProgressedSince(repoRoot, slug, landingIso, { _exec = execFileSync } = {}) {
  const landingMs = landingIso ? Date.parse(landingIso) : NaN;
  const refs = [`refs/remotes/origin/worktree-${slug}`, `refs/remotes/origin/claude/drain-${slug}`];
  try {
    for (const ref of refs) {
      let sha = '';
      try {
        sha = _exec('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', ref], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      } catch (e) {
        if (e.status === 1) continue; // ref does not resolve — try the next candidate
        throw e; // a genuine git error, not "ref absent"
      }
      if (!sha) continue;
      // plan 3443 re-review round 2: compare at SECOND granularity, rounding toward "progress".
      //
      // A git commit timestamp has no sub-second component at all — `%ct` is whole Unix seconds
      // and `%cI` renders the same value as `2026-08-25T15:52:59+00:00`, never with a fraction
      // (verified against real git, not assumed; an earlier pass "fixed" this by switching to
      // `%cI` and pinned it with a stub emitting `…:00.750Z`, output git cannot produce — the
      // change was inert and the test fictional). The claim's `stateAt`, by contrast, is a
      // full-precision ISO stamp from `new Date().toISOString()`, so it carries milliseconds.
      //
      // Comparing `tipSec * 1000 > landingMs` therefore loses every commit made in the SAME
      // second as the claim: `stampLanding` at `…:00.812Z` against a commit at `…:00` compares
      // 00.000 > 00.812 → false → "no progress" → a stale-side input, i.e. toward reaping a live
      // land. Truncating the STAMP to its second instead makes the two comparable, and `>=`
      // resolves the remaining ambiguity within that shared second toward "progress" — the
      // never-reap direction, which is the only safe way to round a WRITE decision.
      const tipSec = Number(
        _exec('git', ['-C', repoRoot, 'log', '-1', '--format=%ct', sha], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim(),
      );
      if (
        !Number.isNaN(landingMs) &&
        Number.isFinite(tipSec) &&
        tipSec >= Math.floor(landingMs / 1000)
      ) {
        return true;
      }
    }
    return false; // neither ref resolved, or a resolved ref's tip is not after the stamp
  } catch (e) {
    console.error(
      `queue-drain: reaper — branch-progress check errored for "${slug}" (${e.message}); ` +
        'branch state unknown',
    );
    return null;
  }
}

// Run `board.mjs landing-held` and parse its lines (board-lib's grammar). Exit 1 is the documented
// "nothing is LANDING" → []. Any other failure returns null: the caller cannot judge and must not
// reap. A line that does not parse is dropped (never reap what cannot be read).
function readLandingHeld(scriptsDir, _exec) {
  try {
    const out = _exec('node', [join(scriptsDir, 'board.mjs'), 'landing-held'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    return String(out)
      .split('\n')
      .map((l) => parseLandingHeldLine(l))
      .filter(Boolean);
  } catch (e) {
    if (e.status === 1) return [];
    return { error: e };
  }
}

// plan 3443 Fix 1 / review Fixes 3-5, plan 5741 task 4: gathers the three staleness inputs for
// ONE plan whose CLAIM is 🟢 LANDING (`held`: a parsed landing-held line), asks board-lib's pure
// landingRowReapVerdict, and on `stale: true` sets the claim ⏸ PAUSED through
// `board.mjs set-state <id> PAUSED --expect-holder <claim>` (a claim event that is refused if
// another claim holds the plan now). Returns true iff the claim was actually paused this call.
//
// The LANDING time is the claim's `stateAt` (the board row's old `landing@` stamp is gone). A
// batch member lands under the batch slug, so the queue and branch LOOKUPS use `batch` when the
// claim carries one (review Fix 3: probing a member slug always reads "no entry" / "no branch"
// and would push a live batch toward reaping); the plan slug is used otherwise. A plan whose
// slug cannot be resolved (`plan=-`, no batch) is UNKNOWN: never reaped.
export function reapRowIfStale(
  scriptsDir,
  repoRoot,
  held,
  nowMs,
  { _exec = execFileSync, log = console.error } = {},
) {
  const { planId, claimSha, stateAt: landingIso } = held;
  const lookupSlug = held.batch || held.planSlug;
  let queueEntryPresent = null;
  let queueHeartbeatFresh = null;
  let branchProgressed = null;
  if (lookupSlug) {
    ({ queueEntryPresent, queueHeartbeatFresh } = queueStateFor(scriptsDir, lookupSlug, nowMs, {
      _exec,
    }));
    // plan 3443 re-review round 2: a batch member with NO queue entry is treated as genuinely
    // ABSENT, exactly like a solo plan — a live batch is protected by the branch check, which
    // probes the BATCH slug's execution branch; forcing "unknown" would wedge a dead batch member
    // forever (its queue entry is gone for good).
    branchProgressed = branchProgressedSince(repoRoot, lookupSlug, landingIso, { _exec });
  } else {
    log(
      `queue-drain: reaper — plan ${planId}'s claim is LANDING but its slug could not be resolved ` +
        '(not in in-progress/, no batch); queue/branch state UNKNOWN, never reaping',
    );
  }

  const verdict = landingRowReapVerdict({
    landingIso,
    nowMs,
    queueEntryPresent,
    queueHeartbeatFresh,
    branchProgressed,
  });
  if (!verdict.stale) return false;

  // plan 3443 review Fix 4 (TOCTOU): the verdict was computed from a snapshot that may already be
  // stale — a session can resume and re-enter LANDING between that read and this write. Re-read
  // ONE more time, immediately before the write, and confirm the plan is still LANDING on the SAME
  // claim with the SAME LANDING time the verdict judged; abort otherwise. The write itself names
  // the judged claim (--expect-holder), so a takeover in between is refused by the event's CAS.
  const fresh = readLandingHeld(scriptsDir, _exec);
  if (!Array.isArray(fresh)) {
    log(
      `queue-drain: reaper — TOCTOU re-check errored for plan ${planId} (${fresh.error.message}); ` +
        'aborting the reap, leaving it LANDING for this firing',
    );
    return false;
  }
  const now = fresh.find((h) => h.planId === planId);
  if (!now) {
    log(
      `queue-drain: reaper — plan ${planId} is no longer LANDING at write time; aborting the reap`,
    );
    return false;
  }
  if (now.claimSha !== claimSha || now.stateAt !== landingIso) {
    log(
      `queue-drain: reaper — plan ${planId}'s LANDING changed between the verdict and the write ` +
        `(claim ${claimSha} since ${landingIso}, now claim ${now.claimSha} since ${now.stateAt}); ` +
        'aborting the reap',
    );
    return false;
  }

  const note = `REAPED ${new Date(nowMs).toISOString()}: ${verdict.reason} — auto-paused by queue-drain`;
  try {
    _exec(
      'node',
      [join(scriptsDir, 'board.mjs'), 'set-state', planId, 'PAUSED', '--expect-holder', claimSha],
      { stdio: 'pipe' },
    );
  } catch (e) {
    log(
      `queue-drain: reaper — setting plan ${planId}'s claim PAUSED failed (${e.message}); ` +
        'leaving it LANDING for this firing',
    );
    return false;
  }
  log(`queue-drain: reaper — ${note} (plan ${planId})`);
  // The operator-facing why, on the plan's board row. Best effort: the claim is already paused.
  if (held.planSlug) {
    try {
      _exec('node', [join(scriptsDir, 'board.mjs'), 'update', held.planSlug, '--resume', note], {
        stdio: 'pipe',
      });
    } catch (e) {
      log(
        `queue-drain: reaper — could not write the REAPED note on row "${held.planSlug}" (${e.message})`,
      );
    }
  }
  return true;
}

// plan 3443 reaper, kept by plan 4532 as hygiene: reads the plans whose claim is 🟢 LANDING and
// pauses every provably-stale one (dead session, no live queue entry, no branch progress — see
// reapRowIfStale above). A stranded LANDING is still READ elsewhere: landing-queue.mjs's steal,
// demote and reap refuse while one stands, the done-worktree skill's `board.mjs landing-held
// --except` bail waits on it, and landing-queue.mjs's own `sweep` deliberately leaves this corpse
// class to THIS reaper ("two reapers for one class is debt"). Returns the plan ids it paused.
//
// Fails toward NOT reaping on every unknown: a claim read error, or a failed `git fetch` (the
// branch-progress input reads local refs/remotes/origin/* that only a fetch refreshes, and a
// stale ref could misjudge a LIVE land as dead), skips the reap for this firing with a named
// stderr line. A missing `repoRoot` (the `--ready` fixture/test mode) has no origin to judge
// staleness against, so it reaps nothing and spawns nothing.
export function reapStaleLandingRows({
  scriptsDir,
  repoRoot,
  _exec = execFileSync,
  log = console.error,
}) {
  if (!repoRoot) return [];

  const held = readLandingHeld(scriptsDir, _exec);
  if (!Array.isArray(held)) {
    log(
      `queue-drain: reaper — board landing-held check errored (${held.error.message}); not reaping`,
    );
    return [];
  }
  if (held.length === 0) return [];

  // plan 3443 review Fix 2: fetch origin ONCE, before any staleness reading — CLAUDE.md
  // § Coordination: "Fetch before judging a plan landed/blocked or a queue slot free". The
  // branch-progress staleness input (reapRowIfStale) consumes local refs/remotes/origin/*
  // state that only a fetch can refresh. `--prune` (re-review round 2): without it a deleted
  // execution branch leaves its remote-tracking ref behind, and `branchProgressedSince` then
  // answers from a branch that is gone.
  try {
    _exec('git', ['-C', repoRoot, 'fetch', '--prune', 'origin'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    });
  } catch (e) {
    log(
      `queue-drain: reaper — git fetch origin failed (${e.message}); refs could not be ` +
        'refreshed, so no reap can be trusted this firing — not reaping',
    );
    return [];
  }
  const nowMs = Date.now();
  const reaped = [];
  for (const h of held) {
    if (reapRowIfStale(scriptsDir, repoRoot, h, nowMs, { _exec, log })) reaped.push(h.planId);
  }
  return reaped;
}

// plan 1819: scan `docs/superpowers/plans/archive/` — the sibling of `ready/`
// (readyDir is always `<plans>/ready`, so `dirname(readyDir)/archive` is the
// SAME `<plans>` root, read from the SAME on-disk snapshot readyDir itself is
// read from — no separate ref/checkout to drift out of sync with). Returns
// `{ shipped, unshipped }`, each a Set of id STRINGS (matching the same
// `\d{3,}-(?=[A-Za-z])` shape used for the `id` field above) so parseDrainMeta's
// archive checks stay plain Set lookups.
//
// Review fix: `archive/` holds plans that are "shipped OR closed"
// (docs/coord/plan-lanes.md § The lane set) — mere presence does
// NOT prove the blocking WORK landed (a plan can be archived SUPERSEDED /
// abandoned without ever shipping). Only a file whose `**Status:**` line carries
// the `✅ COMPLETED` stamp done-worktree's normal archive close-out writes
// counts as a satisfied blocker (`shipped`); anything else (SUPERSEDED,
// PARTIALLY SHIPPED, a stray non-terminal row, …) lands in `unshipped` instead —
// NOT stale, but (plan 2496) also not the plain "still open" case: it gets its
// own named exclude reason (`blocker_archived_unshipped`) rather than silently
// reusing the generic 'blocked' bucket. See parseDrainMeta's classification block.
//
// plan 1836: blocked-by-lib.mjs's `classifyBlocked` (shared by done-worktree.mjs's
// promoteWaitingBlocked and lint-stale-blocked.mjs) now applies this SAME shipped
// test via its own `isShippedArchiveContent`/`ARCHIVE_COMPLETED_RX` — ported
// verbatim from this regex, not imported (this file is adopted byte-identical by the tandapp
// sibling, which does not adopt blocked-by-lib.mjs). All three consumers now agree on what "shipped"
// means; queue-drain.test.mjs and blocked-by-lib.test.mjs each assert it directly.
// Exported (plan 1836) solely so a test can assert this stays byte-identical to
// blocked-by-lib.mjs's own `ARCHIVE_COMPLETED_RX` — the two literals are
// independently maintained (see the comment above) but must never drift apart.
export const ARCHIVE_COMPLETED_RX = /^\*\*Status:\*\*\s*✅\s*COMPLETED\b/im;

// plan 6442: THE fold rule — one copy, here, because blocked-by-lib.mjs already imports this
// module (tailScopedBody) and this one cannot import it back. A plan archived with
// `foldedInto: <N>` was folded into plan N: its work lands with N, so it is judged by where its
// fold chain ends, never by its own archive's stamp (`move-plan archive` writes ✅ COMPLETED on
// every archive, a fold included). blocked-by-lib's makeFoldChainWalker and this file's archive
// readers both call resolveFoldChain with their own view of a link.
export const FOLDED_INTO_KEY = 'foldedInto';

/** `{ id, malformed }` for the `foldedInto` key: id is the plan id it names, as written (or null);
 * malformed is true when the key is present with a value that is not a plan id. */
export function readFoldTarget(content) {
  const raw = readFrontmatterKey(String(content || ''), FOLDED_INTO_KEY).trim();
  if (!raw) return { id: null, malformed: false };
  return /^\d{3,}$/.test(raw) ? { id: raw, malformed: false } : { id: null, malformed: true };
}

/**
 * Where `start`'s fold chain ends. `linkOf(id)` describes one plan, or returns null when it is
 * unknown or unreadable: `{ archived, shipped, fold, malformed }` — `shipped` is that plan's own
 * shipped test, `fold` its `foldedInto` target (or null). A link that names a fold is judged by the
 * fold, never by its own stamp. Returns `{ shipped, chain, stop }`: chain is the fold targets in
 * order; stop is 'shipped', 'no-fold' (an unshipped link names no fold), 'cycle', 'unreadable',
 * 'malformed' (a foldedInto value that is not a plan id) or 'not-archived' (a target outside
 * archive/: it has not landed, so neither has the folded work).
 */
export function resolveFoldChain(start, linkOf) {
  const chain = [];
  const seen = new Set([start]);
  let cur = start;
  let stop;
  for (;;) {
    const link = linkOf(cur);
    if (!link) {
      stop = 'unreadable';
      break;
    }
    if (cur !== start && !link.archived) {
      stop = 'not-archived';
      break;
    }
    if (link.malformed) {
      stop = 'malformed';
      break;
    }
    if (!link.fold) {
      stop = link.shipped ? 'shipped' : 'no-fold';
      break;
    }
    chain.push(link.fold);
    if (seen.has(link.fold)) {
      stop = 'cycle';
      break;
    }
    seen.add(link.fold);
    cur = link.fold;
  }
  return { shipped: stop === 'shipped', chain, stop };
}

/** One archived plan's link for resolveFoldChain, from its content (the drain's shipped test). */
function archiveLink(content) {
  const { id, malformed } = readFoldTarget(content);
  const fold = id ? canonicalPlanId(id) : null; // this file keys archive ids canonically
  return { archived: true, shipped: ARCHIVE_COMPLETED_RX.test(content), fold, malformed };
}

/** The `{ shipped, unshipped }` partition of archived ids, each judged by resolveFoldChain. */
function partitionArchive(links) {
  const shipped = new Set();
  const unshipped = new Set();
  const linkOf = (id) => links.get(id) ?? null;
  for (const id of links.keys())
    (resolveFoldChain(id, linkOf).shipped ? shipped : unshipped).add(id);
  return { shipped, unshipped };
}

// plan 2496: one archive/ scan, partitioned into the two disjoint Sets
// parseDrainMeta needs — `shipped` (the pre-existing `archivedIds`, unchanged
// selection: carries the ✅ COMPLETED stamp) and `unshipped` (present in archive/
// but WITHOUT that stamp — 🗄️ SUPERSEDED, abandoned, or no terminal Status line at
// all). Splitting here rather than adding a second directory scan keeps the
// "archive/ is 1000s of files, scan it once" perf property readReadyMetas already
// relies on (see needsArchiveCheck below).
function readArchivedIds(archiveDir) {
  if (!existsSync(archiveDir)) return { shipped: new Set(), unshipped: new Set() };
  const links = new Map();
  // plan 2678: `archive/` is lint-enforced FLAT, so this scan was already correct — but it
  // routes through the shared walker anyway, so a hand-created category folder there shows
  // up as a loud lint violation on a plan the oracle CAN see, never as a plan the oracle
  // silently forgot was archived (which would let a stale Blocked-by gate ready/ forever).
  //
  // plan 4246 review round 3 (9adfd7): ids are parsed by batch-paths.mjs's planIdOfFilename (the
  // shared claimedIdOfBasename + canonicalPlanId), so a date-slugged archive name like
  // `029-2026-05-21-….md` counts; the Sets are keyed by canonical id.
  for (const { rel } of walkPlanDir(archiveDir, { pattern: /^\d{3,}-.*\.md$/ })) {
    const id = planIdOfFilename(rel.split('/').pop());
    if (!id) continue;
    let content;
    try {
      content = readFileSync(join(archiveDir, ...rel.split('/')), 'utf8');
    } catch {
      continue; // race with a concurrent archive move — skip, stay conservative
    }
    links.set(id, archiveLink(content));
  }
  return partitionArchive(links);
}

// plan 4246 review fix (b89c44): the origin twin of readArchivedIds above — the SAME `{ shipped,
// unshipped }` partition, same filename id parser (planIdOfFilename, canonical keys — review round
// 3, ca651e), same ARCHIVE_COMPLETED_RX test, but read at the
// commit `ref` ready/ was read at. Names come from one ls-tree (lsTreeBlobs); CONTENT is read, in
// one `git cat-file --batch`, only for archive files whose id is in `wantedIds` (the ids the ready
// set's Blocked-by lines name) — never the whole lane. An unreadable blob is skipped, the same
// "stay conservative" outcome as the disk scan's per-file read failure. A git fault logs once and
// returns empty sets: every named blocker then reads as still open ('blocked'), never as shipped.
function readArchivedIdsAtRef(
  repoRoot,
  ref,
  wantedIds,
  { _exec = execFileSync, log = console.error } = {},
) {
  if (wantedIds.size === 0) return { shipped: new Set(), unshipped: new Set() };
  const prefix = `docs/superpowers/plans/${ARCHIVE_FOLDER}/`;
  const links = new Map();
  try {
    const shaById = new Map();
    for (const { sha, path } of lsTreeBlobs(repoRoot, ref, prefix, { _exec })) {
      const segs = path.startsWith(prefix) ? path.slice(prefix.length).split('/') : [];
      const name = segs.length && segs.length <= 2 ? segs[segs.length - 1] : '';
      const id = planIdOfFilename(name);
      if (id && !shaById.has(id)) shaById.set(id, sha);
    }
    // plan 6442: read the named blockers, then each round's new fold targets (an archive a
    // folded blocker points at), until no unread target remains — never the whole lane.
    const read = new Set();
    let want = [...wantedIds].filter((id) => shaById.has(id));
    while (want.length) {
      for (const id of want) read.add(id);
      const contents = readBlobsBatched(
        repoRoot,
        want.map((id) => shaById.get(id)),
        { _exec },
      );
      const next = [];
      want.forEach((id, i) => {
        if (typeof contents[i] !== 'string') return; // unreadable blob — skip, stay conservative
        const link = archiveLink(contents[i]);
        links.set(id, link);
        if (link.fold && shaById.has(link.fold) && !read.has(link.fold)) next.push(link.fold);
      });
      want = [...new Set(next)];
    }
  } catch (e) {
    log(
      `queue-drain: readReadyMetas — archive read at ${String(ref).slice(0, 12)} failed ` +
        `(${e?.message ?? e}); every archived Blocked-by id reads as still open.`,
    );
    return { shipped: new Set(), unshipped: new Set() };
  }
  // Only the named blockers are reported; a fold target read on their behalf answers for them.
  const all = partitionArchive(links);
  const keep = (set) => new Set([...set].filter((id) => wantedIds.has(id)));
  return { shipped: keep(all.shipped), unshipped: keep(all.unshipped) };
}

// plan 2678: enumerate ONE status folder recursively (its flat files plus any one-level
// category subfolder) via the shared walker, returning `{ rel, category, basename }` per
// plan file with `rel` relative to THAT folder. ENOENT below the top level is tolerated
// for the same reason the per-file read above is — ~5-7 sessions mutate this tree
// continuously, so a category folder can vanish between the parent readdir and this one.
function walkPlanDir(dir, { pattern = /\.md$/ } = {}) {
  return walkPlanStatusDir({
    statusFolder: basename(dir),
    readdir: (segments) => {
      try {
        return readdirSync(join(dir, ...segments), { withFileTypes: true });
      } catch (e) {
        const code = (e && e.code) || 'UNKNOWN';
        if (segments.length && (code === 'ENOENT' || code === 'ENOTDIR')) return [];
        throw e;
      }
    },
    isPlanFile: (name) => name.endsWith('.md') && pattern.test(name),
  }).map(({ category, basename, relInStatus }) => ({ rel: relInStatus, category, basename }));
}

// plan 3816 fix round (review Fix 1): builds the SAME { rel, category, basename } triples
// walkPlanDir yields off the local tree, but off ORIGIN/MASTER — one `listReadyBlobsFromOrigin`
// (git ls-tree) plus ONE `readBlobsBatched` (git cat-file --batch) for the WHOLE ready/ set,
// never a per-file `git show`. Content is read by BLOB SHA, so a later ref move cannot change
// what was read once the sha is captured — see listReadyBlobsFromOrigin's header comment for why
// that fixes the snapshot-instability the prior per-file `git show` had. `classifyPlanRel`
// (build-index-lib.mjs) is the SAME path classifier `walkPlanStatusDir` runs on the local-tree
// side, including its plan-2678 one-level category-subfolder support — so a ready/ plan clumped
// into `ready/<category>/…` is exactly as visible here as it is locally.
//
// `ref` (fix round 2, Fix A): the already-resolved commit sha, threaded straight into
// listReadyBlobsFromOrigin — see that function's header for why this must be a commit, not the
// mutable `origin/master` name.
//
// `rawContents[i]` may be `null` (fix round 2, Fix B): readBlobsBatched returns `null` for a
// missing/malformed blob, and the string-only parsers downstream (stripFrontmatter/
// tailScopedBody/parseDrainMeta) would throw a TypeError on anything else — crashing the WHOLE
// oracle over one bad blob. SKIP that entry entirely (neither the entry nor its content is
// pushed) and log ONE named line so the drop is loud rather than silent; every other ready/ plan
// is unaffected.
function readyEntriesFromOrigin(repoRoot, ref, { _exec = execFileSync, log = console.error } = {}) {
  const PLANS_PREFIX = 'docs/superpowers/plans/';
  const blobs = listReadyBlobsFromOrigin(repoRoot, ref, { _exec });
  const rawContents = readBlobsBatched(
    repoRoot,
    blobs.map((b) => b.sha),
    { _exec },
  );
  const entries = [];
  const contents = [];
  // fix round 3 (review Fix 5ba3e/1494a6): counted here so the caller can carry it past the
  // stderr-only log line above — see readReadyMetas's onSnapshot plumbing below for why the
  // count, not just the log line, has to reach the board.
  let skippedUnreadable = 0;
  for (let i = 0; i < blobs.length; i++) {
    const p = blobs[i].path;
    // Defensive only — `git ls-tree … <ref> -- docs/superpowers/plans/ready` is already scoped
    // to that subtree and listReadyBlobsFromOrigin already filters to `.md`, so both conditions
    // below are expected to always hold.
    if (!p.startsWith(PLANS_PREFIX) || !p.endsWith('.md')) continue;
    const relFromPlansRoot = p.slice(PLANS_PREFIX.length); // e.g. "ready/1234-Foo.md"
    const classified = classifyPlanRel(relFromPlansRoot);
    if (classified.statusFolder !== READY_FOLDER) continue;
    const content = rawContents[i];
    if (typeof content !== 'string') {
      log(
        `queue-drain: readReadyMetas — unreadable blob for ${p} (${blobs[i].sha.slice(0, 7)}); ` +
          'skipping this ready plan.',
      );
      skippedUnreadable++;
      continue;
    }
    entries.push({
      rel: classified.rel.split('/').slice(1).join('/'), // relInStatus — matches walkPlanDir's shape
      category: classified.category,
      basename: classified.basename,
    });
    contents.push(content);
  }
  return { entries, contents, skippedUnreadable };
}

// plan 4246: the ONE batch-roster construction for a ready/ dir — batches are a sibling of the
// plans root (…/plans/ready → …/superpowers/batches), and the roster applies batch-paths.mjs's
// live-membership rule against the plans ARCHIVE lane (its configured name, ARCHIVE_FOLDER,
// plan 3960). The archive listing is a lazy thunk over a NAME-ONLY listing, run at most once per
// scan and only if some runnable batch exists — never the content-reading readArchivedIds below,
// which answers the separate shipped-vs-closed Blocked-by question.
//
// SAME SOURCE as ready/ (review finding 47956f): with a `repoRoot` the names are listed at the
// commit sha `ref()` returns — the origin snapshot readReadyMetas pinned ready/ to — so a member
// archived on origin but not yet pulled into the local checkout still counts as archived. `ref`
// is a getter because the sha is only resolved inside readReadyMetas, after this roster is built;
// the thunk runs later (at the first hold lookup), by which point it is set. No resolvable sha
// (the origin read itself failed) → an empty set, never a disk read: queue-drain does not fall
// back to disk for ready/ there either. Only `repoRoot: null` (`--ready` / `source: 'tree'`)
// reads the archive from local disk, beside the ready/ dir it already reads from disk.
// Both readReadyMetas's own fallback and main() build through here, so the hold map and the
// runnableBatches/skippedBatches pass can never judge archive membership differently.
function batchRosterFor(
  readyDir,
  {
    repoRoot = null,
    ref = () => null,
    planRef = () => null,
    // plan 6316: a getter for the plan reader readReadyMetas already loaded (null before that read
    // or when it did not run); the archive listing then reads it instead of a fresh store load.
    planIo = () => null,
    _exec = execFileSync,
  } = {},
) {
  return lazyBatchRoster(join(dirname(dirname(readyDir)), 'batches'), {
    // Review fix b35525: the batch.md roster is read at that SAME commit too (batch-paths.mjs's
    // walkBatchFolders `at`), so liveness never combines an origin archive with a stale local
    // roster. A git fault logs and walks nothing (the oracle keeps running; claim-plan's own gate
    // still refuses a held member at claim time).
    at: repoRoot
      ? () => ({
          repoRoot,
          ref: ref(),
          _exec,
          onFault: (e) =>
            console.error(
              `queue-drain: batch roster — git read at ${String(ref()).slice(0, 12)} failed ` +
                `(${e?.message ?? e}); treating no batch as runnable this scan.`,
            ),
        })
      : null,
    archivedIds: () =>
      repoRoot && _exec === execFileSync
        ? new Set(
            (
              planIo() ??
              currentPlanIo(repoRoot, { ...(planRef() && { plansSha: planRef() }), fetch: false })
            )
              .list(`docs/superpowers/plans/${ARCHIVE_FOLDER}`, { recursive: true })
              .map((p) => planIdOfFilename(p.split('/').pop()))
              .filter(Boolean),
          )
        : repoRoot
          ? readArchivedPlanIds({
              repoRoot,
              ref: ref(),
              archiveRel: `docs/superpowers/plans/${ARCHIVE_FOLDER}`,
              _exec,
            })
          : readArchivedPlanIds({ archiveDir: join(dirname(readyDir), ARCHIVE_FOLDER) }),
  });
}

// Exported (plan 1819 review fix) so callers outside this module — currently
// orchestrate-dryrun.mjs's dry-run pacer — read the SAME ready/ selection this
// CLI does, instead of hand-maintaining a second copy that can silently drift
// out of sync whenever this function's option surface changes (e.g. missing the
// archivedIds wiring below).
//
// `source` (plan 3816): 'origin' (the default) reads ready/'s CURRENT file set off
// `origin/master` after a quiet `git fetch origin` — CLAUDE.md § Coordination's "fetch before
// judging a plan … queue slot free: reason about origin/master, not drifting local refs",
// applied to `ready/` the way plan 3247 already applied it to `in-progress/`. `repoRoot` is
// REQUIRED for that path (listReadyBlobsFromOrigin/readBlobsBatched both need one
// to run `git -C repoRoot …`). `source: 'tree'` is the explicit opt-in for a repo-less read of
// the LOCAL working tree — every existing option (`cloudOnly`/`requestedLane`/`lane`/`batchRoster`)
// is unchanged and additive either way; both sources feed the SAME parseDrainMeta/frontmatter
// path below, so which one ran can never change how a plan's own content is parsed.
export function readReadyMetas(
  readyDir,
  {
    cloudOnly = false,
    requestedLane = 'claude',
    lane = undefined,
    batchRoster = null,
    source = 'origin',
    repoRoot = null,
    _exec = execFileSync,
    // plan 3816 fix round (review Fix 2): injectable so a test can assert the exact fetch-failure
    // stderr line without monkey-patching the global console — the same DI shape
    // reapStaleLandingRows already uses for its own fail-soft logs.
    log = console.error,
    // onSnapshot (fix round 2, Fix A; extended fix round 3 with `skippedUnreadable`): invoked
    // ONCE, before this function returns, with the `{ originSha, fetchFailed, skippedUnreadable }`
    // this call actually read off origin — NEVER on `source: 'tree'` (there is no origin snapshot
    // to report there; the caller's own default stands). The array return type stays unchanged on
    // purpose — this rides alongside it as a callback rather than widening the return shape, so
    // every existing caller (orchestrate-dryrun.mjs's pacer included) keeps working unmodified.
    onSnapshot = null,
    // plan 3962 P1: threaded straight through to parseDrainMeta (see its own comment) — this
    // function carries no project registry either, only the pass-through.
    validCloudRepoKeys = [],
    // plan 6316: a plan reader the caller already holds (the `io` an earlier call handed its
    // onSnapshot). The origin read then reuses it instead of loading the whole plan store again;
    // `--board` reads its second view this way. Null keeps the one fresh load per call.
    planIo = null,
  } = {},
) {
  let entries;
  let contents;
  // plan 4246 review fix: the origin commit this call pinned ready/ to, so the batch roster's
  // archive listing (batchRosterFor) reads the SAME snapshot. Stays null on `source: 'tree'`.
  let snapshotSha = null;
  let authoritativeIo = null;
  if (source === 'origin' && _exec === execFileSync) {
    if (!repoRoot) throw new Error('readReadyMetas: current origin read requires repoRoot');
    authoritativeIo = planIo ?? currentPlanIo(repoRoot);
    snapshotSha = authoritativeIo.policySha;
    const rows = planEntries(authoritativeIo, 'docs/superpowers/plans/ready');
    entries = rows.map(({ path: p }) => {
      const classified = classifyPlanRel(p.slice('docs/superpowers/plans/'.length));
      return {
        rel: classified.rel.split('/').slice(1).join('/'),
        category: classified.category,
        basename: classified.basename,
      };
    });
    contents = rows.map((row) => row.content);
    onSnapshot?.({
      originSha: snapshotSha,
      planSha: authoritativeIo.source === 'plans' ? authoritativeIo.sha : null,
      planSource: authoritativeIo.source,
      fetchFailed: false,
      skippedUnreadable: 0,
      // plan 6316: the reader itself, so the caller's later reads (the overlap check, the batch
      // roster's archive listing) use this same snapshot instead of loading the store again.
      io: authoritativeIo,
    });
  } else if (source === 'origin') {
    if (!repoRoot) {
      throw new Error(
        'readReadyMetas: source "origin" (the default) requires repoRoot — pass ' +
          '`{ source: "tree" }` for a repo-less read of the local working tree instead ' +
          '(the shape a fixture/test readyDir with no real git repo behind it needs).',
      );
    }
    // One quiet fetch per CALL, never per file — the drain's own selection path already
    // fetches before this runs, so that second fetch is a cheap no-op; a bare CLI/board
    // invocation still gets a fresh origin/master read either way.
    //
    // plan 3816 fix round (review Fix 2): the fetch is wrapped, deliberately FAIL-SOFT — mirrors
    // the try/catch SHAPE of reapStaleLandingRows's own fetch guard above (a named stderr line
    // on failure). Degrading is safe here: before this plan, readReadyMetas was a pure LOCAL read that could never fail at
    // all, so a stale-but-authoritative origin/master ref is still strictly BETTER than the
    // working-tree read this plan replaced — degrading to "whatever origin/master the local ref
    // already has" is correct here, not a refusal. Without this guard, a transient network blip
    // or a concurrent-oracle FETCH_HEAD lock race (ready-board.mjs ran TWO oracles, each fetching, until plan 6316;
    // concurrent drains still do) throws out of readReadyMetas, the CLI's main() never prints its JSON,
    // and ready-board.mjs's runOracle then fails to parse stdout — so a purely transient hiccup
    // renders NO BOARD AT ALL on /ready-plans.
    //
    // Logged to STDERR, never stdout: stdout must stay parseable JSON (main() below is the sole
    // stdout writer), so a warning line mixed into it would break every JSON.parse caller — the
    // exact failure mode this fix exists to prevent one level up.
    let fetchFailed = false;
    try {
      _exec('git', ['-C', repoRoot, 'fetch', '--quiet', 'origin'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15000,
      });
    } catch (e) {
      fetchFailed = true;
      log(
        `queue-drain: readReadyMetas — git fetch origin failed (${e.message}); reading ready/ ` +
          'off the LOCAL origin/master ref, which may lag origin.',
      );
    }

    // fix round 2, Fix A: resolve `origin/master` to ONE immutable commit sha UP FRONT, before
    // any ready/ content is read, and thread THAT sha through listReadyBlobsFromOrigin instead
    // of letting it (and readReadyMetas's caller, main() below) each re-resolve the mutable ref
    // independently. Before this fix, the reaper's own `git fetch --prune
    // origin` (called between this read and main()'s post-hoc rev-parse) could advance
    // `origin/master` in between, so the sha main() REPORTED could name a commit newer than the
    // one this scan actually read — the listing itself also still named the mutable ref, so two
    // concurrent readReadyMetas calls (ready-board.mjs runs two) were never provably reading the
    // same snapshot either. Resolving once and passing the sha everywhere below closes both
    // gaps: everything this call does is pinned to the one commit resolved right here.
    //
    // fix round 2, Fix C: a fresh/partial clone with NO local `origin/master` ref at all makes
    // this throw even after a successful fetch (a shallow/no-remote checkout, or the very first
    // fetch of a brand-new worktree before any remote-tracking ref exists) — round 1's fetch
    // guard alone left that case to crash on the very next call. Fail soft here too: log a named
    // line, report the snapshot as failed, and return an EMPTY ready set rather than throwing —
    // an empty set is a safe degradation (the drain simply finds nothing to take), never a crash
    // and never invented work.
    let originSha;
    try {
      originSha = _exec('git', ['-C', repoRoot, 'rev-parse', 'origin/master'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15000,
      }).trim();
    } catch (e) {
      log(
        `queue-drain: readReadyMetas — no readable origin/master (${e.message}); returning an ` +
          'EMPTY ready set.',
      );
      // fix round 3: no ready/ content was read at all on this path, so there is nothing to
      // have skipped — report the count as 0, the same "nothing to report" shape the tree-source
      // path implies by never calling onSnapshot at all.
      if (onSnapshot) onSnapshot({ originSha: null, fetchFailed: true, skippedUnreadable: 0 });
      return [];
    }

    // fix round 3: the onSnapshot call is deferred to AFTER readyEntriesFromOrigin runs (it moved
    // one line down from fix round 2's placement) so it can carry the unreadable-blob count that
    // read produces — onSnapshot still fires exactly once, still before this function returns,
    // per its own header comment above.
    snapshotSha = originSha;
    let skippedUnreadable;
    ({ entries, contents, skippedUnreadable } = readyEntriesFromOrigin(repoRoot, originSha, {
      _exec,
      log,
    }));
    if (onSnapshot) onSnapshot({ originSha, fetchFailed, skippedUnreadable });
  } else if (source === 'tree') {
    if (!existsSync(readyDir)) return [];
    // plan 2678: RECURSIVE — a ready/ plan clumped into an optional category subfolder
    // (`ready/infra/…`) was invisible to the drain oracle entirely, so it could never be
    // picked, excluded, or even reported as skipped.
    entries = walkPlanDir(readyDir);
    contents = entries.map((e) => readFileSync(join(readyDir, ...e.rel.split('/')), 'utf8'));
  } else {
    throw new Error(`readReadyMetas: unsupported source "${source}" (must be "origin" or "tree")`);
  }
  const files = entries.map((e) => e.basename);
  // plan 2543 review fix: computed ONCE per file here and threaded into parseDrainMeta
  // below via precomputedScopedBody — previously this scan and parseDrainMeta each ran
  // closeoutTailSpans independently on the same content, the exact per-corpus-scan
  // duplication this plan's own perf fix elsewhere was supposed to close.
  const scopedBodies = contents.map((c) => tailScopedBody(stripFrontmatter(c)));
  // Perf (review fix): archive/ only ever grows (1000s of files) and a full scan
  // of it is wasted work on the common tick where no ready/ plan even carries a
  // plan-shaped Blocked-by line. Only pay for readArchivedIds when at least one
  // ready/ file's Blocked-by line actually names a plan id.
  const needsArchiveCheck = scopedBodies.some((sb) => {
    // BODY, matching parseDrainMeta's call exactly (plan 2368) — the two must never
    // disagree about whether a plan "has a Blocked-by line". extractBlockedByLine
    // takes the tail-scoped body (plan 2543), not raw body — same scoping
    // parseDrainMeta applies, off the same precomputed scopedBodies array.
    return blockerIdsOfBody(sb).length > 0;
  });
  // plan 4246 review fix (b89c44): on the origin read, resolve Blocked-by archive status at the
  // SAME commit ready/ was read at (readArchivedIdsAtRef) instead of the local checkout — and
  // only for the ids a Blocked-by line actually names, never all ~4k archive contents. The
  // local-disk scan stays for `source: 'tree'`, which reads ready/ from disk as well.
  const { shipped: archivedIds, unshipped: archivedUnshippedIds } = !needsArchiveCheck
    ? { shipped: new Set(), unshipped: new Set() }
    : authoritativeIo
      ? archiveStatusFromIo(authoritativeIo)
      : snapshotSha
        ? readArchivedIdsAtRef(
            repoRoot,
            snapshotSha,
            new Set(scopedBodies.flatMap((sb) => blockerIdsOfBody(sb).map(canonicalPlanId))),
            { _exec, log },
          )
        : readArchivedIds(join(dirname(readyDir), ARCHIVE_FOLDER));
  // plan 2459 Task 2: batch-hold membership, computed at most ONCE per scan (mirrors the
  // archivedIds precompute above) so parseDrainMeta never touches fs. Batches live as a
  // SIBLING of the plans root (docs/superpowers/batches), one level up from where
  // archive/ sits (…/plans/ready → …/plans → …/superpowers/{plans,batches}) — the same
  // one-level-up sibling derivation readArchivedIds uses above, applied one level
  // further out.
  //
  // LAZY, and ONE walk for both shapes (plan 2518 item 3, re-cut by the plan-2556 review).
  // The façade defers the batches walk until something actually asks — a tree with no
  // batches dir, or a scan that never consults it, performs no per-batch read at all,
  // exactly as the archivedIds precompute above is gated behind needsArchiveCheck.
  //
  // It is the SAME object main() later asks for the roster array (`.list()`), so the map
  // and the roster can never come from two different walks of a tree other sessions are
  // concurrently editing, and the walk is paid for at most once per scan. `batchRoster` is
  // accepted from the caller so main can hold that reference; readReadyMetas builds its own
  // when called directly (orchestrate-dryrun's pacer).
  const batchHeldBy =
    batchRoster ??
    batchRosterFor(readyDir, {
      repoRoot: source === 'origin' ? repoRoot : null,
      ref: () => snapshotSha,
      planRef: () => (authoritativeIo?.source === 'plans' ? authoritativeIo.sha : null),
      _exec,
    });
  return files.map((f, i) =>
    parseDrainMeta(f, contents[i], {
      category: entries[i].category,
      cloudOnly,
      requestedLane,
      lane,
      archivedIds,
      archivedUnshippedIds,
      batchHeldBy,
      precomputedScopedBody: scopedBodies[i],
      validCloudRepoKeys,
    }),
  );
}

function archiveStatusFromIo(io) {
  const links = new Map();
  for (const { path, content } of planEntries(io, `docs/superpowers/plans/${ARCHIVE_FOLDER}`)) {
    const id = planIdOfFilename(path.split('/').pop());
    if (id) links.set(id, archiveLink(content));
  }
  return partitionArchive(links);
}

// Local view retains missing-file race and unreadable-file diagnostics.
const PLANS_ROOT = 'docs/superpowers/plans';
const KNOWN_STAMPS = new Set(['false', UNSET, NO_FRONTMATTER]);

function stampFor(
  planPath,
  { readFile = (p) => readFileSync(p, 'utf8'), exists = (p) => existsSync(p) } = {},
) {
  let content;
  try {
    content = readFile(planPath);
  } catch (e) {
    const code = (e && e.code) || 'UNKNOWN';
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      if (exists(PLANS_ROOT)) return { kind: 'missing', code };
      return {
        kind: 'unreadable',
        code,
        message:
          `${code} reading ${planPath}, and the plans root ${PLANS_ROOT} does not resolve from ` +
          `the current directory either — this is a WRONG CWD, not the mid-move race. Run the ` +
          `filter from the MAIN checkout.`,
      };
    }
    return { kind: 'unreadable', code, message: (e && e.message) || String(e) };
  }
  return { kind: 'stamp', stamp: readCloudExecStamp(content) };
}

// One stamp lookup for singles and batch members. A supplied nonempty stamp is used as given in a
// plan-store view (no read, no existence call); the tree view still confirms the file exists. A
// missing or empty stamp is read through the SAME plan-store snapshot the offer came from
// (`planIo`, plan 8086), never a numbered MAIN folder; a null read is ENOENT, and a missing
// required reader fails closed.
function stampOf(planPath, supplied, { store, planIo, readFile, exists }) {
  const given = typeof supplied === 'string' && supplied !== '' ? supplied : null;
  if (store) {
    if (given) return { kind: 'stamp', stamp: given };
    if (!planIo || typeof planIo.read !== 'function') {
      return {
        kind: 'unreadable',
        code: 'NO_PLAN_READER',
        message: `no plan-store reader was handed back for ${planPath}`,
        store: true,
      };
    }
    let content;
    try {
      content = readPlanText(planIo, planPath);
    } catch (e) {
      const code = (e && e.code) || 'UNKNOWN';
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing', code };
      return { kind: 'unreadable', code, message: (e && e.message) || String(e), store: true };
    }
    return { kind: 'stamp', stamp: readCloudExecStamp(content) };
  }
  if (given) {
    return exists(planPath) ? { kind: 'stamp', stamp: given } : { kind: 'missing', code: 'ENOENT' };
  }
  return stampFor(planPath, { readFile, exists });
}

function partitionPools(
  pools,
  { readFile, exists = existsSync, planSource = null, planIo = null } = {},
) {
  const store = planSource === 'plans';
  const localOnly = [];
  const droppedCloudEligible = [];
  const staleDropped = [];
  const unreadable = [];
  const warnings = [];
  for (const [poolLane, res] of pools) {
    for (const e of (res && res.eligible) || []) {
      const lane = typeof e.lane === 'string' && e.lane ? e.lane : poolLane;
      const r = stampOf(e.path, e.cloudExec, { store, planIo, readFile, exists });
      if (r.kind === 'missing') {
        staleDropped.push({ slug: e.slug, lane: poolLane, path: e.path, code: r.code });
        continue;
      }
      if (r.kind === 'unreadable') {
        unreadable.push({
          slug: e.slug,
          lane: poolLane,
          path: e.path,
          code: r.code,
          message: r.message,
        });
        warnings.push(
          r.store
            ? `UNREADABLE ${e.slug} (${poolLane}): ${e.path} failed to read from the plan store ` +
                `with ${r.code} — the stamp could not be judged.`
            : `UNREADABLE ${e.slug} (${poolLane}): ${e.path} failed to read with ${r.code} — this is ` +
                `NOT the mid-move race; the stamp could not be judged. Check the cwd (run from the ` +
                `MAIN checkout) before treating it as queue churn.`,
        );
        continue;
      }
      const stamp = r.stamp;
      const localLandOnly = e.landOnly === true && e.landLocalOnly === true;
      if (
        !localLandOnly &&
        !e.cloudHandbacksExhausted &&
        (stamp === 'true' || e.landOnly === true)
      ) {
        droppedCloudEligible.push({ slug: e.slug, lane });
        continue;
      }
      if (stamp === NO_FRONTMATTER) {
        warnings.push(
          `NO USABLE FRONTMATTER ${e.slug} (${poolLane}): ${e.path} has no COMPLETE leading ` +
            `\`---\` … \`---\` block — either the opening fence is missing, or (just as likely, ` +
            `from a truncated write or a bad merge) an opening \`---\` is present with no ` +
            `CLOSING fence. Check for both. It carries no stamps either way, and is counted as ` +
            `locally-executable (same as unset), but this is a malformed plan file, not ` +
            `ordinary stamping debt.`,
        );
      } else if (!KNOWN_STAMPS.has(stamp)) {
        warnings.push(
          `UNRECOGNIZED cloudExec: ${JSON.stringify(stamp)} on ${e.slug} (${poolLane}) — only an ` +
            `explicit \`true\` is cloud-eligible, so it stays local. Likely a stamping typo.`,
        );
      }
      localOnly.push({ ...e, lane, cloudExec: stamp });
    }
  }
  return { localOnly, droppedCloudEligible, staleDropped, unreadable, warnings };
}

// A mixed train must remain locally runnable: neither cloud drain can take it.
function localBatchDisposition(b, lane, stamps) {
  const cloudCount = stamps.filter((s) => s === 'true').length;
  // A member exhausted by the shared hand-back predicate makes the whole train local.
  const exhaustedMember = b.memberCloudHandbacksExhausted?.some(Boolean) ?? false;
  return {
    cloudOnly: cloudCount === stamps.length && stamps.length > 0 && !exhaustedMember,
    warning:
      cloudCount > 0 && cloudCount < stamps.length
        ? `MIXED cloudExec BATCH ${b.slug} (${lane}): ${cloudCount} of ${stamps.length} members ` +
          'are stamped `true`. Offered LOCALLY anyway — a mixed batch is never runnable in ' +
          'the cloud lane (an unstamped member is excluded before the batch gate), so ' +
          'withholding it here would leave it unexecutable everywhere. Worth a board-pass ' +
          'look: the members disagree about cloud-safety.'
        : null,
  };
}

function partitionBatches(
  pools,
  { readFile, exists = existsSync, planSource = null, planIo = null } = {},
) {
  const store = planSource === 'plans';
  const localBatches = [];
  const droppedCloudEligibleBatches = [];
  const skippedBatches = [];
  const warnings = [];
  for (const [lane, res] of pools) {
    for (const sb of (res && res.skippedBatches) || []) skippedBatches.push({ ...sb, lane });
    for (const b of (res && res.runnableBatches) || []) {
      const paths = b.memberPaths || [];
      const stamps = [];
      let unresolvable = null;
      const supplied = Array.isArray(b.memberCloudExec) ? b.memberCloudExec : null;
      for (let i = 0; i < paths.length; i++) {
        const p = paths[i];
        const r = stampOf(p, supplied ? supplied[i] : null, { store, planIo, readFile, exists });
        if (r.kind !== 'stamp') {
          unresolvable = { path: p, code: r.code, message: r.message, store };
          break;
        }
        stamps.push(r.stamp);
      }
      if (unresolvable) {
        warnings.push(
          `BATCH ${b.slug} (${lane}) skipped: member ${unresolvable.path} could not be read ` +
            `(${unresolvable.code}) so the train's cloud-eligibility is unjudgeable. ` +
            `${
              unresolvable.message ??
              (unresolvable.store
                ? 'The plan-store snapshot has no such member.'
                : 'Likely the mid-move race — it re-reads next iteration.')
            }`,
        );
        continue;
      }
      const disposition = localBatchDisposition(b, lane, stamps);
      if (disposition.cloudOnly) {
        droppedCloudEligibleBatches.push({ slug: b.slug, lane, members: b.members });
        continue;
      }
      if (disposition.warning) warnings.push(disposition.warning);
      localBatches.push({ ...b, lane, memberCloudExec: stamps });
    }
  }
  return { localBatches, droppedCloudEligibleBatches, skippedBatches, warnings };
}

export function localEligibility(result, options = {}) {
  const pools = [['claude', result]];
  const plans = partitionPools(pools, options);
  const batches = partitionBatches(pools, options);
  return { ...plans, ...batches, warnings: [...plans.warnings, ...batches.warnings] };
}

// plan 6316: the `--board` payload. The full view is already computed; the browser view is
// computed here and is TOLERANT: a throw leaves `browser: null` plus its message, so the board
// still prints the full view (ready-board.mjs then warns that the browser tier is missing).
export function boardViews(full, computeBrowser) {
  try {
    return { full, browser: computeBrowser() };
  } catch (e) {
    return { full, browser: null, browserError: String(e?.message ?? e) };
  }
}

export function main(argv) {
  try {
    return runQueueDrain(argv);
  } catch (error) {
    if (argv.includes('--local'))
      throw new Error(`ORACLE FAILURE: ${error.message}`, { cause: error });
    throw error;
  }
}

function runQueueDrain(argv) {
  // The ONE shared value-aware flag parser (coord-git.mjs, plan 1769): `cloud`/
  // `no-heal` are bare booleans (never consume the next token), `ready`/`lane`/
  // `env` take a value; unknown flags throw instead of being silently swallowed
  // as `true`. `--lane` (plan 1810) names a native-run lane — `claude` since plan 4551, with
  // `sonnet` / `fable` accepted as aliases (canonicalised; live routine bodies still pass them).
  // `--env` (plan 1925, extended plan 2250; table-driven by plan 2387) supports
  // the CLOUD_ENV_LANES values (today: `full` and `browser`; trusted is the
  // flagless default — an explicit `--env trusted` would just invite drift
  // between two spellings of the same pool).
  // `no-heal` (plan 3443): the reaper is DEFAULT ON — this opts a deliberately read-only
  // consumer out of it.
  // `board` (plan 6316): ONE run evaluates both cloud env views the /ready-plans board shows
  // (`full` and `browser`) over the same inputs — one fetch, one plan-store load, one origin
  // listing, one dead-seed pass, one overlap branch pass — and prints
  // `{ full, browser, browserError? }`, each half the object `--env <that env>` prints. A failure
  // computing the browser half leaves `browser: null` with its message; the exit code is the full
  // half's. Requires `--cloud`; never combined with `--env`. No other invocation changes.
  // Preserve the existing case-insensitive, whitespace-trimmed lane spellings.
  const laneArgv = argv.map((token, i) =>
    argv[i - 1] === '--lane'
      ? token.trim().toLowerCase()
      : /^--lane=/.test(token)
        ? `--lane=${token.slice(7).trim().toLowerCase()}`
        : token,
  );
  const { flags } = parseFlags(laneArgv, {
    label: 'queue-drain',
    value: ['ready', 'lane', 'env'],
    boolean: ['cloud', 'local', 'no-heal', 'board'],
    strict: {
      requireValues: true,
      exclusive: [['local', 'cloud']],
      domains: {
        lane: {
          oneOf: Object.values(EXEC_LANE_TABLE)
            .filter((e) => e.hasNativeRun)
            .map((e) => e.lane),
        },
      },
      aliases: { lane: { sonnet: 'claude', fable: 'claude' } },
      usage:
        '--lane "claude" (sonnet and fable are accepted aliases; sol rides the claude pool and has no native run)',
    },
  });
  const requestedLane = flags.lane ?? 'claude';
  if (flags.env !== undefined && !CLOUD_ENV_LANES.some((l) => l.value === flags.env)) {
    throw new Error(
      `queue-drain: unsupported --env value "${flags.env}" (only ` +
        `${CLOUD_ENV_LANES.map((l) => `"${l.value}"`).join(' or ')} are supported; trusted is ` +
        'the flagless default)',
    );
  }
  if (flags.env !== undefined && !flags.cloud) {
    // The cloudEnv axis routes between CLOUD environment kinds; a local drain runs
    // on the operator's full-egress machine and reads the unchanged full pool.
    throw new Error('queue-drain: --env requires --cloud (cloudEnv only routes cloud drains)');
  }
  if (flags.board && (!flags.cloud || flags.env !== undefined)) {
    throw new Error(
      'queue-drain: --board requires --cloud and takes no --env (it evaluates the full and the ' +
        'browser view in one run)',
    );
  }
  const repoRoot = flags.ready ? null : resolveMain();
  const readyDir = flags.ready || join(repoRoot, 'docs', 'superpowers', 'plans', READY_FOLDER);
  const cloudOnly = !!flags.cloud;
  const lane = flags.board ? 'full' : flags.env; // undefined (trusted) | 'full' | 'browser'

  // plan 4246 review fix: `ref` reads main()'s own `originSha`, which readReadyMetas's onSnapshot
  // sets to the commit it pinned ready/ to — so the archive listing names that same snapshot
  // (declared below; the getter only runs after readReadyMetas has returned).
  const batchRoster = batchRosterFor(readyDir, {
    repoRoot,
    ref: () => originSha,
    planRef: () => planSha,
    planIo: () => planIo,
  });
  // fix round 2, Fix A/D: `originSha`/`originFetchFailed` are reported through readReadyMetas's
  // `onSnapshot` callback (invoked once, from INSIDE the origin read) rather than by main()
  // re-deriving its own post-hoc `rev-parse` — see readReadyMetas's Fix-A comment for why a
  // second, later-timed resolve could name a commit newer than the one this scan actually read.
  // `--ready` fixture mode (repoRoot: null, the same carve-out reapStaleLandingRows already
  // applies) has no origin to read at all, so it never fires the callback and these stay
  // at their fixture-mode defaults: `originSha: null`, `originFetchFailed: null`.
  let originSha = null;
  let planSha = null;
  let planSource = null;
  // plan 6316: the plan reader readReadyMetas loaded, handed back through onSnapshot. Every later
  // plan read of this run (the batch roster's archive listing, the overlap check, the second
  // `--board` view) uses it, so one run loads the plan store once.
  let planIo = null;
  let originFetchFailed = repoRoot ? false : null;
  // fix round 3: same additive shape as originFetchFailed above — a real number once a real
  // origin read ran, `null` in `--ready`/tree fixture mode where no origin snapshot exists at all.
  let originSkippedUnreadable = repoRoot ? 0 : null;
  // plan 3816: `--ready` (repoRoot: null, the fixture/test escape hatch — see `cfg` just above)
  // has no origin to read, so it stays on the LOCAL working tree, the same carve-out
  // reapStaleLandingRows already applies for the identical reason. Every real
  // invocation (repoRoot present) gets the default `origin` read.
  const cfg = repoRoot ? loadCoordConfig(repoRoot) : null; // --ready test mode has no repoRoot
  const seedLane = cfg ? cfg.seedLane : true; // preserve default-on selection in test mode
  // plan 3962 P1: the cloudRepos axis's valid-key set, read off coord.config.json's own
  // `cloudRepos` rows via the config already loaded above — NOT from scripts/coord/cloud-repos-lib.mjs
  // (see the import comment near the top of this file for why). `[]` in `--ready` test mode,
  // matching seedLane's fallback right above.
  const validCloudRepoKeys = cfg ? cfg.cloudRepos.map((r) => r.key) : [];
  const readView = (viewLane) =>
    readReadyMetas(readyDir, {
      cloudOnly,
      requestedLane,
      lane: viewLane,
      batchRoster,
      repoRoot,
      source: repoRoot ? undefined : 'tree',
      planIo,
      onSnapshot: repoRoot
        ? ({
            originSha: sha,
            planSha: plansTip = null,
            planSource: authority = null,
            fetchFailed,
            skippedUnreadable,
            io = null,
          }) => {
            originSha = sha;
            planSha = plansTip;
            planSource = authority;
            originFetchFailed = fetchFailed;
            originSkippedUnreadable = skippedUnreadable;
            planIo = io;
          }
        : undefined,
      validCloudRepoKeys,
    });
  const metas = readView(lane);
  // plan 3443 reaper, board hygiene only since plan 4532: heals a stranded 🟢 LANDING row (see
  // reapStaleLandingRows). Its result feeds NO selection gate. Skipped under `--no-heal` and on
  // a repo with no seed lane (no exclusive 🟥 lands there, so no LANDING row to strand).
  if (!flags['no-heal'] && !(cfg && !cfg.seedLane)) {
    reapStaleLandingRows({ scriptsDir: SCRIPTS_DIR, repoRoot });
  }
  // plan 2556 (review finding 0): the roster is consulted UNCONDITIONALLY, off the same
  // memoized walk readReadyMetas already used for the hold-map. The first cut gated this on
  // `metas.some(m => m.exclude === 'batch')`, which is false in exactly the case that most
  // needs reporting — a runnable batch ALL of whose members have left ready/ — so that batch
  // appeared in neither runnableBatches nor skippedBatches and rotted with no trace.
  // plan 2863 / 5741 S26: the origin read, CLOUD path only — it gives each plan with branches on
  // origin its adopt target and feeds the overlap and land-only checks; one network round trip per
  // firing. `repoRoot` is null under `--ready` (the fixture/test mode), which leaves it off.
  const onOriginIds = cloudOnly && repoRoot ? originExecutedPlanIds(repoRoot) : null;
  // plan 4340: one more read per pass, fail-open (null when off / nothing in flight / any git error).
  // plan 6316: the branch half (fetch, tip ages, diffs) runs once; each view applies it to its own
  // candidates — the same composition buildOverlapContext makes for a single view.
  const overlapOpts = {
    ref: originSha || 'origin/master',
    // plan 6902: the field-aware record-shard rule; null (no table in the config) = today's check
    seed: overlapSeedConfig(cfg),
    // plan 8138: the copy-refresh exemption; null (feature off in the config) = every path counts
    copyRefresh: cfg?.land?.copyRefresh ?? null,
    // plan 8138: the board's path classes (seed records, other data roots), all from the config
    classify: overlapClassifyConfig(cfg),
    // plan 6263: the same plan-store snapshot readReadyMetas just read (never a fresh tip);
    // plan 6316: the very reader it loaded, not a second load of that snapshot.
    planIo: planSha
      ? (planIo ?? currentPlanIo(repoRoot, { plansSha: planSha, fetch: false }))
      : undefined,
  };
  const overlapBranches =
    cfg && onOriginIds
      ? buildOverlapInFlight(repoRoot, onOriginIds, overlapIgnorePrefixes(cfg.land), overlapOpts)
      : null;
  const evaluate = (viewMetas) =>
    selectEligible(viewMetas, {
      seedLane,
      batchRoster: batchRoster.list(),
      dissolvedBatches: batchRoster.dissolved(),
      onOriginIds,
      overlap: overlapSurfaces(overlapBranches, repoRoot, viewMetas, overlapOpts),
    });
  const result = evaluate(metas);
  const provenance = () => ({
    originSha,
    planSha,
    planSource,
    originFetchFailed,
    originSkippedUnreadable,
  });
  if (flags.board) {
    const out = boardViews({ ...result, ...provenance() }, () => ({
      ...evaluate(readView('browser')),
      ...provenance(),
    }));
    console.log(JSON.stringify(out, null, 2));
    return result.reason ? 1 : 0;
  }

  // plan 3816 fix round (review Fix 3), narrowed in fix round 2 (Fix A/D), extended in fix round
  // 3 (review keys f5ba3e/1494a6): each oracle call reports the ORIGIN SNAPSHOT it actually
  // read — additive ONLY (no existing field changes, no selection/claim logic touched) — and now
  // also whether that read degraded (a failed fetch, no readable local `origin/master` at all, or
  // one or more ready/ plans whose blob came back unreadable and were silently skipped).
  // `originSha`/`originFetchFailed`/`originSkippedUnreadable` were all captured above via
  // readReadyMetas's `onSnapshot` callback; main() reports exactly what it read rather than
  // re-resolving anything of its own. Feeds ready-board.mjs's per-run header (originHeaderLine +
  // the Fix-D degradation warning + the fix-round-3 unreadable-skip warning).
  const output = flags.local ? localEligibility(result, { planSource, planIo }) : result;
  // plan 8138: a run with nothing to take says why on STDERR (stdout stays the one JSON document)
  if (result.reason && !(result.runnableBatches?.length > 0)) {
    for (const e of result.excluded ?? []) {
      console.error(
        `queue-drain: excluded ${e.slug} [${e.exclude}] — ${e.reason ?? '(no reason)'}`,
      );
      for (const b of e.overlap ?? []) console.error(`  ${overlapBlockerLine(b)}`);
    }
  }
  console.log(
    JSON.stringify(
      { ...output, originSha, planSha, planSource, originFetchFailed, originSkippedUnreadable },
      null,
      2,
    ),
  );
  return result.reason ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(
      'queue-drain:',
      e.message.startsWith('ORACLE FAILURE:') ? e.message : `ORACLE FAILURE: ${e.message}`,
    );
    process.exit(2);
  }
}
