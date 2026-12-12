#!/usr/bin/env node
import { currentPlanIo } from './plan-reader-io.mjs';
// Record policy at the owning write seam. Only the records this mutation touches
// are judged; sibling record defects cannot refuse an unrelated write. The pure
// predicates remain owned by the plan lints, body-state and priority readers.
//
// Current plans-ref writes validate lifecycle folders and structured/body policy.
// Historical Status text is retained losslessly but is not lifecycle authority
// after Phase 2. Explicit legacy IO still uses its historical Status contract.
// No rendered board-table or master-projection consistency check belongs here.
//
// Strict improvement (plan 2892): a touched record with existing violations may
// shed one or more while adding none. Compare its own pre-image against the same
// pinned corpus. An unchanged inherited priority stamp is grandfathered; changing
// the stamp is a new authoring act and must be valid. Faulted reads propagate.

import { basename } from 'node:path';
import { asIo } from './tree-io.mjs';
import { canonicalExecLane } from './exec-model-default-lib.mjs';
import { findStageFolderViolations, STAGE_FOLDER_SCOPE } from './lint-plan-index.mjs';
import { findBlockedByInActiveFolder, LIVE_BLOCKED_FOLDERS } from './lint-stale-blocked.mjs';
import { makeArchiveIsShipped } from './blocked-by-lib.mjs';
import { residencyBlockers } from './plan-record.mjs';
import {
  dropBlockedBy,
  findStageStatusProseViolations as findStageStatusProseViolationsImpl,
} from './plan-body-state.mjs';

// Re-exported so this module stays the address every existing consumer and test knows
// (plan 2892 moved the implementation down to its owner — see the pointer below).
export { findStageStatusProseViolationsImpl as findStageStatusProseViolations };
const findStageStatusProseViolations = findStageStatusProseViolationsImpl;
// readFrontmatterScalar / splitFrontmatter are the SAME frontmatter-scoped readers every
// other stamp check in this repo goes through (plan 2587) — readFrontmatterScalar already
// restricts its scan to the leading `---\n…\n---` fence (frontmatterEnd), so a `stage:` or
// `cloudExec:` token appearing in body PROSE can never be misread as the stamp. No second
// frontmatter parser is written here.
import {
  readFrontmatterScalar,
  splitFrontmatter,
  specVerdictRegions,
  stripFencedBlocks,
  IN_PROGRESS_FOLDER,
  priorityStampProblem,
  priorityStampFixHint,
  readPriorityTier,
  isValidPriorityValue,
  PRIORITY_VALUES,
  PLAN_PATH_RX,
} from './build-index-lib.mjs';

// Kept local to avoid an import cycle through move-plan.mjs.
const PLANS_PREFIX = 'docs/superpowers/plans/';

/** Error thrown when a write would introduce a board-state violation. Carries the
 * structured violations so a caller (a test, or a tool wanting a `--force` path) can
 * inspect them rather than re-parsing the message. */
export class BoardInvariantError extends Error {
  constructor(message, violations) {
    super(message);
    this.name = 'BoardInvariantError';
    this.boardInvariantViolations = violations;
  }
}

/** Repo-relative plan paths among `relPaths` (everything else — INDEX, board, session
 * entries — is not this gate's concern). Tolerates absolute paths by suffix match. */
export function planPathsAmong(relPaths) {
  return (relPaths || [])
    .map((p) => String(p).replace(/\\/g, '/'))
    .map((p) => {
      const i = p.indexOf(PLANS_PREFIX);
      return i === -1 ? null : p.slice(i);
    })
    .filter((p) => p && PLAN_PATH_RX.test(p));
}

// Build the id→folder + id→path corpus view the Blocked-by classifier needs. Sourced
// from `git ls-files` against the POST-mutation tree (`dir`) — the same TRACKED-only
// philosophy as build-index/lint-stale-blocked, so an untracked foreign plan a parallel
// session dropped in the checkout can never gate this write. A newly-authored plan is
// not yet tracked at gate time, so its own path is folded in from `relPaths` below.
//
// EXPORTED since plan 2426: the claim paths need the SAME `statusOf`/`isShipped` view to
// decide whether a plan's Blocked-by line is stale (drop it) or live (refuse / require
// `--blocked-ok`). Re-deriving that view anywhere else would be a second corpus reader
// that could disagree with the gate about which blockers are cleared.
//
// ── How fresh is `dir`? (plan 2426 review finding, CONFIRMED) ──────────────────────────
// This function is a pure read of whatever `dir` holds RIGHT NOW; it never fetches. Before
// plan 2426 every caller handed it a tree that had just been cut or reset off origin/master
// (the retired disposable coord checkout, reset --hard on every retry attempt; or MAIN
// under COORD_MAIN_DIR, an ephemeral detached worktree the spine cuts fresh), so "fresh"
// went without saying. `drain-run`'s call site breaks that: it passes the long-lived SHARED
// main checkout, which persists across drain iterations with no fetch immediately before.
//
// That is ACCEPTED, not overlooked, for one reason: on that path the same tree also feeds
// the ORACLE (`queue-drain.mjs` resolves its own blocked-plan gate against the same
// checkout), so a stale tree makes selection and gating stale TOGETHER — the oracle simply
// does not offer the plan, rather than offering one the gate then wrongly refuses. And in
// the residual case where they do disagree, ruling Q3's posture is fail-safe by
// construction: the drain records a skip and leaves the plan untouched in `ready/`, so the
// worst outcome is one plan deferred to the next run, never a wrong board write.
//
// plan 5400 Phase 2 step A: `dir` may also be an `io` (tree-io.mjs) — `ioFromReader` over the tip a
// coordWrite `mutate` reads, or `overlayIo` of it with the write's pending changes. A directory
// string is `ioFromDir(dir)`: tracked `.md` paths under the plans prefix (`git ls-files`, the same
// set the `<prefix>*.md` glob gave) and working-tree reads, i.e. unchanged.
export function loadCorpusView(dir, planRels) {
  const io = typeof dir === 'string' ? currentPlanIo(dir) : asIo(dir);
  const tracked = io
    .list(PLANS_PREFIX.replace(/\/$/, ''), { recursive: true })
    .filter((p) => PLAN_PATH_RX.test(p));
  const statusMap = new Map();
  const relById = new Map();
  for (const rel of [...tracked, ...planRels]) {
    const m = rel.match(PLAN_PATH_RX);
    if (!m) continue;
    // planRels come LAST on purpose: this write's own (possibly just-moved) location
    // must win over the stale pre-mutation `ls-files` entry for the same id.
    statusMap.set(m[2], m[1]);
    relById.set(m[2], rel);
  }
  return {
    statusOf: (id) => statusMap.get(id) ?? null,
    isShipped: makeArchiveIsShipped(relById, (rel) => readOrThrow(io, rel)),
  };
}

// io.read returns null for an absent path; the readFile seams below expect a throw (their
// callers already treat any read failure as "unreadable"), so absence keeps its old ENOENT shape.
function readOrThrow(io, rel) {
  const content = io.read(rel);
  if (content === null) {
    const e = new Error(`ENOENT: no such file or directory, '${rel}'`);
    e.code = 'ENOENT';
    throw e;
  }
  return content;
}

/**
 * Collect `{ path, content, basename, folder }` for the plan files this write touches,
 * read from the POST-mutation tree. A path the mutation DELETED (the old side of a
 * `git mv`) is skipped, not a crash — only the destination is judged.
 */
export function collectTouchedPlans(dir, relPaths) {
  const io = typeof dir === 'string' ? currentPlanIo(dir) : asIo(dir); // plan 5400: a dir string or an io (see loadCorpusView)
  const out = [];
  for (const rel of planPathsAmong(relPaths)) {
    const content = io.read(rel);
    if (content === null) {
      continue; // moved-away / deleted by this mutation — nothing to judge at this path
    }
    out.push({ path: rel, content, basename: basename(rel), folder: rel.split('/')[3] });
  }
  return out;
}

/**
 * The write-time gate. Throws BoardInvariantError if THIS write's own plan files would
 * land a board-state violation; returns the (possibly empty) list of violations it
 * ADMITTED under the strict-improvement rule (plan 2892 — see this file's header) so a
 * caller can report what still remains after the write lands.
 *
 * @param {string|object} dir the post-mutation tree. FRESHNESS IS THE CALLER'S CONTRACT and
 *        it is NOT uniform across callers — see § "How fresh is `dir`?" below, which plan
 *        2426 added because its two new call sites do not both hand over a just-reset tree.
 *        plan 5400: a checkout directory, or an `io` from tree-io.mjs (e.g. `overlayIo` of the
 *        tip reader with this write's changes); the pre-image is `io.head()` (HEAD / the tip).
 * @param {string[]} relPaths the write's pathspec
 * @param {object} [opts]
 * @param {string} [opts.tool] tool name for the error message
 * @param {boolean} [opts.allowLiveBlockedBy] skip ONLY the axis-A live-Blocked-by check
 *        (the `--force` escape hatch on edit-plan; the stage/folder invariant is never
 *        forceable here — routing a specced plan out is always a one-command fix).
 * @param {{statusOf:Function,isShipped:Function}} [opts.corpus] a corpus view the caller
 *        ALREADY built (normally via `loadCorpusView`) for the same `dir` and the same
 *        mutation. Passing it skips the internal rebuild — a `git ls-files` shell-out over
 *        every tracked plan file plus a fresh isShipped cache. Omit and one is built here.
 */
export function assertBoardInvariants(
  dir,
  relPaths,
  { tool = 'coord', allowLiveBlockedBy = false, corpus = null } = {},
) {
  const io = typeof dir === 'string' ? currentPlanIo(dir) : asIo(dir); // plan 5400: a dir string or an io (see loadCorpusView)
  return assertTouched(io, collectTouchedPlans(io, relPaths), {
    tool,
    allowLiveBlockedBy,
    corpus,
  });
}

/**
 * The SAME gate, judging a mutation that has NOT been applied to `dir` yet: each entry is
 * `{ path, content }` — the repo-relative path the plan file WILL occupy, and the body it
 * WILL carry.
 *
 * Why this shape exists (plan 2426). The three plan-2378 call sites all mutate a
 * DISPOSABLE coord-checkout, so gating the post-mutation tree costs nothing: a refusal
 * throws and the tree is discarded. The two call sites this plan wires do not have that
 * luxury —
 *
 *   - `claim-plan`'s `projectClaim` / `projectBatchClaim` mutate the coord-checkout inside
 *     a reset-hard-and-reapply retry loop; gating BEFORE the first `writeFileSync`/`git mv`
 *     means a refusal leaves the tree byte-identical to origin/master, with no rename to
 *     un-do (the half-applied-rename hazard edit-plan has to compensate for by hand).
 *   - `drain-run`'s `movePlanOnMaster` mutates the SHARED MAIN checkout directly. There is
 *     no disposable tree to throw away there, so the gate MUST refuse before the working
 *     tree is touched, or an unattended refusal leaves foreign dirt in the checkout every
 *     other parallel session's coord writes then trip over.
 *
 * Same invariants, same messages, same `allowLiveBlockedBy` waiver — only the source of
 * `{ path, content }` differs. `opts.corpus` is the same passthrough documented on
 * `assertBoardInvariants` above.
 */
export function assertBoardInvariantsForPending(
  dir,
  entries,
  { tool = 'coord', allowLiveBlockedBy = false, corpus = null } = {},
) {
  const touched = (entries || [])
    .map(({ path, content }) => ({ path: String(path).replace(/\\/g, '/'), content }))
    .filter((e) => PLAN_PATH_RX.test(e.path))
    .map((e) => ({ ...e, basename: basename(e.path), folder: e.path.split('/')[3] }));
  return assertTouched(typeof dir === 'string' ? currentPlanIo(dir) : asIo(dir), touched, {
    tool,
    allowLiveBlockedBy,
    corpus,
  });
}

// plan 2587 Check A (Status prose vs stage stamp) MOVED to plan-body-state.mjs by plan
// 2892 — that module already owns readStatusToken and the "which Status line is this
// plan's own" selection rule, and the pre-stamp promotability check needs the same
// predicate WITHOUT importing this gate (which would close a module cycle). Imported
// and re-exported above so this file's existing consumers and tests are unchanged.

// plan 2587 Check B (WARN-ONLY, never blocks) — a plan's own `cloudExec` / `execModel` /
// `stage` prose ASSERTION (not just a mention) contradicting its own frontmatter stamp.
//
// Scoped to exactly two region shapes — the plan's OWN self-assertions, never arbitrary
// body prose. This scoping is the entire design: a naive whole-body value scan measured
// TWO false positives before this was narrowed —
//
//   - plan 2576: a numbered task/acceptance bullet reading "the re-stamp sweep flips at
//     least the ready-lane members of the measured bucket to `cloudExec: true`" — this is
//     the plan's OWN stamp is `cloudExec: false`, but the sentence is describing OTHER
//     plans' stamps (the ones the sweep will flip), not asserting its own.
//   - plan 2384: ordinary body prose "A Places-dependent plan needs to run with
//     `cloudExec: true`" — again describing a general rule, not this plan's own value
//     (own stamp `cloudExec: false`).
//
// Both are internally CONSISTENT records; scoping to (1) the `> ☁️ **cloudExec: …**`
// banner line and (2) the "Spec-pass verdict" paragraph is exactly what excludes them —
// neither false-positive sentence lives in either region. This design was validated
// against the whole active corpus before implementation: it produced exactly ONE hit
// (plan 2010's verdict paragraph — the plan-2587 Task-1c(i) row, itself already cleaned)
// and zero false positives. Ship WARN-only; promote to blocking only after a soak shows
// this scoping holds up against fresh plans (Check A's stronger self-assertion shape does
// not need that soak — the Status line has no equivalent "discussing another plan" case).
//
// plan 3943: the verdict-paragraph anchor moved to build-index-lib.mjs as
// SPEC_VERDICT_MARKER_RX (imported above) and was widened there to also recognize the
// `## Spec-pass verdict` H2 heading — the new canonical form a `stage: specced` stamp now
// requires (plan-promotable-lib.mjs's blocker) — alongside the pre-3943 bold-paragraph
// form every already-specced plan carries. ONE regex, two callers; see its own comment.
const CLOUD_BANNER_LINE_RX = /^>\s*☁️.*$/gm;

function stampProseRegions(body) {
  // Fenced text is an ILLUSTRATION everywhere in this function, not just inside a verdict
  // region (review round 4): a plan showing what a `cloudExec: false` banner looks like is
  // not asserting one. Stripped once, up front, so the banner scan and the verdict regions
  // below are judged on the same footing.
  const live = stripFencedBlocks(body);
  const regions = [...live.matchAll(CLOUD_BANNER_LINE_RX)].map((m) => m[0]);
  // plan 3943 review round 1 (CONFIRMED): the paragraph-split this used to do is wrong for
  // the H2 form — a canonical `## Spec-pass verdict` heading is followed by a BLANK LINE,
  // so the paragraph carrying the marker is the heading alone and Check B scanned nothing.
  // specVerdictRegion owns the shape-per-form decision (and the fence-awareness this loop
  // never had); see its header.
  // EVERY verdict region, not just the first (review round 2): the pre-3943 paragraph loop
  // pushed one per matching paragraph, and a plan carrying a re-verdict has two blocks.
  // Fenced text inside a verdict region is an ILLUSTRATION (a sibling plan's stamp, an
  // example of the shape), never this plan asserting its own — stripped before Check B
  // reads it, the same way the two content-judging checks do (review round 3).
  // `live` preserves line count, so specVerdictRegions' indices address it identically.
  for (const r of specVerdictRegions(live)) regions.push(live.slice(r.start, r.end));
  return regions;
}

// plan 4551: compare execModel values by their CANONICAL lane (sonnet/fable/absent all read as
// claude), so prose saying `execModel: fable` on a claude-stamped plan is not a contradiction.
// An unrecognised value compares as itself (lower-cased).
function laneForCompare(raw) {
  try {
    return canonicalExecLane(raw);
  } catch {
    return String(raw).toLowerCase();
  }
}

export function findStampProseContradictions(entries) {
  const findings = [];
  for (const { path, content, basename: bn } of entries) {
    const { body } = splitFrontmatter(content);
    const regions = stampProseRegions(body);
    if (!regions.length) continue;

    // absent stamp defaults, per plan 2587: cloudExec absent ⇒ false; execModel absent ⇒
    // claude (the grandfather default; plan 4551: sonnet/fable stamps read as claude too, on both
    // the stamp and the prose side); stage absent ⇒ skip (no stamp to compare).
    const cloudExecStamp = readFrontmatterScalar(content, 'cloudExec').toLowerCase() || 'false';
    const execModelStamp = laneForCompare(readFrontmatterScalar(content, 'execModel'));
    const stageStamp = readFrontmatterScalar(content, 'stage').toLowerCase();

    const checks = [
      {
        key: 'cloudExec',
        rx: /\bcloudExec[`"']?[:\s]+[`"']?(true|false)\b/gi,
        stamped: cloudExecStamp,
      },
      {
        key: 'execModel',
        // plan 3341: widened to recognize `sol` alongside sonnet/fable — before this, a sol
        // plan's own prose correctly stating `execModel: sol` could never be RECOGNIZED by
        // this check at all (the alternation excluded it), so it stayed permanently
        // uncompared and any genuine sol-vs-stamp drift went undetected. Still warn-only.
        rx: /\bexecModel[`"']?[:\s]+[`"']?(claude|sonnet|fable|sol)\b/gi,
        stamped: execModelStamp,
        normalize: laneForCompare,
      },
      ...(stageStamp
        ? [
            {
              key: 'stage',
              rx: /\bstage[`"']?[:\s]+[`"']?(stub|specced)\b/gi,
              stamped: stageStamp,
            },
          ]
        : []),
    ];

    for (const region of regions) {
      for (const { key, rx, stamped, normalize } of checks) {
        for (const m of region.matchAll(rx)) {
          const asserted = normalize ? normalize(m[1]) : m[1].toLowerCase();
          if (asserted !== stamped) {
            findings.push({
              path,
              basename: bn,
              key,
              asserted,
              stamped,
              detail:
                `${bn}: own prose asserts \`${key}: ${asserted}\` in its Status/verdict ` +
                `region while the frontmatter stamp says \`${key}: ${stamped}\` — the ` +
                `FRONTMATTER is the tooled value; fix the prose sentence.`,
            });
          }
        }
      }
    }
  }
  return findings;
}

/**
 * Every violation ONE plan-file entry carries, in the gate's own `kind` vocabulary.
 *
 * Split out of `assertTouched` by plan 2892 for one reason: the strict-improvement rule
 * needs violations ATTRIBUTED to a file (to compare that file's post-set against its own
 * pre-set), and the three finders return flat lists with no path handle. Feeding them a
 * one-entry array gives attribution for free without re-rolling any predicate — the
 * finders already loop over their input, so a one-entry call is the same code path.
 *
 * `corpusView` may be null ONLY when `allowLiveBlockedBy` is set (the axis that needs it
 * is then skipped entirely).
 */
function evaluateEntry(entry, { allowLiveBlockedBy, corpusView, derivedStatus }) {
  const one = [entry];
  const out = [];

  // (1) stage/folder invariant — plan 1371 D7, the check that landed dfa892aae5 on
  // 2026-07-04 and was still being violated three weeks later by 2373 + 2375, both of
  // which minted `stage: specced` straight into pending-approval/ and reached
  // origin/master unchallenged.
  for (const v of findStageFolderViolations(one)) {
    out.push({ kind: 'stage-folder', detail: v.trim() });
  }

  // Legacy Status contract only. In the active store, lifecycle is structured and
  // the retained prose is historical; validating it would police a generated view.
  for (const v of derivedStatus ? [] : findStageStatusProseViolations(one)) {
    out.push({ kind: 'stage-status-prose', detail: v });
  }

  // (2) axis-A: a LIVE Blocked-by on a plan this write leaves in ready/ or in-progress/.
  // This is the authoring moment for the misfile — 2358 and 2367 each acquired their
  // Blocked-by line IN PLACE via a later edit-plan commit, with the folder left alone
  // and no gate participating at any point.
  if (!allowLiveBlockedBy) {
    const { live } = findBlockedByInActiveFolder(one, corpusView.statusOf, corpusView.isShipped);
    for (const f of live) {
      const why =
        f.kind === 'review' ? 'a non-plan gate remains' : `open blockers: ${f.ids.join(', ')}`;
      out.push({
        kind: 'live-blocked-by',
        detail:
          `${f.basename}: a LIVE **Blocked-by:** line (${why}) while the plan sits in ` +
          `${f.folder}/ — a folder that means "takeable".`,
      });
    }
  }

  // (3) plan 4395 F1 — an UNBACKED `priority: high` (no legal `priorityBy:`), or a
  // `priorityBy:` that does not parse. The coord-checkout push runs no git hooks, so the
  // push-time lint (lint-plan-priority.mjs) never saw an edit-plan raise; it fired later, on
  // whoever's land inherited the stamp. Judged HERE through the shared validator (never a
  // second parser). `stale-priorityBy` is deliberately not a write-time refusal: a demote
  // that leaves the line behind is a lint matter, not a reason to block the demote.
  // Inherited stamps are dropped by assertTouched (it has the pre-image), not here.
  const stampProblem = priorityStampProblem(entry.content);
  if (stampProblem === 'unbacked-high' || stampProblem === 'bad-priorityBy-value') {
    const hint = priorityStampFixHint(stampProblem, readPriorityTier(entry.content));
    out.push({
      kind: 'priority-stamp',
      problem: stampProblem,
      detail:
        `${entry.basename}: ${stampProblem} — ` +
        (stampProblem === 'unbacked-high'
          ? '`priority: high` with no legal `priorityBy:` (the stamp must be operator-set). '
          : 'the `priorityBy:` value does not parse. ') +
        `Fix by writing BOTH lines in one edit: ${hint.guidance}. ` +
        "Never fix this by demoting — that reverts the operator's bump.",
    });
  }

  // plan 6874 — the VALUE itself: a `priority:` outside high|medium|low (a mint with
  // `priority: normal` went through because readPriorityTier turns it into medium). Same kind
  // as the stamp problems above so assertTouched's inheritance filter forgives a value a plan
  // already carried unchanged at HEAD.
  const rawPriority = readFrontmatterScalar(entry.content, 'priority');
  if (!isValidPriorityValue(rawPriority)) {
    out.push({
      kind: 'priority-stamp',
      problem: 'illegal-priority-value',
      detail:
        `${entry.basename}: illegal-priority-value — \`priority: ${rawPriority}\` is not one of ` +
        `${PRIORITY_VALUES.join('|')} (an absent key means medium). Write one of those values.`,
    });
  }

  // (4) plan 5730 — residency: what must keep holding for the plan to STAY in its folder
  // (ready/: a parseable cost banner and a cleared spec-review stamp), from the typed record's
  // residencyBlockers. One violation per blocker `code`, so violationKeys can tell a write that
  // clears one of the two from one that changes nothing. assertTouched judges it regression-only.
  for (const b of residencyBlockers(entry.content, entry.folder, {
    basename: entry.basename,
    costBannerIntro:
      `${entry.basename}: board-write-gate residency — a ready/ plan must keep a parseable ` +
      `💰 Cost forecast banner (the drain reads it).`,
    specReviewIntro: 'board-write-gate residency — a ready/ plan must keep its spec-review stamp:',
  })) {
    out.push({ kind: 'residency', code: b.code, detail: b.message });
  }

  return out;
}

/**
 * The violation IDENTITY set used by the strict-improvement rule (plan 2892) — the gate's
 * own `kind` values, nothing invented alongside them. Per-FILE, so a `kind` identifies a
 * violation uniquely within the set being compared (each finder reports at most one
 * finding per kind per entry).
 */
export function violationKeys(violations) {
  // A `residency` violation also carries its blocker `code` (plan 5730): the kind reports up to
  // two findings per entry, so the code keeps each one its own identity.
  // A `priority-stamp` violation carries its `problem` (plan 6874 r1): unbacked-high and
  // illegal-priority-value must not collapse into one key, or swapping one for the other
  // while fixing a different violation would read as a strict improvement.
  return new Set(
    (violations || []).map((v) => {
      const sub = v.code ?? v.problem;
      return sub ? `${v.kind}:${sub}` : v.kind;
    }),
  );
}

/**
 * True iff `postKeys` is a STRICT SUBSET of `preKeys`: at least one violation removed,
 * none added, none substituted. Equal sets are NOT an improvement (the write changed
 * nothing the gate cares about), and an equal-COUNT swap fails on the membership loop
 * before the size test is ever reached — the substitution case the spec-pass ruling
 * settled explicitly.
 */
export function isStrictImprovement(preKeys, postKeys) {
  for (const k of postKeys) if (!preKeys.has(k)) return false;
  return postKeys.size < preKeys.size;
}

// HEAD's plan tree as id → repo-relative path, for pre-image lookup. `git ls-tree HEAD`
// rather than `git ls-files`: the latter reads the INDEX, which on the edit-plan path
// already carries this write's staged `git mv` and would hand back the POST-mutation
// path. Keyed by plan id (not path) precisely so a write that MOVES a plan between
// folders still finds its own pre-image.
//
// plan 5400: read through `io.head()` — HEAD for a checkout (`ioFromDir`), the commit itself for a
// tree reader (a pending coordWrite write is judged against the tip it read).
function headPlanIndex(io) {
  let rels = [];
  try {
    const head = io.head?.() ?? null;
    if (head) rels = head.list(PLANS_PREFIX.replace(/\/$/, ''), { recursive: true });
  } catch {
    /* no HEAD (a fresh repo) or not a repo — every file is then pre-image-less, i.e. no
       improvement can be claimed, which is the conservative direction. */
  }
  const byId = new Map();
  for (const rel of rels) {
    const m = rel.match(PLAN_PATH_RX);
    if (m) byId.set(m[2], rel);
  }
  return byId;
}

// The `{ path, content, basename, folder }` entry this plan file had at HEAD, or null
// when it has no pre-image (newly authored, or unreadable). Read through `git show` so it
// works identically on the two mutation shapes the gate serves: a tree already mutated
// in place (assertBoardInvariants) and one not yet touched (…ForPending).
function preImageEntry(io, headIdx, postPath) {
  const m = postPath.match(PLAN_PATH_RX);
  if (!m) return null;
  const preRel = headIdx.get(m[2]);
  if (!preRel) return null;
  let content;
  try {
    content = io.head?.()?.read(preRel) ?? null;
  } catch {
    return null;
  }
  if (content === null) return null;
  return { path: preRel, content, basename: basename(preRel), folder: preRel.split('/')[3] };
}

// The shared core both entry points above funnel into: judge already-collected
// `{ path, content, basename, folder }` entries. Never exported — a caller that has
// entries in hand goes through assertBoardInvariantsForPending, which normalizes them.
function assertTouched(io, touched, { tool, allowLiveBlockedBy, corpus = null }) {
  if (!touched.length) return [];

  // Built once for the whole write (and reused for every pre-image evaluation): the
  // corpus view answers questions about OTHER plans' statuses, so holding it fixed across
  // the pre/post comparison is what isolates the comparison to THIS file's own change.
  const corpusView = allowLiveBlockedBy
    ? null
    : corpus ||
      loadCorpusView(
        io,
        touched.map((t) => t.path),
      );
  let authorityIo = io;
  while (authorityIo.base) authorityIo = authorityIo.base;
  const opts = {
    allowLiveBlockedBy,
    corpusView,
    derivedStatus: authorityIo.phase2Complete === true,
  };

  const violations = [];
  const admitted = [];
  let headIdx = null;

  for (const entry of touched) {
    // plan 2587 Check B — stamp-VALUE contradiction in the plan's own Status/verdict
    // prose. WARN-ONLY: logged and never added to `violations`, so it can never make this
    // throw, and it is deliberately OUTSIDE the improvement rule for the same reason —
    // a warning has nothing to admit or refuse. See findStampProseContradictions' header
    // for the two measured false-positive shapes it must not reproduce.
    for (const w of findStampProseContradictions([entry])) {
      console.warn(`${tool}: WARN — ${w.detail}`);
    }

    let post = evaluateEntry(entry, opts);
    if (!post.length) continue;

    // plan 2892 — does this write strictly IMPROVE this file? Only computed for a file
    // that would otherwise be refused, so a clean write pays no `git ls-tree`/`git show`.
    if (headIdx === null) headIdx = headPlanIndex(io);
    const pre = preImageEntry(io, headIdx, entry.path);
    let preViolations = pre ? evaluateEntry(pre, opts) : [];

    // plan 4395 F1 — a priority-stamp problem this file ALREADY carried at HEAD, unchanged,
    // is inherited, not authored by this write (a grandfathered bare high, or one an earlier
    // edit left): never blame it. Only a NEW or CHANGED problem is refused.
    // Inherited means the SAME problem AND byte-identical raw `priority:` / `priorityBy:`
    // values: a changed stamp (medium→high over a junk priorityBy, or one junk value swapped
    // for another) is a NEW authoring act, so its problem is blamed.
    const stampRaw = (c) =>
      `${readFrontmatterScalar(c, 'priority')}\u0000${readFrontmatterScalar(c, 'priorityBy')}`;
    const stampUnchanged = pre ? stampRaw(pre.content) === stampRaw(entry.content) : false;
    const inheritedProblems = new Set(
      stampUnchanged
        ? preViolations.filter((v) => v.kind === 'priority-stamp').map((v) => v.problem)
        : [],
    );
    if (inheritedProblems.size) {
      const isInherited = (v) => v.kind === 'priority-stamp' && inheritedProblems.has(v.problem);
      post = post.filter((v) => !isInherited(v));
      // Same filter on the pre side, so dropping an inherited stamp is never itself counted
      // as "a violation removed" by the strict-improvement comparison below.
      preViolations = preViolations.filter((v) => !isInherited(v));
      if (!post.length) continue;
    }
    // plan 5730 — residency judges ONLY an in-place edit of a plan that already sat at this
    // same path at HEAD ("staying in ready/"). A write that creates a plan file or moves one
    // INTO the folder is lane ENTRY, which plan-record's admissionBlockers already judges
    // (move-plan, stamp-lib's --move, next-plan-id --ready); judging it here too would be a
    // duplicate. For an in-place edit it is REGRESSION-ONLY: a code the plan already carried at
    // HEAD is grandfathered (the lints and the drain report it) and dropped from both sides,
    // like an inherited priority stamp above; only a code the write INTRODUCES is refused. A
    // code the write clears stays on the pre side, so clearing it counts as a strict improvement.
    const stays = pre !== null && pre.path === entry.path;
    const preResidency = new Set(
      preViolations.filter((v) => v.kind === 'residency').map((v) => v.code),
    );
    const postResidency = new Set(post.filter((v) => v.kind === 'residency').map((v) => v.code));
    const unjudged = (codes) => (v) => v.kind === 'residency' && (!stays || codes.has(v.code));
    if (postResidency.size || (!stays && preResidency.size)) {
      post = post.filter((v) => !unjudged(preResidency)(v));
      preViolations = preViolations.filter((v) => !unjudged(postResidency)(v));
      if (!post.length) continue;
    }
    if (isStrictImprovement(violationKeys(preViolations), violationKeys(post))) {
      admitted.push(...post);
      continue;
    }
    violations.push(...post);
  }

  if (admitted.length) {
    console.warn(
      `${tool}: ADMITTED under the strict-improvement rule (plan 2892) — this write removes ` +
        `at least one board-state violation and adds none. Still outstanding afterwards:`,
    );
    for (const v of admitted) console.warn(`  • ${v.detail}`);
  }

  if (!violations.length) return admitted;

  const lines = [
    `${tool}: REFUSING this write — it would publish a plan-record policy violation.`,
    '',
    ...violations.map((v) => `  • ${v.detail}`),
    '',
    '  Fixes:',
    '    stage/folder    → route it out:      node scripts/move-plan.mjs <id> ready|<waiting-state>',
    '    live Blocked-by → move, do not edit: node scripts/move-plan.mjs <id> waiting-blocked',
    '    Status prose    → stamp wins, edit the line: node scripts/edit-plan.mjs <id> --find … --replace …',
    '    residency       → keep the ready/ banner and spec-review stamp, or route it out: node scripts/move-plan.mjs <id> <waiting-state>',
    '',
    '  Stacked violations are NOT a deadlock (plan 2892): a write that clears at least one',
    '  of them and adds none is admitted even while the others remain, so you can fix them',
    '  one at a time in any order. This refusal means the write clears none of them.',
    '',
    '  This gate runs at WRITE time because the coord-checkout push runs no git hooks',
    "  (see this file's header). It is scoped to the plan files THIS write touches — it",
    '  never fails you for a pre-existing violation someone else left in the corpus.',
  ];
  throw new BoardInvariantError(lines.join('\n'), violations);
}

/**
 * Can EITHER invariant fire for a plan landing in `folder`? False means calling the gate is
 * provably a no-op: the stage/folder check early-`continue`s on anything but
 * `pending-approval/`, and the live-Blocked-by check only looks at LIVE_BLOCKED_FOLDERS.
 *
 * Exported for `drain-run` (plan 2426 review round 2). Its `movePlanOnMaster` choke point
 * has FIVE callers, but only the claim can ever trip the gate — the other four park into a
 * waiting lane. Letting a caller skip a provably-inert call is not an optimization: it keeps
 * four error-handling-free park paths (the drain's OWN recovery routes) structurally outside
 * the gate's blast radius, so a bug anywhere under `classifyBlocked` cannot reach them. The
 * folder set is READ FROM the owning lint module — never re-listed here.
 */
export function gateAppliesToFolder(folder) {
  return LIVE_BLOCKED_FOLDERS.has(folder) || folder === STAGE_FOLDER_SCOPE;
}

/**
 * The `blockedView` shape `flipStatusToInProgress` expects, built from a `loadCorpusView`
 * result. A one-line factory rather than three hand-built object literals (projectClaim,
 * projectBatchClaim's per-member loop, drain-run's claimPlan): the shape is a contract
 * between two modules, so a future field added here must not depend on three call sites
 * being found and updated in lockstep.
 */
export function blockedViewFor(corpus, planBasename) {
  return { basename: planBasename, statusOf: corpus.statusOf, isShipped: corpus.isShipped };
}

/**
 * plan 2426 (operator ruling Q2) — the CLAIM-side counterpart of the promote path's
 * unconditional `dropBlockedBy`: drop a plan's `**Blocked-by:**` line at claim time iff it
 * is STALE, and never when it is LIVE.
 *
 * The three write paths deliberately differ, and the asymmetry is the point:
 *
 *   promote     (`move-plan <id> ready`)      — an operator's explicit re-file IS the
 *                                               clearing act → UNCONDITIONAL drop.
 *   claim       (`claim-plan` / `pickup-plan`) — taking work is not clearing it → drop only
 *                                               a dead line; a live one is refused by the
 *                                               gate above, and if claimed anyway via
 *                                               `--blocked-ok` it stays in the body VERBATIM
 *                                               (the plan really is part-blocked; the
 *                                               advisory pre-push lint re-flagging it until
 *                                               the blocker clears is accepted signal).
 *   drain claim (`drain-run`)                  — unattended → refuse + skip, never mutate.
 *
 * Staleness is judged by `findBlockedByInActiveFolder`, NOT by a second call to
 * `classifyBlocked`: that function owns the inert-line skips too (a strikethrough idiom or a
 * `none — <id> landed …` cleared-declaration line is deliberately NOT reported, so it is
 * deliberately NOT dropped either), and re-deriving them here would be the second copy of an
 * invariant this module's header forbids. An entry lands in `stale` exactly when
 * classifyBlocked says `'promotable'` — every named blocker archived AND shipped, with no
 * residual non-plan gate.
 *
 * Pure: `statusOf`/`isShipped` come from the caller (normally `loadCorpusView`), so this
 * stays unit-testable without a repo.
 *
 * @param {string} content   the plan body
 * @param {object} view
 * @param {string} view.basename   the plan's basename (its leading id is the self-id
 *                                 classifyBlocked excludes from its own blocker set)
 * @param {(id:string)=>(string|null)} view.statusOf
 * @param {(id:string)=>boolean} view.isShipped
 * @returns {string} the body, with a STALE Blocked-by line removed; unchanged otherwise.
 */
export function dropStaleBlockedBy(content, { basename: planBasename, statusOf, isShipped }) {
  // `folder: 'in-progress'` is where the claim is taking this plan — the destination is what
  // both the STALE bucket and the gate judge, so the two always agree about one body.
  const { stale } = findBlockedByInActiveFolder(
    [{ basename: planBasename, content, folder: IN_PROGRESS_FOLDER }],
    statusOf,
    isShipped,
  );
  return stale.length ? dropBlockedBy(content) : content;
}
