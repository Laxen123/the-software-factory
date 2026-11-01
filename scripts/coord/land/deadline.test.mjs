// scripts/coord/land/deadline.test.mjs — name-paired test for scripts/coord/land/deadline.mjs
// (plan 5397: done-worktree owns its land deadline).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CLEANUP_GRACE_MS,
  LAND_DEADLINE_ENV,
  WATCHDOG_GRACE_MS,
  activeLandDeadline,
  armLandDeadline,
  isLandTimeout,
  landSyncTimeout,
  resolveInheritedDeadlineAtMs,
} from './deadline.mjs';

const DEADLINE_URL = pathToFileURL(fileURLToPath(new URL('./deadline.mjs', import.meta.url))).href;

function fakes(t0 = 1_000_000) {
  let t = t0;
  const timers = [];
  const spawned = [];
  return {
    now: () => t,
    advance: (ms) => (t += ms),
    timers,
    spawned,
    setTimer: (fn, ms) => {
      const h = { fn, ms, cleared: false };
      timers.push(h);
      return h;
    },
    clearTimer: (h) => (h.cleared = true),
    spawnWatchdog: (args) => {
      const w = { args, killed: false, kill: () => (w.killed = true) };
      spawned.push(w);
      return w;
    },
    onProcessExit: () => {},
  };
}

test('dry run and cloud land never arm (no timer, no watchdog)', () => {
  for (const flags of [{ dry: true }, { isCloud: true }]) {
    const f = fakes();
    const h = armLandDeadline({ seconds: 1800, ...flags, ...f });
    assert.equal(h, null);
    assert.equal(f.timers.length, 0);
    assert.equal(f.spawned.length, 0);
  }
});

test('arms from seconds; the fake-clock expiry calls onExpire once', () => {
  const f = fakes();
  const expired = [];
  const h = armLandDeadline({ seconds: 1800, onExpire: (x) => expired.push(x), ...f });
  try {
    assert.equal(h.deadlineAtMs, 1_000_000 + 1_800_000);
    assert.equal(f.timers[0].ms, 1_800_000);
    assert.equal(activeLandDeadline(), h);
    assert.equal(f.spawned[0].args.fireAtMs, h.deadlineAtMs + WATCHDOG_GRACE_MS);
    assert.equal(f.spawned[0].args.pid, process.pid);
    assert.equal(h.expired(), false);
    f.advance(1_800_000);
    assert.equal(h.expired(), true);
    f.timers[0].fn();
    assert.deepEqual(expired, [h]);
    assert.equal(h.fired(), true);
  } finally {
    h.disarm();
  }
});

test('an absolute deadlineAtMs (the re-exec hand-off) wins over seconds', () => {
  const f = fakes();
  const h = armLandDeadline({ seconds: 1800, deadlineAtMs: 1_000_000 + 5_000, ...f });
  try {
    assert.equal(h.deadlineAtMs, 1_005_000);
    assert.equal(f.timers[0].ms, 5_000);
  } finally {
    h.disarm();
  }
});

test('throwIfExpired throws a typed LandTimeoutError only past the deadline', () => {
  const f = fakes();
  const h = armLandDeadline({ seconds: 10, ...f });
  try {
    h.throwIfExpired('preflight');
    f.advance(10_000);
    assert.throws(
      () => h.throwIfExpired('preflight'),
      (e) => e.landTimeout === true && /deadline reached at preflight/.test(e.message),
    );
    assert.equal(isLandTimeout(new Error('x'), { deadline: h, now: f.now }), true);
  } finally {
    h.disarm();
  }
});

test('disarm clears the timer, kills the watchdog and unsets the active deadline', () => {
  const f = fakes();
  const h = armLandDeadline({ seconds: 10, ...f });
  h.disarm();
  assert.equal(f.timers[0].cleared, true);
  assert.equal(f.spawned[0].killed, true);
  assert.equal(activeLandDeadline(), null);
  f.advance(10_000);
  h.throwIfExpired(); // disarmed: never throws
});

test('landSyncTimeout: unarmed passes the caller value through; armed caps at the deadline', () => {
  assert.equal(landSyncTimeout(undefined, { deadline: null }), undefined);
  assert.equal(landSyncTimeout(30_000, { deadline: null }), 30_000);
  const d = { deadlineAtMs: 100_000 };
  assert.equal(landSyncTimeout(undefined, { deadline: d, now: () => 40_000 }), 60_000);
  assert.equal(landSyncTimeout(30_000, { deadline: d, now: () => 40_000 }), 30_000);
  // Past the deadline: the cleanup window the seam's own release calls run in, then never 0.
  assert.equal(landSyncTimeout(undefined, { deadline: d, now: () => 100_000 }), CLEANUP_GRACE_MS);
  assert.equal(
    landSyncTimeout(undefined, { deadline: d, now: () => 100_000 + CLEANUP_GRACE_MS + 5 }),
    1,
  );
});

test('isLandTimeout: a typed error always; any error only once the deadline has passed', () => {
  const d = { deadlineAtMs: 100 };
  assert.equal(isLandTimeout({ landTimeout: true }, { deadline: null }), true);
  assert.equal(isLandTimeout(new Error('ETIMEDOUT'), { deadline: null }), false);
  assert.equal(isLandTimeout(new Error('x'), { deadline: d, now: () => 99 }), false);
  assert.equal(isLandTimeout(new Error('x'), { deadline: d, now: () => 100 }), true);
});

test('resolveInheritedDeadlineAtMs: only the re-exec child adopts it, and it is always consumed', () => {
  const env = { [LAND_DEADLINE_ENV]: '12345' };
  assert.equal(resolveInheritedDeadlineAtMs(env, { reexec: true }), 12345);
  assert.equal(LAND_DEADLINE_ENV in env, false);
  const stray = { [LAND_DEADLINE_ENV]: '12345' };
  assert.equal(resolveInheritedDeadlineAtMs(stray, { reexec: false }), null);
  assert.equal(LAND_DEADLINE_ENV in stray, false);
  assert.equal(
    resolveInheritedDeadlineAtMs({ [LAND_DEADLINE_ENV]: 'nope' }, { reexec: true }),
    null,
  );
  assert.equal(resolveInheritedDeadlineAtMs({}, { reexec: true }), null);
});

// The real process shape: a land blocked in a SYNC child call cannot run its timer, so the
// deadline must reach the child through `timeout:`; the throw past the deadline becomes the seam
// (exit 56 here). The hung child is a `node -e` that never exits on its own.
test('a hung sync child is killed at the deadline and the land exits 56', () => {
  const script = `
    import { execFileSync } from 'node:child_process';
    import { armLandDeadline, isLandTimeout, landSyncTimeout } from ${JSON.stringify(DEADLINE_URL)};
    const d = armLandDeadline({ deadlineAtMs: Date.now() + 700, onExpire: () => process.exit(56) });
    try {
      execFileSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: landSyncTimeout(), stdio: 'ignore' });
      process.exit(0);
    } catch (e) {
      process.exit(isLandTimeout(e) ? 56 : 1);
    }
  `;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(r.status, 56, r.stderr);
  assert.ok(Date.now() - t0 < 15_000, 'ended near the deadline, not at the outer cap');
});
