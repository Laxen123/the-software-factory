// plan 5736: how a land seam halts. `emitSeam` (scripts/done-worktree.mjs) does every side effect a
// halt has (board demote, dequeue unless keepQueue, the HANDOFF print, the close-safety banner, the
// result sidecar) and then THROWS a SeamExit instead of calling process.exit from deep inside the
// spine. The value carries the seam code, the process exit code and the slot rule; the
// done-worktree entry turns it into the process exit at ONE named boundary (exitLandProcess).
//
// Rules every catch on the land path follows:
//   - a catch whose try can reach emitSeam rethrows a SeamExit untouched as its FIRST statement,
//     before any timeout, contention or crash handling (main()'s two catches, the merge catch,
//     the --finish-close-out close-out catch, tryStep, runStepRegistry's bestEffort catch);
//   - main()'s finally keeps the queue slot when the in-flight SeamExit says keepQueue;
//   - a timer callback cannot throw into main(), so the deadline's onExpire exits through the
//     same boundary itself.
//
// The brand is a registered symbol rather than `instanceof` alone, so a SeamExit built by a second
// copy of this module (a test harness importing a sibling path) is still recognised.

const BRAND = Symbol.for('vetapp.land.SeamExit');

export class SeamExit extends Error {
  /**
   * @param {string} code the seam code (a key of L.SEAM, e.g. 'LAND_BLOCKED')
   * @param {number|undefined} exitCode the process exit code (L.EXIT[code])
   * @param {{ keepQueue?: boolean }} [opts] keepQueue: the queue slot survives this halt
   */
  constructor(code, exitCode, { keepQueue = false } = {}) {
    super(`land halted: HANDOFF:${code}`);
    this.name = 'SeamExit';
    this.code = code;
    this.exitCode = exitCode;
    this.keepQueue = Boolean(keepQueue);
    Object.defineProperty(this, BRAND, { value: true });
  }
}

export function isSeamExit(e) {
  return Boolean(e && typeof e === 'object' && e[BRAND] === true);
}
