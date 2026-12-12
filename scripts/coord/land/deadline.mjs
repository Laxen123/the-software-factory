// scripts/coord/land/deadline.mjs — the land's own wall clock (plan 5397).
//
// The land used to get its wall clock from the CALLER: a typed GNU `timeout 1800` prefix, graded
// by a PreToolUse hook that parsed the Bash text (plan 3452's land-timeout hook). That put the
// seam in the wrong place: done-worktree already knows how long a land may take
// (`land.localTimeoutSeconds`), so it arms the deadline itself and the caller types no number
// (operator ruling R1 on plan 5397, 2026-10-27).
//
// THREE LAYERS, because a land spends most of its time inside SYNCHRONOUS child calls
// (execFileSync), and a blocked event loop cannot run a timer:
//
//   1. A timer (unref'd) that calls `onExpire` — the spine binds that to the LAND_TIMEOUT seam,
//      which releases the mutex and the queue slot, writes the sidecar and exits. It fires only
//      while the loop is free, so the spine also calls `throwIfExpired()` at its phase boundaries
//      (an `await` on a phase that never truly yields does not let a timer run).
//   2. `landSyncTimeout()` — the `timeout:` the land's sync wrappers hand execFileSync, so a hung
//      git child is killed at the deadline and its throw reaches the spine's catch, which turns any
//      throw past the deadline into LAND_TIMEOUT. Past the deadline the same wrappers get a short
//      CLEANUP window (the release and dequeue calls the seam itself makes), never 0: Node reads
//      `timeout: 0` as "no timeout".
//   3. A backstop watchdog child (deadline-watchdog.mjs) that hard-kills the land's process tree,
//      children first and the land after a short grace, if layers 1 and 2 have not ended it by
//      the deadline plus WATCHDOG_GRACE_MS. That is what GNU `timeout` did for the typed prefix.
//
// NOT ARMED on --dry-run (the trace stays byte-identical) or on a cloud land: plan 5282 ruled the
// cloud land foreground with no inner timeout, so the tool timeout stays the cloud wall.
//
// THE RE-EXEC (plan 2697). A land launched from a worktree whose spine copy differs from MAIN's
// spawnSync's MAIN's copy. The parent passes its ABSOLUTE deadline through LAND_DEADLINE_ENV, and
// the child arms from it, so a re-exec'd land never runs parent time plus a fresh wall. The
// variable is consumed on read (resolveInheritedDeadlineAtMs), like DW_LAND_INVOCATION_ID, so no
// grandchild inherits it.
//
// A scripts/coord/ module: imports only scripts/coord/** and node: builtins, and stays generic
// (the spine ships in the public coord kit).

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spawnEnv } from '../child-env.mjs';

export const LAND_DEADLINE_ENV = 'DW_LAND_DEADLINE_AT_MS';
// How long past the deadline the seam's own release/dequeue/sidecar calls may still run.
export const CLEANUP_GRACE_MS = 30_000;
// When the watchdog acts: past the cleanup window, so it only ever ends a land the first two
// layers could not.
export const WATCHDOG_GRACE_MS = 60_000;
// The watchdog's pause between killing the land's children and killing the land itself.
export const WATCHDOG_KILL_GRACE_MS = 5_000;

const WATCHDOG_PATH = fileURLToPath(new URL('./deadline-watchdog.mjs', import.meta.url));

export class LandTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LandTimeoutError';
    this.landTimeout = true;
  }
}

let active = null;

// The deadline this process armed, or null. The sync wrappers read it through landSyncTimeout.
export function activeLandDeadline() {
  return active;
}

// The parent's absolute deadline, ONLY for the MAIN re-exec child (`reexec` is the spine's
// SPINE_REEXEC_ENV === '1' test); the variable is deleted either way so a later child never sees
// it. Returns a positive finite epoch-ms or null.
export function resolveInheritedDeadlineAtMs(env, { reexec }) {
  const raw = env[LAND_DEADLINE_ENV];
  delete env[LAND_DEADLINE_ENV];
  if (!reexec || raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// The `timeout:` for one sync child call. Unarmed: the caller's own value (possibly undefined),
// unchanged. Armed: the time left to the deadline, or past it the time left in the cleanup window,
// never below 1 ms, and never above a smaller caller value.
export function landSyncTimeout(callerTimeout, { deadline = active, now = Date.now } = {}) {
  if (!deadline) return callerTimeout;
  const t = now();
  const end =
    t < deadline.deadlineAtMs ? deadline.deadlineAtMs : deadline.deadlineAtMs + CLEANUP_GRACE_MS;
  const left = Math.max(1, end - t);
  return Number.isFinite(callerTimeout) && callerTimeout > 0 ? Math.min(callerTimeout, left) : left;
}

// True when `e` is a land timeout: the typed error, or any throw once the armed deadline has
// passed (an execFileSync child killed by landSyncTimeout throws ETIMEDOUT, but a caller may have
// wrapped it; past the deadline the cause no longer matters).
export function isLandTimeout(e, { deadline = active, now = Date.now } = {}) {
  if (e && e.landTimeout) return true;
  return Boolean(deadline) && now() >= deadline.deadlineAtMs;
}

export function defaultSpawnWatchdog({ pid, fireAtMs, killGraceMs }) {
  const child = spawn(
    process.execPath,
    [
      WATCHDOG_PATH,
      '--pid',
      String(pid),
      '--at',
      String(fireAtMs),
      '--kill-grace',
      String(killGraceMs),
    ],
    { stdio: 'ignore', windowsHide: true, detached: false, env: spawnEnv() },
  );
  child.on('error', () => {}); // a watchdog that cannot start leaves layers 1 and 2 in charge
  child.unref();
  return child;
}

// Arm the land deadline. Returns null (nothing armed) on a dry run or a cloud land; otherwise the
// handle { deadlineAtMs, remainingMs, expired, throwIfExpired, disarm }. `deadlineAtMs` (the
// re-exec hand-off) wins over `seconds`. Every clock, timer and spawn is a parameter so the tests
// drive it with fakes.
export function armLandDeadline({
  seconds,
  deadlineAtMs = null,
  isCloud = false,
  dry = false,
  onExpire = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  spawnWatchdog = defaultSpawnWatchdog,
  pid = process.pid,
  onProcessExit = (fn) => process.once('exit', fn),
} = {}) {
  if (dry || isCloud) return null;
  const at =
    Number.isFinite(deadlineAtMs) && deadlineAtMs > 0
      ? deadlineAtMs
      : Number.isFinite(seconds) && seconds > 0
        ? now() + seconds * 1000
        : null;
  if (at == null) return null;

  let timer = null;
  let watchdog = null;
  let fired = false;
  let disarmed = false;

  const handle = {
    deadlineAtMs: at,
    remainingMs: () => Math.max(0, at - now()),
    expired: () => now() >= at,
    fired: () => fired,
    throwIfExpired(where = '') {
      if (!disarmed && now() >= at) {
        throw new LandTimeoutError(
          `land deadline reached${where ? ` at ${where}` : ''} (${new Date(at).toISOString()})`,
        );
      }
    },
    disarm() {
      if (disarmed) return;
      disarmed = true;
      if (timer) clearTimer(timer);
      timer = null;
      stopWatchdog();
      if (active === handle) active = null;
    },
  };

  function stopWatchdog() {
    if (!watchdog) return;
    try {
      watchdog.kill();
    } catch {
      /* already gone */
    }
    watchdog = null;
  }

  try {
    watchdog = spawnWatchdog({
      pid,
      fireAtMs: at + WATCHDOG_GRACE_MS,
      killGraceMs: WATCHDOG_KILL_GRACE_MS,
    });
  } catch {
    watchdog = null;
  }
  // A normal exit (success, a seam's exit at the entry boundary, a crash) must not leave the watchdog
  // behind.
  onProcessExit(() => stopWatchdog());

  timer = setTimer(
    () => {
      timer = null;
      if (disarmed) return;
      fired = true;
      onExpire(handle);
    },
    Math.max(0, at - now()),
  );
  if (timer && typeof timer.unref === 'function') timer.unref();

  active = handle;
  return handle;
}
