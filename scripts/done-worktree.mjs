#!/usr/bin/env node
// @ts-check
// scripts/done-worktree.mjs (plan 333)
// Single-call deterministic spine for done-worktree. One invocation runs
// preflight → lane merge → deploy check → close-out → teardown in ONE process
// and prints the step-12 report. It HALTS with `HANDOFF:<CODE>` + a nonzero
// exit ONLY at a genuine judgment fork (see done-worktree-lib.mjs SEAM/EXIT);
// the agent resolves that one thing and re-invokes with `--resume <CODE>`.
//
// Lanes (done-worktree-lib.detectLane):
//   free  (no seed)  → NO 🟢 LANDING mark; merge via
//                      pull --ff-only + merge --no-ff + push, retry on non-ff.
//   seed  (touches the sharded seed data) → LANDING on the plans' claims (an advisory
//                      cross-PC signal; plan 5398 retired the same-PC seed lock) →
//                      merge → push.
// Either lane merges only at the landing-queue head, and the merge push is a plain
// non-fast-forward refspec push, so git refuses it if master moved.
//
// HARD SAFETY INVARIANT (the "finally"): any exit while the LANDING mark is set
// — success, seam, or throw — first demotes it (the claims back to ACTIVE),
// then surfaces. Never leave 🟢 LANDING on origin. See lib.mutexHeld.
//
// --dry-run prints the command sequence it WOULD run without touching git.
// Test-only overrides (DW_FAKE_DIFF=a,b,c sets the changed-files list, …) make the dry-run
// deterministic without a scratch repo; scripts/coord/land/dry-adapters.mjs is their one reader
// (plan 5362), bound below as the `dry` container group.

import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { listTreeEntries, readBlobBuffers } from './coord/git-blob-batch.mjs';
import { pwshExe as sharedPwshExe, pwshCandidates } from './coord/pwsh-exec.mjs';
import { extractLocalImportTargets } from './coord/local-imports.mjs';
import { scanFences } from './coord/assert-doc-pointers.mjs';
import {
  readFileSync,
  lstatSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  openSync,
  writeSync,
} from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import {
  resolve as resolvePath,
  dirname as dirnamePath,
  basename as basenamePath,
  join as joinPath,
} from 'node:path';
// plan 2875 task 4 / cluster 6 (review fix): the land-time preflight and the mandatory
// pre-deploy gate's full-battery file list reuse project/battery-definitions.mjs's listScriptsTestFiles
// (listTestFiles + its isFile() guard) directly rather than re-rolling a third private copy of
// "what counts as a battery test file" — the original plan-2875 header here explained that copy
// as avoiding a mid-flight coupling to a sibling worker's file on the SAME plan (task 3, then in
// progress concurrently); that file is done now, so the coupling this comment used to warn about
// no longer applies, and the two enumerators can drift no further apart than importing one of them
// allows.
// plan 2875 delta round 3 (finding b8d981/d83dbb): boundedAppend joins the existing import — the
// SAME cap project/battery-definitions.mjs's own spawnQueuedCommand keys its output capture to, reused
// directly rather than a second hand-rolled unbounded `out += d`. Call-INTO only.
// plan 3827 operator ruling R1 (2026-09-09): `parseNodeTestFailures` no longer joins this import —
// the battery isolation recheck's failing-file localization now reads a structured reporter event
// stream (battery-ledger.mjs's `parseLedgerEvents`, imported below) instead of reconstructing a
// file from `node --test`'s own TAP/spec TEXT via this module's id-level grammar. It remains
// `project/battery-definitions.mjs`'s own internal helper — R3 hands its follow-on plan the job of
// moving THAT module onto the same structured reporter and retiring it there.
// plan 4034 T3/T4: the two LAND gates' whole-run caps are derived, not the flat BATTERIES literals
// — `pytestRunCapMs` off the admitted xdist worker count, `batteryRunCapMs` off this run's own file
// count under one queue slot's worker budget. Both live beside the numbers they are derived from
// (see that module's own "the LAND gates' whole-run caps are DERIVED" note), never re-rolled here.
// Neither is imported HERE any more: the plan-3961 carve moved both derivations out with the gates
// that spend them, so this file names them only in prose. The two gates reach them DIFFERENTLY,
// and the difference is Rule 3, not taste — scripts/project/land-gate-pytest.mjs is a project
// module and imports `pytestRunCapMs` directly; the land gates runner (deleted by plan 5282) is a CORE
// module, may import only scripts/coord/** and node: builtins, and so reads
// `D.scriptsBattery.batteryRunCapMs` off the container instead. Do not "restore" a direct
// import there: it loads fine locally and dies in the isolated-plan-repo scaffold, which runs a
// copy of this tree.
// plan 4096 T1: none of those three are imported here any more — the land spine is core and may
// not reach project/battery-definitions.mjs (this repo's battery tooling). `listScriptsTestFiles` /
// `BATTERIES` reach the core as the project plugin's `scriptsBattery` container group (with a
// no-battery default in deps.mjs; named `nightlyWindowsSuite` until plan 4096 review b1f480),
// `boundedAppend` moved to scripts/coord/bounded-append.mjs, and the one name this file still
// reads, `normalizeTargetToPosix`, moved to scripts/coord/posix-target.mjs
// (project/battery-definitions.mjs re-exports both).
// plan 4003 T1: the queue's own admission contract — `runViaTestQueue` scans for the marker
// `queued-run.mjs` writes, `TEST_SLOT_ADMITTED_MARKER`, one spelling, defined once in the queue
// module. Its own name stays only in prose here, never re-imported as a value this file no longer
// reads directly: since the plan-3961 carve `runViaTestQueue` lives in
// the land gates runner (deleted by plan 5282), and a core module may not import scripts/coord/test-queue.mjs, so
// it reads both the marker and the scanner off the container's `testQueue` group (the whole
// namespace bound below) rather than through this import. plan 4006: the scanner that recognizes
// it moved to the same module (`makeAdmissionScanner`) so a second call site
// (project/battery-definitions.mjs's spawnQueuedCommand) reuses it instead of a second hand-typed copy.
// plan 4034 T4: `perSlotWorkerBudget` joins it — the battery's derived land cap is sized off the
// worker budget ONE queue slot actually gets (plan 4003 T3's own choice, re-shipped here).
//
// plan 3961 review (rev-caps): the NAMED import that used to sit here is gone, which is what the
// paragraph above already claimed. All three of `slotAdmissionBackstopMs`, `makeAdmissionScanner`
// and `perSlotWorkerBudget` left this file with the gates that spend them, and every one of their
// call sites now reads `D.testQueue.<name>` off the container; the module itself is still loaded,
// by the `import * as testQueue` below that binds that very group. Carve residue, not a dependency.
// plan 4034 T4 (gpt-review r2): the ONE CPU probe. `perSlotWorkerBudget` declares no default for
// its `cpu`, and this is the same question pytest-workers.mjs already answers for the runner — a
// second copy here would let the cap and the run disagree about the box.
// plan 2875 delta round 2 (cluster D/E/G): the same whole-descendant-tree kill primitives
// project/battery-definitions.mjs's own spawnQueuedCommand and queued-run.mjs's runQueued already use —
// reused directly rather than a third hand-rolled spawn+timeout+cleanup copy (the exact drift class
// this file's own kill-tree.mjs header warns about). Call-INTO only: this file never edits
// kill-tree.mjs.
// The one spelling of the ledger reporter's `--test-reporter` specifier, shared with its tests.
// Ledger greens are compared by content key, never by timestamps. Resolve the same ledger
// directory here and in its CLI; the pytest-specific reads live in land-gate-pytest.mjs.
// plan 2875 delta round 2 (cluster D): battery-lock's OWN wait ceiling — acquireBatteryLock's
// spawnSync timeout must clear it with headroom (see the constant's own comment). Call-INTO only.
// plan 2875 delta round 3 (finding 7884b6): effectiveAdmissionWaitSec joins the import — the
// CANONICAL admission-window clamp (see BATTERY_LOCK_ACQUIRE_TIMEOUT_MS's own comment), reused
// instead of a hand-copied "+600" that could silently fall behind a future retune of either the
// wait ceiling or the admission window.
import {
  errText,
  resolveMain,
  sleepSync,
  GIT_NONINTERACTIVE_ENV,
  GIT_MAXBUFFER,
  masterPushSpec,
  probeIdentityFallbackEnv,
} from './coord/coord-git.mjs';
// plan 2218: teardown defers a LOCKED worktree dir to the idle sweep instead of
// retry-storming it (plan 2198 correlated the storms with the main-checkout store tears).
import { loadCoordConfig } from './coord/coord-config.mjs';
// plan 3961 T1d: the land spine's extension-point registries. These three are PURE modules under
// scripts/coord/land/ with resolvable closures, so importing them here costs nothing.
import { buildRegistries, checkPluginModule } from './coord/land/registry.mjs';
import { coreSeams, seamResult } from './coord/land/seams-core.mjs';
import { closeOut } from './coord/land/close-out.mjs';
export function landingBoardSlug(state) {
  return (state.batch && state.batch.landingRowSlug) || state.slug;
}
// plan 1455 review-fix: rowSlugFromIndex moved to done-worktree-lib.mjs (next to its sole input
// buildPlanIdIndex) so claim-plan.mjs's derail can reuse it without importing this heavy module.
// Re-exported here so existing importers (done-worktree.test.mjs) keep resolving it from this
// file. plan 3961 T3.1: this line itself stays here rather than moving with the rest of the
// close-out phase to close-out.mjs — a core module under scripts/coord/ may import only
// scripts/coord/** and node: builtins (Rule 3), so it cannot re-export directly from
// done-worktree-lib.mjs the way this command file can; close-out.mjs's own code already reaches
// it as `D.L.rowSlugFromIndex`.
export { rowSlugFromIndex } from './coord/done-worktree-lib.mjs';
// plan 3961 T3.2: the teardown phase (+ the --finish-close-out resume path) — see teardown.mjs's
// own header for what moved and why. `gatherCloseOutFacts` has no call site left in this file,
// only in done-worktree.test.mjs, but stays a plain import here rather than moving to a bare
// "export ... from" re-export the way the other four carves' test-only names did — plan 3961 T4
// dropped this file's re-export bridge for `gatherCloseOutFacts`/`runFinishCloseOut` regardless;
// done-worktree.test.mjs now imports both directly from teardown.mjs. plan 4066 task 2a: `teardown`
// and `runFinishCloseOut` are GONE from this import too — their only call sites were inside
// phasePreflight (the `finishTeardown` closure, and the `--finish-close-out` early return), both
// moved whole to spine.mjs (imported back below); spine.mjs imports `teardown` directly from this
// same module, and `runFinishCloseOut` is a plain sibling-core reach it already needed too.
// plan 3961 T3.3: the queue lifecycle (enqueue, heartbeat, recovery ladder, prep dispatch,
// requeue, rework, the land-attempt sidecar) — see queue.mjs's own header for the full list
// and why each piece moved. tryReclaimStrandedLandLock, dequeueQueueIfHeld, queueHeartbeat,
// heartbeatDiscoveredQueueSlot, preQueueFreshen, queueEnqueueAndGate,
// readLandAttempt, landAttemptPath, queueStatusView and
// requeueOnConflictOrReturn are called by this file itself (main() and its helpers, still in this
// file; `writeLandAttempt` is read by this file's own `tallyLockRetry`).
// makeQueueHeartbeatStamper has no call site left in this file, only in
// done-worktree.test.mjs, but stays a plain import here too — plan 3961 T4 dropped this
// file's re-export bridge for it and writeLandAttempt plus queueViewShowsRealSlot, recentEnqueueAttempt,
// RECOVERY_VERBS, and recoveryLadderForTick (which this file never imported at all);
// done-worktree.test.mjs now imports all six directly from queue.mjs, alongside landAttemptPath
// which it always could have (this file's own plain import already covers it).
import { dequeueQueueIfHeld, landAttemptPath } from './coord/land/queue.mjs';
// plan 3961 T3.4: the head-lock mechanics (worktree lock take/renew/drop, the at-head acquire
// with preemption, the wait tally, the same-PC mutex release) — see head-lock.mjs's own header
// for the full list and why each piece moved. Every name below is called by this file itself
// (renewOrAbort/WorktreeLockLost — the not-yet-carved prep-gates machinery — plus
// releaseMutexIfHeld's own two remaining call sites elsewhere in this file); none of these has a
// done-worktree.test.mjs direct-import case, so this move needs no re-export bridge (see
// head-lock.mjs's header, EXPORTS paragraph).
import { releaseMutexIfHeld } from './coord/land/head-lock.mjs';
// plan 3961 T3.4b: the queue-waiter pre-convergence probe (preconvergeProbe, attemptPreconverge)
// and the plan-2463 speculative-stacking no-laundering guards (speculationQueueView,
// unstackSpeculativeBase, foreignStackedBranch) — see queue-probe.mjs's own header for the full
// list and why each piece moved. `speculationQueueView` is called by this file itself
// (attemptSpeculativeStack's own read); preconvergeProbe and attemptPreconverge are called only by
// queue.mjs's queueEnqueueAndGate (a sibling-to-sibling import there), so neither is imported
// here. plan 4066 task 2a: `unstackSpeculativeBase` is GONE — its only call site was inside
// phasePreflight, which moved whole to spine.mjs (imported back below); spine.mjs imports it
// directly from this same module. `foreignStackedBranch` stays imported though this file has no
// bare call site for it either (pre-existing, not this move's to touch).
// plan 3961 T3.5 carved the gate-proof/cache/registry-lookup machinery (Zone C) and the
// scripts-battery/build/prettier gate internals (Zone D) into the land gates runner; plan 5282
// deleted that runner and every gate with it, so none of those names exist any more.
// plan 3961 T3.6: the worktree-HEAD reads (with their DRY fakes), the rebase/sync-skip
// primitives, the land-prep/land-spec scratch-marker quartet, and the two speculative-stacking
// git-history primitives moved to scripts/coord/land/rebase-sync.mjs — see that file's own
// header for the full list and why each piece moved. Every name below is still called by this
// file itself (phasePreflight/phaseLaneMerge/main and their not-yet-carved helpers —
// evaluateLandFastPath, attachmentRefusal, clearSpeculativeStackForPrep, attemptSpeculativeStack,
// runLandPrepLocked, isBranchAlreadyLanded, spineBag(), and phaseLaneMerge itself, until T3.6b
// carves it out too); `armDryMidPassTip` is the one exported name with no caller left in this
// file (its one caller was the land gates runner, deleted by plan 5282), so it is not imported
// back. `worktreeMutationKind` was also re-exported below
// for done-worktree.test.mjs, until plan 3961 T4 dropped that bridge — done-worktree.test.mjs now
// imports it directly from rebase-sync.mjs, the same module this file's own import already reads
// it from.
// plan 3961 T3.6b: the lane-merge phase (merge to master, claim release, resume-graft holds)
// moved to scripts/coord/land/lane-merge.mjs — see that file's own header for the full list and
// why each piece moved. plan 4066 task 2a: the preflight phase (argv parsing through the
// context-extras/prep-gates registry run) moved to scripts/coord/land/spine.mjs — see that
// file's own header for the full list of what moved and what stayed behind; its private helpers
// (`canonicalSlugFromBranch`/`landGateRoster`/`seedLaneInputs`) reach each other same-module
// there, so none of the three is imported back — done-worktree.test.mjs /
// the worktree-resolve test import each directly from spine.mjs instead. plan 4066 task
// 2b: `main()` itself — the five-phase driver, plus the deploy-check/close-out/teardown phases —
// moved to spine.mjs too, so `phasePreflight` and `phaseLaneMerge` are GONE from this file's own
// imports: main() now calls both same-module, inside spine.mjs, exactly as it already reached
// phasePreflight there. Only `main` is imported back, for the entrypoint guard's own call.
import { main } from './coord/land/spine.mjs';
// plan 4042: the keep-hot `--prep` orchestration cluster (runLandPrep, runLandPrepNoRebase,
// restorePrepAttachment, clearSpeculativeStackForPrep, attemptSpeculativeStack, runLandPrepLocked)
// moved to scripts/coord/land/preflight.mjs — see that file's own header for the full list and why
// each piece moved. `runLandPrep` is called by this file's own main() (imported back); none of its
// private cluster has a done-worktree.test.mjs direct-import case, so this move needs no re-export
// bridge.
// Preflight record readers live in core. The conclusion seam and review reason adapter
// below read the same family records as the spine.
import {
  readAcceptanceOutcome,
  recordedConclusionVerdict,
  staleReviewRecordFacts,
} from './coord/land/preflight.mjs';
import { SeamExit, isSeamExit } from './coord/land/seam-exit.mjs';
// plan 4066 task 2a: `isBatchSlug` (owned by claim-plan-lib.mjs, single "batch-" prefix
// authority) is GONE from this file's own imports — its only call site was inside phasePreflight,
// which moved whole to spine.mjs (imported back below); spine.mjs imports it directly.
// plan 3961 T3.1: makeArchiveIsShipped / tailOnlyBlockedByLines / rewriteFirstBlockedByLine (all
// promoteWaitingBlocked's) moved off this plain import with the close-out phase itself — they now
// reach it via the `blockedByLib` namespace import + dependency container (D.blockedByLib.*).
// plan 4066 task 2a: `resolveManifestRel`/`newManifestRel` (batch-paths.mjs) are GONE from this
// file's own imports — their only call sites were inside readBatchManifest/phasePreflight, both
// moved whole to spine.mjs (imported back below); spine.mjs reaches both through the
// `batchPaths` container group (the namespace import below still binds it for that).
import { slugFromBranch } from './coord/redgreen-lib.mjs';
// plan 3295 E5: the ONE normalizing reader for the per-plan `landGate:` tier (see its own header
// for why it is narrower than the raw STAMP_KEYS scalar beside it). plan 4066 task 2a:
// `readLandGate` (read-plan-stamps.mjs) is GONE from this file's own imports — its only call site
// was inside planLandGateFor, which moved whole to spine.mjs; spine.mjs reaches it through the
// `readPlanStamps` container group (the namespace import below still binds it for that).
// plan 3295 (review fix): the battery selector's own "run FULL" exit code, imported rather than
// restated — the spine has to tell that VERDICT apart from the selector failing to run at all.
// Import-safe: the CLI half of that module is behind a `process.argv[1]` main guard.
// plan 2328: the priority feed-through reads the plan's `priority: high` frontmatter
// stamp at enqueue time — the ONE shared frontmatter parser (same as queue-drain's).
// plan 3961 T3.1: assertEvidenceFloorOk / cloudExecUnstampedWarning / specReviewGateError /
// READY_FOLDER / WAITING_DATE_FOLDER / WAITING_BLOCKED_FOLDER / MUTATION_BANNER_LABEL /
// MUTATION_BANNER_FLAG / isWaitingFolder moved off this plain import — the close-out phase that
// used them now reaches them via the `buildIndexLib` namespace import + dependency container
// (D.buildIndexLib.*) instead. ARCHIVE_FOLDER and isHighPriorityTier stay: both are still used
// directly elsewhere in this file.
// plan 3832: the landed-reversion lint is ADVISORY here — it names what a land removes from
// master, and never halts. So the spine imports the DETECTOR and its two renderers, and nothing
// else: plan 3210's culprit-test evidence gatherer and the whole scope-pinned release apparatus
// (`ESCAPE_HATCH_ENV`, `computeReversionRelease`, the three `--allow-landed-reversion*` flags and
// their argv scanner, the override trailer) were retired with the halt they existed to release.
import { branchAlreadyLanded, landedMergeSha } from './coord/land-lib.mjs';
import * as L from './coord/done-worktree-lib.mjs';
import { readPlanSnapshot } from './coord/plan-store-ref.mjs';
// plan 4021: imported straight from its home module (not re-exported through done-worktree-lib).
import {
  resolveSessionChainOverRefs,
  grepOrNoMatch,
  isFsPathAbsentError,
} from './coord/review-markers.mjs';
// plan 3961 T2.0a: the PURE half of the chunk-gate timing subsystem, moved out behaviour-identical
// — see chunk-gate.mjs's own header for what stayed behind and why (the impure no-start/ledger
// half needs run/DRY/worktreeHeadSha, which are spine globals until T3).
// plan 4042 (D-A tail, land-step carve): `monotonicNowMs`/`landPreflightChunkOptions` no longer
// have a bare call site in this file — their only call sites (the build/mobile land steps) moved
// to land-gate-build.mjs/land-gate-mobile.mjs, which import both directly from this module instead
// (land-gate-mobile.mjs already imported `monotonicNowMs` for its own chunked wrapper).
// plan 4096 T1: every `./project/*` import that used to stand here — the prepGate roster
// (land-gates.mjs), the mobile/build/battery/pytest gate modules, the two preflight steps, the
// seed-gate context extra, the status-flip/wiki-checkpoint seams, the deploy wall and the wiki
// coverage sweep — is GONE. The project layer is an optional plugin now: ONE module,
// scripts/project/land-plugin.mjs, loaded by a guarded dynamic import beside landRegistries()
// below, returns those registrations as data and its container groups for bindLandDeps(). The
// run-land-tests.mjs import that sat here had no call site left in this file (its PYTEST_FAILED
// parsing moved with the pytest gate), so it went too.
// plan 3815: the disk-headroom module's IO exports. done-worktree.mjs already performs IO
// everywhere, so importing these here (rather than into done-worktree-lib.mjs, which stays
// pure/IO-free per its own header) is the correct seam — see disk-headroom.mjs's own header for
// why the module itself stays dependency-free.
// plan 4042 (D-A tail, land-step carve): `pruneNext`/`checkFreeBytes`/`formatBytes` no longer have
// a bare call site in this file — their only call sites (the pre-build prune's floor check, the
// build gate's post-green `.next` cleanup) moved to land-preflight-steps.mjs/land-gate-build.mjs,
// which import them directly from this module instead. `prune` stays: `pruneCloudDiskHeadroom`
// below (the one function this carve could NOT move — see land-preflight-steps.mjs's own header
// for why) still calls it.
import { prune as diskHeadroomPrune } from './coord/disk-headroom.mjs';
// plan 2654 review [14]: resolveWorktree parses the porcelain once and hands the entries to both
// resolvers. plan 4066 task 2a: `parseWorktreePorcelain`'s own plain import is GONE — resolveWorktree
// moved whole to spine.mjs, which reaches it through the `worktreePorcelain` container group (the
// namespace import below still binds it for that).
// plan 3375: --finish-close-out reuses reconcile-worktree-branches' READ-ONLY detectors as its
// state oracle rather than re-deriving "which folder is this plan in / is this claim still held"
// a second time (the spec-pass ruling on this plan). Import-safe: that module only runs its CLI
// under the standard entrypoint guard.
// plan 2085 r2 [6]: the near-head sleep clamp derives from the demote threshold itself.
// plan 3973: the queue doc lives on the coord ref refs/heads/coord/landing-queue; the ONE reader
// is this accessor (no fetch here — mirrors the previous origin/master read, which relied on the
// fetch the close-out already ran).
// plan 3961 T3.1: clampOverlongArchiveBullets / stampArchivedStatus / stampHeartbeatRun /
// stampPromotedStatus / stampWaitingOperatorStatus / setStatusLine / setUnblock / carryForwardSlug
// moved off these plain imports with the close-out phase — they now reach it via the
// `indexLib` / `planBodyState` / `drainRun` namespace imports + dependency container
// (D.indexLib.*, D.planBodyState.*, D.drainRun.*).
// plan 1011 Phase 0: telemetry-only recorder for the plan-972 fast-path outcome (never throws).
// plan 3961 T3.1: readyCostBannerError / describeAdoptAction / syncAdoptBranchStamp /
// originExecutedPlanIds / ensureExecModelForExemptMechanical moved off
// these plain imports with promoteWaitingBlocked — they now reach it via the `planCostBanner` /
// `planAdoptBranch` / `queueDrain` namespace imports + dependency container.
// Review fix (plan 3111 round 3, finding 1): the promoted plan body is replaced ATOMICALLY —
// a truncating write inside the close-out spine can land a torn plan in ready/.
// Review fix round (2943+2944, F6): the SAME shared evidence-floor gate move-plan → ready/ and
// next-plan-id --ready (F5) use, so this THIRD live writer into ready/ (promoteWaitingBlocked's
// auto-promotion) cannot bypass 2943's acceptance either. assertEvidenceFloorOk throws on a
// violation; promoteWaitingBlocked converts that into a WARN-and-leave-parked, mirroring the
// bannerErr arm immediately above its call site — never a throw (a throw here would abort the
// close-out spine mid-land, the failure mode the bannerErr arm was written to avoid).
// Review fix round (2943+2944, R9/C2): imported directly from build-index-lib.mjs (the leaf that
// actually OWNS the predicate, per R7) rather than through move-plan.mjs — a heavyweight command
// module this file has no other reason to import. See the `isHighPriorityTier` import above,
// which already reaches the same leaf.
// plan 2933
// plan 2473: the worktree-scoped ownership handshake that makes a spine-side land-prep dispatch
// safe — the prep child and the head-time rebase/merge can no longer operate on one working tree
// at the same time. See scripts/coord/worktree-lock.mjs's header for the model.
// plan 2875 delta round 3 (finding aa5711/e6c44f): WORKTREE_LOCK_MAX_HOLD_MS joins the import — the
// worktree lock's own staleness ceiling, the other outer window BATTERY_LOCK_ACQUIRE_TIMEOUT_MS is
// reconciled against below.
// plan 3961 T3.4: resolveWorktreeLockPath/acquireWorktreeLock/renewWorktreeLock/
// releaseWorktreeLock/readWorktreeLockEntry/terminateWorktreeLockHolder dropped off this plain
// import with the head-lock.mjs carve — that module already had the WHOLE namespace via the
// `worktreeLock` deps-container group (`import * as worktreeLock from './worktree-lock.mjs'`
// below), so its own six became `D.worktreeLock.<name>` with no new group needed.
// `describeWorktreeLockHolder` stays here for now: `attemptPreconverge` (queue-probe.mjs, T3.4b)
// still calls it directly from this file. `worktreeLockIsLive` is unreferenced anywhere in this
// file (pre-existing, out of this move's scope).
// plan 4066 task 2b: the bare `import { coordinationSessionId } from './coord/coord-session-id.mjs'`
// that used to sit here is GONE — its only call site was main()'s own nested-runtime-ownership
// refusal, which moved whole to spine.mjs; that module already reaches the same function via
// `D.coordSessionId.coordinationSessionId()`, the plain container-group shorthand this file's
// own `import * as coordSessionId from './coord/coord-session-id.mjs'` below still provides.
// plan 4096 T1: the hobby-env load (plan 2955) moved into scripts/project/land-plugin.mjs.

// plan 3961 T3.0: namespace imports of the plain scripts/*.mjs modules above, ADDED alongside the
// existing named imports (never swapped in — every current call site keeps reading its own named
// binding, byte-identical). These namespaces are the dependency-container groups bindLandDeps()
// assembles below: a core module under scripts/coord/land/ may import only scripts/coord/** and
// node: builtins (Rule 3), so it reaches these plain modules only by reading them off the bound
// container at call time, never by importing them directly. Group keys are the mechanical
// camelCase of each module's basename (`coord-git.mjs` → `coordGit`); `done-worktree-lib.mjs` is
// the one exception, staying `L` — it is already namespace-imported above (import * as L …), and
// 389 existing `L.x` call sites make `L` a rename target for later T3 steps, not a fresh name.
import * as coordGit from './coord/coord-git.mjs';
import * as ensureCoordReroute from './coord/ensure-coord-reroute.mjs';
import * as sweepDeferredWorktrees from './coord/sweep-deferred-worktrees.mjs';
import * as coordConfig from './coord/coord-config.mjs';
import * as claimPlanLib from './coord/claim-plan-lib.mjs';
import * as blockedByLib from './coord/blocked-by-lib.mjs';
import * as batchPaths from './coord/batch-paths.mjs';
import * as boardLib from './coord/board-lib.mjs';
import * as redgreenLib from './coord/redgreen-lib.mjs';
import * as buildIndexLib from './coord/build-index-lib.mjs';
import * as lintPlanIndex from './coord/lint-plan-index.mjs';
import * as assertNoLandedReversion from './coord/assert-no-landed-reversion.mjs';
import * as landLib from './coord/land-lib.mjs';
import * as worktreePorcelain from './coord/worktree-porcelain.mjs';
// aliased: the named import above already binds `spawnDetachedWorktreeChild` at module scope.
import * as reconcileWorktreeBranches from './coord/reconcile-worktree-branches.mjs';
import * as landingQueueLib from './coord/landing-queue-lib.mjs';
import * as landingQueueRef from './coord/landing-queue-ref.mjs';
import * as planBodyState from './coord/plan-body-state.mjs';
import * as drainRun from './coord/drain-run.mjs';
import * as planCostBanner from './coord/plan-cost-banner.mjs';
import * as planAdoptBranch from './coord/plan-adopt-branch.mjs';
import * as queueDrain from './coord/queue-drain.mjs';
import * as atomicWrite from './coord/atomic-write.mjs';
import * as execModelStamp from './coord/exec-model-stamp.mjs';
import * as coordSessionId from './coord/coord-session-id.mjs';
import { bindLandDeps, landDeps, withProjectGroups } from './coord/land/deps.mjs';
// plan 8053: the separate --correct-delivery mode (runs before any land startup; see the entry below).
import { CORRECT_DELIVERY_FLAG, runCorrectDelivery } from './coord/land/correct-delivery.mjs';
// plan 4096 T1: the guarded optional-import seam the project plugin is loaded through.
import { importOptional } from './coord/optional-import.mjs';
// plan 4066 task 0: the member-level container net — asserted right after bindLandDeps() below
// binds the real container, so a mis-named container member throws a named refusal at boot,
// before any land phase runs, instead of surfacing as a plain `undefined` deep inside a gate or a
// halt seam. See container-manifest.mjs's own header for why the assertion lives in one
// aggregator rather than inside each core module.
import { assertContainerManifests } from './coord/land/container-manifest.mjs';
import { dryGroup } from './coord/land/dry-adapters.mjs';
// plan 5397: the land's own wall clock — the sync wrappers below cap every child at its deadline.
import {
  LAND_DEADLINE_ENV,
  activeLandDeadline,
  landSyncTimeout,
  resolveInheritedDeadlineAtMs,
} from './coord/land/deadline.mjs';

const DRY = process.argv.includes('--dry-run');
// plan 5362: the dry-run fakes, read ONLY through this group (inert unless --dry-run).
const DRY_FAKES = dryGroup(process.env, { dry: DRY });
// plan 4816: the per-invocation land id the result sidecar and the land log name. Only the MAIN
// re-exec (plan 2697) adopts its parent's id; any other process mints its own.
export function resolveLandInvocationId(env, mint) {
  const adopted = env[L.SPINE_REEXEC_ENV] === '1' && env.DW_LAND_INVOCATION_ID;
  // Consume even a stale override so no child spawned later inherits it.
  delete env.DW_LAND_INVOCATION_ID;
  return adopted || mint();
}
const landInvocationId = resolveLandInvocationId(process.env, randomUUID);
// plan 5397 S2: the MAIN re-exec child inherits its parent's ABSOLUTE deadline (consumed here, so
// no later child inherits it); every other process arms a fresh one from land.localTimeoutSeconds.
const landDeadlineAtMs = resolveInheritedDeadlineAtMs(process.env, {
  reexec: process.env[L.SPINE_REEXEC_ENV] === '1',
});
let landLogPath = null;

// A test entry for an in-process --dry-run land (plan 5282: no test-proof inputs any more —
// the land runs no tests, so there is no selection to inject).
export async function runDryRun() {
  if (!DRY) throw new Error('runDryRun requires --dry-run');
  return await main();
}

/**
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {Record<string, any>} [opts]
 */
export function run(cmd, args = [], opts = {}) {
  if (DRY) {
    process.stdout.write(`DRY ${[cmd, ...args].join(' ')}\n`);
    return '';
  }
  const { env, ...rest } = opts;
  const out = execFileSync(cmd, args, {
    encoding: 'utf8',
    // plan 844/850: a large-data land (the multi-page render store, 11k+ changed files) makes
    // `git diff --name-only` etc. exceed execFileSync's 1MB default stdout buffer → ENOBUFS crash
    // mid-spine. Use the shared GIT_MAXBUFFER; a caller can still override via opts (spread below).
    maxBuffer: GIT_MAXBUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...rest,
    // plan 5397: capped at the armed land deadline (unarmed: the caller's own timeout, unchanged).
    timeout: landSyncTimeout(rest.timeout),
    // plan 810: suppress the GCM interactive credential dialog on every child the spine spawns —
    // git children pop it (the plan-774 mid-merge crash class); harmless on node/pwsh/hostname.
    // Spread LAST so the suppression is forced regardless of a caller-supplied env.
    // plan 2604: spawnEnv merges the layers over process.env and scrubs the RESULT, so the
    // in-process-only hatches (CHILD_ENV_STRIP) cannot be re-supplied by a later layer.
    env: L.spawnEnv(env, GIT_NONINTERACTIVE_ENV),
  });
  // plan 3225 (review finding, class fix): execFileSync returns NULL — not a string — whenever the
  // caller's own `stdio` (spread above, so it wins) does not CAPTURE stdout: `stdio: 'ignore'`, or
  // an explicit slot 1 of 'ignore'/'inherit'. The previous unconditional `.trim()` therefore threw
  // a TypeError on every such call. That failure is pathologically quiet: execFileSync has already
  // run the child to completion before returning, so the command's real work is done and only the
  // return value is lost — and every one of these callers wraps the call in a best-effort
  // `try/catch`, which then swallows the throw. It looks exactly like success.
  //
  // Found on plan 3225's own new carry-forward call sites, but plan 3223's `merge`/`pytest-merge`
  // calls (`stdio: 'ignore'`, this file) were silently doing it too. Fixing the ONE helper is what
  // makes the class go away instead of the two instances a reviewer happened to look at; a caller
  // that deliberately discards output now gets '' — the honest value — rather than a crash.
  return typeof out === 'string' ? out.trim() : '';
}

// plan 810: the child env for the spine's index.lock-retrying direct git spawns (gitMain /
// pushMaster / hasStagedChanges, which bypass run()). Carries the GCM-dialog suppression so a
// land's fetch/push can never pop the interactive credential dialog (the plan-774 crash class).
// plan 2604: this is the seam the DETACHED LAND-PREP child and the head-time push both use —
// the two children whose `.husky/pre-push` battery the inherited hatch would poison. (The
// spec-pass listed a third seam that turned out, with the file open, to be `detachedWaitRefusal`
// reading env as DATA for a usage refusal, not a spawn; gitEnv() is the real one.) Why the scrub
// belongs at the seam and matches case-insensitively: scripts/coord/child-env.mjs.
const gitEnv = () => L.spawnEnv(GIT_NONINTERACTIVE_ENV);

// PowerShell executable resolution (plan 389, carry-forward from 378). The teardown shells
// out to PowerShell for process-kill, memory-reclaim and the forced dir-removal — it
// hardcoded `pwsh` (PowerShell 7+), which ENOENTs on hosts that only ship Windows
// PowerShell 5.1 (`powershell.exe`). Resolution + memoization live in the shared
// scripts/coord/pwsh-exec.mjs seam (plan 2405); the DRY short-circuit stays here since DRY is
// this file's own module state.
// plan 4061 T3: the candidate ORDER is supplied by this caller rather than imported by the
// resolver. Plan 3962 Decision 5 relocated `pwshCandidates()` itself out of the land spine
// (`L`) into `pwsh-exec.mjs`, where it now lives beside `pwshExe()` — this caller still
// supplies the value explicitly, it just imports it from its new home.
function pwshExe() {
  if (DRY) return 'pwsh'; // dry-run: keep the greppable label, never probe
  // The shared resolver's JSDoc-less signature infers its options from its defaults only.
  return sharedPwshExe(/** @type {any} */ ({ candidates: pwshCandidates(process.platform) }));
}

// plan 971: while the post-merge close-out runs in the ephemeral finish worktree, every
// coord subprocess (board/queue/mint/move-plan) must mutate THAT worktree, not the shared
// main checkout — set via COORD_MAIN_DIR (resolveMain honours it). Null outside the
// close-out phase (and always in DRY, where the finish worktree collapses to <main>), so
// the dry-run trace is byte-identical to before.
let _coordMainDir = null;

// node helper for our own scripts/*.mjs (keeps the strings greppable in dry-run)
const node = (script, ...args) => {
  DRY_FAKES.nodeFault(script, args); // dry-run only (no-op unless DW_FAKE_COORD_FAIL is set)
  const opts = _coordMainDir ? { env: { COORD_MAIN_DIR: _coordMainDir } } : {};
  return run('node', [`scripts/${script}`, ...args], opts);
};

// plan 4816: synchronous streaming tee. Inherited OS descriptors bypass JS writes;
// preserve child stdio semantics. Diagnostic failures must never fail the land.
export function installLandLogTee(main, slug, landId, streams = [process.stdout, process.stderr]) {
  try {
    const scratch = joinPath(main, '.scratch');
    mkdirSync(scratch, { recursive: true });
    const logPath = joinPath(scratch, `land-${basenamePath(slug)}-${landId}.log`);
    // Held for this process lifetime; OS exit closes it without buffering writes.
    const fd = openSync(logPath, 'a');
    for (const stream of streams) {
      const original = stream.write;
      stream.write = /** @type {typeof stream.write} */ (
        /** @type {unknown} */ (
          /**
           * @param {string | Uint8Array} chunk
           * @param {BufferEncoding | ((err?: Error) => void)} [encoding]
           * @param {(err?: Error) => void} [callback]
           */
          function (chunk, encoding, callback) {
            try {
              if (typeof chunk === 'string') {
                writeSync(fd, chunk, null, typeof encoding === 'string' ? encoding : undefined);
              } else {
                writeSync(fd, chunk);
              }
            } catch {
              /* fail open */
            }
            return original.call(this, chunk, encoding, callback);
          }
        )
      );
    }
    return logPath;
  } catch {
    return null;
  }
}

// plan 665 G4.1: the terminal-result sidecar. Written on EVERY real exit path (seam,
// success, GATE-abort, crash) to a deterministic `.scratch/done-worktree-<slug>.result.json`
// BEFORE any process.exit, so a DETACHED caller can read the TRUE outcome regardless of the
// process exit code / stdout capture (the plan-662 false-failure: a killed --wait reported exit
// 255 with empty output though the land had completed). A recorded `mergeSha` is the proof that
// the branch reached master — consumed by the G4.2 stale-lock reclaim. Best-effort: a write
// failure never blocks/aborts the land. No-op in --dry-run (a real-run diagnostic only).
function writeResultSidecar(state, { code, exitCode }) {
  if (DRY || !state || !state.slug || !state.main) return;
  try {
    // plan 5741 task 2 (S6): the claim sha of every plan this land releases, as the snapshot read
    // it at preflight. `--finish-close-out` (a fresh process with no snapshot) reads it back from
    // here to name the holder on its own release. A run that halted before taking its snapshot
    // carries the previous run's record forward rather than erasing it.
    const claimShas = state.snapshot?.claimShas
      ? { ...state.snapshot.claimShas }
      : (readResultSidecar(state.main, state.slug)?.claimShas ?? null);
    mkdirSync(`${state.main}/.scratch`, { recursive: true });
    writeFileSync(
      `${state.main}/.scratch/done-worktree-${state.slug}.result.json`,
      JSON.stringify(
        {
          slug: state.slug,
          landId: state.landId, // plan 4816
          logPath: landLogPath,
          code: code ?? null, // seam code, or 'SUCCESS' / 'CRASH'
          exitCode: exitCode ?? 0,
          lane: state.lane,
          mergeSha: state.mergeSha, // non-null ⇒ the land reached/passed the merge
          landingRowSet: state.landingRowSet,
          landingRowReleased: state.landingRowReleased,
          // plan 850: the per-step booleans let a recovery reader see HOW FAR a CRASH got — a
          // crash with mergeSha+planArchived+closedOut but a teardown error reads as "landed,
          // teardown incomplete" (re-run finishes it), never "nothing merged" (hand-merge).
          claimReleased: state.claimReleased,
          claimShas,
          acceptance: state.acceptance ?? null,
          planArchived: state.planArchived, // archive basename once the plan file was git-mv'd to archive/
          // plan 1364 Ship 3: member ids + per-member disposition for a batch land, so a resumed
          // session (or a human reading the sidecar) can see what the close-out actually did without
          // re-deriving it — null for a single-plan land.
          batch: state.batch
            ? {
                members: (state.batch.manifest && state.batch.manifest.members) || [],
                dispositions: state.batch.dispositions || [],
                // plan 1508 review fix (F1): the board row slugs THIS close-out believed it removed
                // — recovered on a bare re-invoke whose manifest is already git-rm'd (see main()'s
                // batch detection), so a retry after CLOSEOUT_UNVERIFIED can still verify the SAME
                // rows instead of silently computing an empty check set.
                rowSlugs: state.batch.rowSlugs || [],
              }
            : null,
          closedOut: state.closedOut, // close-out commit on origin/master
          dequeued: state.dequeued, // FIFO landing-queue slot released
          deployStatus: state.deployStatus,
          // plan 2443: ordered step boundaries with per-step wall-clock. `elapsedMs` is the
          // whole invocation; each phase's `sincePrevMs` is the cost of the step that ENDED at
          // it (plan 5282: `merge test: …` and `merge: landed as …` are the two merge terms).
          elapsedMs: _stepLogT0 == null ? null : Date.now() - _stepLogT0,
          phases: _stepPhases,
          host: state.host,
          pid: process.pid,
          timestamp: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
  } catch {
    /* sidecar is best-effort diagnostics — never block/abort the land on a write failure */
  }
}

// Read another land's terminal sidecar (the G4.2 stale-lock reclaim proof). null when absent
// or unparseable — the caller then treats the holder's completion as UNproven and does not steal.
function readResultSidecar(main, slug) {
  try {
    const p = `${main}/.scratch/done-worktree-${slug}.result.json`;
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  } catch {
    return null;
  }
}

// plan 3961 T3.3: tryReclaimStrandedLandLock (the stranded-lock reclaim, since retired by plan 5398) moved to
// scripts/coord/land/queue.mjs — see that file's own header for what moved and why.

// plan 3961 T3.6b: releaseClaimAfterMerge moved to scripts/coord/land/lane-merge.mjs
// (module-private there — its only caller, phaseLaneMerge, moved with it) — see that file's
// own header.

// plan 960 / plan 983 test hooks: DW_FAKE_INDEX_WRITE="<prefix>:<n>|halfland" injects a TRANSIENT
// index-write failure, and DW_FAKE_REF_LOCK="<prefix>:<n>" the `cannot lock ref 'HEAD'` race, on
// gitMain ops whose "args…" join STARTS WITH <prefix> — so the dry-run suite exercises gitMain's
// retry and the close-out half-land tolerance without a real disk fault or a racing sibling.
// Honoured ONLY under --dry-run; per-process counters. plan 5362: both live in
// DRY_FAKES.gitMainFault (scripts/coord/land/dry-adapters.mjs carries each mode's contract).

// $MAIN git mutation with index.lock retry — this repo is worked from ~5-7
// parallel sessions sharing one .git, so a bare `git add/commit` can lose the
// per-repo index.lock race (observed repeatedly). Mirrors scripts/coord/git-safe.mjs.
// plan 502: exponential backoff (~24s total, lib schedule) — the old flat 9×300ms
// (2.7s) budget was routinely exhausted at peak 6–7-session contention, and the
// raw throw escaped main() as a stack trace. Exhaustion is now a TYPED (.reason)
// error so the merge step's typed-error catch seams (LAND_BLOCKED) instead.
// plan 960: also retry a TRANSIENT index-WRITE failure (`unable to write new index file`) on the
// SAME backoff — git acquired the lock fine and DID the work, only the final `.git/index` write
// failed (a brief Windows AV/file-lock on the index). Pre-960 this escaped gitMain immediately and
// crashed the close-out AFTER the merge had landed, leaking the worktree (the 2026-06-22 plan-948/
// 959 crashes). The two non-idempotent ops it can hit — the close-out `git commit` and the archive
// `git mv` — tolerate their post-retry "already done" signal at their call sites (isNothingToCommit
// / isMvBadSource); idempotent ops (`git add`) simply re-run. The DRY echo lives INSIDE the loop so
// the dry-run fault-injection above can drive the retry path deterministically.
// plan 983: ALSO retry a TRANSIENT ref-lock race (`cannot lock ref 'HEAD': is at X but expected Y`)
// — a sibling session moved local HEAD between this commit's HEAD-read and its ref-write, so the
// commit did NOT land; the retry re-reads the now-current HEAD and succeeds (the ref-write analogue
// of the index.lock retry). plan 2471: ALSO retry the fetch-side analogue (`fetching ref … failed:
// incorrect old value provided`) — a sibling advanced origin/master between gitMain's fetch's read
// and write of the remote-tracking ref; the retry re-fetches against the now-current value. The
// optional `opts.env` merges over gitEnv() so a caller can add
// `HUSKY: '0'` to a specific commit (the close-out) — keeping lint-staged from running mid-commit and
// WIDENING that very race window — without disabling the GCM-suppression env or affecting other ops.
/**
 * @param {string} MAIN
 * @param {string[]} args
 * @param {{ env?: Record<string, string> }} [opts]
 */
export function gitMain(MAIN, args, { env: extraEnv } = {}) {
  for (let i = 0; ; i++) {
    try {
      DRY_FAKES.gitMainFault(args); // dry-run only (no-op unless DW_FAKE_INDEX_WRITE / DW_FAKE_REF_LOCK is set)
      if (DRY) {
        // plan 983: surface opt-in env (e.g. HUSKY=0 on the close-out commit) in the dry-run trace
        // so the spine test + an operator reading the trace can SEE which commit suppresses husky.
        // The `git -C <MAIN> <args>` tail stays byte-identical to run()'s echo (empty prefix → no
        // change), so the existing trace-matching tests are unaffected.
        const envPrefix = extraEnv
          ? Object.entries(extraEnv)
              .map(([k, v]) => `${k}=${v} `)
              .join('')
          : '';
        process.stdout.write(`DRY ${envPrefix}git -C ${MAIN} ${args.join(' ')}\n`);
        return '';
      }
      // plan 1455 review-fix: inject the coord-git identity fallback on an identity-less host so the
      // land's merge + close-out commits (both routed through gitMain, not coord-git's git()) SUCCEED
      // instead of `fatal: empty ident name`. probeIdentityFallbackEnv returns null when a real
      // user.name/user.email is configured — then this spreads nothing and authorship is untouched.
      // Precedence mirrors coord-git.git(): process.env < fallback < extraEnv (a caller that supplies
      // its own GIT_AUTHOR_* still wins) < GIT_NONINTERACTIVE_ENV (forced last).
      const identityFallback = DRY ? null : probeIdentityFallbackEnv(MAIN);
      return execFileSync('git', ['-C', MAIN, ...args], {
        encoding: 'utf8',
        maxBuffer: GIT_MAXBUFFER, // plan 844/850: large-data lands overflow the 1MB default
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: landSyncTimeout(), // plan 5397: capped at the armed land deadline
        // plan 810: GCM-dialog suppression; plan 983: opt-in extraEnv (HUSKY=0 on the close-out).
        // GIT_NONINTERACTIVE_ENV is LAST so the dialog suppression is FORCED regardless of a
        // caller's extraEnv (matches coord-git's git() discipline — a future caller can't re-enable
        // the GCM prompt by accident); extraEnv still wins over the earlier layers.
        // plan 2604 round-3 review: this used to spread `...gitEnv()` and then layer extraEnv on
        // top — a scrubbed object used as a BASE, which is the same defect as the two earlier cuts
        // and left extraEnv able to re-supply the hatch. spawnEnv takes the LAYERS, so that
        // mistake is not expressible here.
        env: L.spawnEnv(identityFallback, extraEnv, GIT_NONINTERACTIVE_ENV),
      }).trim();
    } catch (e) {
      const msg = `${e.stderr || ''}${e.message || ''}`;
      if (
        L.isIndexLockContention(msg) ||
        L.isTransientIndexWrite(msg) ||
        L.isRefLockRace(msg) ||
        L.isRefUpdateRace(msg)
      ) {
        if (i < L.LOCK_RETRY_DELAYS_MS.length) {
          if (!DRY) sleepSync(L.LOCK_RETRY_DELAYS_MS[i]); // dry-run injection clears instantly
          continue;
        }
        throw L.markLockExhausted(e, msg);
      }
      throw e;
    }
  }
}

// plan 3961 T3.3: dequeueQueueIfHeld moved to scripts/coord/land/queue.mjs (imported back
// below, and imported directly by close-out.mjs) — see queue.mjs's own header.

// plan 3961 T3.4: releaseHeldSlotBestEffort moved to scripts/coord/land/head-lock.mjs (imported
// back above) — see head-lock.mjs's own header.

// plan 3961 T3.3: the queue-heartbeat subsystem (bestEffortQueueCall, queueHeartbeat,
// queueViewShowsRealSlot, heartbeatDiscoveredQueueSlot, recentEnqueueAttempt,
// makeQueueHeartbeatStamper, and their private budgets) moved to
// scripts/coord/land/queue.mjs — see that file's own header.

// plan 3961 T3.3: the waiter-side auto-recovery ladder (markQueueInLand,
// attemptAutoRecovery, RECOVERY_VERBS, recoveryLadderForTick) moved to
// scripts/coord/land/queue.mjs — see that file's own header.

// plan 3961 T3.4b: preconvergeProbe (+ its private `_preconvergeCache`) moved to
// scripts/coord/land/queue-probe.mjs — see that file's own header.

// plan 3961 T3.4: the worktree-scoped prep ⇄ land ownership handshake (HEAD_LOCK_WAIT_MS,
// HEAD_LOCK_POLL_MS, PREEMPT_GRACE_MS, HEAD_LOCK_PREEMPT_RESERVE_MS,
// HEAD_LOCK_INDETERMINATE_POLLS, the head-lock-wait sidecar constants,
// readHeadLockWaitTally/writeHeadLockWaitTally) moved to scripts/coord/land/head-lock.mjs — see
// that file's own header.

// plan 3961 T3.4: worktreeLockFor (+ its private _worktreeLockPathCache), takeWorktreeLock,
// dropWorktreeLock, acquireWorktreeBeforePreflight, rebaseHeadHoldClock, renewOrAbort, and
// WorktreeLockLost moved to scripts/coord/land/head-lock.mjs (imported back above) — see that
// file's own header. `worktreeLockFor` also LEAVES the `spine` deps-container group with this
// move (see deps.mjs's own comment); queue.mjs's dispatchLandPrep now imports it from
// head-lock.mjs directly instead.

// plan 3961 T3.4: acquireWorktreeLockAtHead (+ nested readLockEntryChecked, attemptPreemption)
// moved to scripts/coord/land/head-lock.mjs (imported back above) — see that file's own header.

// plan 3961 T3.3: the speculative background dispatch (dispatchLandPrep,
// autoSpawnQueueWatcher) moved to scripts/coord/land/queue.mjs — see that file's own header.

// plan 3961 T3.6: worktreeMutationKind moved to scripts/coord/land/rebase-sync.mjs
// (imported back below) — see that file's own header.

// plan 3961 T3.4b: attemptPreconverge moved to scripts/coord/land/queue-probe.mjs, alongside
// preconvergeProbe above. Its only caller (queueEnqueueAndGate) lives in queue.mjs, a sibling
// core module, so neither name is imported back into this file — see queue-probe.mjs's own header.

// Enqueue (ALL lanes — exempting 🟩 reintroduces the livelock: any master
// advance invalidates the head 🟥's in-flight rebase) and proceed only when
// head-of-queue. Non-head: default = seam out QUEUE_WAIT (slot RETAINED;
// re-invoking keeps the position since enqueue is idempotent); --wait = poll
// in-process every ~260 s (attended/TTY, plan 665 G4.3); --wait-chunk (plan
// 2170) = the UNATTENDED bounded twin — block in-process up to chunkSec
// (≤ L.WAIT_CHUNK_MAX_SEC, under the 600s Bash tool ceiling), then seam
// QUEUE_WAIT for a same-turn re-invoke; WAIT-ONLY (at head it seams instead
// of landing — the plan-662 detached-kill class must never reach a merge) and
// probe-only on conflicts (the plan-1805 pin: an unattended waiter NEVER
// auto-resolves; a conflicted probe seams out immediately). A slug that
// vanished from the queue mid-wait (stale-head steal while we slept) is
// re-enqueued at the tail. DW_FAKE_QUEUE_POS injects a status payload for
// deterministic tests (mirrors DW_FAKE_DIFF). Called from INSIDE main()'s
// try/finally so a throw here (status fetch failure, JSON parse) still hits
// the finally's dequeue — never an orphaned slot (review fix, plan 504).
// The ONE slug→plan-file resolver (extracted per review 2328 — planPriorityFor had
// copied closeOutSingle's inline pattern, and two drifting copies of the plan-822
// case-sensitivity dance is exactly how an edge-case fix lands in one and rots in
// the other): resolve by numeric ID for modern slugs (case-free — the slug can
// lowercase the category tag while the tracked file keeps mixed case); fall back to
// the basename-keyed resolvePlanRel for legacy date-prefixed slugs (`2026-05-17-…`,
// whose digits-after-dash fail the modern-id lookahead; all-lowercase, so no case
// bug). `opts` passes through ({ archived: true } resolves the archive/ copy).
function resolvePlanRelForSlug(lsPlans, slug, opts) {
  const planId = (slug.match(/^(\d{3,})-(?![0-9])/) || [])[1];
  return planId
    ? L.resolvePlanRelById(lsPlans, planId, opts)
    : L.resolvePlanRel(lsPlans, `${slug}.md`, opts);
}

// plan 3961 T3.3: planPriorityFor moved to scripts/coord/land/queue.mjs (its only caller,
// queueEnqueueAndGate, moved with it) — see that file's own header.

// plan 3295 E5: the per-plan `landGate:` tier, read the SAME way planPriorityFor above reads
// `priority:`. plan 4066 task 2a: planLandGateFor moved whole to scripts/coord/land/spine.mjs
// (imported back above) — see that file's own header.

// plan 3961 T3.3: queueEnqueueAndGate (the FIFO enqueue-and-wait loop) moved to
// scripts/coord/land/queue.mjs (imported back below) — see that file's own header.

// plan 692: the close-safety banner. hhmmNow is the local HH:MM stamped at emit time
// (a `<hh:mm>` placeholder under --dry-run keeps the spine-test output deterministic);
// emitDoNotClose writes the 🔴 "<short why> · HH:MM" line — the LAST stdout line of a
// halt — AFTER the HANDOFF + JSON, so the drain's `^HANDOFF:` parser is untouched.
function hhmmNow() {
  return DRY ? '<hh:mm>' : new Date().toTimeString().slice(0, 5);
}
function emitDoNotClose(code, state) {
  process.stdout.write(L.doNotCloseBanner(code, state, hhmmNow()) + '\n');
}

// plan 1653: land-progress visibility. A real (non --dry-run) run is otherwise silent
// on stdout/stderr for the ENTIRE spine — every child this file spawns has its stdio
// piped/ignored (see run()/gitMain() above) — except at a HANDOFF halt or the final
// step-12 report, so a multi-minute land (build preflight, WebKit mobile gate, a FIFO
// queue wait, the merge, the deploy check, close-out, teardown) looks
// IDENTICAL on the terminal whether it's progressing normally or hung (operator report,
// 2026-07-10). stepLog prints a bracketed step-boundary line to stderr so a watching
// session sees forward motion; it never touches stdout, so it can't interleave with the
// HANDOFF/JSON machine-readable lines emitSeam writes there. The clock is a MODULE-level
// var, deliberately NOT a field on `state` — emitSeam does a bare `JSON.stringify({ …,
// state })`, so anything hung on `state` leaks into every HANDOFF's machine-readable
// payload; this stays a pure side-channel. `_stepLogT0` is set ONLY under `!DRY` (see
// main()), so the single null-check below is the one source of truth for "are we in a
// real run" — no separate `DRY` disjunct to keep in sync. No-ops under --dry-run so the
// existing dry-run trace-matching tests are untouched.
let _stepLogT0 = null;
// plan 2443: the same step boundaries stepLog already prints, CAPTURED as structured phase
// timings for the terminal sidecar. Two symptom fixes (plans 2414, 2433) fired in one afternoon
// on assumptions about how long a land takes, and nothing owned the DURATION — because nothing
// recorded it. `measure-land-duration.mjs` mines the queue-side phases out of pushed history,
// but commit timestamps CANNOT split the one window that matters (the post-rebase force-push's
// gate battery vs the ephemeral merge worktree's checkout: both sit between the branch tip and
// the merge commit). These boundaries split it: `sincePrevMs` on `rebase: branch synced` is the
// gate-battery term, and on `merge: landed as …` the ephemeral-worktree term.
//
// MODULE-level, deliberately — same reason as `_stepLogT0` above: emitSeam does a bare
// `JSON.stringify({ …, state })`, so anything hung on `state` leaks into every HANDOFF payload.
// Bounded so a retry loop that logs per attempt can never bloat the sidecar.
export const STEP_PHASE_CAP = 200;
let _stepPhases = [];

// Append one boundary to `buf`, in place. `sincePrevMs` is the cost of the step that ENDED at
// this boundary — measured from the previous boundary, or from t0 for the first one. Past
// STEP_PHASE_CAP entries the append is dropped rather than growing without bound; the cap is
// far above a real land's ~15 boundaries and exists only so a retrying non-fatal step (see
// bestEffortQueueCall, which stepLogs per failed attempt) can never bloat the sidecar.
export function appendPhase(buf, step, nowMs) {
  if (buf.length >= STEP_PHASE_CAP) return buf;
  const prev = buf.length ? buf[buf.length - 1].atMs : 0;
  buf.push({ step, atMs: nowMs, sincePrevMs: nowMs - prev });
  return buf;
}

function stepLog(state, msg) {
  if (_stepLogT0 == null) return;
  const nowMs = Date.now() - _stepLogT0;
  appendPhase(_stepPhases, msg, nowMs);
  process.stderr.write(`[done-worktree ${state.slug}] ${msg} (+${(nowMs / 1000).toFixed(0)}s)\n`);
}

// plan 4066 task 1: the PRODUCTION setter for `_stepLogT0`. The heartbeat clock is stamped once,
// at the top of the preflight phase; when that phase moves to scripts/coord/land/spine.mjs the
// private `let` becomes unreachable across the module boundary (the old test-only setter
// stepLogT0ForTest went with plan 5282's gate removal). A pure write, deliberately: the
// `!DRY` decision is phase policy and stays at the call site, exactly as it reads today.
function stampStepLogClock() {
  _stepLogT0 = Date.now();
}

// opts (plan 504): keepQueue — the queue slot survives this halt (QUEUE_WAIT, QUEUE_AT_HEAD, a
// lost merge-push race at the head). The default halt demotes the LANDING mark AND releases the slot.
// plan 5282: the "holding" variant (LAND_BLOCKED_HOLDING: keep row + slot through a
// conflict) is gone — a merge conflict now releases the slot and the author re-enters at the tail.
// plan 5736: a halt is a VALUE — after its side effects this throws a SeamExit (never returns, never
// exits); main()'s catches rethrow it first and the entry exits through exitLandProcess.
function emitSeam(code, reason, state, { keepQueue = false } = {}) {
  // main()'s "finally" also runs on the way out, but demote+release HERE first so the HANDOFF the
  // agent reads is already mutex-clean. That finally skips its release when the in-flight SeamExit
  // says keepQueue, which is what lets the keepQueue variant retain its slot (plan 5736).
  releaseMutexIfHeld(state);
  if (!keepQueue) dequeueQueueIfHeld(state);
  process.stdout.write(`HANDOFF:${code}\n`);
  process.stdout.write(JSON.stringify({ code, reason, state }, null, 2) + '\n');
  emitDoNotClose(code, state); // plan 692: 🔴 close-safety banner — the last line a halt prints
  writeResultSidecar(state, { code, exitCode: L.EXIT[code] }); // plan 665 G4.1: record before exit
  throw new SeamExit(code, L.EXIT[code], { keepQueue });
}

// plan 5736: the ONE place a land process exits with a code (the entry's seam and crash paths, the
// pre-work usage/re-exec returns, and the deadline timer's LAND_TIMEOUT halt, which cannot throw
// into main() from a timer callback). process.exit also fires the 'exit' listeners that stop the
// deadline watchdog, which main() skips (`deadline?.disarm()`) on any halt.
function exitLandProcess(exitCode) {
  printLandLogLast();
  process.exit(exitCode);
}

// plan 6925: the land's log path is its LAST line on every real exit (clean, halted, crashed, timed
// out), so a land piped into `tail` or `head` still names its full log. The first line stays (it
// is printed as soon as the tee is installed); `landLogPath` is null in --dry-run and when the
// scratch folder is unwritable, and then nothing prints. Never throws: a diagnostic line must not
// change an exit.
function printLandLogLast() {
  if (!landLogPath) return;
  try {
    process.stdout.write(`Land log: ${landLogPath}\n`);
  } catch {
    /* diagnostic only */
  }
}

// plan 1605: derive the CANONICAL board/plan slug from a resolved worktree BRANCH name. plan 4066
// task 2a: canonicalSlugFromBranch AND resolveWorktree (the "── git read helpers" section they
// used to open) both moved whole to scripts/coord/land/spine.mjs (imported back above) — see that
// file's own header for the truncated-slug/detached-worktree history this comment used to carry.
// The worktree-resolve test's "canonical slug derivation" cases now import
// canonicalSlugFromBranch from spine.mjs instead of this file.

// plan 5729: the branch diff is the land snapshot's (scripts/coord/land/land-snapshot.mjs);
// the old worktree `origin/master...HEAD` reader (rebase-sync's changedFiles) is deleted.

// plan 3682: a worktree branch must never carry a committed sweep-checkpoint file. The
// checkpoint (`backend/data/data-pipeline/sweep-checkpoints/<date>.json`) is COMMITTED (not
// gitignored) precisely so `--checkpoint-push` can survive a dead cloud sandbox — but the
// sweep's own completed-pass DELETION is what removes it again once the render pass actually
// finishes (weekly-price-sweep.py, ~ its main()'s `_checkpoint_path(sweep_date).unlink()`
// call). A branch reaching master while STILL carrying a checkpoint file at HEAD therefore
// means the pass did not complete — either finish it (`--resume`) or drop the file before
// landing. Diffed against origin/master...HEAD, scoped by pathspec, for worktree-* branches.
// ONE diff attempt, no retry ladder: a diff failure here THROWS (propagates to the
// caller) rather than resolving to `null` ("no violation") — preflight()'s call site converts
// that thrown error into a hard PREFLIGHT_FAIL, never a silent pass-through.
// plan 4057 defect 3: the base is a PARAMETER now, not a re-read of `origin/master` at call time.
// That remote-tracking ref is mutable, and on the `--prep --no-rebase` path it is deliberately NOT
// refreshed (inspectRebasedUnpushed runs with `mayFetch: false`), so this guard could resolve its
// merge base against a STALE tip while the rest of the preflight used a fresher one. Measured
// direction (done-worktree.test.mjs, "plan 4057 defect 3"): a three-dot diff from an OLDER base
// WIDENS the range, so a stale ref makes the guard report checkpoint files that other people's
// already-landed commits introduced — a false positive that blocks a clean branch, not a missed
// detection. preflight() therefore passes the one master tip it resolved for the whole run. The
// default keeps the previous literal so existing direct callers and tests are unchanged.
export function sweepCheckpointOnWorktreeBranch(wtPath, branch, baseSha = 'origin/master') {
  if (slugFromBranch(branch) == null) return null;
  // plan 4096 T1: the checkpoint path is the project's (the plugin's `spine.SWEEP_CHECKPOINT_PATHSPEC`);
  // with none there is nothing to guard — and an EMPTY pathspec must never reach `git diff --`, where
  // it would mean "every file".
  const pathspec = landDeps().spine.SWEEP_CHECKPOINT_PATHSPEC;
  if (!pathspec.length) return null;
  let files;
  try {
    files = run('git', [
      '-C',
      wtPath,
      'diff',
      '--name-only',
      `${baseSha}...HEAD`,
      '--',
      ...pathspec,
    ])
      .split('\n')
      .filter(Boolean);
  } catch (err) {
    throw new Error(
      `sweep-checkpoint worktree-branch diff could not be computed (plan 3682): ${err.message || err}`,
    );
  }
  return files.length ? files : null;
}

// plan 5742 B1: resolveSeedShardDir and its merge-base twin (the REVIEW-only seed-only carry's
// seed root, plan 3295 / plan 4057 defects 2+4) are gone with that carry: the review record's key
// covers reviewable paths only, so nothing reads a seed root to decide review currency.

// plan 1300: the sharded-layout analogue of the retired monolith-ref seed reader (deleted,
// plan 3078; its replacement MONOLITH_RESURRECTED refusal was retired by plan 5390)
// for the pre-merge seed gates
// (status-flip / price-trust / chains + paged-record wiki checkpoint). Those gates
// compare base↔head PER RECORD ID (statusFlipSeam / changedPriceClinics /
// pagedClinicChanged all map by id), so a view holding ONLY the records whose shard
// files are in the diff is semantically identical to the full corpus: an unchanged
// record contributes nothing on either side. chains[] is read only when chains.json
// itself changed.
// Plan 6952 reads each pinned side with one tree listing per argv slice and one
// `cat-file --batch` per 256 objects. The base is the snapshot's merge-base and
// the head is its pushed tip. The tree lookup still decides absence (plan 5729).
// Read failures throw with the path so the context can report PREFLIGHT_FAIL.
function shardViewGit(wtPath) {
  return (args, opts = {}) =>
    execFileSync('git', ['-C', wtPath, ...args], {
      encoding: 'utf8',
      maxBuffer: GIT_MAXBUFFER,
      env: gitEnv(),
      timeout: landSyncTimeout(),
      ...opts,
    });
}

export function readShardGateViews(
  wtPath,
  baseSha,
  headSha,
  changed,
  seedShardDir,
  shardIdPattern,
  { git: gitRun = shardViewGit(wtPath) } = {},
) {
  // One layout encoding for all gates: L.shardFileRx (plan-1300 review finding 9).
  // plan 3960 review fix: `shardIdPattern` (cfg.shardIdPattern) now reaches this reader too — a
  // configured non-default pattern used to recognize a changed custom shard only in seedScopeOf's
  // mutex scoping (L.seedScopeOf below), while this reader stayed on the default record regex and
  // silently produced empty gate views for it.
  const shardRx = shardIdPattern
    ? L.shardFileRx(seedShardDir, L.deriveShardPatterns(shardIdPattern).shardRelSrc)
    : L.shardFileRx(seedShardDir);
  const shardPaths = changed.filter((f) => shardRx.test(f));
  const chainsPath = `${seedShardDir}/chains.json`;
  const chainsInDiff = changed.includes(chainsPath);
  const wanted = chainsInDiff ? [...shardPaths, chainsPath] : shardPaths;
  const view = (sha) => {
    if (!wanted.length) return { records: [], chains: [] };
    const tip = String(sha).slice(0, 9);
    const cannotRead = (path, reason, suffix = '') => {
      const text = String(reason?.stderr || reason?.message || reason).trim();
      return new Error(`seed gate view: cannot read ${path} at ${tip}: ${text}${suffix}`);
    };
    const wantedSet = new Set(wanted);
    const listed = listTreeEntries(
      (args) => {
        try {
          return gitRun(args, { stdio: 'pipe' });
        } catch (error) {
          const sliceLength = args.slice(4).length;
          throw cannotRead(
            args[4] ?? wanted[0],
            error,
            ` (ls-tree slice of ${sliceLength} paths starting at this path)`,
          );
        }
      },
      sha,
      wanted,
    );
    const byPath = new Map(
      listed.filter((entry) => wantedSet.has(entry.path)).map((entry) => [entry.path, entry]),
    );
    const entries = [];
    const pathByObject = new Map();
    for (const path of wantedSet) {
      const entry = byPath.get(path);
      if (!entry) continue;
      if (entry.type !== 'blob') throw cannotRead(path, `expected a blob, found ${entry.type}`);
      entries.push(entry);
      if (!pathByObject.has(entry.sha)) pathByObject.set(entry.sha, path);
    }

    let blobs;
    let firstPathInBatch;
    try {
      blobs = readBlobBuffers(
        (args, opts) => {
          const [firstSha] = opts.input.toString('ascii').split('\n', 1);
          firstPathInBatch = pathByObject.get(firstSha);
          return gitRun(args, { stdio: 'pipe', ...opts });
        },
        entries.map((entry) => entry.sha),
      );
    } catch (error) {
      const namedShas = String(error?.message ?? error).match(
        /\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/gi,
      );
      const failedPath = namedShas
        ?.map((objectSha) => pathByObject.get(objectSha.toLowerCase()))
        .find(Boolean);
      if (failedPath) throw cannotRead(failedPath, error);
      throw cannotRead(firstPathInBatch, error, ' (batch starting at this path)');
    }

    const parsed = new Map();
    for (const [index, { path, sha: objectSha }] of entries.entries()) {
      const blob = blobs[index];
      if (blob === null) throw cannotRead(path, `missing git object ${objectSha}`);
      try {
        parsed.set(path, JSON.parse(blob.toString('utf8').trim()));
      } catch (error) {
        throw new Error(`seed gate view: ${path} at ${tip} is not JSON: ${error.message}`);
      }
    }
    const records = [];
    for (const p of shardPaths) {
      const c = parsed.get(p);
      if (c) records.push(c);
    }
    return { records, chains: (chainsInDiff && parsed.get(chainsPath)) || [] };
  };
  return { base: view(baseSha), head: view(headSha) };
}

// plan 5729: the old merge-base reader (its swallowed fetch, its null contract) is deleted; the seed gate
// views read the land snapshot's pinned base (land-gate-seed.mjs's runSeedGateViewsContextExtra).

// plan 3961 T3.6: tryRebase, the sync-skip primitives (SYNC_SKIP_SUBJECTS_SHOWN, SYNC_SITE,
// trySkipSync, logSyncSkipped), the land-prep/land-spec scratch-marker quartet
// (slugScratchMarker, landPrepMarker, landSpecMarker), and the speculative-stacking
// git-history primitives (isAncestor, commitParents) all moved to
// scripts/coord/land/rebase-sync.mjs (imported back below where still needed) — see that
// file's own header.

// plan 3961 T3.4b: speculationQueueView moved to scripts/coord/land/queue-probe.mjs (imported
// back above) — see that file's own header.

// plan 3961 T3.4b: unstackSpeculativeBase and foreignStackedBranch moved to
// scripts/coord/land/queue-probe.mjs (imported back above) — see that file's own header.
// `restoreOffSpeculativeBase` above stays here: `clearSpeculativeStackForPrep` (prep-gates
// territory, not yet carved) calls it too, so it joined the `spine` deps-container group instead
// of moving (see deps.mjs's own comment).

// plan 3961 T3.3: the land-attempt sidecar (landAttemptPath, migrateLandAttempt,
// readLandAttempt, writeLandAttempt, and the private max-age constant) moved to
// scripts/coord/land/queue.mjs (readLandAttempt/writeLandAttempt/landAttemptPath imported
// back below) — see that file's own header.

function clearLandAttempt(main, slug) {
  if (DRY) return;
  try {
    rmSync(landAttemptPath(main, slug), { force: true });
  } catch {
    /* ignore */
  }
}

// review fix (plan 2505 sonnet-review round 4 [1]): the raw query+parse core, shared by
// queueStatusView below (which swallows every failure into null — its established contract,
// several OTHER callers rely on that) and makeQueueHeartbeatStamper's discovery (which needs
// the opposite: a thrown failure it can retry, vs. a clean result — positive or negative — it
// can trust as definitive). One body, two callers wrapping it differently, instead of two
// hand-copied bodies drifting apart on a future landing-queue.mjs shape change.
// plan 3961 T3.3: the queue-status/head-acquisition/requeue cluster (queueStatusRawQuery,
// queueStatusView, markHeadAcquired, releaseHeadTenureAfterRequeue, maybeRequeueToTail,
// dequeueForRework) moved to scripts/coord/land/queue.mjs (queueStatusView imported back below;
// dequeueForRework's last caller here followed it into the core at plan 4042, so this file no
// longer imports it at all) — see that file's own header.

// plan 3961 T3.6b: holdOnResumeGraft and holdOnGraftPayload moved to
// scripts/coord/land/lane-merge.mjs (module-private there — their only caller, phaseLaneMerge,
// moved with them) — see that file's own header.

// plan 3961 T3.3: requeueOnConflictOrReturn moved to scripts/coord/land/queue.mjs (imported
// back below) — see that file's own header.

// plan 1364 Ship 3 / plan 1467: read a batch manifest. plan 4066 task 2a: readBatchManifest moved
// whole to scripts/coord/land/spine.mjs (imported back above) — see that file's own header for
// the manifest-path history this comment used to carry.

// plan 3961 T3.6: the worktree-HEAD reads (originMasterTip, worktreeHeadSha, the private
// `let dryMidPassTip` and its arm* hooks) and the prep-gate sha helpers built on them
// (headShaAfterGate, prepPassEndSha, prepMarkerStampSha) all moved to
// scripts/coord/land/rebase-sync.mjs (imported back below) — see that file's own header.

// plan 3961 T3.6: remoteBranchTip moved to scripts/coord/land/rebase-sync.mjs
// (imported back below) — see that file's own header.
// The files origin/master gained between two shas (the LANDED delta) — feeds the gate-re-run cap.
// DRY honours DW_FAKE_LANDED_DELTA. null on a compute failure ⇒ caller re-runs all applicable
// gates (never trusts a carry-forward it can't justify).
function gitDeltaFiles(wtPath, fromSha, toSha) {
  if (DRY) return DRY_FAKES.landedDelta();
  try {
    return run('git', ['-C', wtPath, 'diff', '--name-only', `${fromSha}..${toSha}`])
      .split('\n')
      .filter(Boolean);
  } catch {
    return null;
  }
}
const nowIso = () => (DRY ? '<ts>' : new Date().toISOString());

// plan 4042: runLandPrep, runLandPrepNoRebase, restorePrepAttachment,
// clearSpeculativeStackForPrep, attemptSpeculativeStack, and runLandPrepLocked moved to
// scripts/coord/land/preflight.mjs (runLandPrep imported back above, called from main()'s
// `--prep` branch) — see that file's own header for what stayed behind and why.

// plan 3961 T3.6b: mergeToMaster moved to scripts/coord/land/lane-merge.mjs
// (module-private there — its only caller, phaseLaneMerge, moved with it) — see that file's
// own header.

// plan 651: is this branch's merge ALREADY on origin/master (a prior partial/interrupted
// close-out landed it and only bookkeeping remains)? When true, main() skips the whole
// pre-merge prep — review/build/artifact seams, the FIFO queue enqueue, the
// rebase — so a bare `done-worktree <slug>` re-run goes straight to the
// merge step (mergeBranchToMaster re-detects this and skips the re-merge) + close-out,
// instead of re-enqueueing at the BACK of the landing queue for pure bookkeeping (the 642
// land: head slot lost, ETA ~64 min). plan 4066 task 2a: isBranchAlreadyLanded moved whole to
// scripts/coord/land/spine.mjs (imported back above) — see that file's own header for the
// gpt-review 3972 probe-shape history this comment used to carry.

// plan 850: a crash with state.mergeSha still null may have happened AFTER the ephemeral push
// reached origin/master but BEFORE mergeToMaster's return-value assignment (a post-push fetch/sync
// throw). Probe origin for the real merge sha so the CRASH sidecar is honest — "landed (teardown
// incomplete)" rather than "nothing merged" (the plan-844 false-null that invites a clobbering
// hand-merge). Best-effort and fully guarded: it must NEVER throw and mask the original crash.
function recoverLandedMergeSha(MAIN, branch) {
  if (DRY || !MAIN || !branch) return null;
  try {
    const run = (cwd, args) => gitMain(cwd, args);
    if (branchAlreadyLanded(MAIN, branch, { run })) {
      return landedMergeSha(MAIN, branch, { run }) || null;
    }
  } catch {
    /* probe failed — leave mergeSha null (genuinely unproven) */
  }
  return null;
}

// ── plan 3961 T1d: the land spine's extension-point registries ────────────────────────────────
//
// The spine builds its registries ONCE (landRegistries below) and then addresses each seam and
// each post-merge / close-out / context step through them instead of by direct call. `where`
// strings are deliberately distinct per source so registry.mjs's validation errors name the file
// that produced a bad entry. plan 5282: there is no `prepGates` point any more — the land runs no
// gates — so the registries carry landSeams, postMerge, closeOutExtras and contextExtras only.

/**
 * The ONE frozen bag every scripts/project/ seam/step factory receives (plan 3961 D4), because a
 * project module cannot import done-worktree.mjs (the CLI entry, and a cycle) — so any
 * spine-internal helper a project step uses has to arrive as a parameter. Memoized: one bag per
 * process. plan 5282: the gate members (the chunk-cap, ledger, pass-cache, test-queue, build,
 * battery and price-trust helpers) are gone with the gates; what is left is what the deploy step,
 * the close-out extras and the seed-views context extra read (each
 * factory's `spine` parameter, typed as registry.mjs's `SpineBag` — plan 5740 retired the per-factory
 * SPINE_MEMBERS_* lists and their requireSpine check).
 */
/** @type {import('./coord/land/registry.mjs').SpineBag | null} */
let SPINE_BAG = null;
/** @returns {import('./coord/land/registry.mjs').SpineBag} */
function spineBag() {
  if (!SPINE_BAG) {
    SPINE_BAG = Object.freeze({
      DRY,
      run,
      stepLog,
      emitSeam,
      // plan 4042 (T1 tail, land-gate-seed.mjs's SPINE_MEMBERS_SEED_GATE): the seed-gate-views
      // contextExtras entry's own reader — it lives, unexported, in this file.
      readShardGateViews,
    });
  }
  return SPINE_BAG;
}

/**
 * The core landSeam implementations, in the `{ check }` bag shape coreSeams() takes.
 *
 * `conclusion` (plan 3961 T2.6/D2): joined the core roster here, alongside review/findings — the
 * seam's MECHANISM is generic over sharded record files, and only its guarded field list is
 * project vocabulary, so it takes `c.worldClaimFields` (sourced from `coord.config.json ->
 * land.worldClaimFields`) as a parameter rather than reading a hardcoded constant. Was previously
 * registered by this module's own (now-deleted) `vetappLandSeamEntries()` under
 * `where: 'spine (vetapp, pre-T2)'` — see the § landRegistries() header above for the history.
 *
 * @returns {import('./coord/land/seams-core.mjs').CoreSeamImpls}
 */
function coreSeamImpls() {
  return {
    // plan 5742 B1: both read the land's ONE review-record read (`c.reviewRecord`, preflight.mjs
    // recordedReviewRecord): the review seam its current verdict (and, for the reason, the stale
    // record's facts); the findings gate the current record's findings. Currency is decided once.
    review: {
      check: (c) =>
        seamResult(
          L.reviewSeam(c.changed, c.recordedVerdict, {
            stale: staleReviewRecordFacts(c.reviewRecord),
          }),
        ),
    },
    findings: {
      check: (c) => {
        const record = c.reviewRecord?.current ? c.reviewRecord.record : null;
        const halt = L.findingsGate(record, c.planExists);
        // plan 8478: say how many must-fix findings were closed by hand; never a reason to stop.
        const closedByHand = halt ? null : L.handClosedMustFixLine(record);
        if (closedByHand) console.log(closedByHand);
        return seamResult(halt);
      },
    },
    // plan 4056 (the seam fold): the one CORE-registered adopter of the three new landSeams
    // fields. Its guard, its --resume code and its marker family were all spelled inline by
    // `runStatusFlipAndConclusionReviewGates`; they are declared here instead, and
    // `runLandSeamStep` runs them. The guard is verbatim — the same
    // !DRY/!alreadyLanded/shardsInDiff outer condition the wrapper shared with status-flip, PLUS
    // the handoff-layout condition only this seam carried. Verdicts now live on coord/reviews;
    // the layout condition remains to preserve which consumers run this gate.
    conclusion: {
      applies: (_diff, c) =>
        !c.DRY && !c.alreadyLanded && c.shardsInDiff && c.handoffLayout === 'sessions',
      seamCode: L.SEAM.CONCLUSION_REVIEW,
      markerFamily: {
        key: 'conclusion',
        lookup: (c) => recordedConclusionVerdict(c.MAIN, c.slug, c.wtPath, c.state),
        recorder: 'record-conclusion.mjs',
      },
      check: (c) =>
        seamResult(
          L.conclusionReviewSeam(
            c.changed,
            c.seedGateBase?.records ?? null,
            c.seedGateHead?.records ?? null,
            c.seamMarker,
            c.shardIdPattern,
            c.worldClaimFields,
            c.seedLaneFile,
          ),
        ),
    },
    acceptance: {
      applies: (_diff, c) => !c.DRY && !c.alreadyLanded,
      seamCode: 'ACCEPTANCE_CHECK',
      check: (c) => {
        const outcome = readAcceptanceOutcome(c.MAIN, c.slug, c.wtPath, c.state);
        c.state.acceptance = outcome;
        if (outcome.status === 'current') {
          const { counts, verdict, notMet, unplannedFiles, shardChangeCount } = outcome;
          const summary = verdict === 'NOTHING-TO-COMPARE' ? 'nothing to compare against' : verdict;
          console.log(
            `acceptance-check: ${summary} — ${counts.met} met, ${counts.notMet} not met, ` +
              `${counts.cannotTell} cannot tell from the branch; ${unplannedFiles} unplanned files; ` +
              `${shardChangeCount} shard changes`,
          );
          for (const { label, planId, answer, text } of notMet) {
            const shortText = text.replace(/\s+/g, ' ').trim();
            console.log(
              `acceptance-check: ${label} (plan ${planId}) — ${answer}: ` +
                (shortText.length > 160 ? `${shortText.slice(0, 157)}…` : shortText),
            );
          }
        } else if (outcome.status === 'stale') {
          console.log(`acceptance-check: stale (${outcome.staleBecause.join(', ')})`);
        } else if (outcome.status === 'fault') {
          console.error(`acceptance-check: could not read record or plan: ${outcome.error}`);
        } else {
          console.log('acceptance-check: missing');
        }
        printLandedBeside(c.wtPath);
        return seamResult(null);
      },
    },
  };
}

// Memoized per MAIN. A land is one repo root, but keying on it rather than using a single slot
// keeps the test harness (which drives several sandboxes in one process) honest.
const LAND_REGISTRY_CACHE = new Map();

/**
 * Build (or return the memoized) five land registries for this checkout.
 */
async function landRegistries(mainDir, wtPath = null) {
  return landRegistriesSync(mainDir, wtPath);
}

// plan 8466: information only, so a module that is absent or broken is caught here and costs the
// land one line at the acceptance seam, never its boot.
/** @type {any} the module, or `{ error }` when it did not load */
const LANDED_BESIDE = await import('./coord/landed-beside.mjs').catch((error) => ({ error }));
const LANDED_BESIDE_FILES = 10; // plan 8466: keeps the land log short; the CLI lists them all

/** Print the code files another land changed since this branch was cut. Never stops the land. */
function printLandedBeside(wtPath) {
  try {
    if (LANDED_BESIDE.error) throw LANDED_BESIDE.error;
    const beside = LANDED_BESIDE.landedBeside({ dir: wtPath });
    const shown = { limit: LANDED_BESIDE_FILES, quiet: true };
    for (const line of LANDED_BESIDE.formatLandedBeside(beside, shown)) console.log(line);
  } catch (error) {
    console.log(
      `landed-beside: not listed (${String(error?.message).replace(/\s+/g, ' ').trim()})`,
    );
  }
}

// plan 4096 T1: the project layer, loaded ONCE per process as an OPTIONAL plugin. The specifier is
// a LITERAL on purpose (select-battery-tests.mjs's pass-cache and module-graph.mjs's closure read a
// literal dynamic import as an ordinary edge). `importOptional` returns null ONLY when
// scripts/project/land-plugin.mjs itself is absent — core only; a plugin that exists but throws,
// or whose own import is missing, fails the boot here rather than degrading into a core-only land.
// Top-level await: this module's remaining top-level code — the bindLandDeps() call below — runs
// after it, so the plugin's container groups are in hand for the ONE bind.
const LAND_PLUGIN = await importOptional(
  new URL('./project/land-plugin.mjs', import.meta.url),
  () => import('./project/land-plugin.mjs'),
);
// plan 5740 S1: the ONE bag check kept on purpose. The public coord kit promises this seam to
// repos whose plugin the typecheck never sees, so the loaded module is checked here, at the
// boundary (it exports landPlugin(); its result carries only the four points and
// containerGroups). Everything behind this line trusts the types.
const callLandPlugin = LAND_PLUGIN
  ? checkPluginModule(LAND_PLUGIN, 'scripts/project/land-plugin.mjs', {
      markerFamilyKeys: Object.keys(L.MARKER_FAMILIES),
    })
  : null;
// plan 5740: the plugin's registrations, built ONCE per process (it used to be built twice — at
// the container bind and again per registry build). Assigned at the bind below, before any land
// phase reads it; every entry is a stateless closure over the memoized spine bag.
/** @type {import('./coord/land/registry.mjs').LandPluginResult | null} */
let LAND_PLUGIN_RESULT = null;

// plan 4096 T1/S9: the body of landRegistries(), as a synchronous builder — nothing in it awaits
// (the project plugin is loaded ONCE at boot, before bindLandDeps).
function landRegistriesSync(mainDir, wtPath = null) {
  const MAIN = mainDir || resolveMain();
  const key = `${MAIN}\u0000${wtPath ?? ''}`;
  const hit = LAND_REGISTRY_CACHE.get(key);
  if (hit) return hit;
  // plan 4096 T1: the project's registrations come from the optional plugin (LAND_PLUGIN, loaded
  // above); absent, the core rosters stand alone. plan 5740: built once per process
  // (LAND_PLUGIN_RESULT); the registry merges them with the core's by `order`.
  const plugin = LAND_PLUGIN_RESULT;
  const built = buildRegistries({
    landSeams: [
      // core: review-marker (2.5), findings-open (2.55), conclusion-review (2.672 — joined at
      // T2.6, plan 3961 D2).
      { where: 'core', entries: coreSeams(coreSeamImpls()) },
      // plan 3961 T2.5: status-flip (2.67) + wiki-checkpoint (2.68), from the plugin — order values
      // are unchanged, so the merged, sorted landSeams order is identical to before this split.
      ...(plugin?.landSeams ?? []),
    ],
    // plan 3961 T2.8: postMerge's one entry — the `deploy` step (scripts/project/deploy.mjs).
    // The core registers none.
    postMerge: plugin?.postMerge ?? [],
    // plan 3961 T2.9a: closeOutExtras gains its first (and today only) entry — the wiki coverage
    // sweep, moved from the spine's own phaseCloseOut into scripts/project/land-closeout.mjs.
    // The core still registers none.
    closeOutExtras: plugin?.closeOutExtras ?? [],
    // plan 4042 (T1 tail): contextExtras gains its first (and today only) entry — the
    // `seed-gate-views` hoist, moved from phasePreflight()'s own "SEED GATE VIEWS" block into
    // scripts/project/land-gate-seed.mjs. The core still registers none.
    contextExtras: plugin?.contextExtras ?? [],
  });
  LAND_REGISTRY_CACHE.set(key, built);
  return built;
}

// plan 4066 task 2a: the async convenience wrapper, landGateRoster, moved whole to
// scripts/coord/land/spine.mjs (imported back above) — see that file's own header. This function
// (landGateRosterFromRegistry) stays: lane-merge.mjs calls it through the `spine` container group
// from OUTSIDE this file, so it cannot move with its wrapper.

// (plan 556's runArtifactFreshnessPreflight — the generated-artifact freshness
//  land-time gate that ran a generated-artifact freshness checker in the
//  worktree — was REMOVED by plan 1024. the generated public search index is now
//  build-generated + gitignored, so there is no committed artifact to regenerate-and-
//  diff before the ephemeral merge. The non-vet leak guard it sat beside still runs at
//  the worktree-branch push (scripts/hooks/pre-push.sh regenerates the index, then checks).)

// The Railway deploy IO shell and checkDeploy live in scripts/project/deploy.mjs's
// deploy postMerge entry.

// ── close-out (success path) ─────────────────────────────────────────
// GATE probe → board.mjs remove (NOT demote — this is success) → git mv +
// promotions → session-entry flip → atomic INDEX archive (local edit + build-index
// regen, all staged) → ONE close-out commit + push → seed-lock release. The
// refs/claims/<id> lock is released earlier, right after the merge (main()'s
// releaseClaimAfterMerge) — NOT here — so a close-out failure can't orphan it.
// plan 1286: memoized per (MAIN, slug, layout) — one done-worktree run asks this identical
// question from 5+ sites, and the origin-first probe can now cost two `git grep` spawns per
// ask. The resolved PATH is stable for the whole run (the close-out edits the file's content,
// never its name), so caching is safe; a null (not found) is cached too — the session entry
// is written before any land reaches these readers.
// plan 4021: the cache holds the whole resolution CHAIN, `{ sf, older }` — `sf` the newest owned
// entry (the write target, what findSessionFile has always returned) and `older` the remaining
// anchored candidates NEWEST-first, retained for session ownership resolution.
// Legacy / single-layout / DRY resolutions have no older entries.
// plan 4021 review round 3 (6b4c33): the path is stable for a run, but the CHAIN is not — a
// freshen or retry that fetches a newer claim entry changes which entry is newest. The chain is a
// pure function of the two refs it greps, so the cache key carries their tips and any ref move
// re-resolves. A tip that cannot be read (anything but "ref absent") skips the cache, and a refused
// resolution (lookup error, ambiguity, owner conflict) is never cached.
const _sessionFileCache = new Map();
function sessionChainRefTips(MAIN) {
  const tips = [];
  for (const ref of ['origin/master', 'HEAD']) {
    try {
      tips.push(
        run('git', ['-C', MAIN, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim(),
      );
    } catch (e) {
      if (e?.status !== 1) return null;
      tips.push('-'); // --verify --quiet exits 1, silently, only for a ref that does not exist
    }
  }
  return tips.join(' ');
}

function resolveSessionEntryChain(MAIN, slug, handoffLayout = 'sessions') {
  // Cache lookup FIRST — a hit must not re-pay the loadCoordConfig disk read either
  // (review 2026-07-02: the config load sat ahead of the cache check, so hits still parsed
  // coord.config.json every time).
  const live = handoffLayout !== 'single' && !DRY;
  const tips = live ? sessionChainRefTips(MAIN) : '';
  const cacheKey = tips === null ? null : `${MAIN}|${slug}|${handoffLayout}|${tips}`;
  if (cacheKey && _sessionFileCache.has(cacheKey)) return _sessionFileCache.get(cacheKey);
  const { paths } = loadCoordConfig(MAIN);
  let refused = false;
  const chain =
    handoffLayout === 'single'
      ? {
          sf: paths.rollingHandoffFile,
          entries: [paths.rollingHandoffFile],
          anchored: false,
          ref: null,
        }
      : DRY
        ? (() => {
            const sf = `${paths.sessionsDir}/<session>.md`;
            return { sf, entries: [sf], anchored: false, ref: null };
          })()
        : findSessionFileUncached(MAIN, slug, paths, () => {
            refused = true;
          });
  if (cacheKey && !refused) _sessionFileCache.set(cacheKey, chain);
  return chain;
}

function findSessionFile(MAIN, slug, handoffLayout = 'sessions') {
  return resolveSessionEntryChain(MAIN, slug, handoffLayout).sf;
}

function findSessionFileUncached(MAIN, slug, paths, onRefused = () => {}) {
  const none = { sf: null, entries: [], anchored: false, ref: null };
  // plan 1286: record-review publishes the marker/sidecar straight to origin (coordWrite), so
  // origin/master is the source of truth and MAIN's HEAD may lag (its ff is opportunistic).
  // Grep the fetched origin ref FIRST (the preflight already fetched), then MAIN's HEAD
  // (--no-push / offline records exist only there).
  //
  // plan 2838: the SAME shared protocol record-marker-cli.findSessionFile drives
  // (L.resolveSessionEntry) — `*.md` entries only, the frozen pre-205 archive excluded at the
  // git level AND in the ranker, the anchored `**Branch:**` ownership line preferred over a
  // bare mention, an un-disambiguatable legacy match refused. This half is the one that
  // matters most: the writer's mis-resolve clobbers a record, but a mis-resolve HERE lets the
  // reviewSeam / FINDINGS_OPEN land gates pass a land on a stranger's verdict and dispositions.
  //
  // Fail CLOSED: a null here reads to every caller as "no session entry", which halts the
  // review/findings gates rather than passing them — the safe side of an ambiguity. That is also
  // why neither refusal falls through to the next ref. plan 4021 review round 2 (ae1b7d): the
  // ref walk itself is the ONE shared L-free helper record-marker-cli also drives.
  const chain = resolveSessionChainOverRefs({
    refs: ['origin/master', 'HEAD'],
    slug,
    paths,
    tool: 'done-worktree',
    report: (msg) => {
      onRefused();
      process.stdout.write(msg + '\n');
    },
    // review round 3 (5ffd98): only "no match" or a missing ref is an empty answer; any other grep
    // failure throws, and the shared resolver refuses (fail closed) rather than reading HEAD.
    grepFor: (ref) => (pattern, pathspec, mode) =>
      grepOrNoMatch(() =>
        run('git', [
          '-C',
          MAIN,
          'grep',
          '-l',
          mode === 'regex' ? '-E' : '-F',
          pattern,
          ref,
          '--',
          ...pathspec,
        ]),
      ),
    readEntryFor: (ref) => (p) => run('git', ['-C', MAIN, 'show', `${ref}:${p}`]),
  });
  return chain || none;
}

// best-effort; a failure is recorded, never thrown. A seam halt is not a failure: it passes
// through untouched (plan 5736).
function tryStep(state, label, fn) {
  try {
    return fn();
  } catch (e) {
    if (isSeamExit(e)) throw e;
    (state.teardownErrors ||= []).push(`${label}: ${e.message || e}`);
    return null;
  }
}

// ── plan 971: post-merge close-out in an EPHEMERAL worktree off origin/master ──
// The branch MERGE already landed on origin (mergeToMaster → land-lib's ephemeral lander).
// The remaining bookkeeping — the archive/INDEX/session close-out commit + the board/queue/
// mint coordWrites — used to run against the SHARED main checkout, so a sibling's uncommitted
// dirt there REFUSED the coordWrites (coordWrite's assertCleanOutsidePathspec) and blocked a
// completed land (the 956 44-min double-block). Run it in a freshly-checked-out detached
// worktree instead: zero foreign dirt, so coordWrite never refuses and its ff-only freshen
// always advances. The shared main checkout is fast-forwarded OPPORTUNISTICALLY afterward
// (best-effort, skipped if dirty) — it is never the source of any push, so its cleanliness no
// longer gates a land. DRY skips all of this (main() calls closeOut(MAIN) directly), so the
// dry-run command trace is byte-identical to pre-971.
// plan 4695 D3: resolve origin's execution branches before the race window, but only when the
// waiting-blocked lane on origin/master names this land's plan id at all (one local git grep), so a
// land with nothing to promote never pays the ls-remote. A batch land always resolves. `undefined`
// means "not resolved here": promoteWaitingBlocked keeps its lazy in-window read.
// plan 3961 T2.8: resolveDeployGateTree (and installDepsForDeployGate/DEPLOY_GATE_INSTALL_TIMEOUT_MS/
// deployGateWorktreePath above it) moved to scripts/project/deploy.mjs — see that module's own
// header for the full move.

// plan 3961 T2.9a: the decoupled wiki coverage sweep (plan 1082) moved to
// scripts/project/land-closeout.mjs as the vetapp `closeOutExtras` registry entry
// (`wiki-coverage-sweep`) — see that module's own header for the full move.

// plan 2697 — hand the land over to MAIN's copy of the spine when this process loaded a
// different one (the normal case: the session self-invokes from inside its worktree, so Node
// loaded THAT checkout's spine, frozen at whatever commit the branch was cut from). See
// done-worktree-lib.mjs § "run the land spine from MAIN" for the incident this closes.
//
// Contract, precisely (gpt-review 4a4a81 sharpened this): the guard itself can only REDIRECT a
// land, never block one — an unreadable file, a missing MAIN copy, a MAIN copy that does not even
// parse, or a spawn that never starts all fall through to the copy already loaded, exactly as
// before this guard existed. But once MAIN's spine HAS STARTED it IS the land, so its exit code is
// the land's; re-running the land here after a started child failed would double-run it. The
// realistic "MAIN is broken" case — a truncated or half-written file — is caught by the
// `node --check` preflight below, BEFORE anything is handed over.
// Returns the child's exit code to propagate, or null to continue in THIS process.
//
// Freshness is keyed to the whole local import CLOSURE, not just this file: a safety fix landing
// only in done-worktree-lib.mjs or junction-guard.mjs leaves the entry byte-identical, so an
// entry-only check would fire no handoff and the stale LIBRARY would keep running - this same bug
// one level down. Plan 2401's own fix would have been missed once it moved into junction-guard.mjs.
//
// extractLocalImportTargets returns dir-relative posix paths for static, bare and
// dynamic relative imports, which is exactly the key this digest needs.
//
// Returns { digest, members } - members are scripts-relative posix paths, used by the parse
// preflight below. Never throws; `digest` is null only when the ENTRY itself is unreadable.
function spineClosureDigest(scriptsDir, entryRel) {
  const parts = [];
  const members = new Map(); // scripts-relative posix path -> sha256 of its source
  const seen = new Set();
  const stack = [entryRel];
  let entryReadable = false;
  while (stack.length) {
    const rel = stack.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    let src = null;
    try {
      src = readFileSync(resolvePath(scriptsDir, rel), 'utf8');
    } catch {
      /* handled below */
    }
    if (src === null) {
      // The scanner over-reports on purpose (see extractLocalImportTargets), so a target that
      // does not resolve to a readable file is usually import-shaped prose inside a string, and
      // occasionally a genuinely missing module. Either way: record the absence in the digest and
      // CONTINUE. Nulling the whole digest here would make the guard skip the handoff, i.e. fail
      // OPEN into exactly the stale-spine execution it exists to prevent (gpt-review round 2),
      // and REFUSING on it made a phantom silently do the same (round 6). Recording it is safe
      // because the file that IMPORTED it is itself hashed, so a real deletion still shows up.
      parts.push(`${rel} <unreadable>`);
      continue;
    }
    if (rel === entryRel) entryReadable = true;
    members.set(rel, createHash('sha256').update(src).digest('hex'));
    // Per-file digest computed as we read: retaining every source (~2 MB across the closure)
    // only to re-scan it at the end was pure peak heap for no gain (gpt-review round 2).
    parts.push(`${rel} ${members.get(rel)}`);
    // The scanner blanks comments AND rejects import-shaped text inside strings, so every target
    // it returns is a real dependency (plan 2697 moved that into the shared extractor, where it
    // also fixes adoptClosureGaps). That is what lets a missing member below mean "MAIN really is
    // missing a module" instead of "someone wrote an import in a comment".
    for (const t of extractLocalImportTargets(src, rel)) stack.push(t);
  }
  if (!entryReadable) return { digest: null, members: new Map() };
  const h = createHash('sha256');
  // Keyed by scripts-RELATIVE path, not basename: absolute paths differ between the two trees
  // (they live at different roots) and would make every land look stale, while a basename can
  // collide across subdirectories (`test-helpers/`) and let two swapped modules hash equal
  // (gpt-review round 2). The separator is the ESCAPE \u0000, never a raw NUL byte in this
  // source - a literal NUL makes ripgrep classify the file as binary and skip it entirely.
  for (const p of parts.sort()) h.update(p).update('\u0000');
  return { digest: h.digest('hex'), members };
}

function maybeReexecSpineFromMain(MAIN, argv = process.argv.slice(2)) {
  if (DRY) return null; // keep the dry-run command trace byte-identical
  // gpt-review 15b6b0: --prep re-validates a QUEUED branch's gates and stamps a pass marker the
  // head fast path trusts. A plan whose whole subject is changing prep/gate logic must have that
  // validated by ITS OWN copy, or MAIN's older logic stamps a pass the plan never earned. The
  // store tear lives in the land/teardown path, which --prep never reaches, so excluding it costs
  // this fix nothing.
  if (argv.includes('--prep')) return null;
  let decision;
  let mainFile;
  let mainScripts;
  let run = null;
  let main = null;
  try {
    const runningFile = fileURLToPath(import.meta.url);
    mainScripts = `${MAIN}/scripts`;
    // Spelled `${MAIN}/scripts/<name>.mjs` — the repo's dominant idiom (see build-index.mjs and
    // wiki-coverage-sweep.mjs above) — and NOT `${mainScripts}/done-worktree.mjs`, which is the
    // same path but unreadable to `unresolvedScriptRefReason`: that classifier blanks a literal
    // `scripts/<name>.mjs` before asking whether anything path-shaped survives, so the
    // mainScripts form leaves an interpolation-then-basename residue and classifies as
    // `template-path`. That widens the battery pass-cache key for THIS file from its own import
    // closure back to the whole `scripts/` tree — sound, but a real regression in the cache's hit
    // rate, and pinned by "the pass-cache own-closure selection NARROWS on real sources" in
    // battery-pass-cache.test.mjs (which is how it was caught: the pre-push battery, not review).
    mainFile = `${MAIN}/scripts/done-worktree.mjs`;
    const alreadyReexeced = process.env[L.SPINE_REEXEC_ENV] === '1';
    // Settle the no-op cases BEFORE reading anything, so the common path (a land launched from
    // MAIN itself) touches no files at all (gpt-review 65eb73). These are checked INLINE rather
    // than by calling the decider with sentinel hashes and pattern-matching its prose: keying
    // control flow on a human-readable reason string means renaming that string silently changes
    // behaviour (gpt-review round 2). spineReexecDecision below re-checks them and stays the one
    // authority; this is a cheap pre-filter, not a second opinion.
    if (alreadyReexeced) return null;
    if (L.samePathForPlatform(runningFile, mainFile)) return null;
    if (!existsSync(mainFile)) return null;
    // Both closures, walked once. An earlier cut hashed the entry files first and skipped the
    // walk when they already differed, but the parse preflight below needs the member lists on
    // exactly that path, so the "saved" walk was immediately re-done (gpt-review round 3). One
    // walk each, reused for the decision AND the preflight, is both simpler and cheaper.
    run = spineClosureDigest(dirnamePath(runningFile), basenamePath(runningFile));
    main = spineClosureDigest(mainScripts, 'done-worktree.mjs');
    decision = L.spineReexecDecision({
      runningFile,
      mainFile,
      runningSha: run.digest,
      mainSha: main.digest,
      alreadyReexeced,
    });
  } catch {
    return null; // never let the guard itself fail a land
  }
  if (!decision.reexec) return null;
  // Do not hand a land to a MAIN copy that cannot PARSE: a truncated or half-written file, or one
  // carrying conflict markers, would abort the land when the copy in hand is fine. Checking only
  // the ENTRY was not enough - a malformed IMPORTED module still parses the entry, then kills the
  // child at module-load time (gpt-review round 2).
  //
  // Only members whose CONTENT DIFFERS are checked. Everything else is byte-identical to a file
  // this very process already imported successfully, so it is proven loadable; re-checking the
  // whole ~50-file closure spawned ~50 node processes per handoff for no information
  // (gpt-review round 3). The entry is deduplicated - it is already a member.
  //
  // A member the scanner named but could NOT read is deliberately NOT treated as a broken MAIN.
  // Earlier revisions did exactly that, and it cost two rounds: the scanner over-reports (see
  // extractLocalImportTargets), so a phantom in MAIN made the guard refuse a legitimate handoff
  // and SILENTLY run the stale spine - the failure this whole plan exists to eliminate. Trying to
  // make the scanner exact instead traded that for dropping real imports, which is worse. So the
  // guard no longer depends on scanner precision at all: an actually-missing module in MAIN means
  // MAIN's master is broken for every tool, and it fails LOUDLY (the child dies at module load,
  // the land aborts visibly, nothing is silently corrupted) - the same trade already accepted for
  // the shared-checkout TOCTOU, which every child `scripts/...` spawn in this spine has always had.
  try {
    const childEnv = L.spawnEnv(); // plan 2604: no child inherits implicitly; built once
    let bad = null;
    for (const rel of main.members.keys()) {
      if (run.members.get(rel) === main.members.get(rel)) continue;
      const abs = resolvePath(mainScripts, rel);
      const chk = spawnSync(process.execPath, ['--check', abs], { stdio: 'ignore', env: childEnv });
      if (!chk || chk.error || chk.status !== 0) {
        bad = abs;
        break; // the first failure decides it; resolving the rest is wasted work
      }
    }
    if (bad) {
      console.error(
        `done-worktree: MAIN's spine does not parse (${bad}). Continuing with the copy ` +
          'already loaded (pre-plan-2697 behaviour).',
      );
      return null;
    }
  } catch {
    return null;
  }
  console.error(`done-worktree: ${decision.reason}`);
  let r;
  try {
    // plan 2604: the shared seam merges the layer over process.env and scrubs the RESULT — never
    // a bare `...process.env` spread (done-worktree.test.mjs guards this file for it).
    // plan 5397 S2: the child arms from THIS process's absolute deadline, never a fresh wall.
    const deadline = activeLandDeadline();
    const childEnvVars = L.spawnEnv({
      [L.SPINE_REEXEC_ENV]: '1',
      DW_LAND_INVOCATION_ID: landInvocationId,
      ...(deadline ? { [LAND_DEADLINE_ENV]: String(deadline.deadlineAtMs) } : {}),
    });
    // plan 3832: plan 2697's narrow re-add of ALLOW_LANDED_REVERSION after `spawnEnv`'s scrub
    // (so a land-time override survived the MAIN re-exec) is retired with the override itself —
    // the landed-reversion lint no longer halts, so there is nothing for the spawned MAIN copy
    // to be released from. `spawnEnv`'s no-opt-out scrub contract is left exactly as it was.
    r = spawnSync(process.execPath, [mainFile, ...argv], {
      stdio: 'inherit',
      cwd: MAIN,
      env: childEnvVars,
    });
  } catch {
    r = null;
  }
  // A spawn that never started (ENOENT/EACCES) must NOT silently end the land as a success —
  // fall through and run here instead, which is strictly the pre-2697 behaviour.
  if (!r || r.error || (r.status === null && !r.signal)) {
    console.error(
      'done-worktree: re-exec from MAIN could not start. Continuing with the copy already ' +
        'loaded (pre-plan-2697 behaviour).',
    );
    return null;
  }
  if (r.signal) {
    console.error(`done-worktree: re-execed spine was killed by ${r.signal}`);
    return 1;
  }
  return r.status;
}

// plan 3832: two helpers lived here and are gone with the halt they served —
// `stripReversionReleaseFlags` (which pre-scrubbed the three `--allow-landed-reversion*` flags out
// of argv so `L.parseDoneArgs` could not mistake a release REASON for the slug) and
// `culpritTestRunnerWithPreflightReuse` (which let plan 3210's culprit-test evidence reuse the
// backend/scripts pytest preflight when the head-time rebase had not moved HEAD). With no halt
// there are no release flags to strip and no release decision to gather evidence for. The
// underlying `defaultCulpritTestRunner` / `culpritTestEvidence` stay in the guard module for its
// own `--explain` CLI and suite.

// plan 3815 gpt-review round 3 (findings aba3d8 / 922202, both CONFIRMED): the ONE place the
// disk-headroom prune() call is made, shared by the pre-build preflight call site (phasePreflight,
// below) and the --finish-close-out recovery call site (runFinishCloseOut, immediately below) —
// same real IO, same DRY echo convention (`DRY disk-headroom prune --keep <path> --root <MAIN>`,
// unchanged from round 1/2 when `keep` is passed), same freed-bytes/deleted-count return shape.
// `keep` is OPTIONAL and every caller with no build left to protect omits it: an alreadyLanded
// close-out retry and --finish-close-out (whose state.wtPath is null BY CONSTRUCTION — see
// finishCloseOutState's own comment, there is no worktree at all on that path) both reclaim the
// merged worktree's OWN caches too, not only its siblings' — no build is going to run on either
// path, so nothing is worth preserving there (finding 922202). A normal pre-merge cloud land is
// unchanged: its caller still passes `keep: wtPath` (round 1/2 behavior, mandatory).
// plan 5362: the DRY fake accounting reads the `dry` fakes (DW_FAKE_DISK_PRUNE_FREED_BYTES /
// DW_FAKE_DISK_PRUNE_COUNT). The injected `env` parameter it used to take served the preflight
// disk-headroom step, which plan 5282 deleted; the one caller left (teardown.mjs) never passed it.
function pruneCloudDiskHeadroom(MAIN, keep) {
  if (DRY) {
    process.stdout.write(
      `DRY disk-headroom prune${keep ? ` --keep ${keep}` : ''} --root ${MAIN}\n`,
    );
    return {
      freedBytes: Number(DRY_FAKES.diskPruneFreedBytes() ?? 0),
      deletedCount: Number(DRY_FAKES.diskPruneCount() ?? 0),
    };
  }
  return diskHeadroomPrune({
    mainCheckoutPath: MAIN,
    worktreesRoot: joinPath(MAIN, '.claude', 'worktrees'),
    keep,
  });
}

/** Preflight phase in the file header's five-phase landing sequence.
 * plan 4066 task 2a: moved to scripts/coord/land/spine.mjs — see that file's own header. */

/** Lane-merge phase in the file header's five-phase landing sequence.
 * plan 3961 T3.6b: moved to scripts/coord/land/lane-merge.mjs — see that file's own header. */

/** Deploy-check phase in the file header's five-phase landing sequence.
 * plan 4066 task 2b: moved to scripts/coord/land/spine.mjs, alongside phasePreflight and main()
 * — see that file's own header. No caller left in this file; main() (also moved) calls it
 * same-module there, exactly as it already called phasePreflight. */

/** Close-out phase in the file header's five-phase landing sequence.
 * plan 4066 task 2b: moved to scripts/coord/land/spine.mjs, alongside phasePreflight and main()
 * — see that file's own header. No caller left in this file; main() (also moved) calls it
 * same-module there, exactly as it already called phasePreflight. */

/** Teardown phase in the file header's five-phase landing sequence.
 * plan 4066 task 2b: moved to scripts/coord/land/spine.mjs, alongside phasePreflight and main()
 * — see that file's own header. No caller left in this file; main() (also moved) calls it
 * same-module there, exactly as it already called phasePreflight. */

/** The five-phase driver.
 * plan 4066 task 2b: moved to scripts/coord/land/spine.mjs (imported back below) — see that
 * file's own header. Called only from the entrypoint guard at the bottom of this file. */

// Read the follow-up items of every level-2 "Carry-forward" / "What's left" / "Remaining"
// section of this session's handoff entry (sessionFollowUps). Empty (→ no ambiguity) when not
// found; disposition-named bullets auto-execute, and only a bare dash bullet of the first section
// raises CARRYFORWARD_AMBIGUOUS (classifyCarryForwards). What is not read is printed.
function readSessionCarryForwards(wtPath, state) {
  // test-only hook (mirrors DW_FAKE_DIFF): `|`-separated bullets so the dry-run can
  // exercise the close-out carry-forward classify + mint without a scratch handoff.
  // Honoured ONLY under --dry-run (like DW_FAKE_INDEX_WRITE) — a leaked env
  // var must NEVER inject fake carry-forwards into a real production land's close-out (gpt-review
  // 4066 finding b4cbf8: this read used to run unconditionally, before the DRY check below, so an
  // ambient DW_FAKE_CARRYFORWARDS — every key in `98 Hobby/.env_cloud_drain` is exported in every
  // cloud sandbox — could make a real close-out classify/mint the injected bullets instead of the
  // actual handoff). Every DW_FAKE_CARRYFORWARDS test case (done-worktree.test.mjs's dryRunCF /
  // dryRunEnv) spawns a real `node … --dry-run` subprocess, so DRY there is computed from that
  // child's own argv and is genuinely true — this gate changes no test's outcome.
  if (DRY && DRY_FAKES.carryForwards() !== undefined) {
    return DRY_FAKES.carryForwards().split('|').filter(Boolean);
  }
  if (DRY) return [];
  try {
    const main = resolveMain();
    const cfg = loadCoordConfig(main);
    // plan 4075: resolveSessionEntryChain resolves the entry over git REFS
    // (origin/master first — record-review lands there and MAIN's HEAD may lag by design,
    // plan 1286), so the read below must follow the SAME ref, not the working tree the
    // resolver never consulted. `sf === null` is the real, expected "no session entry" case
    // (including a fail-closed refusal, which never falls through per plans 1286/2838/4021);
    // it is NOT the same as a resolved entry that then fails to read.
    const chain = resolveSessionEntryChain(main, state.slug, cfg.handoffLayout);
    const sf = chain.sf;
    if (!sf) return [];
    let txt;
    if (chain.ref) {
      // A ref won resolution: read the entry from THAT ref and no other source. A failure here
      // is a real post-resolution read failure — never silently substitute a different source
      // (that reintroduces the exact "parse an unpinned, possibly-stale source" bug class this
      // plan exists to kill, one layer down: review-fix round 1, findings
      // 2c3905/a238fb/978f7b/127dbf/f9b1a8/8d2139).
      try {
        txt = run('git', ['-C', main, 'show', `${chain.ref}:${sf}`]);
      } catch (e) {
        const msg = `readCarryForwards: session entry "${sf}" resolved on ${chain.ref} but could not be read: ${e.message || e}`;
        (state.teardownErrors ||= []).push(msg);
        process.stdout.write(msg + '\n');
        return [];
      }
    } else {
      // No ref won: the `single`/DRY layouts synthesize a STATIC, never-resolved path
      // (paths.rollingHandoffFile) with no I/O. A missing file there is the expected "nothing
      // recorded yet" case, not a failure — keep the pre-4075 silent empty return. But that is
      // ONLY genuine absence per the repo's one strict read classification
      // (scripts/coord/review-markers.mjs's isFsPathAbsentError, lines 385-429): ENOENT on the
      // read AND an lstat of the same path also finds nothing. Anything else — EACCES, EISDIR, a
      // dangling symlink, a spawn/IO failure — is a real read failure and must surface exactly
      // like the ref-won branch above, never be swallowed as "nothing recorded" (review-fix
      // round 2, findings e9a726/4e9589/f969ac/c2d91e/ba9d40 — round 1 left this branch's bare
      // `catch { return []; }` in place while fixing the sibling branch above).
      const sfPath = `${main}/${sf}`;
      try {
        txt = readFileSync(sfPath, 'utf8');
      } catch (e) {
        if (isFsPathAbsentError(e, () => lstatSync(sfPath))) return [];
        const msg = `readCarryForwards: session entry "${sf}" could not be read: ${e.message || e}`;
        (state.teardownErrors ||= []).push(msg);
        process.stdout.write(msg + '\n');
        return [];
      }
    }
    // plan 6574: the shared fence-aware scanner (carryForwardSections), never a regex of its own.
    const lines = txt.split('\n').map((l) => l.replace(/\r$/, ''));
    const fenced = scanFences(lines).map((f) => f.fence || f.inFence);
    const { items, bare, outside, boldHeading } = L.sessionFollowUps(lines, fenced);
    if (bare.length || outside.length) {
      // plan 6574: the land report names what nobody owns (stderr is read by nobody in a drain).
      state.unownedFollowUps = {
        sessionItems: bare.length,
        sessionOutside: outside,
        bodySection: 0,
        bodyOtherHeadings: 0,
      };
      const list = (texts) => texts.map((t) => `    ${t.trim().slice(0, 200)}\n`).join('');
      let warning =
        `done-worktree: WARNING — the session hand-off entry names follow-up text that is NOT ` +
        `minted or gated.\n`;
      if (bare.length)
        warning +=
          `  ${bare.length} item(s) with no disposition (→ open new plan / shipped in / won't ` +
          `fix / folded into / already). Add one if it is a real follow-up:\n` +
          list(bare);
      if (outside.length)
        warning +=
          `  ${outside.length} line(s) marked → open new plan outside the lists the land reads. ` +
          `File each by hand if it is a real follow-up:\n` +
          list(outside);
      if (boldHeading)
        warning +=
          `  "${boldHeading.slice(0, 200)}" is a bold line, not a heading; make it a heading ` +
          `(## Carry-forward or ## What's left).\n`;
      process.stderr.write(warning);
    }
    return items;
  } catch (e) {
    // review-fix round 3 (finding d39244): this used to be a bare `catch { return []; }`,
    // swallowing ANY unexpected throw from this whole block — resolveMain() failing,
    // loadCoordConfig() throwing on malformed config content, a spawn error the resolver
    // rethrows — as though the session had nothing left over, reporting close-out success on a
    // real failure. That is the same silent-swallowing bug class plan 4075 exists to kill, one
    // layer above the two inner branches (ref-won / no-ref-won) that already surface their own
    // read failures instead of eating them. Surface it the same way: push onto
    // state.teardownErrors and stdout, then return []. `sf === null` and the DRY /
    // DW_FAKE_CARRYFORWARDS early returns above are untouched — they stay silent by design.
    // The push+write is wrapped in its OWN try so a throw this early (before `state` is known to
    // have the shape the rest of the function assumes) can never cascade into a second, unhandled
    // throw out of this catch block.
    try {
      const msg = `readCarryForwards: unexpected failure: ${e?.message || e}`;
      (state.teardownErrors ||= []).push(msg);
      process.stdout.write(msg + '\n');
    } catch {
      // never let error-reporting itself throw out of the outer catch.
    }
    return [];
  }
}

// plan 5897 (review round 4): the body and the session entry are never matched by TEXT. Three
// rounds of normalised-text dedup each traded one wrong merge for another (a restated bullet
// minting twice, two distinct follow-ups collapsing to one, a body-only `(seed)` hint lost). The
// rule is now structural: when the session hand-off entry names ANY `→ open new plan` bullet,
// the session entry governs the mints and body mint bullets are skipped (warned) — exactly
// master's behaviour, which reads only the session entry. When it names none, the body's mint
// bullets are used verbatim. So a follow-up can never mint twice across the two sources, and the
// only thing ever skipped is what master skips already. Non-mint body records mint nothing and
// are merged, skipping an exact (trimmed) repeat of a session bullet.
const cfIsMint = (b) => L.carryForwardMints([b]).length > 0;

// plan 6574: the plan BODY's carry-forward sections are found by the shared scanner
// (L.carryForwardSections): every level-2 section, fence-aware. Body items are never gated.
function bodyScan(lines) {
  const fenced = scanFences(lines).map((f) => f.fence || f.inFence);
  const sections = L.carryForwardSections(lines, fenced).filter((x) => x.level === 2);
  return { fenced, sections };
}

// plan 6496: items a plan body carries under OTHER headings (plan 5902 carried 49 items under
// dated level-3 headings "... their open items are carried here", which the exact section above
// never reads). A level-2+ heading whose text holds one of CARRIED_PHRASE_RX, or a level-3+
// heading that is exactly one of the three section names, opens a block running to the next
// heading of the same or a higher level. PRINT-ONLY: these items are never minted and never gated
// (a land halt on them would be a new land-time blocking step, and plan 5897 D4 ruled that
// plan-body prose never halts a land). Headings inside the exact section, inside an already-open
// block, or inside a fenced code block are skipped.
// plan 6574: `carried over` / `still owed` / `carried forward` open a block only at the START of a
// title (a mid-title phrase such as "Acceptance, carried over from plan N" is inherited content).
const CARRIED_ANYWHERE_RX = /carried here|open items are carried/i;
const CARRIED_START_RX = /^(?:carried[- ](?:forward|over)|still owed)(?![\w-])/i;
const CF_NAME_RX =
  /^(?:Carry-forwards?|What['\u2019]?s left|Remaining)(?![\w'\u2019-])(?:[ \t]*(?:[(\u2014\u2013:\-].*)?)?$/i;
const MD_HEADING_RX = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;

/**
 * plan 6496: carried blocks of a plan body outside its exact Carry-forward section. Pure.
 * @param {string|null|undefined} text
 * @returns {{ heading: string, bullets: string[] }[]} only blocks with at least one item
 */
export function planBodyCarriedBlocks(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''));
  const { fenced, sections } = bodyScan(lines);
  const inSection = (i) => sections.some((x) => i >= x.start && i < x.end);
  // Prose lines: outside fenced code (the shared fence scanner) and outside the level-2
  // sections (read by planBodyCarryForwards already).
  const prose = new Array(lines.length).fill(false);
  const headings = [];
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i] || inSection(i)) continue;
    prose[i] = true;
    const m = MD_HEADING_RX.exec(lines[i]);
    if (m) headings.push({ i, level: m[1].length, title: m[2] });
  }
  const blocks = [];
  let coveredUntil = -1;
  for (let h = 0; h < headings.length; h++) {
    const { i, level, title } = headings[h];
    if (i < coveredUntil) continue;
    // Level 1 is the plan's own title, never a carried block (it would run to EOF).
    const opens =
      (level >= 2 && (CARRIED_ANYWHERE_RX.test(title) || CARRIED_START_RX.test(title))) ||
      (level >= 3 && CF_NAME_RX.test(title));
    if (!opens) continue;
    // The exact section's own heading ends no block here (it is not in `headings`), so the
    // section's lines are dropped by `prose` instead.
    const next = headings.slice(h + 1).find((x) => x.level <= level);
    const end = next ? next.i : lines.length;
    coveredUntil = end;
    const body = [];
    for (let k = i + 1; k < end; k++) if (prose[k]) body.push(lines[k]);
    const { items } = L.carryForwardItemLines(body);
    if (items.length) blocks.push({ heading: lines[i].trim(), bullets: items });
  }
  return blocks;
}

/**
 * plan 5897: the bullets of a plan BODY's Carry-forward section, split by whether they name a
 * disposition. Pure. Only `decided` bullets may feed the close-out (D4: a bare body bullet is
 * prose never written for the ambiguity gate, so it is warned, never gated).
 * @param {string|null|undefined} text
 * @returns {{ hasSection: boolean, decided: string[], bare: string[] }}
 */
export function planBodyCarryForwards(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''));
  const { fenced, sections } = bodyScan(lines);
  if (!sections.length) return { hasSection: false, decided: [], bare: [] };
  // A numbered item is rewritten to a `- ` bullet by the shared item reader (plan 6460), so the
  // classifier and the minted plan title never keep its `1. ` prefix.
  const bullets = sections.flatMap((x) => L.carryForwardSectionItems(lines, fenced, x).items);
  const { auto, ask } = L.classifyCarryForwards(bullets);
  return { hasSection: true, decided: auto, bare: ask };
}

// Default plan-body read: the plan STORE snapshot (never a MAIN disk path — MAIN's plan folders
// are a generated read-only view), keyed by the id parsed from the slug.
function readPlanBodyFromStore(planId) {
  const snapshot = readPlanSnapshot(resolveMain());
  const plan = snapshot.readPlan(planId);
  if (!plan) return null;
  return plan.text ?? snapshot.io.read(plan.path);
}

/**
 * Carry-forward bullets for the close-out: the session hand-off entry first (unchanged), then
 * the plan body's Carry-forward section — ONLY bullets that name a disposition; body
 * `→ open new plan` bullets are used only when the session entry names none (see cfIsMint). Warns (never gates) on bare body bullets and
 * on a body section the session entry does not mirror. `seams` injects both reads for tests.
 * @param {string|null} wtPath
 * @param {{ slug: string, teardownErrors?: string[], unownedFollowUps?: { sessionItems: number, sessionOutside: string[], bodySection: number, bodyOtherHeadings: number }, bodyMintsSkipped?: number, bodyFollowUpsUnread?: string }} state
 * @param {{ readSession?: Function, readPlanText?: (planId: string) => string|null }} [seams]
 */
export function readCarryForwards(wtPath, state, seams = {}) {
  // plan 6574: the three report fields exist only when there is something to say and never add
  // up across calls, so clear them before the session reader may set one.
  if (state) {
    delete state.unownedFollowUps;
    delete state.bodyMintsSkipped;
    delete state.bodyFollowUpsUnread;
  }
  const session = (seams.readSession ?? readSessionCarryForwards)(wtPath, state);
  if (DRY) return session; // DW_FAKE_CARRYFORWARDS / dry runs read no plan store
  try {
    const planId = L.planIdForSlug(state?.slug);
    if (!planId) return session;
    const text = (seams.readPlanText ?? readPlanBodyFromStore)(planId);
    const body = planBodyCarryForwards(text);
    // plan 6496: print (never mint, never gate) items carried under other headings.
    const carried = planBodyCarriedBlocks(text);
    const noteUnowned = (key, n) => {
      if (!(n > 0) || !state) return;
      state.unownedFollowUps ||= {
        sessionItems: 0,
        sessionOutside: [],
        bodySection: 0,
        bodyOtherHeadings: 0,
      };
      state.unownedFollowUps[key] = n;
    };
    noteUnowned('bodySection', body.bare.length);
    // A printed item is unowned unless it records a decision (`→ shipped in`, `→ folded into`).
    noteUnowned(
      'bodyOtherHeadings',
      carried.reduce((a, b) => {
        // Printed items are never minted, so a `→ open new plan` item here has no owner either.
        const { auto, ask } = L.classifyCarryForwards(b.bullets);
        return a + ask.length + L.carryForwardMints(auto).length;
      }, 0),
    );
    if (carried.length) {
      const n = carried.reduce((a, b) => a + b.bullets.length, 0);
      process.stderr.write(
        `done-worktree: WARNING — plan ${planId}'s body carries ${n} item(s) under ` +
          `${carried.length} heading(s) outside a level-2 "## Carry-forward" section; they are ` +
          `NOT minted or gated. Give each an owner (a plan, a ledger line, or "not doing this") ` +
          `or move it under "## Carry-forward" with a disposition:\n` +
          carried
            .map((b) => `  ${b.heading}\n` + b.bullets.map((x) => `    ${x.trim()}\n`).join(''))
            .join(''),
      );
    }
    if (!body.hasSection) return session;
    if (body.bare.length) {
      process.stderr.write(
        `done-worktree: WARNING — plan ${planId}'s body Carry-forward section has ` +
          `${body.bare.length} bullet(s) with no disposition (→ open new plan / shipped in / ` +
          `won't fix / folded into / already); they are NOT minted or gated. Add a disposition ` +
          `if one is a real follow-up:\n` +
          body.bare.map((x) => `    ${String(x).trim()}\n`).join(''),
      );
    }
    if (!session.length) {
      process.stderr.write(
        `done-worktree: NOTE — plan ${planId}'s body has a Carry-forward section but the ` +
          `session hand-off entry has no Carry-forward bullets; body bullets with a disposition ` +
          `are used.\n`,
      );
    }
    const sessionMints = session.some(cfIsMint);
    const seen = new Set(session.map((b) => String(b).trim()));
    const merged = [...session];
    let skippedMints = 0;
    for (const b of body.decided) {
      if (cfIsMint(b)) {
        if (sessionMints) {
          skippedMints++;
          continue;
        }
      } else if (seen.has(String(b).trim())) continue;
      seen.add(String(b).trim());
      merged.push(b);
    }
    if (skippedMints) {
      if (state) state.bodyMintsSkipped = skippedMints;
      process.stderr.write(
        `done-worktree: NOTE — plan ${planId}'s body Carry-forward section has ${skippedMints} ` +
          `→ open new plan bullet(s) that were NOT minted: the session hand-off entry governs ` +
          `because it names its own → open new plan bullet(s). Move a missing follow-up into the ` +
          `session entry if it is not already there.\n`,
      );
    }
    return merged;
  } catch (e) {
    const msg = `readCarryForwards: plan-body read failed: ${e?.message || e}`;
    (state.teardownErrors ||= []).push(msg);
    state.bodyFollowUpsUnread = msg; // plan 6574: its own report line, the teardown entry stays
    process.stdout.write(msg + '\n');
    return session;
  }
}

LAND_PLUGIN_RESULT = callLandPlugin ? callLandPlugin(spineBag) : null;
bindLandDeps(
  withProjectGroups(
    {
      coordGit,
      ensureCoordReroute,
      sweepDeferredWorktrees,
      coordConfig,
      claimPlanLib,
      blockedByLib,
      batchPaths,
      boardLib,
      redgreenLib,
      buildIndexLib,
      lintPlanIndex,
      assertNoLandedReversion,
      landLib,
      L,
      worktreePorcelain,
      reconcileWorktreeBranches,
      landingQueueLib,
      landingQueueRef,
      planBodyState,
      drainRun,
      planCostBanner,
      planAdoptBranch,
      queueDrain,
      atomicWrite,
      execModelStamp,
      coordSessionId,
      spawn: { node, run, gitMain, pwshExe },
      env: { DRY, landInvocationId, landDeadlineAtMs },
      dry: DRY_FAKES,
      spine: {
        emitSeam,
        exitLandProcess,
        findSessionFile,
        tryStep,
        resolvePlanRelForSlug,
        pruneCloudDiskHeadroom,
        recoverLandedMergeSha,
        readCarryForwards,
        closeOut,
        stepLog,
        stampStepLogClock,
        readResultSidecar,
        writeResultSidecar,
        clearLandAttempt,
        hhmmNow,
        nowIso,
        landingBoardSlug,
        landRegistries,
        gitDeltaFiles,
        sweepCheckpointOnWorktreeBranch,
        resolveSessionEntryChain,
        maybeReexecSpineFromMain,
      },
    },
    LAND_PLUGIN_RESULT?.containerGroups ?? null,
  ),
);
// plan 4066 task 0: assert every core module's declared container-read manifest against the REAL
// container this call just bound — immediately after the bind, before main() (or any `--prep` /
// `--finish-close-out` / test entry point) reaches a single phase. A mis-named or missing member
// throws here, naming both the member and the reading module, instead of surfacing as a silent
// `undefined` wherever that member is first read — which, per this task's own motivating measurement
// (D-4056-19 / plan 4066 § Task 0), could otherwise be inside a failure-path seam no dry-run
// scenario ever reaches.
assertContainerManifests();

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
// plan 8053: `--correct-delivery <id> --report <path> [--preview]` is its own mode. It runs here,
// before any land startup (no log tee, no queue, no claim, no merge, no teardown, no deploy), and
// refuses to be mixed with any land argument.
if (isEntry && process.argv.includes(CORRECT_DELIVERY_FLAG)) {
  let code = 1;
  try {
    code = runCorrectDelivery(resolveMain(), process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`correct-delivery: ${(e && e.stack) || e}\n`);
  }
  process.exit(code);
} else if (isEntry) {
  // plan 4816: synchronous streaming tee, fail open even when scratch is unwritable.
  // Children inheriting OS file descriptors bypass these JS writes; retain their stdio semantics.
  if (!DRY) {
    try {
      const slug = L.parseDoneArgs(process.argv.slice(2)).slug;
      landLogPath = installLandLogTee(resolveMain(), slug, landInvocationId);
      if (landLogPath) process.stdout.write(`Land log: ${landLogPath}\n`);
    } catch {
      /* diagnostic failure must never block a land */
    }
  }
  main().then(
    // plan 5736: main() resolves an exit code only for a pre-work return (usage refusal, the MAIN
    // re-exec's child status, --finish-close-out); a clean land resolves undefined and exits 0.
    (exitCode) => {
      if (exitCode !== undefined) exitLandProcess(exitCode);
      else printLandLogLast(); // clean land: plan 6925 last line
    },
    (e) => {
      // plan 5736: a seam halt already printed, released and wrote its sidecar — just exit.
      if (isSeamExit(e)) return exitLandProcess(e.exitCode);
      try {
        emitDoNotClose('CRASH', {});
      } catch {
        /* never let banner emission mask the original crash */
      }
      process.stderr.write(String((e && e.stack) || e) + '\n');
      exitLandProcess(1);
    },
  );
}
