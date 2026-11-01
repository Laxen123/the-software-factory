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
import { worktreeHeadSha } from './rebase-sync.mjs';
import {
  queueHeartbeat,
  queueEnqueueAndGate,
  requeueOnConflictOrReturn,
  dequeueQueueIfHeld,
} from './queue.mjs';
import { foreignStackedBranch } from './queue-probe.mjs';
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
    'enqueueReadinessRefusal',
    'ephemeralMergeConflictReason',
    'ephemeralPushExhaustedReason',
    'planIdForSlug',
    'preflightTipDriftReason',
    'readHeartbeatDays',
  ]),
  dry: Object.freeze(['headMoved', 'mergeFault', 'throwAt']),
  env: Object.freeze(['DRY']),
  landLib: Object.freeze(['mergeBranchToMaster']),
  spawn: Object.freeze(['gitMain', 'node', 'run']),
  spine: Object.freeze([
    'emitSeam',
    'emitSeamWithMarkerTable',
    'landingBoardSlug',
    'recoverMergeTree',
    'stepLog',
  ]),
});

// Release the refs/claims/<id> lock the moment the merge has landed on
// origin/master (plan 399). Routed through the CLI (not a direct import) so it is
// greppable under --dry-run and consistent with the board/index calls.
// Best-effort + --force + exit-0 (release-claim never blocks a land); a leaked ref
// is healed by reconcile-board. Idempotent via state.claimReleased.
function releaseClaimAfterMerge(MAIN, state) {
  const D = landDeps();
  if (state.claimReleased) return;
  // plan 1364 Ship 3: batch mode — there is no single derivable pid (every member WON its own
  // refs/claims/<id> independently in claim-plan.mjs batch's all-or-release loop). Loop the
  // manifest's member ids and release each with the SAME best-effort + --force call the
  // single-plan path uses (release-claim.mjs is idempotent/never-blocking) so ONE member's
  // release failure can never strand the rest of the batch's post-merge close-out — errors
  // collect into teardownErrors (a leaked ref self-heals via reconcile-board), never a throw.
  if (state.batch) {
    if (!state.batch.manifest) {
      // Manifest already gone (see main()'s batch detection): a PRIOR successful close-out
      // commit released every member's claim ref in that same run — idempotent no-op here.
      state.claimReleased = true;
      return;
    }
    for (const id of state.batch.manifest.members) {
      try {
        D.spawn.node('release-claim.mjs', 'release', id, '--force');
      } catch (e) {
        (state.teardownErrors ||= []).push(`claim-release (batch member ${id}): ${e.message || e}`);
      }
    }
    state.claimReleased = true;
    return;
  }
  // plan 872: derive the plan id ROBUSTLY — never `planIdOf(state.slug)` directly. A bare /
  // prefix-less slug makes planIdOf THROW, and this runs POST-merge. planIdForSlug falls back to
  // the LIVE plan file (which always carries the id) for a bare slug; a genuinely unresolvable id
  // logs + skips (the ref leak is healed by reconcile-board) rather than crashing the landing.
  let pid = null;
  try {
    pid = D.env.DRY
      ? '<id>'
      : D.L.planIdForSlug(
          state.slug,
          D.spawn.run('git', ['-C', MAIN, 'ls-files', 'docs/superpowers/plans']),
        );
  } catch {
    /* git ls-files failed — pid stays null, handled uniformly below */
  }
  if (!pid) {
    (state.teardownErrors ||= []).push(
      `claim-release: cannot derive a plan id from slug "${state.slug}" — claim ref left ` +
        `unreleased; reconcile-board will surface/heal the leak`,
    );
    return;
  }
  try {
    D.spawn.node('release-claim.mjs', 'release', pid, '--force');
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
//   1. the exclusive lane's 🟢 LANDING board row — the queue's stale-heartbeat demote reads that
//      row for liveness, so a freed slot must not leave one behind;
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
    state.landingRowReleased = true;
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
  const { a, MAIN, wtPath, branch, slug, state, changed, cfg, alreadyLanded, recordedVerdict } =
    ctx;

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
    // plan 2170 Ship 1: queue position ≠ readiness — REFUSE the enqueue when the land diff is
    // reviewable but carries no CURRENT sha-pinned review verdict for HEAD. Deliberately NOT
    // resume-guarded: `--resume REVIEW_NEEDED` skipping the 2.5 seam and enqueueing verdict-less
    // IS the hole this closes. A clean, current verdict emits nothing.
    const enqRefusal = D.L.enqueueReadinessRefusal(changed, recordedVerdict, cfg.handoffLayout);
    if (enqRefusal) {
      // Release any slot left over from a PRIOR residency (idempotent, exit 0).
      try {
        D.spawn.node('landing-queue.mjs', 'dequeue', slug);
      } catch {
        /* best-effort — no slot to release is the normal case */
      }
      D.spine.emitSeamWithMarkerTable(
        D.L.SEAM.REVIEW_NEEDED,
        enqRefusal,
        MAIN,
        slug,
        wtPath,
        cfg.handoffLayout,
        state,
      );
    }
    queueEnqueueAndGate(state, a.wait, a.resume, a.waitChunk);
  }

  // EXCLUSIVE-LANE LANDING ROW — set at the head, never across the queue wait. The queue head
  // plus the merge push's non-fast-forward refusal is the merge-window guard (plan 5398 R1); the
  // row is the advisory cross-PC signal the queue's stale-heartbeat demote reads.
  if (state.lane === D.L.EXCLUSIVE_LANE && !alreadyLanded) {
    // plan 810: mark the row SET before the write, so the finally always demotes a row that a
    // partially-failed set-state may have left behind.
    state.landingRowSet = true;
    (() => D.spawn.node('board.mjs', 'set-state', D.spine.landingBoardSlug(state), 'LANDING'))();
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
    // plan 3972: pin the merge to the tip this land reviewed — the worktree's HEAD at preflight
    // (state.preflightTip). With no rebase anywhere on the path nothing legitimately moves it, so a
    // commit made after preflight is the review seam: the new tip has to pass the marker preflight
    // from the top. DW_FAKE_HEAD_MOVED=1 (dry-run only) stands in for such a commit.
    const headNow =
      D.env.DRY && D.dry.headMoved() === '1' ? '<moved-after-preflight>' : worktreeHeadSha(wtPath);
    if (state.preflightTip && headNow !== state.preflightTip) {
      D.spine.emitSeamWithMarkerTable(
        D.L.SEAM.REVIEW_NEEDED,
        D.L.preflightTipDriftReason(branch, slug, state.preflightTip, headNow),
        MAIN,
        slug,
        wtPath,
        cfg.handoffLayout,
        state,
      );
    }
    state.mergeSha = mergeToMaster(MAIN, branch, `done ${slug}`, {
      expectedHead: state.preflightTip || headNow,
      state,
    });
    D.spine.stepLog(state, `merge: landed as ${state.mergeSha}`);
  } catch (e) {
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
