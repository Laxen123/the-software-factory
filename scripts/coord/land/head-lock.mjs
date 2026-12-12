// scripts/coord/land/head-lock.mjs — the land spine's same-PC head-slot release pair
// (releaseMutexIfHeld / releaseHeldSlotBestEffort), shared by main()'s crash path and finally,
// emitSeam, and close-out.
//
// plan 5282: everything else this module owned is deleted with the `--prep` keep-hot pass it
// existed for — the plan-2473 worktree-lock interlock (the pre-preflight acquire, the head-time
// bounded wait-then-preempt, its wait-tally sidecar, the renewal timer and its exit hook). A
// merge-only land never rebases or force-pushes the worktree branch, so there is no second writer
// to keep out of the tree.
//
// Rule 3 (docs/coord/scripts-layout.md): a non-test module under scripts/coord/ imports only
// scripts/coord/** and node: builtins; everything else is read off `landDeps()` at call time.

import { landDeps } from './deps.mjs';
import { dequeueQueueIfHeld, setLandClaimStates } from './queue.mjs';

// plan 4066 task 0: the member-level container-read manifest for this module — see
// container-manifest.mjs's header for the aggregator that asserts it at boot. Generated, not
// hand-typed; regenerate with the same scanner on a real change to this file's container reads.
export const CONTAINER_READS = Object.freeze({
  L: Object.freeze(['mutexHeld']),
});

// plan 5741 task 4: the demote puts each landing plan's CLAIM back to ACTIVE (queue.mjs
// setLandClaimStates); a claim the land already released after its merge is a no-op there.
export function releaseMutexIfHeld(state) {
  const D = landDeps();
  if (!D.L.mutexHeld(state)) return;
  try {
    setLandClaimStates(state, 'ACTIVE');
  } catch (e) {
    if (state.mergeSha) {
      (state.teardownErrors ||= []).push(`claim demote: ${e.message || e}`);
      // A claim is still LANDING on origin: leave landingRowReleased false so the finally retries
      // the demote and the sidecar does not claim a release that never happened (plan 5398).
      return;
    }
    throw e;
  }
  state.landingRowReleased = true;
}

// plan 2411 review fix (sonnet-review high, PLAUSIBLE): the "release the mutex, swallow+record
// any throw, then dequeue" sequence is needed at TWO sites — the crash-path catch (which must
// release BEFORE writing the sidecar, so `dequeued`/`landingRowReleased` are true in the sidecar
// instead of stale) and main()'s own finally (the backstop for every OTHER exit path, and a no-op
// on the crash path since both calls are state-guarded idempotent). `context` only varies the
// recorded teardownErrors message so a reader can tell which call site performed the release.
export function releaseHeldSlotBestEffort(state, context) {
  try {
    releaseMutexIfHeld(state);
  } catch (releaseErr) {
    (state.teardownErrors ||= []).push(
      `mutex-release cleanup (${context}): ${releaseErr.message || releaseErr}`,
    );
  }
  dequeueQueueIfHeld(state);
}
