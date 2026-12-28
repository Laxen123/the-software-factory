// scripts/coord/land/spine.mjs — the land spine: `main()` (the five-phase driver: preflight →
// lane-merge → deploy-check → close-out → teardown, with its halt/crash/teardown-error protocol)
// and `phasePreflight` (argv, the MAIN chdir + coord-reroute install, worktree/batch resolution, the
// state object, the lane scope, the review/findings/data-provenance/doc-checkpoint/live-check seams,
// and the pre-queue merge test).
//
// plan 5282 — A LAND IS A MERGE. The spine runs no test runner and never rebases, anywhere on the
// path. In order:
//   preflight (clean tree, branch pushed so origin/<branch> IS HEAD, no orphan merge) →
//   land health-guard (the shared main tree) → review seam (REVIEW_NEEDED) → findings gate
//   (FINDINGS_OPEN) → the project's shard views (their merge-base data guard) → the registered
//   paperwork seams (status flip, conclusion review, doc checkpoint, and the live-check seam,
//   which is advisory) → the PRE-QUEUE MERGE TEST (a clean `git merge-tree` of the pushed tip onto
//   a freshly fetched origin/master, else LAND_BLOCKED naming the conflicting files)
//   → [lane-merge.mjs] landing queue → at head: exclusive-lane mutex,
//   no-laundering backstop, tip-drift check, the real merge + `push --no-verify <sha>:master`
//   → claim + slot release → deploy-check (status read) → close-out → teardown.
// Deleted by plan 5282, not flagged off: the pre-gate rebase, every land test gate (the project's
// registered prepGates and the core build / scripts-battery gates) and their once-per-land proof set, the cloud fit
// check, the `--prep` keep-hot mode and its worktree lock, the land-prep fast path, the
// speculative un-stack, the re-sha marker re-proof, the node-deps preflight and the heavy-work
// marker. scripts/coord/land/spine.test.mjs pins that none of them can grow back.
//
// HOW THIS MODULE REACHES THE REST OF THE WORLD. A non-test module under scripts/coord/ may import
// only scripts/coord/** and node: builtins (Rule 3, docs/coord/scripts-layout.md), so every plain
// scripts/*.mjs module this code needs is read off the bound dependency container, `landDeps()`
// (deps.mjs), AT CALL TIME (`const D = landDeps();` as the first line of every function that needs
// it). Sibling core modules under scripts/coord/land/ are imported directly.

import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  applyHandoff,
  renderHandoffNote,
  stampCloudWontLandOnConflict,
} from '../cloud-land-lib.mjs';
import { landDeps } from './deps.mjs';
import { currentPlanIo, readPlanSnapshot } from '../plan-store-ref.mjs';
import { batchMembersFromClaims } from '../ref-lease.mjs';
import { landSeamCheck, runLandSeamPhase } from './seam-runner.mjs';
import {
  preflight,
  recordedReviewRecord,
  currentReviewVerdict,
  planExistsChecker,
  emitSeamWithMarkerTable,
} from './preflight.mjs';
import { teardown, runFinishCloseOut } from './teardown.mjs';
import { mirrorSettleNotes } from '../heal-main.mjs';
import { releaseHeldSlotBestEffort } from './head-lock.mjs';
import { takeLandSnapshot, publishLandSnapshot } from './land-snapshot.mjs';
import { phaseLaneMerge, landPlanIdForSlug } from './lane-merge.mjs';
import { runContextExtras, runStepRegistry } from './registry.mjs';
import { armLandDeadline, isLandTimeout } from './deadline.mjs';
import { isSeamExit } from './seam-exit.mjs';
import { CLOSE_OUT_PHASE } from './close-out-io.mjs';
import {
  haltArchiveUnresolved,
  missingPlanToFile,
  resolveBatchLandingRow,
  recoverBatchStateFromPriorSidecar,
} from './close-out.mjs';
import { treeReaderAt } from '../coord-git.mjs';

// plan 4066 task 2a: the member-level container-read manifest for this module — every
// `D.<group>.<member>` / `landDeps().<group>.<member>` read this file makes, grouped and sorted.
// container-manifest.mjs asserts it ONCE, from done-worktree.mjs, right after bindLandDeps() binds
// the real container; container-manifest.test.mjs's parity test keeps it honest against the source.
// Generated, not hand-typed: regenerate with the same scanner on a real change to this file's reads.
export const CONTAINER_READS = Object.freeze({
  L: Object.freeze([
    'EXCLUSIVE_LANE',
    'FREE_LANE',
    'SEAM',
    'SPINE_REEXEC_ENV',
    'afterMergeFailureNote',
    'ambiguousDetachedWorktreeMessage',
    'buildPlanIdIndex',
    'crashResultMergeSha',
    'detachedWaitRefusal',
    'detachedWorktreeCandidates',
    'detachedWorktreeMessage',
    'formatReport',
    'isCloudLand',
    'landFullyCompleted',
    'localWaitChunkAdvisory',
    'mergeTestConflictReason',
    'parseDoneArgs',
    'planIdForSlug',
    'readHeartbeatDays',
    'resolvePlanRelById',
    'resolveWorktreeFromPorcelain',
    'seedScopeOf',
    'staleHaltResumeNag',
  ]),
  batchPaths: Object.freeze(['parseBatchManifest']),
  claimPlanLib: Object.freeze(['isBatchSlug']),
  coordConfig: Object.freeze(['loadCoordConfig']),
  coordGit: Object.freeze(['resolveMain', 'settleMainMirror']),
  coordSessionId: Object.freeze(['coordinationSessionId']),
  dry: Object.freeze([
    'alreadyLanded',
    'batchManifest',
    'branchTip',
    'cloudHandoff',
    'cloudHandoffPlan',
    'detached',
    'handoffLayout',
    'mergeTestVerdict',
    'seedPath',
    'seedShardDir',
    'shardIdPattern',
    'throwAt',
  ]),
  ensureCoordReroute: Object.freeze(['installCoordRerouteOnce']),
  env: Object.freeze(['DRY', 'landDeadlineAtMs', 'landInvocationId']),
  landLib: Object.freeze(['mergeTestOntoMaster']),
  redgreenLib: Object.freeze(['slugFromBranch']),
  spawn: Object.freeze(['gitMain', 'node', 'run']),
  spine: Object.freeze([
    'clearLandAttempt',
    'closeOut',
    'emitSeam',
    'exitLandProcess',
    'hhmmNow',
    'landRegistries',
    'maybeReexecSpineFromMain',
    'readCarryForwards',
    'readResultSidecar',
    'recoverLandedMergeSha',
    'recoverMergeTree',
    'seedPhaseAdvisory',
    'stampStepLogClock',
    'stepLog',
    'tryStep',
    'writeResultSidecar',
  ]),
  sweepDeferredWorktrees: Object.freeze(['runSweepAndReport']),
  worktreePorcelain: Object.freeze(['parseWorktreePorcelain']),
});

// plan 1605: derive the CANONICAL board/plan slug from a resolved worktree BRANCH name
// (`worktree-<slug>`), never from the raw CLI argument. On Windows, cut-worktree.mjs truncates
// the worktree DIRECTORY name to 40 chars (plan 909, MAX_PATH headroom), and the operator/agent
// `cd`s into (and later invokes done-worktree with) that truncated name — but the branch name
// and every board/plan-file/INDEX/landing-queue/teardown lookup key off the FULL untruncated
// slug. resolveWorktree() already resolves the truncated form via resolveWorktreeFromPorcelain's
// path-ends-with/branch-name fallback (unchanged here), so `branch` is always the full-length
// source of truth once resolution succeeds. Exported standalone so it's unit-testable without a
// real git worktree (see this module's own resolve-worktree test suite's "canonical slug
// derivation" cases).
//
// Reuses redgreen-lib's slugFromBranch (the existing worktree-<slug> extractor) rather than a
// bare .replace: a bare strip silently returns a NON-worktree branch (or undefined, from
// resolveWorktree's detached-HEAD legacy fallback) UNCHANGED instead of failing loudly — every
// downstream board/plan-file/manifest/landing-queue lookup would then key off the wrong string.
// Throwing here turns that into a diagnosable error at the point of derivation instead of a
// TypeError (or silent wrong-slug corruption) several call sites downstream (/sonnet-review xhigh
// on this same batch, 2026-07-08).
//
// `extract` is injected with a lazy container-read default (a default parameter that reads the
// container only when omitted), so a production caller keeps
// reading the bound container while a standalone unit test (this module's own resolve-worktree
// test suite) can inject redgreen-lib's slugFromBranch directly and never touch landDeps() — a default
// parameter initializer only evaluates when the caller omits the argument. gpt-review round 2
// (e75b9f): taken as a PLAIN second parameter rather than an options bag, so the obvious call
// `canonicalSlugFromBranch(branch, slugFromBranch)` works; wrapped in `{ extract }` it would have
// been ignored and silently fallen back to the container, which is the footgun the injection
// exists to remove. The one-dependency case needs no bag.
export function canonicalSlugFromBranch(branch, extract = landDeps().redgreenLib.slugFromBranch) {
  const slug = extract(branch);
  if (slug == null) {
    throw new Error(
      `canonicalSlugFromBranch: branch ${JSON.stringify(branch)} does not match worktree-<slug> ` +
        `(undefined/detached-HEAD or a non-worktree branch) — cannot derive a canonical slug for board/plan lookups`,
    );
  }
  return slug;
}

// ── git read helpers (faked under --dry-run) ─────────────────────────
function resolveWorktree(slug) {
  const D = landDeps();
  if (D.env.DRY) {
    // plan 2654: DRY used to hardcode an ATTACHED result, so no test could reach the
    // detached-worktree refusal below. DW_FAKE_DETACHED=1 is that hook.
    if (D.dry.detached() === '1') {
      throw new Error(
        D.L.detachedWorktreeMessage({
          slug,
          wtPath: `<dry:${slug}>`,
          head: D.dry.branchTip() || null,
        }),
      );
    }
    return { wtPath: `<dry:${slug}>`, branch: `worktree-${slug}`, detached: false, head: null };
  }
  // resolve by branch name first (handles hobby-root siblings whose path does
  // NOT end in /<slug>), path-ends-with fallback — see lib.resolveWorktreeFromPorcelain.
  // plan 2654 review [14]: parse the porcelain ONCE and hand the entries to both resolvers — the
  // detached path called two functions that each re-parsed the same text.
  const entries = D.worktreePorcelain.parseWorktreePorcelain(
    D.spawn.run('git', ['worktree', 'list', '--porcelain']),
  );
  const hit = D.L.resolveWorktreeFromPorcelain(entries, slug);
  if (hit && !hit.detached) return hit;
  // plan 2654: DEGRADE a detached worktree into a diagnosable refusal instead of the bare
  // `not found in git worktree list` (which is what the plan-2644 wedge actually printed — the
  // worktree existed, it was just unattached, and for a >40-char slug neither resolution key can
  // see it: see detachedWorktreeCandidates' header). Returning it would be worse than throwing —
  // `branch: null` flows straight into rebase/push paths that mutate the wrong ref.
  const candidates = hit?.detached
    ? [{ wtPath: hit.wtPath, head: hit.head }]
    : D.L.detachedWorktreeCandidates(entries, slug);
  if (candidates.length === 1) {
    throw new Error(
      D.L.detachedWorktreeMessage({ slug, wtPath: candidates[0].wtPath, head: candidates[0].head }),
    );
  }
  // review [3]: more than one detached worktree prefix-matches — refuse WITHOUT naming one, or the
  // operator "recovers" an unrelated plan's worktree.
  if (candidates.length > 1) {
    throw new Error(D.L.ambiguousDetachedWorktreeMessage({ slug, candidates }));
  }
  throw new Error(`worktree for slug "${slug}" not found in git worktree list`);
}

// plan 5729: "already landed" is one ancestry test between the two shas the land snapshot pinned
// — `merge-base --is-ancestor branchSha masterTip` — with no fetch of its own. `branchSha` IS
// origin/<branch> as fetched (the reviewed, pushed tip; preflight refuses a worktree HEAD that
// differs from it), so the gpt-review 3972 r2/r3 cases (a branch rewound or force-pushed on origin
// reading as landed) cannot arise: a moved remote is a different branchSha, and the land judges
// THAT. Exit 1 is "not an ancestor"; any other git failure is a typed PREFLIGHT_FAIL, never a
// silent "not landed".
function isBranchAlreadyLanded(state) {
  const D = landDeps();
  if (D.env.DRY) return D.dry.alreadyLanded() === '1';
  const { branchSha, masterTip } = state.snapshot;
  try {
    D.spawn.gitMain(state.main, ['merge-base', '--is-ancestor', branchSha, masterTip]);
    return true;
  } catch (e) {
    if (e?.status === 1) return false;
    D.spine.emitSeam(
      D.L.SEAM.PREFLIGHT_FAIL,
      `cannot tell whether origin/${state.branch} (${String(branchSha).slice(0, 9)}) is already on ` +
        `origin/master (${String(masterTip).slice(0, 9)}): ${String(e?.stderr || e?.message || e).trim()}. ` +
        'Investigate the git error, then re-invoke.',
      state,
    );
  }
}

// plan 5729 § Session decisions 3: before the MAIN re-exec decision, bring MAIN (the detached
// fast-forward mirror the land's code is read from) up to origin/master — one checked fetch, then
// the same settleMainMirror primitive heal-main runs. A settle that leaves staged or kept paths
// behind prints one line naming them and the land continues. A refusal (an attached HEAD, local
// residue the mirror refuses, a failed fetch) prints ONE line naming heal-main.mjs and the land
// continues on MAIN's current copy — exactly the pre-5729 behaviour, never a halt. Skipped in the
// re-exec'd child (its parent already settled) and under --dry-run.
export function settleMainBeforeReexec(MAIN) {
  const D = landDeps();
  if (D.env.DRY || process.env[D.L.SPINE_REEXEC_ENV] === '1') return;
  try {
    D.spawn.gitMain(MAIN, ['fetch', '--quiet', 'origin', 'master']);
    let attached = true;
    try {
      D.spawn.gitMain(MAIN, ['symbolic-ref', '-q', 'HEAD']);
    } catch {
      attached = false;
    }
    if (attached) throw new Error('MAIN HEAD is attached to a branch, not the detached mirror');
    const res = D.coordGit.settleMainMirror(MAIN, 'origin/master');
    if (res?.leftStaged?.length || res?.kept?.length) {
      process.stderr.write(
        `done-worktree: the settle of MAIN left work in place${mirrorSettleNotes(res, MAIN)}; the ` +
          'land continues. Run `node scripts/heal-main.mjs` to inspect.\n',
      );
    }
  } catch (e) {
    const why = String(e?.stderr || e?.message || e)
      .trim()
      .split(/\r?\n/)[0];
    process.stderr.write(
      `done-worktree: MAIN was not settled to origin/master before the land (${why}); the land ` +
        `runs MAIN's current copy${mirrorSettleNotes(e, MAIN)}. ` +
        'Run `node scripts/heal-main.mjs` when convenient.\n',
    );
  }
}

// plan 1364 Ship 3: read a batch's members (the "manifest" the rest of the land consumes, shape
// `{ slug, members }`).
//
// plan 5741 task 4: the members are no longer a file. A batch claim records `batch=<slug>` in
// every member's claim commit, so the batch IS the set of claims naming it
// (ref-lease batchMembersFromClaims). `released: true` reads the members whose claim this batch
// already released (a re-invoke after the post-merge release). Returns `{ slug, members }`, or
// null when no claim names the batch. An unreadable claim namespace THROWS: it is never an
// empty batch.
function readBatchManifest(main, slug, { released = false } = {}) {
  const D = landDeps();
  // DRY test hook: DW_FAKE_BATCH_MANIFEST injects a manifest JSON (mirrors DW_FAKE_LAND_ATTEMPT).
  if (D.env.DRY) {
    return D.dry.batchManifest() !== undefined
      ? D.batchPaths.parseBatchManifest(D.dry.batchManifest())
      : null;
  }
  let members;
  try {
    members = batchMembersFromClaims(main, slug, { released });
  } catch (e) {
    throw new Error(
      `done-worktree: batch "${slug}": its members are read off their claims on origin, and ` +
        `that read failed (${e.message}). Nothing was changed; re-invoke once origin answers.`,
    );
  }
  return members.length ? { slug, members } : null;
}

// plan 5741 task 4: is every one of `members` already archived (no live copy, an archive copy)?
// The finished-close-out test for a re-invoke, now that no manifest file is deleted to say so.
function batchMembersAllArchived(main, members) {
  const D = landDeps();
  const planIo = currentPlanIo(main);
  const lsPlans = planIo.list('docs/superpowers/plans', { recursive: true }).join('\n');
  const idx = D.L.buildPlanIdIndex(lsPlans, members);
  return members.every((id) => {
    const rec = idx.get(String(id));
    return Boolean(rec && !rec.live && rec.archived);
  });
}

// plan 4057 defects 1+2: the seed LANE inputs. These two DW_FAKE_* hooks were the only pair in (core-noun-ok: names the real DW_FAKE_* test hooks below)
// this spine read with NO --dry-run guard — every sibling
// (DW_FAKE_INDEX_WRITE, DW_FAKE_REF_LOCK, DW_FAKE_UNPUSHED_MASTER, DW_FAKE_HANDOFF_LAYOUT) is
// gated, and each says in its own comment that a leaked variable must never
// reach a real land. These two are the load-bearing case: they feed seedScopeOf, whose result (core-noun-ok: names the real function this data feeds)
// decides `state.lane`, which decides whether the land sets the 🟢 LANDING row (seed lane) or runs free. A leaked value could therefore make a genuine seed land resolve FREE-lane (core-noun-ok: names the real mutex-scope concept it feeds)
// and skip the LANDING row an overlapping seed land's preflight reads — the exact signal the row exists (core-noun-ok: names the real mutex-scope concept it feeds)
// to provide. Every key in `98 Hobby/.env_cloud_drain` is exported in every cloud sandbox, and
// this repo has already been bitten once by a test that assumed an ambient variable was unset.
//
// `fakes` is a PARAMETER (the `dry` container group's two lane-input members, dry-adapters.mjs) rather
// than a read of the container: that is what makes the gate itself assertable without performing
// a real land and without mutating ambient state, which is the repo's own environment-as-a-parameter
// rule. plan 5362: the --dry-run gate is the group's own — built for a real land it answers
// undefined for both, so the configured values win.
export function seedLaneInputs(cfg, fakes) {
  return {
    seedLaneFile: fakes.seedPath() ?? cfg.seedLaneFile,
    seedShardDir: fakes.seedShardDir() ?? cfg.seedShardDir,
  };
}

// plan 4066 task 2b: the five-phase driver. Sited ahead of phasePreflight (this file's LAST
// declaration), so phasePreflight's own done-worktree.test.mjs pin — which slices its body to this
// file's END — keeps working.
// plan 5397: the land's own deadline (land.localTimeoutSeconds, read from MAIN's config; fail open
// to the core default). The caller types no `timeout` prefix. Not armed on --dry-run or a cloud land
// (plan 5282: the cloud land runs foreground with no inner timeout). A MAIN re-exec child arms from
// its parent's absolute deadline (D.env.landDeadlineAtMs) instead of a fresh wall.
const FALLBACK_LAND_TIMEOUT_SECONDS = 1800;
function landTimeoutSeconds(D) {
  try {
    const s = D.coordConfig.loadCoordConfig(D.coordGit.resolveMain()).land.localTimeoutSeconds;
    if (Number.isSafeInteger(s) && s > 0) return s;
  } catch {
    /* fail open: a config read error must never block a land */
  }
  return FALLBACK_LAND_TIMEOUT_SECONDS;
}

// The seam reason for a throw the deadline turned into LAND_TIMEOUT: when, then what was running.
function landTimeoutReason(deadline, e) {
  const at = new Date(deadline.deadlineAtMs).toISOString();
  const what = e?.landTimeout ? '' : `: ${e?.message || e}`;
  return `land deadline reached (${at}); re-invoke the land${what}`;
}

// Whether a throw (`e`), or the timer itself (`timer: true`), becomes LAND_TIMEOUT. Never once the land
// fully completed (it reports SUCCESS), and never for a coordContention throw (its own seam, also a
// bare re-invoke, keeps its own guidance). The timer firing IS the expiry: its verdict never
// re-reads the clock, so a timer that fires a millisecond early is not swallowed. Pure.
export function landTimeoutVerdict(e, { deadline, fullyCompleted, timer = false, now = Date.now }) {
  if (!deadline || fullyCompleted) return false;
  if (timer) return true;
  if (e?.coordContention) return false;
  return isLandTimeout(e, { deadline, now });
}

// The state a deadline halt records before preflight returns its own: enough for the result
// sidecar (slug + main). Fails open to {} (the seam then writes no sidecar, never crashes).
export function initialLandState(argv, { parse, resolveMain }) {
  try {
    return { slug: parse(argv).slug, main: resolveMain() };
  } catch {
    return {};
  }
}

function armDeadline(D, landState) {
  if (D.env.DRY || D.L.isCloudLand()) return null;
  return armLandDeadline({
    seconds: D.env.landDeadlineAtMs ? null : landTimeoutSeconds(D),
    deadlineAtMs: D.env.landDeadlineAtMs,
    onExpire: (h) => {
      const state = landState.current;
      const fullyCompleted = D.L.landFullyCompleted(state);
      if (!landTimeoutVerdict(null, { deadline: h, fullyCompleted, timer: true })) return;
      // plan 5736: a throw from a timer callback never reaches main()'s catch, so the timer's
      // halt runs the same release and print and then exits through the entry's one boundary.
      try {
        D.spine.emitSeam(D.L.SEAM.LAND_TIMEOUT, landTimeoutReason(h, { landTimeout: true }), state);
      } catch (e) {
        if (isSeamExit(e)) D.spine.exitLandProcess(e.exitCode);
        throw e;
      }
    },
  });
}

/**
 * plan 8300: the advisory warnings of a batch land, one member at a time. A member whose read
 * fails is left out and the others are still judged; nothing is thrown.
 */
export function batchMemberAdvisories({ members, readPlanText, advise, shared = {} }) {
  const texts = [];
  for (const member of members ?? []) {
    try {
      const id = String(member);
      const warning = advise({
        ...shared,
        planText: readPlanText(id),
        planId: id,
        memberId: id,
        range: 'origin/master..HEAD',
      });
      if (warning) texts.push(warning);
    } catch {
      // advisory read: one member's failure must not silence the rest or touch the land
    }
  }
  return texts;
}

export async function main() {
  const D = landDeps();
  // Refuse ambiguous nested-runtime ownership before preflight mutates queue state.
  D.coordSessionId.coordinationSessionId();
  // plan 5397: before preflight returns there is no state yet; the seam then has nothing to release.
  const landState = {
    current: D.env.DRY
      ? {}
      : initialLandState(process.argv.slice(2), {
          parse: D.L.parseDoneArgs,
          resolveMain: D.coordGit.resolveMain,
        }),
  };
  const deadline = armDeadline(D, landState);
  const ctx = await runGuardedPreflight(D, { deadline, landState, preflight: phasePreflight });
  // plan 5736: a pre-work exit (usage refusal, MAIN re-exec status, --finish-close-out) comes back
  // as a code for the entry's exit boundary instead of a process.exit inside phasePreflight.
  if (ctx.exitCode !== undefined) {
    deadline?.disarm();
    return ctx.exitCode;
  }
  const { MAIN, slug, state } = ctx;
  landState.current = state;
  await runGuardedPhases(D, ctx, {
    deadline,
    phases: [phaseLaneMerge, phaseDeployCheck, phaseCloseOut, phaseTeardown],
  });

  deadline?.disarm(); // plan 5397: the land is over — stop the timer and the watchdog
  D.spine.clearLandAttempt(MAIN, slug); // plan 1528: the land attempt is over — drop its requeue/conflict counters
  D.spine.writeResultSidecar(state, { code: 'SUCCESS', exitCode: 0 }); // plan 665 G4.1: terminal record on the clean land
  state.bannerTime = D.spine.hhmmNow(); // plan 692: local HH:MM for the 🟢 close-safety banner formatReport appends
  process.stdout.write('\n' + D.L.formatReport(state) + '\n');
}

// plan 5736: main()'s preflight guard, exported as the front door its tests drive with a bound
// fake container. Returns preflight's ctx (or its `{ exitCode }` pre-work return).
export async function runGuardedPreflight(D, { deadline, landState, preflight }) {
  try {
    return await preflight();
  } catch (e) {
    // plan 5736: a seam halt already did its release/print/sidecar; it passes through FIRST, before
    // isLandTimeout (which reads ANY error past the deadline as a timeout) can re-emit over it.
    if (isSeamExit(e)) throw e;
    // No COORD_CONTENTION branch exists here, so any throw past the deadline (contention included)
    // is the clean LAND_TIMEOUT seam rather than a crash.
    if (deadline && isLandTimeout(e, { deadline }))
      D.spine.emitSeam(D.L.SEAM.LAND_TIMEOUT, landTimeoutReason(deadline, e), landState.current);
    throw e;
  }
}

// plan 5736: main()'s phase guard — the phases in order, the timeout/contention/crash catch and the
// slot-releasing finally — exported as the front door its tests drive with a bound fake container.
export async function runGuardedPhases(D, ctx, { deadline, phases }) {
  const { MAIN, branch, finishTeardown, state } = ctx;
  let haltInFlight = null; // plan 5736: the SeamExit unwinding through the finally, if any
  try {
    // plan 5397: the one phase-boundary check sits before the queue: an `await` on a phase that
    // never truly yields does not let the deadline's timer run. Past the merge the land finishes
    // its close-out rather than halting between phases; the sync-call caps still bound it.
    deadline?.throwIfExpired('preflight');
    for (const phase of phases) await phase(ctx);
  } catch (e) {
    // plan 5736: a seam halt passes through FIRST — never re-emitted as LAND_TIMEOUT or
    // COORD_CONTENTION, never recorded as a CRASH sidecar. The finally reads it for the slot rule.
    if (isSeamExit(e)) {
      haltInFlight = e;
      throw e;
    }
    // plan 5397: any throw once the land's deadline has passed (a sync child the deadline killed,
    // or a phase-boundary check) is a clean LAND_TIMEOUT seam, slot and mutex released, unless the
    // land already fully completed, which falls through to the success report below.
    if (landTimeoutVerdict(e, { deadline, fullyCompleted: D.L.landFullyCompleted(state) }))
      D.spine.emitSeam(D.L.SEAM.LAND_TIMEOUT, landTimeoutReason(deadline, e), state);
    if (e && e.coordContention && !D.L.landFullyCompleted(state))
      D.spine.emitSeam(D.L.SEAM.COORD_CONTENTION, e.message, state);
    // plan 674: a throw AFTER the land fully completed (merge on origin/master + close-out
    // committed+pushed + mutex released) is NOT a crash — the code shipped and only a best-effort
    // tail/teardown step failed (classically: on Windows the worktree dir could not be removed
    // because it was this process's cwd, then an op on it threw). Record it as a teardown error
    // and fall through to the SUCCESS report + exit 0, instead of a CRASH sidecar / nonzero exit
    // — the false-failure that reads as a failed land and can drive a clobbering hand-merge
    // (plan 665 G4). A PRE-completion throw (merge not landed, OR close-out half-done) still
    // crashes honestly so the operator re-runs (the already-landed re-run finishes the rest).
    if (D.L.landFullyCompleted(state)) {
      (state.teardownErrors ||= []).push(`post-land (best-effort) failure: ${e?.message || e}`);
      // plan 1866: the merge is irreversible-forward — a throw that preempted teardown must
      // not strand the worktree dir/branch (the plan-1839 land left the dir for a manual
      // prune + rm). teardown is idempotent (every step is tryStep/soft), so finishing it
      // here is safe; a failure inside it only adds more teardownErrors, never a crash.
      if (!state.toreDown) finishTeardown({ viaCatch: true });
    } else {
      // plan 665 G4.1: an uncaught crash still records the terminal result (state.mergeSha tells
      // a detached caller whether the merge had already landed before the throw).
      // plan 850: if state.mergeSha is still null, the throw may have come AFTER the ephemeral push
      // reached origin/master but BEFORE mergeToMaster's return-value assignment — so the merge
      // demonstrably landed yet state.mergeSha never got set. Probe origin and record the REAL sha,
      // so the sidecar reads "landed (teardown incomplete)" instead of the false "nothing merged"
      // that drives a clobbering hand-merge. Recovery is best-effort and never masks the crash.
      if (!state.mergeSha) {
        state.mergeSha = D.L.crashResultMergeSha(
          state,
          D.spine.recoverLandedMergeSha(MAIN, branch),
        );
      }
      // plan 2411 D3: release the slot/mutex BEFORE writing the sidecar. Previously the sidecar
      // was written HERE (recording `dequeued: false`, `landingRowReleased: false`) and only the
      // FINALLY below actually let the slot go moments later — so the CRASH sidecar always lied
      // about a slot that was, by construction, about to be released. Both calls are
      // state-guarded idempotent (state.dequeued / state.landingRowReleased), so running them here
      // makes the finally's calls no-op backstops instead of the sole release point, and the
      // sidecar reflects the TRUE terminal state instead of a stale mid-crash snapshot.
      releaseHeldSlotBestEffort(state, 'crash path');
      D.spine.writeResultSidecar(state, {
        code: e && e.closeOutUnverified ? 'CLOSEOUT_UNVERIFIED' : 'CRASH',
        exitCode: 1,
      });
      if (state.mergeSha) process.stderr.write(D.L.afterMergeFailureNote(state));
      throw e;
    }
  } finally {
    // plan 810: releaseMutexIfHeld runs the ADVISORY board demote — and that demote RETHROWS a
    // genuine (non-row-absent) pre-merge board error by design (so the emitSeam call-path can
    // surface a COORD_CONTENTION seam). This path is reachable from THIS finally: landingRowSet is
    // set right before the LANDING write, so a foreign-dirt that breaks the LANDING set-state AND
    // persists through the demote makes releaseMutexIfHeld throw HERE. A throw in a finally would
    // skip dequeueQueueIfHeld (violating its own "a raw throw must never leave a dead FIFO entry"
    // invariant) and MASK the original error, so record the demote failure and continue — the
    // dequeue must still run and the original throw must still surface.
    // plan 5736: a keepQueue halt (QUEUE_WAIT, QUEUE_AT_HEAD, a lost merge-push race) keeps its
    // slot — emitSeam already demoted the row; every other exit path releases here.
    if (!haltInFlight?.keepQueue) releaseHeldSlotBestEffort(state, 'finally backstop'); // covers a throw between the LANDING write and its release; a raw throw must never leave a dead FIFO entry (plan 504)
  }
}

/** Deploy-check phase in the file header's five-phase landing sequence. */
// plan 3961 T2.8: the deploy step (the hosting-provider IO and checkDeploy) is the ONE `postMerge`
// registry entry, `deploy`, in scripts/project/deploy.mjs. Without `--deploy` it only reads the
// deploy status; plan 5282: tests before a deploy run only when the operator passes `--test` with
// `--deploy` (`ctx.a.deployTest`), never by default. NOT bestEffort, so a failing deploy still
// aborts the land via the entry's own emitSeam call (emitSeam throws a SeamExit, plan 5736).
async function phaseDeployCheck(ctx) {
  await runStepRegistry(ctx.landRegistry.postMerge, ctx);
}

/** Close-out phase in the file header's five-phase landing sequence. */
async function phaseCloseOut(ctx) {
  const D = landDeps();
  const { MAIN, wtPath, state } = ctx;

  const carryForwards = D.spine.readCarryForwards(wtPath, state);
  D.spine.stepLog(state, 'close-out: archive and board sealed into the merge');
  D.spine.closeOut(MAIN, state, carryForwards);
  D.spine.stepLog(state, 'close-out: complete');
  await runStepRegistry(ctx.landRegistry.closeOutExtras, ctx, { bestEffort: true });
}

/** Teardown phase in the file header's five-phase landing sequence. */
async function phaseTeardown(ctx) {
  const D = landDeps();
  const { finishTeardown, state } = ctx;

  // test-only fault injection (plan 1866): a throw AFTER the land fully completed but
  // BEFORE teardown — proves the catch below still finishes teardown (the merge is
  // irreversible-forward, so a late-step throw must never strand the worktree dir).
  // DW_TEST_THROW, read by the dry group: inert on a real land.
  D.dry.throwAt('preteardown');
  finishTeardown();
  D.spine.stepLog(state, 'teardown: complete — land finished');
  // test-only fault injection (plan 674): a throw AFTER the land fully completed (merge +
  // close-out + teardown) must be reported as SUCCESS (exit 0, errors surfaced), never a
  // CRASH / exit 255. DW_TEST_THROW, read by the dry group: inert on a real land.
  D.dry.throwAt('postland');
}

// plan 5282 (review e4618e): a CLOUD land of a /cloud-land hand-off that halts on a merge conflict
// flips the plan to `landCloudExec: false` (cloud-land-lib's stampCloudWontLandOnConflict, written
// through edit-plan.mjs, the same writer the hand-off stamps `true` with), so the cloud drains stop
// re-admitting a land that conflicts on every pass and the board shows it land-only for a local
// session. Called right before a conflict's LAND_BLOCKED emitSeam: the pre-queue merge test below,
// and the head merge's conflict branch in lane-merge.mjs. A LOCAL land returns ''
// at once and reads nothing. Never throws; returns the sentence the caller appends to its halt
// reason ('' when nothing was stamped). DRY: DW_FAKE_CLOUD_HANDOFF=1 stands in a complete
// hand-off for the plan (honoured ONLY under --dry-run); without it a dry run reads no plan and
// stamps nothing.
export function stampCloudConflictLandOnly(state, MAIN, slug, branch) {
  const D = landDeps();
  if (!D.L.isCloudLand()) return '';
  let io = null;
  const plansIo = () => (io ??= currentPlanIo(MAIN));
  const lsPlans = () => plansIo().list('docs/superpowers/plans', { recursive: true }).join('\n');
  const fakeHandoff = D.env.DRY && D.dry.cloudHandoff() === '1';
  let planIds = state.batch?.manifest?.members;
  if (!planIds) {
    let id = D.L.planIdForSlug(slug, '');
    if (!id && !D.env.DRY) {
      try {
        id = D.L.planIdForSlug(slug, lsPlans());
      } catch {
        id = null;
      }
    }
    planIds = id ? [id] : [];
  }
  const readPlan = (id) => {
    if (D.env.DRY) {
      if (!fakeHandoff) return '';
      const headSha = '<dry-sha>';
      return applyHandoff(D.dry.cloudHandoffPlan(id, branch), {
        note: renderHandoffNote({
          iso: '<iso>',
          branch,
          headSha,
          verdict: 'PASS',
          env: 'full',
          handoffNumber: 1,
        }),
        env: 'full',
        headSha,
      });
    }
    const rel = D.L.resolvePlanRelById(lsPlans(), id);
    if (!rel) throw new Error(`plan ${id} not found under docs/superpowers/plans on origin/master`);
    return plansIo().read(rel);
  };
  const editPlan = (id, edit) =>
    D.spawn.node(
      'edit-plan.mjs',
      id,
      '--find',
      edit.find,
      '--replace',
      edit.replace,
      '--message',
      `${id}: cloud land of ${branch} hit a merge conflict, landCloudExec: false (land it locally)`,
    );
  const r = stampCloudWontLandOnConflict({ cloud: true, planIds, readPlan, editPlan });
  for (const f of r.failed) {
    process.stdout.write(
      `done-worktree: could not stamp plan ${f.id} landCloudExec: false after the cloud merge ` +
        `conflict (${f.error}). A cloud drain may re-admit it; stamp it by hand with edit-plan.mjs.\n`,
    );
  }
  if (!r.stamped.length) return '';
  process.stdout.write(
    `done-worktree: cloud merge conflict: stamped landCloudExec: false on ${r.stamped.join(', ')} ` +
      '(the cloud drains stop re-admitting it; it now shows as land-only on the board).\n',
  );
  return (
    `\nThis was a cloud land of a /cloud-land hand-off, so plan(s) ${r.stamped.join(', ')} now carry ` +
    '`landCloudExec: false`: no cloud drain will take the land again. A LOCAL session merges ' +
    'origin/master into the branch, resolves, pushes, re-records the review and lands it.'
  );
}

// review 77671d / plan 5729: the COORD_CONTENTION halt text for a land whose one snapshot fetch
// failed (`err` is the git error, or its text). Pure.
export function mergeTestFetchFailedReason(branch, slug, err) {
  const why =
    String(err?.stderr || err?.message || err || '')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-2)
      .join(' ') || 'unknown error';
  return (
    `land snapshot: \`git fetch origin master ${branch}\` FAILED (${why}), so the land would ` +
    'have judged and merge-tested a stale origin/master and proven nothing. Nothing is held (no queue slot). ' +
    'This is git/remote contention, not a conflict: re-run the land once the remote answers: ' +
    `\`node scripts/done-worktree.mjs ${slug}\`.`
  );
}

// plan 5282 (design § 4.2): the PRE-QUEUE MERGE TEST. Before the land takes a queue slot, prove
// the pushed tip merges cleanly onto origin/master — `git merge-tree --write-tree` in the object
// database (land-lib's mergeTestOntoMaster), tree-equivalent to the merge the head will make.
// plan 5729 § Session decisions 2: it merges the two shas the land snapshot pinned
// (`snapshot.masterTip`, `snapshot.branchSha`) and fetches nothing — the snapshot's one checked
// fetch is the freshness, and its failure already halted COORD_CONTENTION. Master moving between
// the snapshot and the queue head is what plan 5398's fast-forward-only merge push and the head's
// LAND_BLOCKED cover. Optional project recovery uses an isolated checkout. An unresolved conflict
// halts LAND_BLOCKED here, naming the conflicting files and the plans that landed them, so nobody
// waits in the queue for a merge that cannot happen. Returns the master tip the test ran against.
// DRY: DW_FAKE_MERGE_TEST=conflict (+ DW_FAKE_MERGE_TEST_FILES, comma-separated) fakes a conflict;
// anything else prints the clean verdict. Honoured ONLY under --dry-run.
export function preQueueMergeTest(state, MAIN, branch, slug, opts = {}) {
  const D = landDeps();
  const { masterTip, branchSha } = state.snapshot;
  D.spine.stepLog(state, 'merge test: merging the pushed tip onto origin/master');
  const verdict = D.env.DRY
    ? D.dry.mergeTestVerdict()
    : D.landLib.mergeTestOntoMaster(MAIN, branchSha, masterTip, {
        recoverMergeTree: D.spine.recoverMergeTree,
        run: (cwd, args) => D.spawn.gitMain(cwd, args),
      });
  if (!verdict.clean) {
    // Never enqueued this invocation — but a slot retained from an earlier residency (a
    // --wait-chunk re-invoke) must not survive a halt that needs the author's work.
    try {
      D.spawn.node('landing-queue.mjs', 'dequeue', slug);
    } catch {
      /* best-effort — no slot to release is the normal case */
    }
    // Only a real content conflict (named files) makes the hand-off land-only; a merge-tree error
    // with no conflicted file is not proof the cloud can never land it.
    const landOnlyNote = verdict.files?.length
      ? stampCloudConflictLandOnly(state, MAIN, slug, branch)
      : '';
    D.spine.emitSeam(
      D.L.SEAM.LAND_BLOCKED,
      D.L.mergeTestConflictReason(branch, slug, verdict, state.lane) + landOnlyNote,
      state,
    );
  }
  process.stdout.write(
    `done-worktree: merge test clean — ${branch} merges onto origin/master` +
      `${verdict.masterTip ? ` ${String(verdict.masterTip).slice(0, 9)}` : ''} with no conflict.\n`,
  );
  preQueuePlanCheck(state, MAIN, slug, opts);
  return verdict.masterTip || null;
}

// The sealing pass at the queue head halts ARCHIVE_UNRESOLVED when the plan it must file exists
// nowhere. This asks the same question of the same listing before the land takes a queue slot, so
// nobody waits in line for that halt. Only a certain answer halts here: a read that fails or comes
// back empty decides nothing, and the check at the head still stands. Paths the plan store does not
// own (all of them when there is no store) come from the merged tree, so either side of the merge
// counts. --dry-run has no plans.
function preQueuePlanCheck(state, MAIN, slug, { readSnapshot = readPlanSnapshot } = {}) {
  const D = landDeps();
  if (D.env.DRY) return;
  let missing;
  try {
    const store = readSnapshot(MAIN);
    const plansIn = (reader) => reader.list('docs/superpowers/plans', { recursive: true });
    const merged = [state.snapshot.masterTip, state.snapshot.branchSha].flatMap((sha) => {
      if (!sha) throw new Error('no pinned tip to read');
      return plansIn(treeReaderAt(MAIN, sha));
    });
    const listed =
      store.source === 'plans'
        ? [...plansIn(store.reader), ...merged.filter((p) => !store.ownsPath(p))]
        : merged;
    if (!listed.length) return;
    missing = missingPlanToFile(listed.join('\n'), state);
  } catch {
    return;
  }
  if (!missing) return;
  try {
    D.spawn.node('landing-queue.mjs', 'dequeue', slug);
  } catch {
    /* best-effort — no slot to release is the normal case */
  }
  haltArchiveUnresolved(MAIN, state, missing, CLOSE_OUT_PHASE.CANDIDATE);
}

// plan 5741 task 2 (S6): the plans whose claim this land releases after the merge — the batch
// manifest's members, or the one plan the slug names. The snapshot reads each claim sha once;
// an id that cannot be derived (or an already-closed batch with no manifest) contributes none.
function landClaimPlanIds(MAIN, slug) {
  const D = landDeps();
  if (D.claimPlanLib.isBatchSlug(slug)) {
    const manifest = readBatchManifest(MAIN, slug);
    return manifest ? (manifest.members || []).map(String) : [];
  }
  const pid = landPlanIdForSlug(MAIN, slug);
  return pid ? [String(pid)] : [];
}

// plan 5729: take the land snapshot (land-snapshot.mjs) — ONE checked fetch, both tips pinned,
// the typed base, the diff and the policy at masterTip — store it on `state` NON-ENUMERABLE (the
// seam-halt dump walks state's own enumerable keys, and the snapshot is not land progress), and
// publish it for the land-only readers below the spine. A failed fetch halts COORD_CONTENTION
// with any retained queue slot released (nothing held; a bare re-invoke re-fetches); every other
// failure is one typed PREFLIGHT_FAIL.
function takeSnapshotOrHalt(state, MAIN, branch, slug) {
  const D = landDeps();
  D.spine.stepLog(state, 'snapshot: fetching origin master + the branch and pinning both tips');
  const r = takeLandSnapshot({ MAIN, branch, planIds: landClaimPlanIds(MAIN, slug) });
  if (!r.ok) {
    if (r.code === D.L.SEAM.COORD_CONTENTION) {
      try {
        D.spawn.node('landing-queue.mjs', 'dequeue', slug);
      } catch {
        /* best-effort — no slot to release is the normal case */
      }
      D.spine.emitSeam(r.code, mergeTestFetchFailedReason(branch, slug, r.fetchError), state);
    }
    D.spine.emitSeam(r.code, r.reason, state);
  }
  Object.defineProperty(state, 'snapshot', {
    value: r.snapshot,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  publishLandSnapshot(r.snapshot);
  return r.snapshot;
}

export async function phasePreflight() {
  const D = landDeps();
  let a;
  try {
    a = D.L.parseDoneArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return { exitCode: 2 };
  }
  // plan 665 G4.3: refuse a DETACHED --wait (non-TTY) before any work — it can complete the
  // land yet report a false exit-255 failure that drives a dangerous hand-merge (plan 662).
  // Pre-work usage refusal: no land started → nothing to record/recover.
  const waitRefusal = D.L.detachedWaitRefusal({
    wait: a.wait,
    isTTY: Boolean(process.stdout.isTTY),
    dry: D.env.DRY,
    env: process.env,
  });
  if (waitRefusal) {
    process.stderr.write(`done-worktree: ${waitRefusal}\n`);
    return { exitCode: 2 };
  }
  const MAIN = D.env.DRY ? '<main>' : D.coordGit.resolveMain();
  // plan 2697: BEFORE any land work, make sure the spine running this land is MAIN's copy and
  // not the (possibly months-old) one checked out in the worktree we were invoked from. plan
  // 4066 task 2a: maybeReexecSpineFromMain cannot MOVE into this module (Rule 3 — it spawns a
  // child process and reads import.meta.url/fileURLToPath), so it stays resident in
  // done-worktree.mjs and is reached through the container instead, at this same original call
  // site.
  // plan 5729 § Session decisions 3: settle MAIN to origin/master first, so "MAIN's copy" means
  // origin/master as fetched at the top of this land (never a halt; see settleMainBeforeReexec).
  settleMainBeforeReexec(MAIN);
  const reexecStatus = D.spine.maybeReexecSpineFromMain(MAIN);
  if (reexecStatus !== null) return { exitCode: reexecStatus };
  // plan 3225 (Fix B): a FRESH invocation whose slug's terminal sidecar shows a RECENT resumable
  // halt gets one loud, early line naming the exact `--resume <CODE>` it probably should have been.
  // Placed AFTER the plan-2697 re-exec deliberately: when a worktree's own spine copy re-execs
  // MAIN's, BOTH processes run this function, so nagging before the re-exec prints the same
  // paragraph twice (observed live while building this). It still lands well before any land work,
  // which is all the timing this needs. Warn-only and best-effort in every direction: the decider
  // is pure (staleHaltResumeNag), the sidecar read already fails safe to null, and nothing
  // downstream branches on it.
  if (!D.env.DRY) {
    const nag = D.L.staleHaltResumeNag({
      sidecar: D.spine.readResultSidecar(MAIN, a.slug),
      slug: a.slug,
      nowMs: Date.now(),
      resume: a.resume,
    });
    if (nag) process.stderr.write(`${nag}\n`);
    // plan 5397: after the re-exec too, so a re-exec'd land prints it once.
    const advisory = D.L.localWaitChunkAdvisory({
      waitChunk: a.waitChunk,
      cloud: D.L.isCloudLand(),
    });
    if (advisory) process.stderr.write(`${advisory}\n`);
  }
  // plan 674: chdir to MAIN before any further work. pickup-plan step 7 cd's the session INTO
  // .claude/worktrees/<slug>, and a session that then self-invokes the spine inherits that cwd.
  // On Windows a live process's cwd dir CANNOT be removed, so teardown step 3 left the worktree
  // dir behind AND something on the path then threw on the doomed cwd → the land COMPLETED but
  // the process exited 255 with a CRASH sidecar (the plan-665 G4 false-failure that can drive a
  // clobbering hand-merge; the 2026-06-15 plan-657 land). Running from MAIN, the worktree is
  // never this process's cwd: teardown removes it cleanly and no child spawn inherits a
  // to-be-deleted cwd. Every later step uses `-C MAIN` / `-C wtPath` / an explicit `cwd:` or a
  // MAIN-relative `scripts/…` (which resolves against MAIN's master copy — always the landed
  // version, never a stale worktree copy), so the chdir is safe. DRY's MAIN is a placeholder.
  if (!D.env.DRY) process.chdir(MAIN);
  // plan 1770: install the cloud coord-push reroute UP FRONT, before any push in the land. The spine's
  // OWN push paths — pushMaster, the worktree-branch force-push, the remote-branch delete at teardown —
  // use execFileSync/run() directly and bypass coord-git's git() reroute hook, so on a cloud checkout
  // they would still 403 on the proxy (branch deletes especially). Because the reroute installs GLOBAL
  // git config, one early call makes every subsequent push in this process (seam-routed or not) reach
  // github. Shares the SAME once-per-process latch + inner retry as the git() seam
  // (installCoordRerouteOnce), so this and the later seam-routed coord pushes neither double-install
  // nor re-probe. No-op off-cloud; never throws. Uses the shared default logger (console.error →
  // stderr), not a second copy.
  if (!D.env.DRY) D.ensureCoordReroute.installCoordRerouteOnce(MAIN);
  // plan 2218: idle sweep — retry (once each, no storm) any worktree dirs a prior
  // teardown deferred as locked. Runs BEFORE this land's own work, at a natural
  // idle-ish moment when the prior locker (a dead session's handles) is normally gone.
  // Best-effort (runSweepAndReport never throws). The worktree being landed here is
  // protected by the sweep's RECREATED=LIVE age check — and the one same-slug marker
  // case (a prior COMPLETED land whose teardown deferred this very dir) is exactly a
  // removal that SHOULD finish, after which resolveWorktree's "not found" correctly
  // routes to the already-landed recovery path.
  // plan 3375: --finish-close-out returns HERE, one line before resolveWorktree — which is the
  // exact call that makes a bare re-invoke impossible once the worktree is gone (it reads this
  // checkout's `git worktree list` and throws `worktree for slug "…" not found`). A resumed
  // close-out needs no worktree, runs no gate, and never merges; everything it needs it reads
  // from origin. DRY has no real origin to read, so the mode is a non-dry path only.
  if (a.finishCloseOut) {
    if (D.env.DRY) {
      process.stderr.write('done-worktree: --finish-close-out is not available under --dry-run\n');
      return { exitCode: 2 };
    }
    return { exitCode: runFinishCloseOut(MAIN, a.slug) };
  }
  // Deliberately AFTER the --finish-close-out return: the deferred-worktree sweep removes
  // worktree dirs and prunes registrations, i.e. it MUTATES exactly the local state
  // gatherCloseOutFacts is about to read. A resume must observe where the dead land actually
  // stopped, not a state this invocation just changed underneath it (gpt-review).
  if (!D.env.DRY) D.sweepDeferredWorktrees.runSweepAndReport(MAIN, 'done-worktree');
  const { wtPath, branch } = resolveWorktree(a.slug);
  // plan 1605: canonicalSlugFromBranch (defined above resolveWorktree) is the fix — every
  // consumer below MUST use `slug`, never `a.slug` (the raw, possibly Windows-truncated CLI
  // argument); a single missed consumer reproduces the "row not found" crash one layer deeper
  // (plan 1278 landing incident).
  const slug = canonicalSlugFromBranch(branch);
  const state = {
    slug,
    branch,
    main: MAIN, // plan 665 G4: resolve the `.scratch` sidecar dir without re-resolving in helpers
    wtPath, // named in formatReport's honest-teardown line when teardown is incomplete
    // plan 4816: the per-invocation id the result sidecar and the land log name.
    landId: D.env.landInvocationId || randomUUID(),
    lane: null,
    landingRowSet: false,
    landingRowReleased: false,
    queued: false, // plan 504: holds a FIFO landing-queue slot
    dequeued: false,
    claimReleased: false,
    closedOut: false, // plan 674: close-out committed+pushed → land irreversibly complete (landFullyCompleted)
    mergeSha: null,
    deployStatus: null,
    planArchived: null,
    heartbeatReparked: null, // plan 1329: basename of a heartbeat plan re-filed to waiting-date/ (not archived)
    promoted: [],
    promotedToPending: [], // plan 3975: unblocked but not specced — parked in pending-approval/
    promotedToOperator: [], // plan 3975: specced but a ready/ gate failed — parked in waiting-operator/
    newPlans: [],
    legacyReadyMints: [], // plan 1419: titles carrying a retired legacy (ready) bullet token
    carryForwardsSkipped: [], // plan 665 G2: carry-forwards a prior interrupted close-out already filed
    killed: 0,
    memory: { moved: 0, dup: 0, diverged: 0 },
    toreDown: false, // plan 1866: teardown ran (normal path) — the catch must not re-run it

    decision: a.decision,
    wait: a.wait, // plan 665 G3: the --wait mode flag
    carryforwardDefer: a.carryforwardDefer, // plan 629: auto-defer ambiguous carry-forwards (drain)
    date: D.env.DRY
      ? '<date>'
      : D.spawn.run('node', ['-e', 'process.stdout.write(new Date().toISOString().slice(0,10))']),
    host: D.env.DRY ? '<host>' : D.spawn.run('hostname'),
    // plan 2414: the queue's `session` cell — the same shared resolver claim-plan.mjs uses for
    // its session identity, so "the demoter and the head belong to the same session" means the
    // same live agent session. Absent (headless invocation) → the CLI's own `?` sentinel, which
    // demoteVerdict never treats as a match.
    session: D.env.DRY ? '<session>' : D.coordSessionId.coordinationSessionId() || '?',
    batch: null, // plan 1364 Ship 3: { manifest, dispositions? } for a batch land; null = single-plan
  };
  if (!D.env.DRY) D.spine.stampStepLogClock(); // plan 1653: land-progress heartbeat clock (see stepLog)

  // plan 1866: the ONE teardown-completion sequence (narrate → teardown → toreDown flag),
  // shared by the normal path and the catch's post-land-failure recovery so the two call
  // sites can never drift (review finding on this plan's own diff). The recovery variant
  // is tryStep-wrapped: by then an error is already recorded and a second failure must
  // only add a teardownError, never crash the SUCCESS fall-through.
  const finishTeardown = ({ viaCatch = false } = {}) => {
    D.spine.stepLog(
      state,
      viaCatch
        ? 'teardown (after post-land failure): killing dev servers + removing the worktree'
        : 'teardown: killing dev servers + removing the worktree',
    );
    if (viaCatch)
      D.spine.tryStep(state, 'teardown-after-post-land-failure', () =>
        teardown(MAIN, wtPath, branch, state),
      );
    else teardown(MAIN, wtPath, branch, state);
    state.toreDown = true;
  };

  // plan 5729: the land snapshot, taken once, after the worktree/branch resolve (the re-exec'd
  // child is the process that takes it) and before the first consumer below.
  takeSnapshotOrHalt(state, MAIN, branch, slug);

  // plan 1364 Ship 3 / plan 5741 task 4: batch detection — by the member CLAIMS (every live claim
  // whose `batch` field names this slug; readBatchManifest), never slug-parsing alone. A
  // `batch-`-prefixed slug with live member claims is a batch land; one with NONE is either
  // (a) nothing to land (its members were released or never claimed — hard error) or (b) a bare
  // re-invoke of an ALREADY-LANDED batch whose post-merge release ended the member claims —
  // proven via isBranchAlreadyLanded, the SAME ground-truth probe the rest of main() uses for the
  // single-plan "only bookkeeping remains" fast path. (b) must NOT hard-error: a re-invoke that
  // crashed after the merge has to reach the close-out (or its bookkeeping) cleanly.
  if (D.claimPlanLib.isBatchSlug(slug)) {
    const manifest = readBatchManifest(MAIN, slug);
    if (manifest) {
      state.batch = { manifest };
      // plan 1329: refuse a batch land whose manifest contains a heartbeat plan. The batch
      // close-out archives EVERY member (archiveBatchMembers), and the plan-1329 re-file branch
      // lives ONLY in the single-plan closeOutSingle path — so a batched heartbeat would be
      // permanently archived, silently killing its recurring cadence and reintroducing the exact
      // archive-consistency-lint bug this plan fixes. Fail HERE, before the merge (no stranding);
      // land the heartbeat singly. DRY has no real plan files to read, so skip (guarded below).
      if (!D.env.DRY) {
        const planIo = currentPlanIo(MAIN);
        const lsPlans = planIo.list('docs/superpowers/plans', { recursive: true }).join('\n');
        const idx = D.L.buildPlanIdIndex(lsPlans, manifest.members);
        // plan 1454 (LANDING moved onto the member claims in plan 5741 task 4; the representative
        // row now only names the row the close-out removes): the batch's LANDING board marker lived
        // on a representative MEMBER row — claim-plan.mjs batch creates member-keyed rows (never a batch-slug
        // row) and board.mjs's LANDING set-state is deliberately strict (throws "row not
        // found" rather than silently drop the cross-session mutex marker). Resolve the first
        // member whose board row slug is recoverable; the LANDING acquire + its demote twin
        // target it (landingBoardSlug), falling back to the batch slug only if none resolves.
        //
        // plan 1478 (belt-and-suspenders): gate the representative on real board-row PRESENCE,
        // not merely on the plan FILE resolving. `claim-plan.mjs derail` is now the source-of-
        // truth reconcile that drops a mid-train derailed member from the manifest — so a
        // reconciled derail never reaches here. But if a derail bug elsewhere ever leaves a
        // member in the manifest whose board row was already removed, the pre-1478 code picked
        // that member (its re-parked file still resolves a slug) and fed the strict LANDING
        // set-state a rowless slug → the "row not found" crash that lost the queue slot. Skip
        // such stale members here + warn LOUDLY (the mismatch is a derail that did not reconcile
        // the manifest); the close-out's archiveBatchMembers then dispositions them
        // (reparked-skipped). This is a cheap guard, NOT full Option B — the real fix is derail.
        // loadCoordConfig(MAIN) cannot change within one done-worktree invocation — resolve the
        // board path ONCE and reuse it below (both here and the all-rowless error message).
        const boardFileRel = planIo.config().paths.boardFile;
        const boardContent = planIo.read(boardFileRel);
        const { landingRowSlug, staleMembers } = resolveBatchLandingRow(
          manifest.members,
          idx,
          boardContent,
        );
        state.batch.landingRowSlug = landingRowSlug;
        if (staleMembers.length) {
          const detail = staleMembers.map((m) => `${m.id} (row ${m.rowSlug})`).join(', ');
          process.stderr.write(
            `done-worktree: WARNING — batch "${slug}": ${staleMembers.length} member(s) ` +
              `[${detail}] hold this batch's claim but have NO board row under their current ` +
              `basename slug OR their plan id (a rename-desynced row would have matched by id, ` +
              `plan 1801). A derail releases the member's claim, so this is a board row lost ` +
              `some other way — run \`node scripts/claim-plan.mjs derail <id>\` for each if the ` +
              `member should leave the batch. Skipping them for the LANDING representative and ` +
              `letting the close-out disposition them; the land proceeds for the surviving members.\n`,
          );
          (state.teardownErrors ||= []).push(
            `batch ${slug}: member(s) [${detail}] hold the batch claim but had no board row under ` +
              `basename slug or plan id (\`claim-plan.mjs derail <id>\` to drop one, plan 1478/1801); ` +
              `skipped for LANDING + left to the close-out.`,
          );
        }
        // plan 5741 task 4: the batch's LANDING is each member's CLAIM state (queue.mjs
        // setLandClaimStates), so a batch whose members lost their board rows no longer cannot land;
        // the representative row above only names the row the close-out removes.
        const hb = manifest.members.filter((id) => {
          const rec = idx.get(String(id));
          const rel = rec && rec.live;
          return rel && planIo.exists(rel) && D.L.readHeartbeatDays(planIo.read(rel));
        });
        if (hb.length) {
          throw new Error(
            `done-worktree: batch "${slug}" contains heartbeat plan(s) ${hb.join(', ')} — a heartbeat ` +
              `(frontmatter \`heartbeat: <days>\`) re-files to waiting-date/ on land and must NOT be batched ` +
              `(the batch close-out would archive it, killing its recurring cadence — plan 1329). Derail it ` +
              `from the batch (\`claim-plan.mjs derail <id>\`) and land it singly.`,
          );
        }
      }
    } else if (isBranchAlreadyLanded(state)) {
      // plan 5741 task 4: a re-invoke after the merge. This land's post-merge release already
      // ended the member claims, so the members are read off those RELEASED claims. While any of
      // them is still un-archived, the close-out did not finish: run it again over them (it is
      // idempotent per member — an archived one dispositions as already-archived). When every
      // one is archived (or none is found), only the old bookkeeping recovery remains.
      const released = D.env.DRY ? null : readBatchManifest(MAIN, slug, { released: true });
      if (released && !batchMembersAllArchived(MAIN, released.members)) {
        state.batch = { manifest: released, membersReleased: true };
      } else {
        state.batch = recoverBatchStateFromPriorSidecar(D.spine.readResultSidecar(MAIN, slug));
      }
    } else {
      throw new Error(
        `done-worktree: batch slug "${slug}" — no live claim names this batch. A batch claim ` +
          `(\`claim-plan.mjs batch\`) records the batch in every member's claim, and this branch ` +
          `is NOT yet merged to origin/master, so there is nothing of this batch's to land: its ` +
          `members were released or never claimed. Check \`claim-plan.mjs status <id>\` for each ` +
          `member before proceeding.`,
      );
    }
  }

  // 1. PREFLIGHT
  D.spine.stepLog(state, 'preflight: checking the worktree branch is landable');
  const pf = preflight(wtPath, branch, state);
  if (pf) D.spine.emitSeam(pf.code, pf.reason, state);

  // lane + seed scope (plan 1300: the seed scope — global (core-noun-ok: names the real config-seam concept — seedShardDir/seedLaneFile — this locks on)
  // for a monolith/manifest touch, the exact record shard set otherwise — so (core-noun-ok: names the real config-seam concept — seedShardDir/seedLaneFile — this locks on)
  // the scope now only decides the lane and the LANDING row (plan 5398 dropped the lock that serialized on it); (core-noun-ok: names the real mutationBanner label this mutex gates on)
  // plan 1867: record-sharded derived data (render-fingerprints / render-store) (core-noun-ok: names the real derivedShardDirs store basenames this scope covers)
  // joins the same scope, and the append-only observations logs are global-on-touch)
  // plan 5729: the snapshot's diff (base..branchSha), never a re-derived `origin/master...HEAD`.
  const changed = [...state.snapshot.changedFiles];
  // plan 3961 T2 review round 2 (90ea7b reversed / 12tht80 / 1obyck3 / 1ndzjh3 / e8d5pn): land
  // policy is read from the MAIN checkout, never from the branch under land — a branch that ships
  // its own `land.*` policy (e.g. handoffLayout, which decides whether the mandatory
  // CONCLUSION_REVIEW / WIKI_CHECKPOINT seams run at all) must not get to choose the gates that (core-noun-ok: names the real registered seam codes)
  // judge it. The round-1 worktree-first read let it do exactly that, and its `existsSync(wtPath)`
  // fallback tested the DIRECTORY, not whether a coord.config.json lived in it, and was captured
  // before the queue-head rebase and reused unchanged. Accepted consequence: a branch that ADDS
  // new land policy does not see that policy on its own land — it applies from the next land
  // onward. That is the safe direction.
  // plan 5729: and since 5729 not from MAIN's working tree either (MAIN can lag origin): the
  // snapshot's policy, read at the fetched masterTip. A shallow copy, so the DRY overrides below
  // never write into the frozen snapshot.
  const cfg = { ...state.snapshot.policy };
  // DRY's synthetic `<main>` has no coord.config.json, so its layout falls back to 'single' and
  // cannot reach layout-gated seams (2.672 CONCLUSION_REVIEW / 2.68 WIKI_CHECKPOINT). The `DRY &&` (core-noun-ok: names the real registered seam codes)
  // guard is load-bearing: this variable disables both land gates, so it must be unreachable on a
  // real land.
  if (D.env.DRY && D.dry.handoffLayout() !== undefined) {
    cfg.handoffLayout = D.dry.handoffLayout();
  }
  // plan 4071 wave 2.0: `shardIdPattern` has the SAME "DRY's synthetic `<main>` has no
  // coord.config.json" problem as handoffLayout just above, but plan 4071 makes it bite for the
  // first time — before this plan, coord-config.mjs's DEFAULTS.shardIdPattern WAS the project's
  // literal, so the bare-defaults fallback under DRY happened to already carry the right value.
  // Now that the core default is project-neutral (null), a DRY land needs the REAL project's row
  // to recognize a sharded data file at all (the scope, status-flip and review seams below
  // all key off `cfg.shardIdPattern`). Two layers, same shape as DW_FAKE_HANDOFF_LAYOUT +
  // the worktreeMemoryReclaimScript precedent below:
  //   1. DW_FAKE_SHARD_ID_PATTERN, when set, wins outright — a test fixture that wants full
  //      hermeticity (never depending on whatever a real MAIN checkout's coord.config.json
  //      happens to carry at the moment the test runs — e.g. a plan not yet landed to master)
  //      states its own pattern explicitly, exactly like the sibling DW_FAKE_SEED_SHARD_DIR
  //      override already does for the sibling key (core-noun-ok: names the real env-var
  //      identifier, which is the whole point of the cross-reference).
  //   2. Otherwise it reads through the ACTUAL resolveMain() — a real git sandbox built with its
  //      own coord.config.json (the land-parity harness) or, once this plan lands, the real MAIN
  //      — swallowed to null on any resolution failure (a detached/non-git MAIN) rather than
  //      failing preflight, the same safe-null posture worktreeMemoryReclaimScript already uses.
  if (D.env.DRY && D.dry.shardIdPattern() !== undefined) {
    cfg.shardIdPattern = D.dry.shardIdPattern();
  } else if (D.env.DRY) {
    try {
      cfg.shardIdPattern = D.coordConfig.loadCoordConfig(D.coordGit.resolveMain()).shardIdPattern;
    } catch {
      cfg.shardIdPattern = null;
    }
  }
  // plan 3961 T2 review round 3 (fix 1a, keys af2308/816457/a6cc84): the memory-reclaim
  // teardown step used to re-resolve `resolveMain()` + `loadCoordConfig()` for itself, INSIDE
  // teardown() — which runs after opportunisticFfMain has already fast-forwarded MAIN over the
  // just-merged branch, so that read picked up the BRANCH's own coord.config.json, not the
  // pre-land one, defeating the round-2 rule right above (same rule, different site). Resolve
  // the value ONCE here — this is that same round-2 pre-land `cfg`, read before any merge — and
  // carry it on `state` for teardown to read back. Under `--dry-run`, `cfg` above came from the
  // `'<main>'` sentinel (no coord.config.json on disk), but the parity goldens DO carry this
  // step's real script path (`DRY pwsh -NoProfile -File <home>/.claude/scripts/
  // reclaim-worktree-memory.ps1 …`), so DRY reads through a FRESH resolveMain() instead of
  // `cfg` to keep them byte-identical. A throw either way (a detached MAIN, which
  // resolveMain() rejects — the second defect this fix closes: the step used to go silently
  // missing there via tryStep's swallow) yields null rather than failing preflight — the
  // reclaim step has always been best-effort.
  // plan 3961 T2 review round 4: ONE `Object.defineProperty` call at the real computed value,
  // not a placeholder-then-assign pair (a fragile earlier shape whose non-enumerability only
  // survived because a later plain `=` assignment to an existing property inherits the
  // property's own descriptor — a future edit that dropped the placeholder as "inert init"
  // would have turned this field ordinary-enumerable with nothing to catch it). Declared
  // NON-ENUMERABLE deliberately: emitSeam's seam-halt dump (`JSON.stringify({ code, reason,
  // state })`, what every parity golden's `"state": {...}` block captures) walks state's OWN
  // ENUMERABLE keys, so an enumerable field here would appear in goldens that have nothing to
  // do with teardown or the reclaim step.
  Object.defineProperty(state, 'worktreeMemoryReclaimScript', {
    value: (() => {
      try {
        return D.env.DRY
          ? D.coordConfig.loadCoordConfig(D.coordGit.resolveMain()).land.worktreeMemoryReclaimScript
          : cfg.land.worktreeMemoryReclaimScript;
      } catch {
        return null;
      }
    })(),
    writable: true,
    enumerable: false,
    configurable: true,
  });
  // plan 3961 T1d: the land's handle on the extension-point registries, built once here, above
  // every seam below.
  const landRegistry = await D.spine.landRegistries(MAIN, wtPath);
  const { seedLaneFile, seedShardDir } = seedLaneInputs(cfg, {
    seedPath: D.dry.seedPath,
    seedShardDir: D.dry.seedShardDir,
  });
  state.seedScope = D.L.seedScopeOf(changed, seedLaneFile, seedShardDir, {
    shardDirs: cfg.derivedShardDirs,
    globalFiles: cfg.derivedGlobalFiles,
    // plan 3960 cluster-1 review fix: without these two, seedScopeOf silently fell back to its (core-noun-ok: names the real function this config feeds)
    // own module-load-time defaults (coord-config.mjs's static DEFAULTS, never this repo's
    // loaded coord.config.json) for shardIdPattern/scopeMaxKeys — the seam those two config keys
    // exist for was inert. cfg is the ACTUAL loaded config a few lines above; vetapp's own (core-noun-ok: names the real function this config feeds)
    // coord.config.json sets neither key, so this is byte-identical to before this fix.
    maxRecords: cfg.scopeMaxKeys,
    shardIdPattern: cfg.shardIdPattern,
  });
  state.lane = state.seedScope === null ? D.L.FREE_LANE : D.L.EXCLUSIVE_LANE;
  // plan 5897: ADVISORY only (print, never halt; no new gate). A YES plan whose diff touches no
  // project-data write and carries no run-phase stamp will have its dependents parked by the close-out.
  // plan 8300: a batch is judged per member, on the commits that name it.
  if (!D.env.DRY) {
    try {
      const shared = { changed, seedShardDir, wtPath };
      let warnings;
      if (state.batch) {
        const store = readPlanSnapshot(MAIN);
        warnings = batchMemberAdvisories({
          members: state.batch.manifest?.members,
          readPlanText: (id) => store.readPlan(id)?.text ?? null,
          advise: D.spine.seedPhaseAdvisory,
          shared,
        });
      } else {
        const planId = D.L.planIdForSlug(slug, '');
        const plan = planId ? readPlanSnapshot(MAIN).readPlan(planId) : null;
        const planText = plan?.text ?? null;
        warnings = [D.spine.seedPhaseAdvisory({ ...shared, planText, planId })];
      }
      for (const warning of warnings) if (warning) process.stderr.write(`${warning}\n`);
    } catch {
      // advisory read: a store hiccup must never touch the land
    }
  }

  // A seam is skipped when the agent re-invokes `--resume <CODE>` for it — i.e.
  // it already did the human/LLM thing (ran review, resolved a conflict, took an
  // operator decision) and is continuing past that exact fork.
  const resumedPast = (code) => a.resume === code;

  const alreadyLanded = isBranchAlreadyLanded(state);

  // 2.5 REVIEW SEAM (pre-mutex — halting here costs nothing). plan 5742 B1: the review RECORD on
  // refs/heads/coord/reviews is read ONCE here (recordedReviewRecord, memoised on `state`): its
  // currency against the snapshot's merge-base..tip key feeds this seam, the findings gate (2.55)
  // and the marker-status table; its method receipt feeds the provenance log line below. A store
  // read that FAILED (origin unreachable, a malformed record) is never "no review": it halts here.
  // There is no repin and no rework arm for this family: a pure rebase or a merge of origin/master
  // leaves the key unchanged, and a commit that changes reviewable content changes it.
  // plan 5742 S16: there is NO --resume skip either (like the findings gate below): a resumed land
  // with no current record halts REVIEW_NEEDED again; the way through is to record the review.
  // plan 5729: the pinned snapshot sha (preflight proved the worktree HEAD equals it). plan 5282:
  // nothing on the spine moves HEAD after this (no rebase, no sync push), so it is also the tip the
  // merge test proves and the merge pins; the merge site refuses any other HEAD.
  state.preflightTip = state.snapshot.branchSha || null;
  const reviewRecord = !alreadyLanded ? recordedReviewRecord(MAIN, slug, state) : null;
  if (reviewRecord?.seamFault)
    D.spine.emitSeam(reviewRecord.seamFault.code, reviewRecord.seamFault.reason, state);
  const reviewMarker = reviewRecord ? currentReviewVerdict(MAIN, slug, state) : null;
  const recordedVerdict = reviewMarker ? reviewMarker.verdict : null;
  if (!alreadyLanded) {
    D.spine.stepLog(state, 'review seam: checking the recorded review verdict');
    const rs = landSeamCheck(landRegistry, 'review-marker', {
      changed,
      recordedVerdict,
      reviewRecord,
    });
    if (rs) {
      // plan 2086: name every marker's own state (the Review row now reports from the record).
      emitSeamWithMarkerTable(rs.code, rs.reason, MAIN, slug, wtPath, cfg.handoffLayout, state);
    }
    // plan 2162: seam CLEARED with a recorded verdict — surface HOW the review ran so a
    // substitute pass (or an undeclared-provenance record) is visible in the land log, not
    // silently accepted as if it were a full fan-out. Never gates — visibility only.
    // console.log, NOT stepLog, so it lands on the durable land output and shows in --dry-run
    // (stepLog is stderr + dry-noop).
    if (!rs && recordedVerdict) {
      const prov = reviewMarker && reviewMarker.detail;
      console.log(
        `done-worktree: review seam cleared — verdict ${recordedVerdict}, ${prov ? `provenance ${prov}` : D.L.REVIEW_PROVENANCE_UNDECLARED}`,
      );
    }
  }

  // 2.55 FINDINGS GATE (plan 1205) — pre-merge, pre-mutex. Every finding on the review record
  // that is current for the tip must be dispositioned — filed as a plan (machine-verified against
  // the current plans authority), fixed in-diff, or consciously waved (--wontfix, reason required).
  // Closes the "pre-existing, I'll skip it" escape (operator directive 2026-06-30): a known bug CAN
  // land, but only once a plan is filed for it. There is NO --resume skip — the way through is to
  // disposition each finding (record-review disposition …) then re-invoke (bare); the gate re-reads
  // the record. plan 5742 B1: the record's findings, from the same one read the review seam used
  // (currency decided once); a stale or absent record gates nothing here (REVIEW_NEEDED owns it).
  if (!alreadyLanded) {
    D.spine.stepLog(state, 'findings gate: checking findings dispositions');
    const fg = landSeamCheck(landRegistry, 'findings-open', {
      reviewRecord,
      planExists: planExistsChecker(wtPath),
    });
    if (fg) D.spine.emitSeam(fg.code, fg.reason, state);
  }

  // ── SEED GATE VIEWS (contextExtras registry entry, plan 4042 T1 tail) ───────────────────── (core-noun-ok: is the real contextExtras entry name this describes)
  // The shard-surface detector, the merge-base resolve, and the two shard views, run by the
  // project's `contextExtras` entry and merged into ctx for the seams below. Its unresolved
  // merge-base seam is a data guard, not a test (plan 5282).
  if (!alreadyLanded)
    D.spine.stepLog(
      state,
      `context extras: ${landRegistry.contextExtras.map((x) => x.name).join(', ') || 'none registered'}`,
    );
  const { shardsInDiff, seedGateBase, seedGateHead } = runContextExtras(
    landRegistry.contextExtras,
    {
      DRY: D.env.DRY,
      changed,
      seedShardDir,
      seedLaneFile,
      alreadyLanded,
      resumedPast,
      state,
      wtPath,
      shardIdPattern: cfg.shardIdPattern,
    },
    changed,
  );

  // NOTE (plan 3499 D0): these seam NUMBERS (2.67 / 2.672 / 2.68) are NAMES, not an execution
  // order — they are the --resume <CODE> vocabulary and appear in the runbooks.
  // plan 4056's SEAM FOLD. The three paperwork seams below used to be run by hand-written
  // orchestration (land-gate-seed.mjs's `runStatusFlipAndConclusionReviewGates` and (core-noun-ok: names the real (now-deleted) functions this replaced)
  // `runWikiGrowthCheckpointGate`, both now deleted) that re-spelled the same seven-step shape (core-noun-ok: names the real (now-deleted) functions this replaced)
  // around a registered seam's one-line `check`. That shape is `runLandSeamStep`, and each seam
  // declares what it used to have spelled for it: its guard (`applies`), its `--resume` code
  // (`seamCode`) and, where a recorded marker can satisfy it, its `markerFamily`. Same order, same
  // conditions, same seam codes/message text, same --resume vocabulary.
  //
  // ONE ctx, built once and shared by all three, so no seam can be handed a narrower view of the
  // land than its siblings; each entry's own `check` projects what it needs out of it, and the
  // driver publishes the marker it found on `ctx.seamMarker` for that check to read.
  //
  // plan 4066 task 3 (finding `92nebq`): the THREE calls below into `runLandSeamStep`, one per
  // seam, are now ONE call into `runLandSeamPhase`, which iterates the registry instead of naming
  // each seam here — done-worktree.test.mjs's cross-point execution-order pin now reads that one
  // call site instead of three (see its own header for the migration).
  const seamStepCtx = {
    DRY: D.env.DRY,
    alreadyLanded,
    shardsInDiff,
    resumedPast,
    state,
    wtPath,
    MAIN,
    slug,
    changed,
    seedGateBase,
    seedGateHead,
    shardIdPattern: cfg.shardIdPattern,
    seedLaneFile,
    handoffLayout: cfg.handoffLayout,
    worldClaimFields: cfg.land.worldClaimFields,
  };

  // plan 4066 task 3 (finding `92nebq`): the SEAM FOLD — the paperwork seams below used to be
  // three near-identical NAMED calls here.
  // `runLandSeamPhase` drives every registered seam that declares a `seamCode` (see its own header
  // for that predicate and for why `review-marker`/`findings-open` above are NOT admitted here),
  // in the registry's own order:
  //
  // 2.67 STATUS-FLIP CONSISTENCY GATE (plan 1074) — a seed diff that flips a record across the (core-noun-ok: is the real registered seam name and step number)
  //   active/closed line must carry the rationale the provenance rule demands. The degenerate
  //   member of the fold: no marker satisfies it, so it halts bare.
  // 2.672 CONCLUSION-REVIEW GATE (plan 2033) — a seed diff that OVERWRITES an established (core-noun-ok: is the real registered seam name and step number)
  //   world-claim field must carry a current UPHELD conclusion record on coord/reviews.
  // 2.68 WIKI GROWTH CHECKPOINT (plan 1074) — a diff touching a subject the wiki owns must carry a (core-noun-ok: is the real registered seam name and step number)
  //   current WROTE or SKIP family record on coord/reviews.
  // 2.69 LIVE-CHECK (plan 4219) — ADVISORY: its `check` always clears, it only prints whether a
  //   live-check verdict is recorded (plan 5282 rule 3: a live check is a test, and no test stops
  //   a land). spine.test.mjs pins that it stays advisory.
  //
  // Same order, same conditions, same seam codes/message text, same --resume vocabulary as the
  // three hand-written calls this replaces — every seam's own `applies`/`check` is unchanged, only
  // the call is now generic.
  if (!alreadyLanded) D.spine.stepLog(state, 'readiness seams: checking the registered seams');
  runLandSeamPhase(landRegistry, seamStepCtx);

  // plan 5282: the PRE-QUEUE MERGE TEST against freshly fetched origin/master.
  // Skipped for a branch already on master (only bookkeeping
  // remains — the merge step re-detects it and skips the re-merge).
  if (!alreadyLanded) {
    preQueueMergeTest(state, MAIN, branch, slug);
  }

  return {
    a,
    MAIN,
    wtPath,
    branch,
    slug,
    state,
    finishTeardown,
    changed,
    cfg,
    resumedPast,
    alreadyLanded,
    landRegistry,
  };
}
