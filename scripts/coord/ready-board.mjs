#!/usr/bin/env node
import {
  cloudHandbacksExhausted,
  readCloudHandbacks,
  lastCloudHandbackReason,
} from './cloud-land-lib.mjs';
import { readBoardClaims } from './board-view.mjs';
import { readPlanSnapshot, planIoOf } from './plan-store-ref.mjs';
// scripts/ready-board.mjs (plan 2524) — the /ready-plans board.
//
// Read-only. Renders EVERY plan in `docs/superpowers/plans/ready/` in one boxed table with its
// epic, execution lane (claude / sol), operator priority class, and whether a cloud drain can
// take it right now — with the oracle's own blocked reasons as footnotes.
//
//   Ready plans: 3 (claude 2 · sol 1) — 2 takeable by a cloud drain now.
//   ┌──────┬───────────────────────────────────┬───────────┬──────┬──────────────────┬────────────────┬───────────┐
//   │ Plan │               Title               │   Lane    │ Prio │       Epic       │     Cloud      │   Cost    │
//   ├──────┼───────────────────────────────────┼───────────┼──────┼──────────────────┼────────────────┼───────────┤
//   │ 2383 │ Infra-review-source-page-coverage │ 🟣 claude │      │ source-pages · 2 │ ✅ ELIGIBLE    │ Claude $5 │
//   │ 2486 │ Infra-offline-pytest-gate         │ 🟣 claude │  ⚡  │                  │ ⛔ cloud-false │ >$2       │
//   │ 3341 │ Infra-update-executor-lane-docs   │ 🔶 sol    │      │                  │ ✅ ELIGIBLE    │           │
//   └──────┴───────────────────────────────────┴───────────┴──────┴──────────────────┴────────────────┴───────────┘
//   ⛔ cloud-false (2486) — cloudExec: false — route to a local drain
//
// Prio column (plan 2582): the full three-tier `priority` stamp (`high`/`medium`/`low`, plan
// 2520's ruled vocabulary), not a high/blank boolean — `high` → ⚡, `medium` → blank (medium is
// PRIORITY_DEFAULT; an unmarked cell reading as "default priority" is the honest render and keeps
// the majority tier's visual unchanged), `low` → ↓. An absent `priority:` field normalizes to
// `medium` before this board ever sees it (readPriorityTier()'s PRIORITY_DEFAULT), so it renders
// identically to an explicit `medium` row — by design, not a gap.
//
// WHY THIS FILE EXISTS (plan 2524): this report used to BE a ~60-line `node - <<'EOF'` heredoc
// inlined in the `/cloud-eligibility` skill body. A markdown skill body cannot be imported, so
// it could not be tested, so every defect in it was found in production and fixed by hand —
// three times for one class of bug (see the numbered notes below). Plan 2423 had already moved the
// stamp READ out into `read-plan-stamps.mjs`; this file finishes the job by moving the RENDER
// out, leaving the command body doing what `/landing-queue`'s does: run one script, paste the
// output verbatim.
//
// ── The five things that make the naive `--cloud` output misleading ───────────────────────────
// These are regression pins, not commentary. Each cost a live misreport.
//
// 1. ONE CLAUDE POOL (plan 4551). Plain `--cloud` serves the claude pool: every plan stamped
//    `claude`, the legacy `sonnet` / `fable`, or unstamped, plus `sol` plans (no `--lane` of
//    their own; they ride the claude run, plan 3461). One oracle run therefore covers the whole
//    ready/ pool. Until 2026-10-06 (plan 4551) there were two runs, sonnet and fable, each
//    excluding the other's plans, and this board fused them.
//
//    A plan's lane is read from its file's `execModel:` (canonicalised: `sonnet` / `fable` /
//    absent → `claude`), NEVER inferred from the oracle's exclude codes or from which run
//    reported it. Inferring a lane from the run filed every `cloudExec: false` plan under a
//    bogus heading on 2026-07-19 (misreported 1701 / 2018 / 2023 / 2045).
//
// 2. RUN THE FULL-ENV VIEW, not the trusted subset. Plain `--cloud` (no `--env`) is the
//    trusted-env view and excludes every `cloudEnv: full` plan as `exclude: 'full-env'`. Since
//    the 2026-07-19 trusted-lane retirement, the scheduled fleet runs `--env full` (or above) on
//    every account. So the base run passes `--env full`, a
//    strict superset of the trusted floor, and `cloudEnv: full` rows carry a `(full)` tag from
//    their frontmatter so the operator can still see which need a Full-egress runner. Running
//    plain `--cloud` misreported drainable `cloudEnv: full` plans (2131) as BLOCKED on
//    2026-07-20. A `full-env` exclude should never appear here unless someone re-provisions a
//    trusted drain.
//
//    `--env full` is no longer the whole fleet's CEILING (plan 3821), and since plan 3823 it is
//    no longer the whole fleet's ADMISSION CAP either: every live account's drain slot now
//    carries a generated `--env browser` body (the project's browser-lane routine prompts) — the
//    browser lane is the fleet DEFAULT, not a single-account exception, so a SCHEDULED firing of
//    ANY drain slot runs `--env browser`. This board answers that by reading a SECOND,
//    `--env browser` view (`fuseBrowserTier`; since plan 6316 both views come from one
//    `--board` run) alongside the `--env full` view above — which
//    stays `--env full` and is NEVER re-pointed at `--env browser`. The fusion only ADDS rows the
//    full-env run excluded purely on the env axis (`browser-env` — the one exclude code `--env
//    full` can produce on this ladder, since `full`/`webkit`/`trusted` are already admitted
//    there): every other verdict the `--env full` run already settled — eligible, blocked,
//    operator-gated, batch, whatever — is untouched. A promoted row renders `✅ ELIGIBLE (browser)`; the tag is sourced
//    from the plan's own `cloudEnv` stamp exactly the way `(full)` is (see `cloudCell`), never
//    from which run happened to report the row.
//
//    Whether a given drain routine is currently ENABLED to run its browser body is separate,
//    LIVE state — read the routine live,
//    never asserted from this file.
//
// 3. CLAIMS AREN'T IN THE ORACLE. Its pure functions don't see remote claim refs — the drain
//    excludes an already-claimed plan separately (`git ls-remote origin 'refs/claims/*'`), so a
//    plan another session is mid-work on still shows eligible in raw oracle JSON.
//
// 4. READ THE WHOLE FRONTMATTER BLOCK, never a fixed-size head slice. Plan frontmatter has no
//    size bound (a `summary:` is routinely a 1500+ character YAML scalar). This file does not
//    parse frontmatter AT ALL: the stamps come from the repo's ONE contracted reader,
//    `read-plan-stamps.mjs`, built on `readFrontmatterScalar` and normalized EXACTLY as
//    `queue-drain.mjs` normalizes the same fields — so the lane this board prints cannot
//    disagree with the oracle it is reporting. NEVER re-inline a frontmatter parser here; that
//    inlining is what made one byte-slice bug get discovered and hand-patched twice in one day,
//    in two places (plans 2396 and 2423).
//
// 5. A BATCH HOLD IS NOT A CLOUD BLOCK (plan 2643, operator catch 2026-07-30). Everywhere else
//    on this board ⛔ answers "a cloud drain cannot take this" — but a member of a RUNNABLE train
//    IS cloud-takeable: every drain routine's batch check MUST take a runnable train, ahead of
//    `.next`. Only the SOLO claim is blocked (the plan-2459 hold, which is also why a batch-held
//    member is deliberately absent from the oracle's `eligible[]`). Rendering that as ⛔ misreports
//    the board's central question, so those rows render `🚃 via-train` and COUNT as takeable.
//
//    A hold whose train is NOT runnable in this run (blocked-under-hold, held-by-another-batch,
//    a withheld train) keeps ⛔ batch — there the hold really is a block.
//
//    Runnability is read from the SAME run's `runnableBatches` (the oracle applies every gate to
//    every member, all-or-nothing), never from the exclude reason: `batchHoldReason` says "member
//    of runnable batch <slug>" off the batch.md `status:`/`gate:` fields alone, which is a
//    different question from "is this train takeable in THIS env" — the string is true of
//    a train this run withheld.
//
//    We match by MEMBER ID rather than the `batchHold.slug` the plan body first proposed, because
//    `toExcluded` (queue-drain.mjs) serializes only {slug, exclude, reason, cloudExec} — the
//    in-process `batchHold` never crosses the JSON boundary this file reads. The two are
//    equivalent BY CONSTRUCTION, not by luck: `computeRunnableBatches` marks a batch runnable only
//    when EVERY member's `batchHold.slug === batch.slug` (a member held by a different batch is a
//    `held-by-other-batch` blocker that withholds the whole train), so "this id appears in some
//    runnable batch's members" ⟺ "this row's holding batch is runnable".
//
// Usage: node scripts/ready-board.mjs        (run from the vetapp repo root)
// Exit codes: 0 ok · 5 error (stamps unreadable — see loadStamps).
//
// vetapp ONLY. Measured 2026-07-26 (plan 2488): a sibling repo's `queue-drain.mjs` has drifted
// out of sync with its own `build-index-lib.mjs` and dies before any stamp is read.

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname } from 'node:path';
import { renderBox } from './box-table.mjs';
import { repoRootFrom, scriptsFileFrom } from './scripts-anchor.mjs';
import {
  LANE_FAST,
  collectPlanStamps,
  collectPlanStampsAtRef,
  collectPlanStampsFromIo,
} from './read-plan-stamps.mjs';
import { originExecutedPlanIds } from './queue-drain.mjs';
import { resolveMain } from './coord-git.mjs';
import { EPIC_NONE, epicKeyProblem, readPlanRecord } from './plan-record.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { resolveGitCommonDir } from './git-metadata-heal.mjs';
import {
  countStoreObjects,
  DEFAULT_AUTO_LIMIT,
  DEFAULT_PACK_LIMIT,
  selfTidyDue,
} from './git-store-count.mjs';
// coord-refs.mjs imports nothing, so this adds no new cross-tree edge (plan 3756 step 2).
// Legacy constructor only — this step does not flip the namespace.
import { heldClaimsMap } from './claim-plan.mjs';
import {
  PRIORITY_SORT_WEIGHT,
  PRIORITY_DEFAULT,
  readFrontmatterScalar,
} from './build-index-lib.mjs';
// The fail-closed lane resolver (plan 3341) — the ONE seam a lane ternary migrates to,
// never a re-rolled `execModel === 'fable' ? … : 'sonnet'` binary. See laneOf below for
// why this board still catches its throw rather than propagating it.
import { resolveExecLane, EXEC_LANE_TABLE } from './claim-plan-lib.mjs';
// The single (lane, marker, detector) table for a filename's lane segment (plan 3341) — used
// by stripTitle below to strip a `SOL-` marker exactly like a `FABLE-` one, mirroring
// batches-view.mjs's parsePlanBasename precedent (review finding B) rather than typing a
// second, hand-rolled marker literal here.
import { LANE_SEGMENTS } from './plan-lane-segments.mjs';
// The oracle's own id normalizer (batch-paths.mjs), NOT a re-inlined copy: the ids this file
// compares come from BOTH sides of the oracle boundary (`idOf(slug)` here vs `String(m.id)` in
// queue-drain's runnableBatches), so the matching semantics must be the oracle's, by import.
// Same reasoning as note 4 below about the frontmatter reader. It is a pure string function —
// importing it does not make buildBoard impure.
import { canonicalPlanId } from './batch-paths.mjs';
// plan 4398 C2: the land-only predicate, never re-rolled here.
import { cloudWontLand } from './cloud-land-lib.mjs';
import { readFileSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = repoRootFrom(HERE);
const ORACLE = scriptsFileFrom('queue-drain.mjs', HERE);
const execFileAsync = promisify(execFile);

// The one oracle run this board reads covers the claude pool (plan 4551): the lane every plan
// with no `--lane` of its own (`sol`) also rides. Derived from EXEC_LANE_TABLE's `hasNativeRun`
// flag rather than typed here, and asserted to be exactly one lane — a second native-run lane
// would need a second oracle run on this board, so it must fail loud here, not render half the
// pool silently.
const NATIVE_RUN_LANES = Object.values(EXEC_LANE_TABLE)
  .filter((entry) => entry.hasNativeRun)
  .map((entry) => entry.lane);
if (NATIVE_RUN_LANES.length !== 1) {
  throw new Error(
    `ready-board: expected exactly one native-run lane in EXEC_LANE_TABLE, found ` +
      `${JSON.stringify(NATIVE_RUN_LANES)} — this board runs one oracle pool.`,
  );
}
export const BOARD_RUN_LANE = NATIVE_RUN_LANES[0];

// plan 3341: `sol` added alongside — laneOf can now return it, and an unlabelled lane would
// render as its bare id-less string (laneLabelFor(r.lane) below), which is the honest
// degrade but a worse read than a proper icon for the common `sol` case.
//
// plan 3341 review (finding C, key ba580c): the glyphs used to be typed here as a second,
// independent literal (sonnet 🔵) that disagreed with batches-view.mjs's own local map
// (sonnet 🟢) for the SAME lane — the same plan could show a different colour depending on
// which board you looked at. Derived from EXEC_LANE_TABLE's `icon` field (claim-plan-lib.mjs)
// instead, the one canonical source both boards now read; EXEC_LANE_TABLE's values are
// claude 🟣 / sol 🔶 since plan 4551.
export const LANE_LABEL = Object.fromEntries(
  Object.entries(EXEC_LANE_TABLE).map(([lane, { icon }]) => [lane, `${icon} ${lane}`]),
);

// plan 3341 delta-review follow-up (key 1d63e3): `LANE_LABEL[r.lane]` used to be a bare
// index into a plain object literal (LANE_LABEL is built by Object.fromEntries, which
// always returns an Object.prototype-having object) — the exact class of bug
// resolveExecLane (claim-plan-lib.mjs) already closed one layer up, reopened here one
// layer down. A plan mis-stamped `execModel: constructor` made `LANE_LABEL['constructor']`
// resolve through Object.prototype to the Object constructor function instead of `undefined`,
// so the Lane column printed the function's own source text
// (`function Object() { [native code] }`) instead of falling through to the `?? r.lane`
// fallback. laneLabelFor is the own-property-safe accessor: any lane string that isn't a
// real LANE_LABEL key (a resolver bug, not merely an absent stamp — laneOf's catch path is
// the only way a row gets here with an unrecognized lane) renders as a clearly-marked
// unknown lane instead of silently reading Object.prototype.
export function laneLabelFor(lane) {
  if (Object.prototype.hasOwnProperty.call(LANE_LABEL, lane)) return LANE_LABEL[lane];
  return `❓ unknown lane (${lane})`;
}

// Max visual width of the Title column. Long enough to disambiguate, short enough that the box
// fits a normal terminal beside the other four columns.
const TITLE_MAX = 38;

export function idOf(slug) {
  return (String(slug ?? '').match(/^(\d+)/) || [])[1] ?? null;
}

// Slug → a human title, UNTRUNCATED. Drops the leading `NNN-` (it is already the Plan column)
// and a `FABLE-`/`SOL-` lane-marker segment (already the Lane column), and keeps the category
// token (Pipe / Coord / Infra — that IS information).
//
// plan 3341 review (finding B, keys 7bd971/eab05a/873376/0df823/66b70b): this used to strip
// ONLY a hardcoded `^FABLE-`, so a `SOL-` marker fell through untouched and rendered verbatim
// in the Title column (`102-SOL-DQ-x` → title `SOL-DQ-x` instead of `DQ-x`). Sourced from
// LANE_SEGMENTS (plan-lane-segments.mjs) — the single (lane, marker, detector)
// table — instead of typing a second marker literal here; a fourth lane needs no edit in this
// file. `test` runs against the id-prefixed slug (it anchors on `^\d{3,}-FABLE-`), never the
// post-id-stripped string below — same precedent as batches-view.mjs's parsePlanBasename.
//
// Split out from titleOf at plan 2932 so a board can share the STRIPPING without inheriting
// this one's UTF-16 cap: /in-progress truncates by visual width instead, and running the
// length cap first can slice a surrogate pair in half before the width-aware pass ever sees it.
export function stripTitle(slug) {
  const bare = String(slug ?? '');
  let after = bare.replace(/^\d+-/, '');
  const segment = LANE_SEGMENTS.find(({ test }) => test(bare));
  if (segment) after = after.slice(segment.marker.length);
  return after;
}

// As stripTitle, plus this board's own truncation with a single-cell ellipsis.
export function titleOf(slug) {
  const stripped = stripTitle(slug);
  return stripped.length > TITLE_MAX ? stripped.slice(0, TITLE_MAX - 1) + '…' : stripped;
}

// Lane comes from the PLAN FILE's execModel (note 1). `fallback` is the run the row came from,
// used only when the plan has no stamps entry at all — i.e. it moved on origin/master between the
// oracle's snapshot and the stamp read. Both read origin/master (plan 5291), so a lagging local
// checkout no longer produces that gap.
//
// plan 3341: resolved through the shared fail-closed lane table (claim-plan-lib.mjs), never a
// re-rolled lane binary — so a `sol` plan reports its own lane. resolveExecLane THROWS on
// unrecognized execModel values, including retired `sonnet` / `fable` stamps (absence
// resolves to claude); this
// board must never crash on one bad plan, so that case is caught and passed through as its own
// raw string, matching shortCode's "unknown code passed through as itself" convention above.
export function laneOf(id, stamps, fallback) {
  const s = stamps?.[id];
  if (!s) return fallback;
  try {
    return resolveExecLane(s.execModel).lane;
  } catch {
    return String(s.execModel ?? '');
  }
}

// One oracle result's `runnableBatches` → `{ canonical member id → batch slug }`.
//
// FIRST-match-wins on a double-listed id, matching every other member-map builder in the repo
// (`batchMembershipMap`, batches-view.mjs:491; `readRunnableBatchMembers`, batch-paths.mjs:264)
// and, more importantly, matching the tiebreak the ORACLE itself resolved upstream — so this
// board can never name a different holding train than the roster view does for the same id
// (sonnet-review finding, 2026-07-30; a bare `.set()` was last-match-wins). Keyed by
// `canonicalPlanId`, the oracle's own id normalizer — see the top-of-file import comment for why
// that matters.
//
// Deliberately NOT importing `batchMembershipMap`, despite the identical shape: batches-view.mjs
// pulls move-plan / queue-drain / decision-dossier transitively, and this
// module's whole design is to stay light enough to spawn the oracle as a subprocess rather than
// import it (see the header). The 3 lines are the cheap side of that trade; the SEMANTICS are
// what had to stop diverging.
//
// finding a55380/21f627 (review round 3): ONE helper, two callers — `fuseBrowserTier` over the
// BROWSER run's batches and `ingest` over each run's own. They were two copies of this loop, and
// two copies is exactly how the first-match tiebreak above comes back: change canonicalization
// or match order in one and a browser-fused row names a different train than the same id's
// normal ingest does, on the one board whose entire purpose is not misreporting.
export function batchSlugByMember(res) {
  const byMember = new Map();
  for (const b of res?.runnableBatches ?? []) {
    for (const mid of b?.members ?? []) {
      const k = canonicalPlanId(mid);
      if (!byMember.has(k)) byMember.set(k, b.slug);
    }
  }
  return byMember;
}

// Oracle exclude code → the short code shown in the table. The oracle's `reason` strings run
// 80–140 characters; putting them inline makes the box wrap, so the cell carries a code and the
// verbatim reason goes to a footnote (operator ruling 2026-07-26).
//
// `cloud` splits on WHY: an unstamped plan needs a spec-pass to adjudicate it, an explicitly
// `cloudExec: false` plan has already been adjudicated as local-only. Those are different
// operator actions, so they are different codes.
//
// An UNKNOWN code is passed through as itself rather than collapsed to a generic label: a new
// oracle gate must not silently render as a familiar one, and its reason still reaches the
// footnotes. Returning the raw code makes a vocabulary drift visible on the board.
//
// The sol lane's cloud-env ladder uses `sol-env-trusted` / `sol-env-full-unproven`,
// mirroring `full-env` / `webkit-env` above. `sol-env-trusted` is a permanent refusal
// on trusted/limited-egress cloud. `exec-lane-malformed` identifies an
// execModel value resolveExecLane doesn't recognize — a stamping typo. None gets a branch
// here on PURPOSE: each is already a single, self-explanatory short code (matching the shape
// `full-env`/`webkit-env`/`batch` already pass through unmapped), so the fallback below
// renders them correctly with no new logic — the carve-out that actually made these visible
// lives in `ingest()`'s native-run check (a `sol` plan has no native oracle run of its own to
// defer to, so it must not be dropped as a would-be duplicate the way a real cross-lane plan
// is — see NATIVE_RUN_LANES above).
export function shortCode(entry) {
  const ex = entry?.exclude;
  if (!ex) return null;
  if (ex === 'cloud') return String(entry.cloudExec) === 'false' ? 'cloud-false' : 'unstamped';
  if (ex === 'blocked') return 'blocked-by';
  if (ex === 'stub') return 'unspecced';
  // plan 4202: a real specReview sha stamped with specReviewBy: undeclared — the oracle's
  // OWN exclude code ('provenance', never a reuse of 'stub': the fix is a re-run /spec-pass
  // + --provenance stamp, not the bare-stub "no spec-pass ran at all" fix).
  if (ex === 'provenance') return 'undeclared-provenance';
  if (ex === 'operator') return 'operator-gated';
  // plan 8381: the board's shorter word; the drain's own code stays `overlap-in-flight`.
  if (ex === 'overlap-in-flight') return 'overlap';
  return ex;
}

// plan 3341 delta-review follow-up: the sort comparator below had TWO MORE instances of the
// same bare-plain-object-lookup shape laneLabelFor/priorityGlyphFor close above — on the same
// two hand/oracle-derived fields (`priority`, `lane`), just in the SORT path rather than the
// render path. `PRIORITY_SORT_WEIGHT[a.priority] ?? PRIORITY_SORT_WEIGHT[PRIORITY_DEFAULT]`
// LOOKS like the same class of bug: a prototype-chain name resolves through Object.prototype to
// a FUNCTION, which is not nullish, so the `??` fallback never fires, and subtracting two
// functions produces NaN — a comparator that can return NaN violates Array#sort's contract.
//
// plan 3341 review round 2 (finding E, key da3b41) — CORRECTION to this comment's original
// claim: unlike `lane` (laneRankFor below), `priority` is NOT actually reachable with such a
// value today. read-plan-stamps.mjs routes every `priority:` frontmatter scalar through
// `readPriorityTier()` → `normalizePriorityTier()` (build-index-lib.mjs) BEFORE it ever reaches
// `stamps[id].priority`; that normalizer maps anything outside {high, medium, low} — absent OR
// malformed — to PRIORITY_DEFAULT (with a warn), so `row.priority` is always one of the three
// real tiers by the time it reaches this file. `execModel`, by contrast, reaches
// `laneOf`/`LANE_LABEL` UN-normalized (a plain lower-cased scalar via read-plan-stamps.mjs's
// generic STAMP_KEYS loop), which is exactly why THAT path is genuinely reachable and had to be
// fixed. `priorityWeightFor`'s own-property guard below is kept anyway, as defense-in-depth —
// one cheap line, and "the upstream normaliser will never change or be bypassed" is not a
// contract this file should lean on — but it is hardening against a hypothetical, not a fix for
// a bug that is reachable today the way the lane case was.
export function priorityWeightFor(priority) {
  return Object.prototype.hasOwnProperty.call(PRIORITY_SORT_WEIGHT, priority)
    ? PRIORITY_SORT_WEIGHT[priority]
    : PRIORITY_SORT_WEIGHT[PRIORITY_DEFAULT];
}

// Same shape again for `laneRank` (declared fresh per buildBoard call, right before its one
// call site) — `lane` reaches the sort as whatever laneOf's catch path handed back for a
// genuinely unresolvable execModel, so it is exactly as reachable as the LANE_LABEL case above.
// Takes the table as a parameter (rather than closing over the local `laneRank`) so this is
// directly unit-testable without reaching into buildBoard's internals.
export function laneRankFor(table, lane) {
  return Object.prototype.hasOwnProperty.call(table, lane) ? table[lane] : 9;
}

// note 2 (post-3823 revision): fuses the `--env browser` oracle payload into the `--env full`
// payload BEFORE `ingest()` ever sees either — so `ingest`, footnote grouping, and the
// batch/via-train logic (note 5) all stay completely unmodified; this is the SAME "(full)"-style
// mirroring the fusion is meant to produce, just applied at the admission layer instead of only
// the render layer.
//
// Only an `excluded[]` entry whose exclude code is EXACTLY `browser-env` — the one code the env
// axis can produce under `--env full` today (a `full`/`webkit`/`trusted` plan is already
// admitted there; see CLOUD_ENV_RUNGS, queue-drain.mjs) — is a candidate for revision. Every
// OTHER exclude reason (`cloud`, `blocked`, `operator`, `stub`, `batch`, …) already present under
// `--env full` is untouched: `queue-drain.mjs`'s gate order runs the cloud/env checks well ahead
// of blocked-by/operator/stub/batch (see `parsePlanMeta`), so a row excluded by one of THOSE
// gates already passed env identically in both runs — the browser run cannot disagree with it.
//
// A `browser-env` candidate, though, genuinely CAN disagree, because it is the one row shape that
// never reached those later gates under `--env full` at all — the env gate stopped it first. Once
// the browser run admits it past env, whatever that SAME later pipeline finds is new information,
// not noise, and review round 2 (findings #1/#3) generalizes this fusion to report it faithfully
// — a stale `browser-env` label left standing once a DIFFERENT gate is now the real reason is the
// same misreport class this file's header exists to prevent:
//   - eligible in the browser run                → PROMOTED to eligible.
//   - excluded in the browser run, ANY OTHER code → adopts that entry VERBATIM (never re-derived;
//                                                    "excluded for a different reason" now
//                                                    includes `batch` — see the `runnableBatches`
//                                                    merge below for why that specific code still
//                                                    renders correctly as 🚃 via-train, not ⛔).
//                                                    (Until plan 4551 a cross-lane code was the
//                                                    one exception; with one pool there is none.)
//   - reported in NEITHER of the browser run's two buckets (a snapshot/timing gap between the two
//     independently-timed oracle calls — e.g. the plan left ready/ between them) → no better
//     information exists, so the row keeps its ORIGINAL full-env verdict, unchanged. This is the
//     one case still genuinely "untouched", and it is a degrade-to-safe, never a promotion.
// A real block the browser run finds is NEVER promoted to eligible — only an explicit
// `eligible[]` hit ever is. `(browser)` still renders on every one of these rows
// regardless of outcome: it is a stamp-derived provenance fact (`stamps[id].cloudEnv==='browser'`
// — see `browserEnv` on the row shape below), not a claim about which gate currently blocks the
// row, exactly the way `(full)` already renders next to an unrelated `⛔ blocked-by` row elsewhere on
// this board. "Never a flip of the two `--env full` runs" (the file header) means their verdict
// on every OTHER row (not a `browser-env` candidate) is reproduced byte-for-byte — not that a
// `browser-env` candidate is frozen at a code the pipeline never actually got to test.
//
// `browserRes` missing/undefined (an oracle spawn that failed before this file's caller decided
// how to handle it — see `gatherOracleRuns` below) degrades to the full run's own verdict,
// unchanged: promotion/revision is a bonus a scheduled drain can act on, never a requirement for
// the board to render at all.
export function fuseBrowserTier(fullRes, browserRes) {
  if (!browserRes) return fullRes;
  // finding 54b09a (review round 4): the matching key is the CANONICAL id, not the raw one.
  // `idOf` preserves whatever the filename wrote (`007-Infra-x` reads `007`), while
  // `canonicalPlanId` — the oracle's own normalizer, and what `batchSlugByMember` keys on two
  // lines below — strips the padding. This function was mixing the two: the browser sets
  // were keyed raw and the batch map canonically, so a plan whose basename padding differs
  // between the two independently-timed oracle snapshots (a rename landing between them) hashed
  // to two different keys and its browser verdict was silently not found, leaving the row on its
  // `browser-env` exclusion. One convention, applied to every key this fusion builds or reads.
  const keyOf = (slug) => {
    const id = idOf(slug);
    return id == null ? null : canonicalPlanId(id);
  };
  const browserEligibleIds = new Set((browserRes.eligible ?? []).map((e) => keyOf(e.slug)));
  const browserExcludedById = new Map((browserRes.excluded ?? []).map((e) => [keyOf(e.slug), e]));
  // finding C (review round 2): which batch slug (if any) a given id sits in among the BROWSER
  // run's own `runnableBatches` — the SAME `batchSlugByMember` helper `ingest` uses on each run's
  // own batches, so the two can never disagree about which train holds an id (finding a55380/
  // 21f627, review round 3). Consulted ONLY below, to find which batch backs an id this fusion
  // is about to adopt as `exclude: 'batch'` — never for anything else.
  const browserBatchOf = batchSlugByMember(browserRes);
  const excluded = [];
  const promoted = [];
  // finding C: the slugs of batches this fusion actually adopted a `batch`-excluded row FOR —
  // the only batches allowed into the merged `runnableBatches` below. A batch the browser run
  // reports that backs no row this fusion adopted must not populate the fused via-train mapping,
  // or a full-env row can render as a takeable train with no browser promotion behind it.
  const adoptedBatchSlugs = new Set();
  for (const e of fullRes?.excluded ?? []) {
    if (e.exclude !== 'browser-env') {
      excluded.push(e);
      continue;
    }
    const id = keyOf(e.slug);
    if (browserEligibleIds.has(id)) {
      // Re-shaped to an `eligible[]` entry — that bucket only ever needs `{ slug }` (see
      // `ingest`'s `eligible` loop, which never reads any other field off an eligible entry).
      // plan 3955: carry `cost` through too, or a browser-promoted (`cloudEnv: browser`) plan
      // renders a blank Cost cell for no reason — `e` here is the FULL run's own excluded entry,
      // which already carries its own cost-forecast banner regardless of promotion.
      promoted.push({ slug: e.slug, cost: e.cost });
    } else if (browserExcludedById.has(id)) {
      const browserEntry = browserExcludedById.get(id);
      excluded.push(browserEntry);
      // finding C: record which batch backs this adoption, if any — only a `batch`-coded
      // adoption can ever need one.
      if (browserEntry.exclude === 'batch') {
        const batchSlug = browserBatchOf.get(id);
        if (batchSlug) adoptedBatchSlugs.add(batchSlug);
      }
    } else {
      excluded.push(e);
    }
  }
  const fused = { ...fullRes, eligible: [...(fullRes?.eligible ?? []), ...promoted], excluded };
  // Only touch `runnableBatches` when there is actually something to add — a no-op run (the
  // overwhelming common case, and every pre-existing caller shape) must keep producing the EXACT
  // same object shape it always has, each key included or omitted exactly as `fullRes` had it,
  // never a freshly-computed empty array standing in for "absent".
  //
  // An adopted `exclude: 'batch'` entry needs the matching `runnableBatches` row too, or
  // `ingest`'s via-train check (note 5) — which reads `runnableBatches` off THIS SAME fused
  // object — has no way to know a train is runnable only under `--env browser`, and the row
  // would render a plain ⛔ batch instead of the correct 🚃 via-train. finding C (review round 2):
  // merged as a pure union (full-env entries first, matching the "first match wins" convention
  // `ingest`'s own `viaTrainOf` already relies on), but ONLY the batches `adoptedBatchSlugs`
  // actually backs — no longer unconditional on "the browser run reports any runnableBatches at
  // all", which could merge in a batch whose adopted-row premise never held.
  const adoptedRunnableBatches = (browserRes.runnableBatches ?? []).filter((b) =>
    adoptedBatchSlugs.has(b.slug),
  );
  if (adoptedRunnableBatches.length > 0) {
    fused.runnableBatches = [...(fullRes?.runnableBatches ?? []), ...adoptedRunnableBatches];
  }
  return fused;
}

// Build the board from ALREADY-FETCHED inputs. Pure — no spawns, no fs, no clock — so the whole
// classification surface is testable without a live repo.
//
//   claude          : the claude-pool oracle result at `--env full` ({ eligible: [], excluded: [] })
//   claudeBrowser   : the SAME pool's oracle result at `--env browser` (note 2) — optional;
//                     omitted/undefined degrades to the `--env full` verdict only, via
//                     fuseBrowserTier above
//   stamps          : id → { execModel, cloudEnv, priority, … } from read-plan-stamps
//   claimed         : Set of plan ids holding a live refs/claims/<id>
export function buildBoard({
  claude,
  claudeBrowser,
  stamps = {},
  claimed = new Set(),
  epics = {},
}) {
  const seen = new Set();
  const rows = [];
  // Keyed by (code, reason) — NOT by code alone. Several oracle reasons are PER-PLAN, not
  // per-code: `blocked` embeds the specific upstream id ("blocked-by another plan: 2402") and
  // `operator` can quote the plan's own gate text. Keying on the code kept only the FIRST plan's
  // reason and printed it under every row sharing that code, so a second blocked plan was
  // attributed to the wrong upstream — a wrong-blocker misreport in a board whose entire purpose
  // is not misreporting. Each row also records its id so attribution is explicit even when two
  // causes share a code (sonnet-review finding, 2026-07-26).
  const footnotes = new Map();

  const ingest = (res, runLane) => {
    // note 5: which of THIS run's batch holds are holds on a train the run reports as RUNNABLE.
    // Built by `batchSlugByMember` (above), which is also what
    // `fuseBrowserTier` uses on the browser run's batches — see that helper for the first-match
    // tiebreak and for why `batchMembershipMap` is deliberately not imported here.
    const viaTrainOf = batchSlugByMember(res);

    for (const [entries, eligible] of [
      [res?.eligible ?? [], true],
      [res?.excluded ?? [], false],
    ]) {
      for (const e of entries) {
        const id = idOf(e.slug);
        if (!id) continue;
        // note 1: the lane comes from the plan file's stamp, never from the run. Every lane the
        // board can see rides this one run (plan 4551), so there is no cross-run dedupe to do.
        const lane = laneOf(id, stamps, runLane);
        if (seen.has(id)) continue; // defensive: never render one plan twice
        seen.add(id);

        const code = eligible ? null : shortCode(e);
        // plan 8131: the drain's own `mail-closeout` verdict (a delivered mail-request plan in its
        // close-out-only phase). Read from the oracle entry, never re-derived from the plan file.
        const mailCloseout = !eligible && e.exclude === 'mail-closeout';
        // Scoped to the `batch` code specifically, NOT to "any excluded row that appears in a
        // runnable batch": a member excluded by a gate ABOVE the batch gate (cloud, lane, env,
        // stub) withholds its whole train and so can never appear in `runnableBatches` — but
        // pinning the code here means a future oracle change cannot quietly turn some OTHER ⛔
        // into a 🚃.
        const viaTrain = code === 'batch' ? (viaTrainOf.get(canonicalPlanId(id)) ?? null) : null;
        if (code && !mailCloseout) {
          const reason = e.reason ?? '(no reason given)';
          // The GLYPH joins the footnote key (NUL-separated, so no component boundary can be
          // forged): two rows sharing a code AND a reason but differing in runnability must stay
          // two blocks. In practice the reason embeds the batch slug so they already differ —
          // keying on the glyph makes that a property of this code rather than of the oracle's
          // current reason wording.
          //
          // The separator is written as the ESCAPE `\0`, never a literal NUL byte in the source
          // (it was one until plan 2643). A literal NUL makes grep call this file "binary" and
          // renders as a space in most readers — during 2643's own review three independent
          // agents AND the authoring session each mis-read it as a space and filed a
          // comment-contradicts-code finding that byte inspection refuted. Same bytes at runtime,
          // legible in source. Do not re-introduce the literal.
          const glyph = viaTrain ? '🚃' : '⛔';
          const label = viaTrain ? 'via-train' : code;
          const key = `${glyph}\0${label}\0${reason}`;
          // plan 8138: an overlap row that carries its structured blockers is explained one line
          // per blocking plan below the table, never grouped by its first reason; an older input
          // without them keeps the grouped legacy footnote.
          if (
            e.exclude === 'overlap-in-flight' &&
            Array.isArray(e.overlap) &&
            e.overlap.length > 0
          ) {
            // explained per blocking plan after the table
          } else {
            if (!footnotes.has(key)) footnotes.set(key, { glyph, label, reason, ids: [] });
            footnotes.get(key).ids.push(id);
          }
        }
        rows.push({
          id,
          slug: e.slug,
          lane,
          // The full tier string, not the boolean `=== 'high'` predicate — plan 2582. The
          // ⚡-for-high render below still agrees with the INDEX bullet's `isHighPriority`
          // predicate (build-index-lib.mjs), so the board and the INDEX bullet cannot disagree
          // about which plans are flagged; the board additionally distinguishes medium from low.
          priority: stamps[id]?.priority ?? PRIORITY_DEFAULT,
          fullEnv: stamps[id]?.cloudEnv === 'full',
          // note 2 (post-3823 revision): sourced from the plan's own stamp, exactly like
          // `fullEnv` above — never from which run (full-env or browser-env) actually reported
          // this row. A row can carry this tag while still excluded for a non-env reason (the
          // (full) tag already does the same), so it is set unconditionally here, not only on
          // a promoted row.
          browserEnv: stamps[id]?.cloudEnv === 'browser',
          // Plan 6988 hides the F9 evidence and plan 5250 approvalGates columns in the render.
          evidence: stamps[id]?.evidence ?? null,
          approvalGates: stamps[id]?.approvalGates ?? null,
          epic: epics[id]?.epic ?? null,
          epicStep: epics[id]?.epicStep ?? null,
          // plan 3967: the review-round fastlane stamp — sourced from the SAME contracted
          // STAMP_KEYS field every other axis on this row reads (never a frontmatter regex);
          // `stamps[id].lane` is already the readLane-equivalent lower-cased scalar (STAMP_KEYS'
          // `lane` entry goes through the same readFrontmatterScalar+lowercase readPlanStamps
          // applies to every non-priority key), so comparing it to `'fast'` here IS readLane's own
          // normalization, not a second one. Named `fastLane`, never `.lane` — this row already
          // carries `.lane` for the UNRELATED execModel lane (claude/sol; see
          // read-plan-stamps.mjs's LANE_FAST header comment for the two axes sharing one English
          // word).
          fastLane: stamps[id]?.lane === LANE_FAST,
          // plan 2577: which extra repos a drain must clone for this plan. Without it the board
          // shows a `cloudRepos` plan as an ordinary cloud-eligible row, so an operator asking
          // why such plans keep getting skipped (a drain with no credential for the repo passes
          // over them by design) gets no signal here at all.
          repos: stamps[id]?.cloudRepos || null,
          claimed: claimed.has(id),
          // plan 3955: the plan's own cost-forecast banner (Cash/Claude split, or the legacy
          // single figure) — a property of the PLAN, not of its takeable-ness, so it rides every
          // row (eligible, excluded, claimed, blocked) exactly like `evidence` above. `e.cost` is
          // undefined on a bare `{ slug }` fixture — `?? null` keeps the row shape's `cost` key
          // always present, never `undefined`.
          cost: e.cost ?? null,
          eligible,
          code,
          // plan 8131: the close-out group's reason, and the waiver note of an eligible
          // high-priority plan whose file overlap the drain waived. Both are the drain's words.
          mailCloseout,
          closeoutReason: mailCloseout ? (e.reason ?? null) : null,
          overlapWaived: eligible ? (e.overlapWaivedReason ?? null) : null,
          // note 5: the slug of the runnable train that holds this row, else null. Carries the
          // slug rather than a boolean so the cell/footnote could name the train later without
          // re-deriving it, and so a debugging reader can see WHICH train made the row takeable.
          viaTrain,
          overlap:
            e.exclude === 'overlap-in-flight' && Array.isArray(e.overlap) && e.overlap.length > 0
              ? e.overlap
              : null,
        });
      }
    }
  };

  // note 2 (post-3823 revision): the `--env full` payload is fused with the `--env browser`
  // payload before `ingest` sees it. `ingest` itself is completely unaware this happened; it
  // just sees a richer `eligible[]`.
  ingest(fuseBrowserTier(claude, claudeBrowser), BOARD_RUN_LANE);

  // Priority first, then lane (claude before sol), then id ascending — the operator reads this
  // top-down asking "what should be taken next". Lane order is an EXPLICIT rank, not
  // `localeCompare`.
  // Review round 6 (key b2cec7): derived from EXEC_LANE_TABLE's own key order, not a fourth
  // hand-typed lane list. Hardcoded, a newly-recognised lane fell to laneRankFor's rank-9
  // fallback and sorted in among genuinely UNKNOWN lanes — counted and labelled correctly in
  // the header while sitting in the wrong place in the table, which is the worst combination
  // for an operator scanning it. Key order is the canonical lane order.
  const laneRank = Object.fromEntries(Object.keys(EXEC_LANE_TABLE).map((lane, i) => [lane, i]));
  rows.sort(
    (a, b) =>
      priorityWeightFor(a.priority) - priorityWeightFor(b.priority) ||
      laneRankFor(laneRank, a.lane) - laneRankFor(laneRank, b.lane) ||
      Number(a.id) - Number(b.id),
  );

  // plan 3341 review round 2 (finding D, key 17f5cf): a row's `.lane` can be a raw,
  // genuinely-unresolvable execModel string (laneOf's own catch path — see its comment
  // above) that is none of the recognised lanes. That row still RENDERS (laneLabelFor
  // degrades it to "❓ unknown lane (…)"), but before this fix it was counted in NONE of the
  // named buckets, so `counts.total` could exceed their sum — the header
  // line then read e.g. "Ready plans: 1 (claude 0 · sol 0) — 0 takeable…", which
  // contradicts itself (1 total, 0 in the breakdown) and hides the malformed row from the
  // summary even though it sits right there in the table body. `other` closes the gap so
  // the breakdown always sums to `total`.
  // Derived from EXEC_LANE_TABLE (claim-plan-lib.mjs), the one canonical lane vocabulary,
  // never a fourth hand-typed copy of it (review keys 952c40/b41e2b/3f9b6d/7caff3). A
  // hardcoded set meant a newly-added RECOGNISED lane would render its proper label in the
  // Lane column while being counted under `other` in the header — a lane breakdown that
  // contradicts the rows above it, and a second edit needed for every new lane.
  const KNOWN_LANES = new Set(Object.keys(EXEC_LANE_TABLE));
  // Review round 5 (keys 4f7633/29607a/5f00ae/db39ea/322bfb/983f43): deriving KNOWN_LANES from
  // EXEC_LANE_TABLE while leaving the count BUCKETS hardcoded was a half-fix that made things
  // worse, not better — a newly-added recognised lane was now excluded from `other` (because it
  // IS known) while having no bucket of its own, so its rows vanished from EVERY bucket and the
  // breakdown no longer summed to `total`. Before the KNOWN_LANES change such a row at least
  // landed in `other`. So the buckets are derived from the same table: one per recognised lane,
  // plus `other` for a lane string that resolves to nothing at all. The breakdown always sums to
  // `total`, whatever lanes exist.
  const laneCounts = Object.fromEntries(
    Object.keys(EXEC_LANE_TABLE).map((lane) => [lane, rows.filter((r) => r.lane === lane).length]),
  );
  return {
    rows,
    footnotes,
    counts: {
      // Review round 6 (key e04fe6): the fixed summary fields are written AFTER the spread, so a
      // lane whose name collided with `total` / `other` / `takeable` could never shadow them —
      // it would lose its own bucket rather than corrupt the summary, which is the safe direction
      // to fail. Not guarded further: EXEC_LANE_TABLE is a hand-curated two-row literal in
      // claim-plan-lib.mjs, so a lane literally named `total` is a typo a reviewer sees, not a
      // runtime condition worth a check here.
      ...laneCounts,
      total: rows.length,
      // plan 8131: rows in the local mail-request close-out group (counted in `total`, never takeable).
      mailCloseout: rows.filter((r) => r.mailCloseout).length,
      // plan 3341 review round 2 (finding D, key 17f5cf): the catch-all for a lane string that
      // is none of the recognised ones — see the comment above this object.
      other: rows.filter((r) => !KNOWN_LANES.has(r.lane)).length,
      // "Takeable NOW" is the operator's actual question: eligible AND not already held.
      // note 5: a member of a RUNNABLE train counts too — the drain's batch check must take that
      // train, so the row is takeable this instant even though it is not in `eligible[]`. Leaving
      // it out made the header under-report exactly the work a drain would pick up first.
      takeable: rows.filter((r) => (r.eligible || r.viaTrain) && !r.claimed).length,
    },
  };
}

function orderRowsByEpic(rows) {
  const epicRows = [];
  const standaloneRows = [];
  for (const row of rows) {
    if (row.epic == null) standaloneRows.push(row);
    else epicRows.push(row);
  }
  // Stable sort keeps the board's priority, lane and id order for equal or missing steps.
  epicRows.sort((a, b) => {
    const bySlug = a.epic.localeCompare(b.epic);
    if (bySlug !== 0) return bySlug;
    if (a.epicStep == null) return b.epicStep == null ? 0 : 1;
    if (b.epicStep == null) return -1;
    return a.epicStep - b.epicStep;
  });
  return [...epicRows, ...standaloneRows];
}

// CLAIMED takes precedence over an exclude code: once a session holds the plan, its cloud
// verdict is moot — the answer to "can this be taken" is no, someone has it. The exclude code is
// still reachable from the oracle for anyone asking why it was not drainable in the first place.
export function cloudCell(row) {
  // The repos tag stacks with either env tag: the axes are independent (a `cloudRepos` plan is
  // usually Trusted-env), so a plan can legitimately show `✅ ELIGIBLE (full) (+hobby-main)`.
  // `fullEnv`/`browserEnv` themselves never both fire on one row — a plan's `cloudEnv` stamp is
  // one value, not a set — but each is still an independent `??`-free boolean check (note 2),
  // not an `else`, so a future rung that legitimately sits on both axes is not silently dropped.
  const tag =
    (row.fullEnv ? ' (full)' : '') +
    (row.browserEnv ? ' (browser)' : '') +
    (row.repos ? ` (+${row.repos})` : '');
  if (row.claimed) return `🔒 CLAIMED${tag}`;
  // note 5: before ELIGIBLE only for readability — the two are mutually exclusive by
  // construction (viaTrain is set only on a row the oracle EXCLUDED as `batch`, and an excluded
  // row is never `eligible`), so the order cannot change any verdict.
  if (row.viaTrain) return `🚃 via-train${tag}`;
  if (row.eligible) return `✅ ELIGIBLE${tag}`;
  return `⛔ ${row.code}${tag}`;
}

// Tier → glyph (plan 2582, spec-pass-pinned — do not invent another scheme). `medium` renders
// blank: it is PRIORITY_DEFAULT, so an unmarked cell is the honest "default priority" render and
// keeps today's visual for the majority tier.
export const PRIORITY_GLYPH = { high: '⚡', medium: '', low: '↓' };

// plan 3341 review round 2 (key da3b41): CORRECTING this comment's own earlier claim. It used to
// say `priority` is "hand-stamped, exactly like `execModel`, so this is the same reachability
// story" — that was WRONG, and the reviewer traced the data path to show it. `row.priority` is
// `stamps[id]?.priority ?? PRIORITY_DEFAULT`, and that value comes only from readPriorityTier()
// -> normalizePriorityTier() (build-index-lib.mjs), which NORMALISES it. `execModel` by contrast
// reaches its own lookups un-normalised, which is exactly why laneLabelFor's case was a live leak
// and this one is not.
//
// So these guards are DEFENCE-IN-DEPTH, not a currently-reachable bug: one cheap line each at a
// render/sort site, against that upstream normaliser changing or being bypassed by a future
// caller. Kept for that reason and no stronger one. The underlying shape is real where the value
// is un-normalised — `PRIORITY_GLYPH[r.priority] ?? ''` LOOKS safe because of the `??`, but that
// only catches null/undefined: a prototype key resolves to a FUNCTION, which is not nullish, so
// the fallback never fires and the cell prints the function's own source text (verified
// empirically for constructor/toString/valueOf/hasOwnProperty).
export function priorityGlyphFor(priority) {
  if (Object.prototype.hasOwnProperty.call(PRIORITY_GLYPH, priority))
    return PRIORITY_GLYPH[priority];
  return priority == null || priority === '' ? '' : `❓ ${priority}`;
}

// plan 3955: the Cost column cell — the plan's own 💰 Cost forecast banner, parsed by
// `parseCost` (queue-drain.mjs) into `{ raw, usd, over, unknown, split, claude }`. ONE line
// (box-table.mjs has no multi-line cell support), and never a fabricated figure: `null`/
// `unknown` renders blank rather than guessing `$0`. `over` prefixes `>` on whichever axis it
// is set for — the banner's own "at least this much" convention. No `~` (the parser never
// retains it — `usd` is already a plain number) and no per-model breakdown beyond Cash/Claude
// (the banner grammar carries no richer data than that).
// A split banner with cash at exactly $0 leaves the cash part out (plan 8381); `>$0` still shows.
function fig(c) {
  return `${c.over ? '>' : ''}$${c.usd}`;
}
export function costCell(cost) {
  if (cost == null || cost.unknown) return '';
  if (cost.split) {
    const claude = `Claude ${fig(cost.claude)}`;
    return cost.usd === 0 && !cost.over ? claude : `Cash ${fig(cost)} · ${claude}`;
  }
  return fig(cost);
}

export function renderReadyBoard(board) {
  const { rows, footnotes, counts } = board;
  const out = [];
  out.push(
    `Ready plans: ${counts.total} (` +
      // Every recognised lane ALWAYS renders (even at 0), in EXEC_LANE_TABLE order —
      // "claude N · sol N" since plan 4551 — and the list comes from the table rather than a
      // hand-maintained sequence, so a future lane appears here with no edit (review round 5).
      // `other` stays last: it is the not-a-lane-at-all catch-all, shown only when present.
      Object.keys(EXEC_LANE_TABLE)
        .map((lane) => `${lane} ${counts[lane]}`)
        .join(' · ') +
      (counts.other ? ` · other ${counts.other}` : '') +
      `) — ${counts.takeable} takeable by a cloud drain now.` +
      (counts.mailCloseout
        ? ` ${counts.mailCloseout} more continue locally as mail-request close-outs (not buildable).`
        : ''),
  );
  if (!rows.length) {
    out.push('(ready/ is empty.)');
    return out.join('\n');
  }

  const headers = ['Plan', 'Title', 'Lane', 'Prio', 'Epic', 'Cloud', 'Cost'];
  const rowCells = (r) => [
    r.id,
    titleOf(r.slug),
    // plan 3967: a `lane: fast` row carries a ⚡ suffix on the Lane cell — a DIFFERENT axis
    // from the execModel lane laneLabelFor itself renders (claude/sol), appended rather
    // than folded into laneLabelFor's own table so an unrecognized/future execModel lane
    // still degrades exactly as laneLabelFor already documents.
    laneLabelFor(r.lane) + (r.fastLane ? ' ⚡' : ''),
    priorityGlyphFor(r.priority),
    r.epic == null ? '' : r.epicStep == null ? r.epic : `${r.epic} · ${r.epicStep}`,
    cloudCell(r),
    costCell(r.cost),
  ];
  // plan 8131: close-out-only mail-request plans get their own labelled group, not a ⛔ row: they
  // are delivered work continued locally, not blocked work. The drain decided; this only groups.
  const buildRows = rows.filter((r) => !r.mailCloseout);
  const closeoutRows = rows.filter((r) => r.mailCloseout);
  if (buildRows.length) {
    out.push(renderBox(headers, orderRowsByEpic(buildRows).map(rowCells), { centerCols: [0, 3] }));
  }
  if (closeoutRows.length) {
    out.push('Mail-request close-out (delivered, continued locally, not buildable):');
    out.push(
      renderBox(
        ['Plan', 'Title', 'State'],
        closeoutRows.map((r) => [r.id, titleOf(r.slug), '📬 mail-closeout (local)']),
        { centerCols: [0] },
      ),
    );
    for (const r of closeoutRows) {
      if (r.closeoutReason) out.push(`📬 mail-closeout (${r.id}) — ${r.closeoutReason}`);
    }
  }
  // plan 8131: an eligible plan whose file overlap the drain waived for a valid high priority.
  for (const r of rows) {
    if (r.overlapWaived) out.push(`⚡ overlap waived (${r.id}) — ${r.overlapWaived}`);
  }

  // One block per DISTINCT CAUSE — the oracle's verbatim reason, with the plan ids that carry it.
  // Two plans blocked on two different upstreams get two blocks, each naming its own rows; plans
  // sharing one generic cause (cloudExec unset, a stub gate) still collapse to a single block.
  // note 5: the glyph comes from the entry, not a hardcoded ⛔ — a via-train block is not a
  // blocked block. Its reason is the oracle's VERBATIM hold text, which already carries the
  // "take the whole train via `claim-plan.mjs batch`" instruction an operator needs to act on it.
  for (const { glyph, label, reason, ids } of footnotes.values()) {
    out.push(`${glyph} ${label} (${ids.join(', ')}) — ${reason}`);
  }
  // plan 8138: one line per (waiting plan, blocking plan), in board row order then blocking plan id.
  // Only the blocking plan's number (plan 8381); counts and paths stay in the drain's output.
  for (const r of rows) {
    if (!r.overlap) continue;
    const blockers = [...r.overlap].sort((a, b) => Number(a.planId) - Number(b.planId));
    for (const b of blockers)
      out.push(`⛔ overlap (${r.id}) — blocked by in-flight plan ${b.planId}`);
  }
  if (rows.some((r) => r.fullEnv)) {
    out.push('(full) = needs a Full-egress runner. Every live drain routine is one — not a block.');
  }
  if (rows.some((r) => r.browserEnv)) {
    out.push(
      // plan 3823 review (claude-data-grounding, keys eeb8bf/967848 on the twin rung literals):
      // this line must NOT claim every live slot already RUNS a browser body. The registry marks
      // them; the reconciler pushes them per account; which pushes have actually landed is live
      // state a written note cannot answer reliably (round 3 finding D) — it can lag reality in
      // EITHER direction (a slot synced after the note was written, or a slot the note still
      // claims is synced but was since re-provisioned). The LIVE check is
      // `sync-trigger-bodies.mjs --dry-run`, which reads each account's actual trigger body
      // rather than a point-in-time note about it; read the routine live to answer
      // "is this slot running browser right now".
      '(browser) = needs verified live headless-Chromium egress. Every drain slot is marked ' +
        '`browser` in the account registry since plan 3823 — that MARKS the slot, it does not ' +
        'mean its live trigger already runs that body. Not a block on this board either way — ' +
        'the live checks are the trigger-body sync tool in dry-run mode and a live read of the routine.',
    );
  }
  if (rows.some((r) => r.repos)) {
    out.push(
      '(+repo) = the drain must clone that extra repo beside vetapp before working the plan. ' +
        'Not a block while its credential is provisioned — a drain that lacks one skips the plan.',
    );
  }
  return out.join('\n');
}

// ── live inputs ───────────────────────────────────────────────────────────────

// The oracle exits 1 when a lane has nothing eligible — a NORMAL condition, not a failure — and
// prints its JSON either way, so a non-zero exit whose stdout PARSES is a legitimately empty lane.
//
// Anything else is a real oracle failure (a crash before it printed, a bad flag, a broken import
// like the sibling-repo drift plan 2488 measured) and it THROWS. It must not degrade to an empty
// lane: "0 ready plans, 0 takeable" is a plausible-looking board that reads as "nothing to do"
// while a live regression hides behind it — the same false-empty misreport loadStamps() below
// refuses to commit, and refusing it in one place but not the other is no protection at all
// (sonnet-review finding, 2026-07-26).
export async function runOracle(args, { exec = execFileAsync } = {}) {
  try {
    const { stdout } = await exec(process.execPath, [ORACLE, ...args], { encoding: 'utf8' });
    return JSON.parse(stdout || '{}');
  } catch (e) {
    try {
      return JSON.parse(e.stdout);
    } catch {
      throw new Error(
        `ready-board: the drain oracle failed and printed no parseable JSON — NOT printing a\n` +
          `board, because an empty lane here is indistinguishable from "nothing to do".\n` +
          `  queue-drain.mjs ${args.join(' ')}\n` +
          (e?.stderr || e?.message || e),
      );
    }
  }
}

export function readClaims({ heldClaims = heldClaimsMap, snapshot } = {}) {
  if (snapshot?.manifest?.phase2Complete) {
    const claims = readBoardClaims(REPO_ROOT, { heldClaims });
    return new Set([...claims].filter(([, c]) => !c.released).map(([id]) => id));
  }
  const claimed = new Set();
  try {
    // plan 3756 review: a claim ref outliving its claim (the release tombstone) means ref
    // EXISTENCE is no longer holding. heldClaimsMap resolves the tips — one capped fetch for
    // the whole namespace — so a landed plan stops reading as claimed.
    //
    // This set feeds the /ready-plans VIEW (the drain oracle reads claims itself), so the cost
    // of a stale entry is a board that tells an operator a landed plan is still being worked.
    for (const id of Object.keys(heldClaims(REPO_ROOT))) claimed.add(id);
  } catch {
    // Offline / no remote / timed out: claims are ADDITIVE information. Degrading to "none known"
    // costs an operator one wasted pickup attempt (claim-plan.mjs's ref-CAS still refuses it),
    // far cheaper than refusing to print the board. Unlike the stamps and the oracle, a missing
    // claim can never MISATTRIBUTE a row — only under-annotate it.
  }
  return claimed;
}

// The one origin-first read both board views share: the oracle's own `sha` when given, else
// `origin/master` when it resolves (warning first when the caller `needsSha`), else the
// working-tree walk behind a stderr warning. `readHook(path, body)` observes every body read
// on either path (the fallback wraps `collect`'s `readFile`; the origin path passes `onRead`).
export function collectOriginFirst({
  collect = collectPlanStamps,
  collectAtRef = collectPlanStampsAtRef,
  resolveRef = resolveOriginMaster,
  warn = (m) => console.error(m),
  readFile = (p) => readFileSync(p, 'utf8'),
  readHook = null,
  sha = null,
  planSha = null,
  needsSha = false,
  // plan 6316: a plan reader over a snapshot the caller already loaded (the board's one load);
  // the stamps are then read from it instead of loading the store again at `planSha`/`sha`.
  io = null,
} = {}) {
  if (io) return collectPlanStampsFromIo(io, readHook ? { onRead: readHook } : {});
  if (
    collect === collectPlanStamps &&
    collectAtRef === collectPlanStampsAtRef &&
    resolveRef === resolveOriginMaster
  ) {
    return collectAtRef({
      repoRoot: REPO_ROOT,
      current: true,
      ...(planSha && { planSha }),
      ...(sha && { policyRef: sha }),
      ...(readHook && { onRead: readHook }),
    });
  }
  const atRef = (ref) =>
    collectAtRef({ repoRoot: REPO_ROOT, ref, ...(readHook && { onRead: readHook }) });
  if (sha) return atRef(sha);
  if (needsSha) {
    warn(
      'ready-board: WARNING the oracle reported no origin sha — reading plan stamps from the ' +
        'current origin/master ref, which may differ from the snapshot the rows came from.',
    );
  }
  if (resolveRef(REPO_ROOT)) return atRef('origin/master');
  warn(
    'ready-board: WARNING origin/master is not resolvable here — reading plan stamps from the ' +
      'LOCAL working tree instead; lane/priority/browser-tier cells may lag origin.',
  );
  return collect({
    readFile: (p) => {
      const body = readFile(p);
      readHook?.(p, body);
      return body;
    },
  });
}

// True when `origin/master` resolves to a commit in this repo (the remote-tracking ref the oracle
// reads after its own fetch). Never throws: any git failure reads as "not resolvable".
export function resolveOriginMaster(repoRoot) {
  try {
    return (
      execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', 'origin/master'], {
        encoding: 'utf8',
        env: gitRepoIsolatedEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 15000,
      }).trim() || null
    );
  } catch {
    return null;
  }
}

// The stamps are LOAD-BEARING for lane attribution (note 1) — an empty map silently files every
// plan under the run's default lane (a `sol` plan included), the 2026-07-19 misreport class. So
// this fails LOUD and self-explaining rather than degrading to `{}` the way the two readers
// above do.
//
// plan 5291: the stamps are read from the SAME `origin/master` snapshot the drain oracle reads, not
// the local working tree — a checkout that lags origin otherwise skips the `--env browser` tier
// and mislabels lane / priority / evidence cells. Only when `origin/master` cannot be resolved at
// all (no remote-tracking ref) does it fall back to the working-tree walk, with ONE stderr
// warning so the operator knows the board is local-tree-based.
//
// Review round 1: `sha` is the commit the drain oracle itself reported (`originSha`), so the stamps
// and the oracle rows come from the SAME snapshot even though queue-drain fetches first. No sha
// reported -> origin/master, then the working tree, each behind its own stderr warning.
export function loadStamps({
  sha = null,
  planSha = null,
  io = null,
  readHook = null,
  collect = collectPlanStamps,
  collectAtRef = collectPlanStampsAtRef,
  resolveRef = resolveOriginMaster,
  warn = (m) => console.error(m),
} = {}) {
  try {
    return collectOriginFirst({
      sha,
      planSha,
      io,
      readHook,
      needsSha: true,
      collect,
      collectAtRef,
      resolveRef,
      warn,
    });
  } catch (e) {
    throw stampsUnreadable(e);
  }
}

function stampsUnreadable(e) {
  return new Error(
    'ready-board: could not read the plan stamps — NOT printing a board, because without them\n' +
      'every plan would be filed under the default claude lane. Two likely causes:\n' +
      '  1. wrong cwd — run this from the vetapp repo ROOT, not a subdirectory;\n' +
      '  2. the wrong REPO — /ready-plans is vetapp-only (plan 2488).\n' +
      (e?.message ?? e),
  );
}

// plan 6316: the board's ONE plan-store load. Before, the stamps (loadStamps, through
// collectPlanStampsAtRef) and the claims' `manifest.phase2Complete` (a second readPlanSnapshot)
// each loaded the whole store at the same pinned shas. Both now come from one snapshot, read at the
// plans sha and master sha the checker printed. A failed load fails as loudly as loadStamps does.
export function loadBoardInputs({
  sha = null,
  planSha = null,
  repoRoot = null,
  readSnapshot = readPlanSnapshot,
  ioOf = planIoOf,
} = {}) {
  const root = repoRoot ?? resolveMain({ assertMaster: false });
  let snapshot;
  try {
    snapshot = readSnapshot(root, {
      ...(planSha && { plansSha: planSha }),
      ...(sha && { policyRef: sha }),
    });
  } catch (e) {
    throw stampsUnreadable(e);
  }
  const bodies = new Map();
  const stamps = loadStamps({
    sha,
    planSha,
    io: ioOf(root, snapshot),
    readHook: (path, body) => bodies.set(path, body),
  });
  const epics = {};
  for (const [id, { path }] of Object.entries(stamps)) {
    const { epic, epicStep } = readPlanRecord(bodies.get(path));
    epics[id] = {
      epic: epic !== EPIC_NONE && epicKeyProblem(epic) === null ? epic : null,
      epicStep,
    };
  }
  return { stamps, snapshot, epics };
}

// plan 3816 fix round (review Fix 3): honest per-run snapshot provenance. Each oracle call
// reports the origin/master snapshot it ACTUALLY read (queue-drain.mjs main()'s additive
// `originSha` field), so this renders straight off those payloads instead of a third,
// independently-timed git read that could name a commit neither call read. Pure and non-fatal
// by construction (no fs/git of its own, and every branch just formats strings) — a missing or
// malformed sha degrades to '(unknown)' rather than throwing, because losing the sha is not the
// same as misattributing a row.
//
// fix round 2, Fix E: the EQUALITY CHECK compares the FULL `originSha` strings, never the 7-char
// prefixes — two genuinely different commits sharing a 7-char prefix would otherwise render as
// one agreed snapshot. Shortening happens only at the very end, for DISPLAY.
//
// fix round 2, Fix D: surfaces the fetch-degradation warning. A failed `git fetch origin` (or an
// unreadable local `origin/master`) only ever logged to the oracle CHILD PROCESS's stderr, which
// runOracle discards on a successful (exit-0-or-1) run. `originFetchFailed` carries that
// degradation into the JSON payload; when EITHER run reports it, the header appends a loud,
// non-fatal warning. fix round 3 (review keys f5ba3e/1494a6): the same plumbing for
// `originSkippedUnreadable` (a ready/ plan whose blob came back unreadable and was dropped);
// `Math.max` reports the worse of the two runs rather than hiding one or double-counting.
//
// note 2 (post-3823): `claudeBrowser` joins the same agreement/warning logic — rows can be
// promoted or revised on the strength of a browser run that may have read a different snapshot.
// `claude` stays REQUIRED (missing forces `(unknown)`); `claudeBrowser` is OPTIONAL: omitted or
// sha-less (the browser tier degraded this run, warned separately via `browserTierStatus`) simply
// drops out of the sha set — a browser-tier outage costs promotions, never the whole header.
//
// Until 2026-10-06 (plan 4551) the board read four runs (sonnet / fable × full / browser); one
// claude pool needs two.
export function originHeaderLine({
  claude,
  claudeBrowser,
  browserTierStatus,
  browserError = null,
} = {}) {
  const claudeSha = claude?.originSha;
  const fetchWarning =
    claude?.originFetchFailed || claudeBrowser?.originFetchFailed
      ? ' — WARNING: origin fetch failed, board may be stale'
      : '';
  const skippedUnreadable = Math.max(
    claude?.originSkippedUnreadable || 0,
    claudeBrowser?.originSkippedUnreadable || 0,
  );
  const skippedWarning =
    skippedUnreadable > 0
      ? ` — WARNING: ${skippedUnreadable} ready plan(s) unreadable at that snapshot and omitted`
      : '';
  // `browserTierStatus` is `'ok'` / `'failed'` (`gatherOracleRuns` always spawns the call since
  // plan 5291); an absent status is a silent outcome — only a call that actually failed is named.
  // plan 6316: with one `--board` run a failed browser view carries its own message; name it.
  const browserWarning =
    browserTierStatus !== 'failed'
      ? ''
      : browserError
        ? ` — WARNING: the browser-env view failed this run (${String(browserError).split('\n')[0]}); ` +
          'no browser-only promotions/revisions applied'
        : ' — WARNING: the browser-env tier could not be reached this run; no browser-only ' +
          'promotions/revisions applied';
  const planRuns = [claude, claudeBrowser].filter(Boolean);
  const plans = planRuns.map((run) => ({ sha: run.planSha, source: run.planSource }));
  const hasPlanProvenance = plans.some((plan) => plan.sha || plan.source);
  const plansAgree = plans.every(
    (plan) => plan.sha === plans[0].sha && plan.source === plans[0].source,
  );
  const planProvenance = hasPlanProvenance
    ? `; plans: ${plans
        .map(
          (plan) =>
            `${plan.source || 'unknown'} @ ${plan.sha ? String(plan.sha).slice(0, 7) : '(unknown)'}`,
        )
        .filter((value, index, values) => values.indexOf(value) === index)
        .join(' / ')}${plansAgree ? '' : ' (plan snapshots differ)'}`
    : '';
  const warning = planProvenance + fetchWarning + skippedWarning + browserWarning;
  if (!claudeSha) return `source: origin/master @ (unknown)${warning}`;
  const shas = [claudeSha, claudeBrowser?.originSha].filter((sha) => sha != null);
  const allAgree = shas.every((sha) => sha === shas[0]);
  if (allAgree) return `source: origin/master @ ${String(shas[0]).slice(0, 7)}${warning}`;
  const shortShas = shas.map((sha) => String(sha).slice(0, 7));
  return `source: origin/master @ ${shortShas.join(' / ')} (snapshots differ)${warning}`;
}

// finding #1 (review round 2): the `--env full` call stays STRICT — `runOracle` throws on a real
// oracle failure, and that propagation is load-bearing (the file header's own rule: an empty pool
// must never be indistinguishable from a genuine oracle crash). The `--env browser` call is
// wrapped to NEVER reject: a browser-tier failure only costs promotions/revisions (note 2), never
// the board. A failure resolves to a `'failed'` status, unwrapped to `undefined`
// (fuseBrowserTier's documented degrade path) while `browserTierStatus` lets the header warn.
//
// plan 5291 (supersedes the old finding-E gate, which skipped the browser call when no ready plan
// carried `cloudEnv: browser` in the LOCAL tree): both calls ALWAYS run, in parallel. The stamps
// are now read AFTER the oracle, at the sha it reports (see main), so there is nothing to gate on
// before the calls, and the old local-vs-origin skew cannot recur. Cost: one extra ready/ walk.
//
// `runOracle` is an injected dependency (default the module's own export) so this stays testable
// against fake failures without spawning a real child process.
//
// plan 6316: ONE `queue-drain.mjs --cloud --board --no-heal` run replaces the two concurrent runs.
// It evaluates both views over one fetch, one plan-store load, one origin listing, one dead-seed
// pass and one overlap branch pass, so the two halves always describe the same snapshot. The
// full half stays STRICT (no `full` object is a real oracle failure and throws); a browser half
// that failed (`browser: null`) degrades exactly as the old failed second run did. `--no-heal`:
// a read-only view never runs the landing-row reaper (its result feeds no selection).
export async function gatherOracleRuns({ runOracle: run = runOracle } = {}) {
  const out = await run(['--cloud', '--board', '--no-heal']);
  if (!out || typeof out.full !== 'object' || out.full === null) {
    throw new Error(
      'ready-board: the drain oracle printed no `full` view — NOT printing a board, because an\n' +
        'empty lane here is indistinguishable from "nothing to do".\n' +
        '  queue-drain.mjs --cloud --board --no-heal',
    );
  }
  const browserOk = typeof out.browser === 'object' && out.browser !== null;
  return {
    claude: out.full,
    claudeBrowser: browserOk ? out.browser : undefined,
    browserTierStatus: browserOk ? 'ok' : 'failed',
    ...(!browserOk && typeof out.browserError === 'string' && { browserError: out.browserError }),
  };
}

// Plan 6958: use Git's gc thresholds and report the maintenance lock independently.
export function storeWarningLine({
  packs,
  kept,
  loose,
  loose17,
  maintenanceLockTime,
  packLimit = DEFAULT_PACK_LIMIT,
  autoLimit = DEFAULT_AUTO_LIMIT,
  maintenanceAuto = true,
} = {}) {
  const lines = [];
  const gcAutoOff = autoLimit !== null && autoLimit <= 0;
  const comparedPackLimit = gcAutoOff && packLimit !== null ? DEFAULT_PACK_LIMIT : packLimit;
  const comparedAutoLimit = gcAutoOff ? DEFAULT_AUTO_LIMIT : autoLimit;
  const { packsDue, looseDue, loose17Limit } = selfTidyDue({
    packs,
    loose17,
    packLimit: comparedPackLimit,
    autoLimit: comparedAutoLimit,
  });
  if (packsDue || looseDue) {
    const exceeded = [];
    if (packsDue) exceeded.push(`pack limit ${comparedPackLimit}`);
    if (looseDue) {
      exceeded.push(
        `loose limit ${loose17Limit} in objects/17/ (${loose17} entries at gc.auto=${comparedAutoLimit})`,
      );
    }
    const offSettings = [];
    if (gcAutoOff) offSettings.push(`gc.auto=${autoLimit}`);
    if (maintenanceAuto === false) offSettings.push('maintenance.auto=false');
    const unknownSettings = [];
    if (maintenanceAuto === null) unknownSettings.push('maintenance.auto');
    if (autoLimit === null) unknownSettings.push('gc.auto');
    const afterLock = maintenanceLockTime ? ' after the lock clears' : '';
    const unlessOff = unknownSettings.length ? ' unless automatic maintenance is off' : '';
    let advice = `Git starts its own self-tidy at the next git command that writes${afterLock}${unlessOff}.`;
    if (offSettings.length) {
      advice = `Git's self-tidy is switched off (${offSettings.join(', ')}).`;
      if (gcAutoOff) {
        advice += ` register-scheduled-tasks.ps1 sets gc.auto=${DEFAULT_AUTO_LIMIT} on this box.`;
      }
    }
    if (unknownSettings.length) {
      advice += ` ${unknownSettings.join(' and ')} could not be read.`;
    }
    const packSummary =
      packs == null ? 'pack count unavailable' : `${packs} packs, ${kept} more kept by .keep files`;
    const looseSummary =
      loose == null ? 'loose estimate unavailable' : `about ${loose} loose objects`;
    lines.push(
      `WARNING: the local git store has regrown (${packSummary}, ${looseSummary}). ` +
        `Past Git's ${gcAutoOff ? 'default ' : ''}${exceeded.join(' and ')}. ${advice} ` +
        'To tidy by hand, run node scripts/git-maintenance-guard.mjs run -- git gc.',
    );
  }
  if (maintenanceLockTime) {
    lines.push(
      `WARNING: a self-tidy has held objects/maintenance.lock since ${maintenanceLockTime.toISOString()}. ` +
        'Git starts no other self-tidy while that file stays.',
    );
  }
  return lines.length ? lines.join('\n') : null;
}

export function keptPacksLine({ kept }) {
  if (typeof kept !== 'number' || !(kept > 0)) return null;
  const count = kept === 1 ? '1 pack carries' : `${kept} packs carry`;
  return (
    `${count} a .keep file. Git's self-tidy never folds a kept pack. ` +
    'A fetch killed half way leaves its .keep file for good. ' +
    'Run node scripts/heal-main.mjs --dry to list fetch locks from this computer that no git process owns. ' +
    'Run node scripts/heal-main.mjs to remove those locks and leave other .keep files alone.'
  );
}

function readGitConfig(mainRoot, type, key, fallback, env) {
  try {
    const value = execFileSync('git', ['-C', mainRoot, 'config', `--type=${type}`, '--get', key], {
      encoding: 'utf8',
      env: env ?? gitRepoIsolatedEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return type === 'bool' ? value === 'true' : Number(value);
  } catch (error) {
    return error.status === 1 ? fallback : null;
  }
}

// ── plan 4398 C2: the land-only section (`--land-only`) ────────────────────────────────────────
// Completed hand-offs the cloud will not land and plans with two cloud hand-backs
// share the existing local-only view. A hand-back does not imply a completed build.
// Lists all active folders, including in-progress/, for session close-outs.
// Pure: `plans` is [{ id, folder, slug, content }].
export function landOnlyRows(plans, { onOriginIds = null } = {}) {
  const rows = [];
  for (const p of plans || []) {
    const content = String(p.content ?? '');
    // Shared predicates keep the board and oracle in agreement about local work.
    const branch = readFrontmatterScalar(content, 'adoptBranch');
    const headSha =
      p.headSha ?? onOriginIds?.get(String(p.id))?.find((b) => b.name === branch)?.sha;
    if (!cloudWontLand(content, headSha) && !cloudHandbacksExhausted(content)) continue;
    rows.push({
      id: p.id,
      slug: p.slug,
      folder: p.folder,
      kind: cloudHandbacksExhausted(content) ? 'cloud-handbacks' : 'land-local-only',
      adoptBranch: readFrontmatterScalar(content, 'adoptBranch') || null,
      why: cloudHandbacksExhausted(content)
        ? `${readCloudHandbacks(content)} cloud hand-backs — ${lastCloudHandbackReason(content) || 'handed back'}`
        : 'landCloudExec: false',
    });
  }
  return rows.sort((a, b) => Number(a.id) - Number(b.id));
}

export function renderLandOnly(rows) {
  if (!rows.length) return 'land-only: no plan is waiting on a local land.';
  const lines = [
    `land-only: ${rows.length} plan(s) the cloud will not land — land each with ` +
      '`node scripts/done-worktree.mjs <slug>` from its adopted worktree, or let the next local ' +
      'drain take it (plan 4398):',
  ];
  if (rows.some((r) => r.kind === 'cloud-handbacks')) {
    lines[0] += ' Cloud hand-back rows may still need building; claim them locally.';
  }
  for (const r of rows) {
    lines.push(
      `  ${r.id}  ${r.folder}/  ${r.slug}  — ${r.why}; ` +
        (r.adoptBranch
          ? `adopt ${r.adoptBranch}`
          : r.kind === 'cloud-handbacks'
            ? 'no adoptBranch: claim locally to continue'
            : 'NO adoptBranch stamped (find the built branch first)'),
    );
  }
  return lines.join('\n');
}

// Reads every active plan once through the shared plan-tree walker (collectPlanStamps), keeping
// the content it read so the rows above are judged on exactly those bytes.
//
// plan 5291: read from the same origin/master snapshot as the main board (collectOriginFirst), so
// this view cannot lag a stale local checkout either; `path` is then the repo-relative path at the
// ref, which the slug derivation below handles unchanged (it only takes the basename).
export function loadLandOnlyPlans({
  collect = collectPlanStamps,
  collectAtRef = collectPlanStampsAtRef,
  resolveRef = resolveOriginMaster,
  warn = (m) => console.error(m),
  readFile = (p) => readFileSync(p, 'utf8'),
} = {}) {
  const contents = new Map();
  const stamps = collectOriginFirst({
    collect,
    collectAtRef,
    resolveRef,
    warn,
    readFile,
    readHook: (p, c) => contents.set(p, c),
  });
  return Object.entries(stamps).map(([id, s]) => ({
    id,
    folder: s.folder,
    slug: String(s.path || '')
      .split(/[\\/]/)
      .pop()
      .replace(/\.md$/, ''),
    content: contents.get(s.path) ?? '',
  }));
}

export async function main({
  gather = gatherOracleRuns,
  findMain = resolveMain,
  loadInputs = loadBoardInputs,
  getClaims = readClaims,
  print = console.log,
  gitEnv = gitRepoIsolatedEnv(),
} = {}) {
  if (process.argv.includes('--land-only')) {
    try {
      console.log(
        renderLandOnly(
          landOnlyRows(loadLandOnlyPlans(), {
            onOriginIds: originExecutedPlanIds(resolveMain({ assertMaster: false })),
          }),
        ),
      );
      return 0;
    } catch (e) {
      console.error(e.message ?? e);
      return 5;
    }
  }
  try {
    // ONE oracle run (`--board`, plan 6316) prints both views over the same inputs. The
    // `--env full` view is the superset and stays STRICT (a real failure propagates, per the file
    // header's own rule); the `--env browser` view is the superset every live drain slot's
    // generated body runs today, fused into the full payload by fuseBrowserTier, and TOLERANT
    // (finding #1) — `gatherOracleRuns` never lets a failed browser view take the board down.
    const { claude, claudeBrowser, browserTierStatus, browserError } = await gather();
    // plan 5291 review round 1: stamps are read AFTER the oracle, at the FULL run's `originSha`
    // (the one the `source:` line names; a differing browser sha is flagged there), so stamps and
    // rows describe one commit even though queue-drain fetched between a pre-read and its own.
    const mainRoot = findMain({ assertMaster: false });
    const { stamps, snapshot, epics } = loadInputs({
      sha: claude?.originSha ?? null,
      planSha: claude?.planSha ?? null,
      repoRoot: mainRoot,
    });
    const claimed = getClaims({ snapshot });
    // plan 3816 fix round (review Fix 3): names WHICH origin/master snapshot each oracle call's
    // rows actually came from. Never let this fail the board: originHeaderLine is pure and
    // degrades to '(unknown)' on its own, but the wrap is defense-in-depth.
    try {
      print(originHeaderLine({ claude, claudeBrowser, browserTierStatus, browserError }));
    } catch {
      print('source: origin/master @ (unknown)');
    }
    // Plan 6958: read config and the shared object store without firing Git's hook.
    try {
      const counts = countStoreObjects(resolveGitCommonDir(mainRoot));
      const warning = storeWarningLine({
        ...counts,
        packLimit: readGitConfig(mainRoot, 'int', 'gc.autoPackLimit', DEFAULT_PACK_LIMIT, gitEnv),
        autoLimit: readGitConfig(mainRoot, 'int', 'gc.auto', DEFAULT_AUTO_LIMIT, gitEnv),
        maintenanceAuto: readGitConfig(mainRoot, 'bool', 'maintenance.auto', true, gitEnv),
      });
      if (warning) print(warning);
      const keptLine = keptPacksLine(counts);
      if (keptLine) print(keptLine);
    } catch {
      // a store that cannot be counted prints no warning
    }
    print(renderReadyBoard(buildBoard({ claude, claudeBrowser, stamps, claimed, epics })));
    return 0;
  } catch (e) {
    // loadStamps and runOracle both fail LOUD by design; this is where that reaches the operator
    // as an error instead of a plausible-looking empty board.
    console.error(e.message ?? e);
    return 5;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
