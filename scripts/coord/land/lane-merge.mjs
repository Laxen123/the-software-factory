// scripts/coord/land/lane-merge.mjs — the land spine's lane-merge phase: the landing-queue
// enqueue-and-wait, the scoped exclusive-lane mutex at the head, the no-laundering backstop, the
// tip-drift check, the merge to master, and the claim + slot release right after it.
//
// plan 5282: MERGE-ONLY. The branch is merged as it stands on origin — never rebased, never
// synced onto master, never re-pushed — and nothing here runs a test. The pre-queue merge test
// (spine.mjs) already proved the branch merges cleanly onto origin/master; if master moved during
// the wait and the merge now conflicts, the land halts LAND_BLOCKED and RELEASES the queue slot
// (the author merges origin/master into the branch, pushes, re-records the review if the patch-id
// changed, and re-runs the land, which re-enters at the tail). Deleted with the rebase machinery:
// the at-head worktree-lock wait, the speculative un-stack and land-prep fast-path re-check, the
// at-head sync (and its sync-skip, pinned/churn variants and resume-graft holds), the
// post-rebase prettier check, and the LAND_BLOCKED_HOLDING seam.
//
// Rule 3 (docs/coord/scripts-layout.md): a non-test module under scripts/coord/ imports only
// scripts/coord/** and node: builtins, so every plain scripts/*.mjs module this code needs is read
// off the bound dependency container, `landDeps()` (deps.mjs), at call time.

import { landDeps } from './deps.mjs';
import { sealCloseOutMergeTree } from './close-out.mjs';
import {
  queueHeartbeat,
  queueEnqueueAndGate,
  requeueOnConflictOrReturn,
  dequeueQueueIfHeld,
  setLandClaimStates,
} from './queue.mjs';
import { foreignStackedBranch } from './queue-probe.mjs';
import { isSeamExit } from './seam-exit.mjs';
// A cycle (spine.mjs imports this module) that is safe: the binding is only read at call time.
import { stampCloudConflictLandOnly } from './spine.mjs';

// plan 4066 task 0: the member-level container-read manifest for this module — see
// container-manifest.mjs's header for the aggregator that asserts it at boot. Generated, not
// hand-typed; regenerate with the same scanner on a real change to this file's container reads.
export const CONTAINER_READS = Object.freeze({
  L: Object.freeze([
    'EXCLUSIVE_LANE',
    'SEAM',
    'branchTipMovedReason',
    'ephemeralMergeConflictReason',
    'ephemeralPushExhaustedReason',
    'planIdForSlug',
    'readHeartbeatDays',
  ]),
  dry: Object.freeze(['mergeFault', 'throwAt']),
  env: Object.freeze(['DRY']),
  landLib: Object.freeze(['mergeBranchToMaster']),
  spawn: Object.freeze(['gitMain', 'node', 'run']),
  spine: Object.freeze(['emitSeam', 'landingBoardSlug', 'recoverMergeTree', 'stepLog']),
});

// plan 872: derive the plan id ROBUSTLY — never `planIdOf(state.slug)` directly. A bare /
// prefix-less slug makes planIdOf THROW. planIdForSlug falls back to the LIVE plan file (which
// always carries the id) for a bare slug; an unresolvable id is null. Shared by the snapshot's
// claim read (spine.mjs) and the release below, so both look up the SAME id (plan 5741 task 2).
export function landPlanIdForSlug(MAIN, slug) {
  const D = landDeps();
  if (D.env.DRY) return '<id>';
  try {
    return (
      D.L.planIdForSlug(
        slug,
        D.spawn.run('git', ['-C', MAIN, 'ls-files', 'docs/superpowers/plans']),
      ) || null
    );
  } catch {
    return null; // git ls-files failed — handled uniformly by the callers
  }
}

// One release of one plan's claim, naming the holder this land judged at preflight (plan 5741
// task 2, S5/S6). `--force` stays: a lander is often not the holder's session (a cloud adopter,
// a re-invoke), so the owner check alone would refuse it as `foreign`; `--expect-holder` is what
// keeps a claim acquired AFTER the preflight read from being released. A null sha means no live
// claim at preflight, so there is nothing of this land's to release. An id the preflight never
// read (its plan-id lookup failed then and worked now) throws: the claim is left held and named in
// teardownErrors, never skipped as "no claim" (review round 4, 3e67eb / cba5ab). A non-zero exit
// (holder-changed 3, a push failure 1) throws into the caller's teardownErrors too.
function releaseOneClaim(state, id, label) {
  const D = landDeps();
  const shas = state.snapshot?.claimShas ?? {};
  if (!Object.hasOwn(shas, String(id))) {
    throw new Error(
      `no claim sha was read for plan ${id} at preflight, so this land cannot name the holder ` +
        `it would release; the claim is left held (reconcile-board surfaces it; release it with ` +
        `release-claim.mjs release ${id} --force --expect-holder <sha> once confirmed dead)`,
    );
  }
  const sha = shas[String(id)];
  if (!sha) {
    D.spine.stepLog(state, `${label}: no live claim at preflight — nothing to release`);
    return;
  }
  D.spawn.node('release-claim.mjs', 'release', id, '--force', '--expect-holder', sha);
}

// Release the refs/claims/<id> lock the moment the merge has landed on
// origin/master (plan 399). Routed through the CLI (not a direct import) so it is
// greppable under --dry-run and consistent with the board/index calls.
// Best-effort + --force + --expect-holder (a release failure never blocks a land, it is
// recorded); a leaked ref is healed by reconcile-board. Idempotent via state.claimReleased.
function releaseClaimAfterMerge(MAIN, state) {
  if (state.claimReleased) return;
  // plan 1364 Ship 3: batch mode — there is no single derivable pid (every member WON its own
  // claim ref independently in claim-plan.mjs batch's all-or-release loop). Loop the manifest's
  // member ids and release each with the SAME best-effort call the single-plan path uses so ONE
  // member's release failure can never strand the rest of the batch's post-merge close-out —
  // errors collect into teardownErrors (a leaked ref self-heals via reconcile-board), never a throw.
  if (state.batch) {
    if (!state.batch.manifest || state.batch.membersReleased) {
      // No members, or members recovered from their RELEASED claims (plan 5741 task 4: a
      // re-invoke after a prior run's post-merge release; see main()'s batch detection) — every
      // member's claim is already released, so this is an idempotent no-op.
      state.claimReleased = true;
      return;
    }
    for (const id of state.batch.manifest.members) {
      try {
        releaseOneClaim(state, id, `claim-release (batch member ${id})`);
      } catch (e) {
        (state.teardownErrors ||= []).push(`claim-release (batch member ${id}): ${e.message || e}`);
      }
    }
    state.claimReleased = true;
    return;
  }
  // This runs POST-merge: an unresolvable id logs + skips (the ref leak is healed by
  // reconcile-board) rather than crashing the landing.
  const pid = landPlanIdForSlug(MAIN, state.slug);
  if (!pid) {
    (state.teardownErrors ||= []).push(
      `claim-release: cannot derive a plan id from slug "${state.slug}" — claim ref left ` +
        `unreleased; reconcile-board will surface/heal the leak`,
    );
    return;
  }
  try {
    releaseOneClaim(state, pid, 'claim-release');
    state.claimReleased = true;
  } catch (e) {
    (state.teardownErrors ||= []).push(`claim-release: ${e.message || e}`);
  }
}

// plan 4670 S3: free the head slot the moment the merge push has landed. Close-out (archive move,
// INDEX regen, session flip), deploy-check and teardown write only docs and local state, so none
// of them needs the slot.
//
// Two releases move TOGETHER, in this order:
//   1. the exclusive lane's 🟢 LANDING — the queue's stale-heartbeat demote reads it for
//      liveness, so a freed slot must not leave one behind (plan 5741 task 4: LANDING is the plans'
//      CLAIM state, put back to ACTIVE here; the sealed close-out removes the board row itself);
//   2. the FIFO queue entry (dequeueQueueIfHeld — itself state-guarded and idempotent). The queue
//      head is the one merge-window owner (plan 5398 retired the same-PC lane lock).
// Close-out keeps its own calls for both; each is a no-op once the flag set here says it ran
// (state.landingRowRemoved / state.dequeued). Best-effort throughout: the
// merge is already on origin, so a failure is recorded in teardownErrors and close-out's own call
// retries it — never a throw that would strand a landed merge.
export function releaseSlotAfterMerge(state) {
  const D = landDeps();
  if (state.closeOutSealed) {
    state.landingRowRemoved = D.spine.landingBoardSlug(state);
    if (state.landingRowSet && !state.landingRowReleased) {
      try {
        setLandClaimStates(state, 'ACTIVE');
        state.landingRowReleased = true;
      } catch (e) {
        // A claim is still LANDING: the finally's demote retries it (head-lock releaseMutexIfHeld).
        (state.teardownErrors ||= []).push(`claim demote after merge: ${e.message || e}`);
      }
    } else {
      state.landingRowReleased = true;
    }
  }
  dequeueQueueIfHeld(state);
  D.spine.stepLog(
    state,
    `slot: released after the merge push (plan 4670 S3) — close-out, deploy-check and teardown ` +
      `run outside the head slot` +
      (state.dequeued ? '' : ' [dequeue not confirmed — close-out retries it]'),
  );
}

// ── merge to master (plan 355 / plan 2466) ─────────────────────────────────────────────────────
// The merge+push happens in the object database (`merge-tree` + `commit-tree`, falling back to a
// throwaway checkout) — NEVER in the shared main tree, NEVER with autostash — and pushes
// `--no-verify <sha>:master`, so it runs no hook and no test. plan 3972: `expectedHead` is the tip
// the spine reviewed (the worktree's HEAD at preflight); land-lib refuses to merge any other
// `origin/<branch>` (typed `branch-tip-moved`). The DRY trace carries it as its own line so a spine
// test can see the pin without a real repo.
function mergeToMaster(MAIN, branch, summary, { expectedHead = null, state } = {}) {
  const D = landDeps();
  if (D.env.DRY) {
    if (expectedHead) process.stdout.write(`D.env.DRY merge pin expectedHead=${expectedHead}\n`);
    // DW_FAKE_MERGE (honoured ONLY under --dry-run) injects the typed merge-phase failures: the
    // land-lib `branch-tip-moved` refusal (plan 3972, so the slot-RELEASING seam it routes to is
    // provable without a racing sibling push), and the two the halt site discriminates (plan 2432:
    // a CONTENT conflict vs a plan-2411 push storm). dry-adapters.mjs's mergeFault builds them.
    const fault = D.dry.mergeFault({ branch, expectedHead });
    if (fault) throw fault;
    // representative dry trace (keeps `merge --no-ff` greppable for the spine tests)
    D.spawn.run('git', [
      '-C',
      `<ephemeral:${branch}>`,
      'merge',
      '--no-ff',
      `origin/${branch}`,
      '-m',
      `Merge ${branch}: ${summary}`,
    ]);
    process.stdout.write(
      'DRY close-out overlay: archive/repark + board + session + INDEX sealed into merge tree\n',
    );
    D.spawn.run('git', ['-C', `<ephemeral:${branch}>`, 'push', 'origin', 'HEAD:master']);

    state.planArchived =
      state.batch?.manifest?.members?.map((id) => `${id}-Batch-member.md`).join(', ') ||
      `${state.slug}.md`;
    if (D.L.readHeartbeatDays(`---\nheartbeat: ${D.dry.heartbeatDays() || ''}\n---\n`) !== null)
      state.heartbeatReparked = state.planArchived;
    state.closeOutSealed = true;
    return '<dry-sha>';
  }
  const snapshot = structuredClone(state);
  let sealedState;
  const sha = D.landLib.mergeBranchToMaster(MAIN, branch, summary, {
    run: (cwd, args) => D.spawn.gitMain(cwd, args),
    syncMain: false,
    expectedHead,
    recoverMergeTree: D.spine.recoverMergeTree,
    transformMergeTree: (merge) => {
      sealedState = structuredClone(snapshot);
      return sealCloseOutMergeTree(merge, sealedState);
    },
  });
  Object.assign(state, sealedState);
  return sha;
}

/** Lane-merge phase in the file header's five-phase landing sequence. */
export async function phaseLaneMerge(ctx) {
  const D = landDeps();
  const { a, MAIN, wtPath, branch, slug, state, alreadyLanded } = ctx;

  // 2.7 LANDING QUEUE (plan 504) — ALL lanes enqueue; proceed only at head. Skipped when resuming
  // a POST-MERGE seam (deploy / carry-forward / promote): the branch is already on origin/master
  // and only doc-only close-out pushes remain (review fix, plan 504).
  const postMergeResume = [
    D.L.SEAM.DEPLOY_FAILED,
    D.L.SEAM.CARRYFORWARD_AMBIGUOUS,
    D.L.SEAM.PROMOTE_AMBIGUOUS,
  ].includes(a.resume);
  // Read again by phaseDeployCheck; publish as soon as it exists (plan 3598).
  ctx.postMergeResume = postMergeResume;
  // plan 651: an already-landed re-run also skips the queue — re-enqueueing at the tail would
  // block pure bookkeeping behind unrelated lands for zero correctness gain.
  if (!postMergeResume && !alreadyLanded) {
    // plan 5742 B1: the enqueue-time REVIEW_NEEDED re-check (plan 2170 Ship 1) is gone. It re-read
    // the session-entry review marker; the review seam now reads the one review record, keyed by
    // the reviewable-path patch-id of merge-base..tip, before this phase runs.
    queueEnqueueAndGate(state, a.wait, a.resume, a.waitChunk);
  }

  // EXCLUSIVE-LANE LANDING — set at the head, never across the queue wait. The queue head plus
  // the merge push's non-fast-forward refusal is the merge-window guard (plan 5398 R1); LANDING is
  // the advisory cross-PC signal the queue's stale-heartbeat demote reads. plan 5741 task 4: it is
  // each landing plan's CLAIM state (queue.mjs setLandClaimStates), not a board row.
  if (state.lane === D.L.EXCLUSIVE_LANE && !alreadyLanded) {
    // plan 810: mark it SET before the write, so the finally always demotes a LANDING that a
    // partially-failed write (one batch member of several) may have left behind.
    state.landingRowSet = true;
    setLandClaimStates(state, 'LANDING');
  }
  // test-only fault injection: prove the finally demotes+releases on a throw
  // between LANDING-claim and release. DW_TEST_THROW=1, read by the dry group: inert on a real land.
  D.dry.throwAt('1');

  if (!alreadyLanded) {
    // plan 2485: a PROGRESS stamp — the merge is the next step.
    queueHeartbeat(state, undefined, { progress: true });
    // plan 2463 — the state-free backstop for the no-laundering invariant, at the LAST moment
    // before anything reaches master: a live sibling branch as an ancestor that master does not
    // contain means we are about to merge another plan's unlanded, unreviewed work — refuse.
    const foreign = foreignStackedBranch(wtPath, branch);
    if (foreign)
      throw new Error(
        `done-worktree: REFUSING to merge ${branch} — it descends from ${foreign}, a sibling ` +
          `worktree branch that origin/master does NOT contain (plan 2463 no-laundering ` +
          `invariant). Landing would carry that plan's unlanded, unreviewed commits onto ` +
          `master. Take that plan's commits off this branch (\`git rebase --onto origin/master ` +
          `${foreign}\`, or re-cut it), push, then re-invoke.`,
      );
  }

  // 3c MERGE
  D.spine.stepLog(state, `merge: landing branch ${branch} onto master`);
  try {
    // plan 3972 / plan 5729: the merge is pinned to the tip this land reviewed — the snapshot's
    // `branchSha` (state.preflightTip), the pushed tip preflight proved equal to the worktree HEAD.
    // assertExpectedBranchTip refuses a moved origin/<branch> (`branch-tip-moved`). The land
    // reads nothing from the worktree after preflight, so a commit made there afterwards is not
    // this land's input (§ Session decisions 1: the old worktree-HEAD drift halt is deleted);
    // teardown keeps any local commit it cannot prove landed.
    state.mergeSha = mergeToMaster(MAIN, branch, `done ${slug}`, {
      expectedHead: state.preflightTip,
      state,
    });
    D.spine.stepLog(state, `merge: landed as ${state.mergeSha}`);
  } catch (e) {
    // plan 5736: mergeToMaster can halt itself (a batch close-out sealed into the merge tree emits
    // ARCHIVE_UNRESOLVED); that SeamExit passes through untouched.
    if (isSeamExit(e)) throw e;
    // plan 5282 (design § 4.2): master moved after the pre-queue merge test and the merge now
    // CONFLICTS. The land halts LAND_BLOCKED and RELEASES the queue slot — the author merges
    // origin/master into the branch, pushes, re-records the review, and re-runs the land, which
    // re-enters at the tail. (Before plan 5282 this held the slot as LAND_BLOCKED_HOLDING.)
    if (e && e.reason === 'ephemeral-merge-conflict') {
      // review e4618e: a cloud hand-off land that conflicts here goes land-only (landCloudExec:
      // false), so no later cloud drain pass re-admits it; a local land stamps nothing.
      const landOnlyNote = stampCloudConflictLandOnly(state, MAIN, slug, branch);
      D.spine.emitSeam(
        D.L.SEAM.LAND_BLOCKED,
        D.L.ephemeralMergeConflictReason(
          branch,
          slug,
          state.lane,
          e.conflictDetail,
          e.culprits,
          e.conflictedPaths,
        ) + landOnlyNote,
        state,
      );
    }
    // plan 2411: six lost non-ff push races — master kept moving between fetch and push. Not a
    // content conflict: the branch is fine, so the slot is KEPT and a bare re-invoke re-enters at
    // the head and merges onto the new master tip. The race counts on the plan-2432 push-exhaustion
    // tally, whose head-hold arm can still requeue a head that keeps losing with waiters behind it.
    if (e && e.reason === 'ephemeral-push-nonff-exhausted') {
      queueHeartbeat(state); // stamp liveness — the 45-min steal clock keeps running
      requeueOnConflictOrReturn(state, { reason: e.reason });
      D.spine.emitSeam(
        D.L.SEAM.LAND_BLOCKED,
        D.L.ephemeralPushExhaustedReason(branch, slug, e.pushDetail),
        state,
        { keepQueue: true },
      );
    }
    // plan 3972: origin/<branch> no longer carries the tip this land reviewed — someone pushed the
    // branch after review. Slot RELEASED; the re-run re-judges the markers against the new tip.
    if (e && e.reason === 'branch-tip-moved') {
      D.spine.emitSeam(
        D.L.SEAM.LAND_BLOCKED,
        D.L.branchTipMovedReason(branch, slug, e.expectedHead, e.actualHead),
        state,
      );
    }
    // plan 495: unpushed-master / master-diverged-post-land are typed too (branch state per
    // their messages) — these keep the plain LAND_BLOCKED (slot-releasing) behaviour.
    if (e && e.reason) D.spine.emitSeam(D.L.SEAM.LAND_BLOCKED, `${e.reason}: ${e.message}`, state);
    throw e;
  }
  // 3d RELEASE CLAIM (plan 399) — the code is now on origin/master, so the refs/claims/<id> lock
  // has served its purpose. Released HERE, before deploy-check / close-out, so a later seam,
  // close-out push failure, or crash can NEVER orphan the ref.
  releaseClaimAfterMerge(MAIN, state);
  // 3e RELEASE THE SLOT (plan 4670 S3) — the merge push is the last thing the head slot is for.
  releaseSlotAfterMerge(state);
  // test-only fault injection (plan 399): a throw AFTER the merge+claim-release but during the
  // close-out — proves a post-merge failure can never orphan the claim. Never set in prod.
  D.dry.throwAt('closeout');
}
