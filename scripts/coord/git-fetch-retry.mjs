// plan 6545: one retry of a git fetch that lost a ref-lock clash with another fetch in the same box.
//
// Cause: on a fresh cloud box the repo's own SessionStart hook starts the plan-view refresh
// (refresh-plan-view-in-background.mjs -> plan-store-ref.mjs refresh --main), whose combined fetch
// moves refs/remotes/origin/master from the image's three-day-old sha to the tip about twenty
// seconds in. A routine's first fetch is long and read the old value first, so git refuses to write
// that one ref ("cannot lock ref ...: is at A but expected B"). The tracking ref already holds the
// other fetch's value, so the second try takes seconds. Five of five watched runs on 2026-11-22.
//
// This module holds no pattern of its own: the two classifiers and errText come from coord-git.mjs.
// It is deliberately NOT gitWithLockRetry (that one retries other error classes up to ten times and
// replaces git's message on exhaustion; callers here show git's own output).
import { errText, isRefLockRace, isRefUpdateRace } from './coord-git.mjs';
import { sleepSync } from './sync-sleep.mjs';

// One retry: the five runs of plan 6545's table (2026-11-22, plan body section 'Why this plan
// exists', in refs/heads/coord/plans), each passed on its first retry.
export const FETCH_RETRY_ATTEMPTS = 1;
// 500 ms: the `delayMs = 500` default of gitWithLockRetry in coord-git.mjs, the wait the repo
// already uses for this clash (plans 2471 and 5484).
export const FETCH_RETRY_WAIT_MS = 500;

export function isFetchClash(e) {
  const t = errText(e);
  return isRefLockRace(t) || isRefUpdateRace(t);
}

export function fetchRetryingRefClash(
  run,
  { waitMs = FETCH_RETRY_WAIT_MS, sleep = sleepSync, onRetry } = {},
) {
  try {
    return run();
  } catch (e) {
    if (!isFetchClash(e)) throw e;
    if (onRetry) onRetry(e);
    sleep(waitMs);
    return run();
  }
}
