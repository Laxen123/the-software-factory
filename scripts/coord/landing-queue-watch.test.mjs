// scripts/landing-queue-watch.test.mjs (plan 968)
// Unit tests for the pure decision core of the sleep-until-head watcher: the
// status → verdict mapping and the arg parser (defaults + validation). The loop /
// spawn / sleep is a thin IO shell around these and is exercised manually against a
// throwaway queue; here we lock the branch logic + the documented defaults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  watchVerdict,
  parseWatchArgs,
  staleWhileQueuedShouldProbe,
  formatStaleWhileQueued,
  demoteSentinelStep,
  stealSentinelStep,
  selectPollIntervalSec,
  effectiveHeartbeatSec,
  shouldHeartbeatNow,
  DEFAULT_INTERVAL_SEC,
  DEFAULT_TIMEOUT_SEC,
  DEFAULT_HEARTBEAT_SEC,
  DEFAULT_NEAR_INTERVAL_SEC,
  NEAR_POSITION_THRESHOLD,
  SELF_ARM_HEARTBEAT_SEC,
  HEAD_EXIT_REFRESH_MIN_AGE_MS,
  DEMOTE_RETRY_MS,
  STEAL_RETRY_MS,
  REAP_RETRY_MS,
  reapSentinelStep,
  fakeStatusFor,
  setMergeRecovery,
  createHeartbeatSender,
} from './landing-queue-watch.mjs';
// plan 3274 (review round, F3 review fix): PREP_EXIT — the shared home (done-worktree-lib.mjs,
// beside EXIT/SEAM) both done-worktree.mjs and this watcher's own PREP_EXITS table now key their
// GATE_CHUNKED row off, rather than each carrying its own re-typed 40 literal.
import {
  demoteVerdict,
  DEFAULT_DEMOTE_STALE_MIN,
  DEFAULT_STEAL_STALE_MIN,
  DEFAULT_REAP_STALE_MIN,
} from './landing-queue-lib.mjs';

import {
  makeOriginAndClones,
  lq,
  lqJson,
  queueDocOnOrigin,
} from '../test-helpers/landing-queue-test-helpers.mjs';
import { HEARTBEAT_REF_PREFIX } from './queue-heartbeat-ref.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'landing-queue-watch.mjs');

// plan 6902: the shim injects the project's merge-recovery callback the way it injects the toast;
// the probe's use of it is covered by done-worktree-lib.test.mjs and seed-shard-merge.test.mjs.
test('plan 6902: setMergeRecovery takes a function and refuses anything else', () => {
  assert.throws(() => setMergeRecovery(null), /setMergeRecovery: expected a function/);
  assert.throws(() => setMergeRecovery('x'), TypeError);
  assert.doesNotThrow(() => setMergeRecovery(() => null));
});

test('watchVerdict — head (position 1) is terminal, code 0', () => {
  const v = watchVerdict({ position: 1, total: 5 });
  assert.equal(v.kind, 'head');
  assert.equal(v.done, true);
  assert.equal(v.code, 0);
  assert.match(v.message, /1\/5/);
});

test('watchVerdict — gone (position 0) is terminal, code 3', () => {
  const v = watchVerdict({ position: 0, total: 5 });
  assert.equal(v.kind, 'gone');
  assert.equal(v.done, true);
  assert.equal(v.code, 3);
});

test('watchVerdict — gone also for an empty queue (0/0)', () => {
  const v = watchVerdict({ position: 0, total: 0 });
  assert.equal(v.kind, 'gone');
  assert.equal(v.done, true);
  assert.equal(v.code, 3);
});

test('watchVerdict — waiting (position > 1) keeps looping', () => {
  const v = watchVerdict({ position: 3, total: 5 });
  assert.equal(v.kind, 'waiting');
  assert.equal(v.done, false);
  assert.equal(v.code, null);
  assert.match(v.message, /3\/5/);
});

test('parseWatchArgs — slug positional + documented defaults', () => {
  const o = parseWatchArgs(['955-UI-map']);
  assert.equal(o.slug, '955-UI-map');
  assert.equal(o.intervalSec, DEFAULT_INTERVAL_SEC);
  assert.equal(o.timeoutSec, DEFAULT_TIMEOUT_SEC);
  assert.equal(o.heartbeatEverySec, DEFAULT_HEARTBEAT_SEC);
  assert.equal(o.json, false);
});

test('parseWatchArgs — flags override and --json is boolean', () => {
  const o = parseWatchArgs([
    'my-slug',
    '--interval',
    '5',
    '--timeout',
    '30',
    '--heartbeat-every',
    '900',
    '--json',
  ]);
  assert.equal(o.slug, 'my-slug');
  assert.equal(o.intervalSec, 5);
  assert.equal(o.timeoutSec, 30);
  assert.equal(o.heartbeatEverySec, 900);
  assert.equal(o.json, true);
});

test('parseWatchArgs — missing slug throws', () => {
  assert.throws(() => parseWatchArgs(['--interval', '5']), /needs a <slug>/);
});

// ── plan 5282: the watcher only waits ──────────────────────────────────────────────────────────
// Keep-hot (the supervised `done-worktree --prep` on every master advance, plan 972 / 2551), its
// exit classification, and the per-slug pidfile the spine's auto-spawn probed are gone: a land is a
// merge, so there is nothing to keep hot. `--keep-hot` and `--pure-poll` still PARSE, as no-ops,
// so every recipe that names them keeps working.
test('plan 5282: --keep-hot and --pure-poll parse as no-ops; parsed args carry no keepHot mode', () => {
  const plain = parseWatchArgs(['9999-x']);
  assert.equal('keepHot' in plain, false);
  assert.deepEqual(parseWatchArgs(['9999-x', '--keep-hot']), plain);
  assert.deepEqual(parseWatchArgs(['9999-x', '--pure-poll']), plain);
});

test('parseWatchArgs — unknown flag throws loudly', () => {
  assert.throws(
    () => parseWatchArgs(['s', '--intervall', '5']),
    /landing-queue-watch: unknown flag --intervall/,
  );
});

test('plan 2274: staleWhileQueuedShouldProbe — fires only while WAITING, on a tip advance, ALWAYS ON (no enable flag)', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  // first poll (no prior probe) while waiting ⇒ probe (unlike keep-hot, no --enabled gate)
  assert.equal(staleWhileQueuedShouldProbe({ kind: 'waiting', tip: A, lastProbedTip: null }), true);
  // tip unchanged since the last probe ⇒ skip (nothing new to re-check)
  assert.equal(staleWhileQueuedShouldProbe({ kind: 'waiting', tip: A, lastProbedTip: A }), false);
  // origin/master advanced ⇒ re-probe
  assert.equal(staleWhileQueuedShouldProbe({ kind: 'waiting', tip: B, lastProbedTip: A }), true);
  // head / gone ⇒ never probe (about to land, or already out of the queue)
  assert.equal(staleWhileQueuedShouldProbe({ kind: 'head', tip: B, lastProbedTip: A }), false);
  assert.equal(staleWhileQueuedShouldProbe({ kind: 'gone', tip: B, lastProbedTip: A }), false);
  // unknown tip (rev-parse failed) ⇒ skip this poll, never probe against an unknown base
  assert.equal(
    staleWhileQueuedShouldProbe({ kind: 'waiting', tip: null, lastProbedTip: A }),
    false,
  );
});

test('plan 2274: formatStaleWhileQueued — prefers culprit attribution text, falls back to a bare file list', () => {
  const withCulprits = formatStaleWhileQueued(
    'demo-slug',
    ['a.py'],
    'conflict in a.py — landed by plan 2265 (abc123456 "...")',
  );
  assert.match(withCulprits, /STALE-WHILE-QUEUED \(plan 2274\): demo-slug/);
  assert.match(withCulprits, /landed by plan 2265/);
  // culprit attribution failed (best-effort) ⇒ falls back to naming the raw conflicted paths
  const withoutCulprits = formatStaleWhileQueued('demo-slug', ['a.py', 'b.py'], '');
  assert.match(withoutCulprits, /- a\.py/);
  assert.match(withoutCulprits, /- b\.py/);
});

test('parseWatchArgs — non-positive numeric flag throws', () => {
  assert.throws(
    () => parseWatchArgs(['s', '--interval', '0']),
    /--interval must be a positive number/,
  );
  assert.throws(
    () => parseWatchArgs(['s', '--timeout', 'abc']),
    /--timeout must be a positive number/,
  );
});

// ── plan 1807 lever 2: adaptive poll cadence ────────────────────────
// This watcher (launched detached per docs/runbooks/plans-workflow.md "Self-manage
// mechanical waits") is the live head-detection path; done-worktree.mjs's own --wait
// poll loop is dormant (CLAUDE.md forbids running --wait detached) and out of scope.

test('parseWatchArgs — --near-interval defaults to DEFAULT_NEAR_INTERVAL_SEC, overridable', () => {
  assert.equal(parseWatchArgs(['s']).nearIntervalSec, DEFAULT_NEAR_INTERVAL_SEC);
  assert.equal(parseWatchArgs(['s', '--near-interval', '5']).nearIntervalSec, 5);
  assert.throws(
    () => parseWatchArgs(['s', '--near-interval', '0']),
    /--near-interval must be a positive number/,
  );
});

test('selectPollIntervalSec — position <= NEAR_POSITION_THRESHOLD gets the near tier', () => {
  assert.equal(
    selectPollIntervalSec({ position: NEAR_POSITION_THRESHOLD, nearSec: 30, farSec: 120 }),
    30,
  );
  assert.equal(selectPollIntervalSec({ position: 1, nearSec: 30, farSec: 120 }), 30);
});

test('selectPollIntervalSec — deeper positions keep the far (base --interval) tier', () => {
  assert.equal(
    selectPollIntervalSec({
      position: NEAR_POSITION_THRESHOLD + 1,
      nearSec: 30,
      farSec: 120,
    }),
    120,
  );
  assert.equal(selectPollIntervalSec({ position: 9, nearSec: 30, farSec: 120 }), 120);
});

test('selectPollIntervalSec — unknown position (failed status read) fails toward the SLOWER far tier', () => {
  assert.equal(selectPollIntervalSec({ position: null, nearSec: 30, farSec: 120 }), 120);
  assert.equal(selectPollIntervalSec({ position: 0, nearSec: 30, farSec: 120 }), 120);
});

test('selectPollIntervalSec — bare defaults match the documented DEFAULT_* constants', () => {
  assert.equal(selectPollIntervalSec({ position: 2 }), DEFAULT_NEAR_INTERVAL_SEC);
  assert.equal(selectPollIntervalSec({ position: 50 }), DEFAULT_INTERVAL_SEC);
});

// Integration: a waiting payload at position 2 (== NEAR_POSITION_THRESHOLD) must sleep at
// the FAST --near-interval cadence, not the slow --interval one — proven by timing out
// almost immediately when --near-interval is tiny but --interval is deliberately huge
// (a flat, un-adaptive loop would still be asleep at the first --interval tick).
// --pure-poll: plan 2551 flipped keep-hot ON by default, which (with no LQW_FAKE_ORIGIN_TIP /
// LQW_FAKE_PREP) would fire a REAL `done-worktree --prep` for this nonexistent slug on the
// very first poll — unrelated to the near-interval cadence this test targets, and slow enough
// to blow past execFileSync's timeout (observed: code null, not 4). The plan-972/2274 CLI tests
// below face the same default and cope by faking origin-tip + prep instead; --pure-poll is the
// simpler opt-out here since keep-hot itself is out of scope for this assertion.
// LQW_FAKE_ORIGIN_TIP / LQW_FAKE_STALE_PROBE: the plan-2274 STALE-WHILE-QUEUED probe is ALWAYS
// ON regardless of --pure-poll (see its header comment), so without these two the loop still
// shells out to a REAL `git rev-parse origin/master` + `git merge-tree` every poll — on this
// repo's shared, heavily-loaded .git that alone measured ~13s, still starving the <10s bound
// this test asserts even after --pure-poll fixed the timeout-vs-null failure above. Faking both
// (mirroring the plan-2274 CLI test below) removes the last real git call from this test's path.
test('plan 1807: CLI — a position-2 waiter times out on the FAST near-interval, not the slow base interval', () => {
  let code = 0;
  let stdout = '';
  const started = Date.now();
  try {
    stdout = execFileSync(
      'node',
      [
        CLI,
        'demo-slug',
        '--timeout',
        '1',
        '--interval',
        '999',
        '--near-interval',
        '0.2',
        '--pure-poll',
        '--json',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          LQW_FAKE_STATUS_JSON: JSON.stringify({
            slug: 'demo-slug',
            position: 2,
            total: 3,
            head: 'other',
          }),
          LQW_FAKE_ORIGIN_TIP: 'b'.repeat(40),
          LQW_FAKE_STALE_PROBE: 'clean',
        },
        timeout: 15000,
      },
    );
  } catch (e) {
    code = e.status;
    stdout = e.stdout || '';
  }
  const elapsedMs = Date.now() - started;
  assert.equal(code, 4, 'still waiting → times out at the --timeout deadline');
  assert.match(stdout, /"kind":"timeout"/);
  // The bound only needs to separate the 0.2s near-interval from the 999s base interval —
  // anything under a few seconds proves the fast cadence. It must NOT also absorb node
  // process startup under full-battery load: at 3000ms this flaked twice on 2026-08-13
  // (3272ms/3395ms, both green in isolation) and blocked the plan-2875 pre-deploy gate.
  // 10s keeps a 100x margin below the base interval while tolerating a loaded machine;
  // a genuinely flat 999s loop is killed by execFileSync's 15s timeout (code null ≠ 4).
  assert.ok(
    // ambient-load-ok: duration genuinely IS the property here (fast near-interval vs a 999s base
    // interval) and the code under test is a real spawned child, so an injected clock cannot drive
    // it. The bound was already retuned once on observed flake — see the four comment lines above —
    // and 10s keeps a 100x margin below the interval it must separate.
    elapsedMs < 10_000,
    `position-2 waiter must poll on the fast near-interval, not a 999s base interval (took ${elapsedMs}ms)`,
  );
});

// CLI dry trace via LQW_FAKE_STATUS_JSON: a head payload exits 0 immediately (no real
// queue / no git), proving the loop plumbing wires the verdict to the exit code.
test('CLI — fake head status exits 0 and prints HEAD', () => {
  const out = execFileSync('node', [CLI, 'demo-slug', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      LQW_FAKE_STATUS_JSON: JSON.stringify({
        slug: 'demo-slug',
        position: 1,
        total: 2,
        head: 'demo-slug',
      }),
    },
  });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.kind, 'head');
  assert.equal(parsed.code, 0);
});

// A malformed status payload makes readStatus throw every poll; after
// MAX_CONSECUTIVE_ERRORS the watcher bails to ERROR (exit 5) instead of spinning on a
// corrupt queue. --interval 0.1 keeps the 8-strike bail well under a second.
test('CLI — malformed status payload bails to ERROR (code 5)', () => {
  let code = 0;
  let stdout = '';
  try {
    stdout = execFileSync('node', [CLI, 'demo-slug', '--interval', '0.1', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, LQW_FAKE_STATUS_JSON: 'not-json' },
    });
  } catch (e) {
    code = e.status;
    stdout = e.stdout || '';
  }
  assert.equal(code, 5);
  assert.match(stdout, /"kind":"error"/);
});

// plan 972: --keep-hot fires a (faked) done-worktree --prep on a waiting poll, then keeps
// waiting → times out cleanly (proves the flag is accepted and the keep-hot step is wired into
// the loop without crashing). LQW_FAKE_PREP avoids spawning a real done-worktree.
// plan 1807 lever 2: the fake status is position 2 — pin --near-interval (not just
// --interval) so this test keeps its sub-second runtime under the new adaptive tier.
test('plan 2274: CLI — STALE-WHILE-QUEUED warns on a conflicted probe with NO --keep-hot flag (always on)', () => {
  let code = 0;
  let stderr = '';
  try {
    execFileSync(
      'node',
      [CLI, 'demo-slug', '--timeout', '1', '--interval', '1', '--near-interval', '1', '--json'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          LQW_FAKE_STATUS_JSON: JSON.stringify({
            slug: 'demo-slug',
            position: 8,
            total: 9,
            head: 'other',
          }),
          LQW_FAKE_ORIGIN_TIP: 'c'.repeat(40),
          LQW_FAKE_STALE_PROBE: 'backend/scripts/_places_geo.py',
        },
      },
    );
  } catch (e) {
    code = e.status;
    stderr = e.stderr || '';
  }
  assert.equal(code, 4, 'still waiting (deep position, no keep-hot) → times out, never blocks');
  assert.match(stderr, /STALE-WHILE-QUEUED \(plan 2274\)/, 'the probe fired without --keep-hot');
  assert.match(stderr, /_places_geo\.py/, 'names the conflicted path');
});

test('plan 2274: CLI — a CLEAN probe never warns', () => {
  let code = 0;
  let stderr = '';
  try {
    execFileSync(
      'node',
      [CLI, 'demo-slug', '--timeout', '1', '--interval', '1', '--near-interval', '1', '--json'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          LQW_FAKE_STATUS_JSON: JSON.stringify({
            slug: 'demo-slug',
            position: 8,
            total: 9,
            head: 'other',
          }),
          LQW_FAKE_ORIGIN_TIP: 'd'.repeat(40),
          LQW_FAKE_STALE_PROBE: 'clean',
        },
      },
    );
  } catch (e) {
    code = e.status;
    stderr = e.stderr || '';
  }
  assert.equal(code, 4);
  assert.doesNotMatch(stderr, /STALE-WHILE-QUEUED/);
});

// A waiting payload with --timeout 1 exits 4 (TIMEOUT) rather than spinning forever.
// plan 1807 lever 2: position 2 → pin --near-interval so this stays sub-second.
test('CLI — fake waiting status times out with code 4', () => {
  let code = 0;
  let stdout = '';
  try {
    stdout = execFileSync(
      'node',
      [CLI, 'demo-slug', '--timeout', '1', '--interval', '1', '--near-interval', '1', '--json'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          LQW_FAKE_STATUS_JSON: JSON.stringify({
            slug: 'demo-slug',
            position: 2,
            total: 3,
            head: 'other',
          }),
        },
      },
    );
  } catch (e) {
    code = e.status;
    stdout = e.stdout || '';
  }
  assert.equal(code, 4);
  assert.match(stdout, /"kind":"timeout"/);
});

// ── plan 2085: self-armed near-head heartbeating ─────────────────────
// The canonical QUEUE_WAIT instruction hands out the FLAGLESS watcher command, so the
// default must be demote-safe on its own: near the head the watcher self-arms
// heartbeating (effectiveHeartbeatSec), and it refreshes once more at head-exit.

// plan 3422 D3 reframed this case. effectiveHeartbeatSec is unchanged and still passes the
// flag through verbatim at depth — but "flagless stays pure-read" is no longer what a flagless
// launch MEANS, because DEFAULT_HEARTBEAT_SEC is now SELF_ARM_HEARTBEAT_SEC rather than 0. A
// heartbeatEverySec of 0 is now unreachable from the CLI (parseWatchArgs requires a positive
// number, and the default is positive); it is kept here as the total-function contract only.
test('effectiveHeartbeatSec — deep positions keep the flag value verbatim (total-function contract; 0 is no longer the flagless default, plan 3422 D3)', () => {
  assert.equal(
    effectiveHeartbeatSec({ position: NEAR_POSITION_THRESHOLD + 1, heartbeatEverySec: 0 }),
    0,
    'an explicit 0 still means off at depth — the function passes the flag through unchanged',
  );
  assert.equal(effectiveHeartbeatSec({ position: 9, heartbeatEverySec: 900 }), 900);
  // unknown position (failed status read) → never self-arm blind
  assert.equal(effectiveHeartbeatSec({ position: null, heartbeatEverySec: 0 }), 0);
});

test('plan 3422 D3: the flagless default heartbeats at EVERY position, at the self-arm cadence', () => {
  assert.equal(
    DEFAULT_HEARTBEAT_SEC,
    SELF_ARM_HEARTBEAT_SEC,
    'a flagless watcher must arrive at the head demote-fresh from ANY depth (plan 2347 waited ' +
      '~124 min at depth and was demoted just as it reached position 2)',
  );
  // the flagless launch value, resolved at a deep position, is now a live cadence — not 0
  const flagless = parseWatchArgs(['some-slug']).heartbeatEverySec;
  assert.equal(
    effectiveHeartbeatSec({ position: 12, heartbeatEverySec: flagless }),
    SELF_ARM_HEARTBEAT_SEC,
  );
});

test('plan 2085: effectiveHeartbeatSec — position <= NEAR_POSITION_THRESHOLD self-arms even flagless', () => {
  assert.equal(
    effectiveHeartbeatSec({ position: NEAR_POSITION_THRESHOLD, heartbeatEverySec: 0 }),
    SELF_ARM_HEARTBEAT_SEC,
  );
  assert.equal(
    effectiveHeartbeatSec({ position: 1, heartbeatEverySec: 0 }),
    SELF_ARM_HEARTBEAT_SEC,
  );
});

test('plan 2085: effectiveHeartbeatSec — near head an explicit flag is clamped to the self-arm cadence; a faster one wins', () => {
  // slower explicit flag: the demote clock, not the flag, is binding near head
  assert.equal(
    effectiveHeartbeatSec({ position: 2, heartbeatEverySec: SELF_ARM_HEARTBEAT_SEC * 3 }),
    SELF_ARM_HEARTBEAT_SEC,
  );
  // faster explicit flag keeps its cadence
  assert.equal(effectiveHeartbeatSec({ position: 2, heartbeatEverySec: 60 }), 60);
});

// ── plan 3422 D3: the near-head transition arm ───────────────────────
test('plan 3422 D3: shouldHeartbeatNow arms on the FIRST poll that observes near-head, inside the cadence window', () => {
  const base = {
    hbSec: SELF_ARM_HEARTBEAT_SEC,
    lastWriteMs: 10_000,
    cadenceSeedMs: 0,
    nowMs: 10_100, // 100ms since the last write — deep inside the cadence window
  };
  // 3 → 2 is the transition the plan-2347 demotion raced: arm regardless of the clock.
  assert.deepEqual(shouldHeartbeatNow({ ...base, position: 2, prevPosition: 3 }), {
    write: true,
    reason: 'near-head-transition',
  });
  // already near head last poll → no re-arm, the cadence clock governs again
  assert.deepEqual(shouldHeartbeatNow({ ...base, position: 2, prevPosition: 2 }), {
    write: false,
    reason: 'within-window',
  });
  // still deep → cadence only
  assert.deepEqual(shouldHeartbeatNow({ ...base, position: 7, prevPosition: 8 }), {
    write: false,
    reason: 'within-window',
  });
});

test('plan 3422 D3: a watcher that STARTS near head arms on poll 1 (prevPosition seeded Infinity)', () => {
  assert.deepEqual(
    shouldHeartbeatNow({
      position: 1,
      prevPosition: Infinity,
      hbSec: SELF_ARM_HEARTBEAT_SEC,
      lastWriteMs: null,
      cadenceSeedMs: 0,
      nowMs: 0,
    }),
    { write: true, reason: 'near-head-transition' },
  );
});

test('plan 3422 D3: the cadence path still fires at depth once the window elapses', () => {
  assert.deepEqual(
    shouldHeartbeatNow({
      position: 6,
      prevPosition: 6,
      hbSec: SELF_ARM_HEARTBEAT_SEC,
      lastWriteMs: null,
      cadenceSeedMs: 0,
      nowMs: SELF_ARM_HEARTBEAT_SEC * 1000,
    }),
    { write: true, reason: 'cadence' },
  );
  // an explicit --heartbeat-every 0 is still honoured as "off" away from the transition
  assert.deepEqual(
    shouldHeartbeatNow({
      position: 6,
      prevPosition: 6,
      hbSec: 0,
      lastWriteMs: null,
      cadenceSeedMs: 0,
      nowMs: 9_999_999,
    }),
    { write: false, reason: 'off' },
  );
});

// THE plan-3422 D3 acceptance case, mirroring the plan-2085 regression below it: a flagless
// watcher on a 124-minute wait that walks position 5 → 2 must reach the head demote-FRESH.
// Before D3 the deep leg wrote nothing at all (DEFAULT_HEARTBEAT_SEC was 0) and the entry
// aged ~124 min past the 15-min threshold; plan 2347 was demoted to the tail for exactly this.
test('plan 3422 D3: a simulated 124-min flagless wait from position 5 to 2 never goes demote-stale', () => {
  const hbFlag = parseWatchArgs(['slug-3422']).heartbeatEverySec;
  const startMs = 0;
  const totalMs = 124 * 60_000;
  let lastWriteMs = null;
  let prevPosition = Infinity;
  let worstStaleMs = 0;
  // position walks 5 → 2 across the wait; poll cadence is the watcher's own selectPollIntervalSec
  let nowMs = startMs;
  while (nowMs <= totalMs) {
    const frac = nowMs / totalMs;
    const position = Math.max(2, 5 - Math.floor(frac * 3));
    const hbSec = effectiveHeartbeatSec({ position, heartbeatEverySec: hbFlag });
    const d = shouldHeartbeatNow({
      position,
      prevPosition,
      hbSec,
      lastWriteMs,
      cadenceSeedMs: startMs,
      nowMs,
    });
    prevPosition = position;
    if (d.write) lastWriteMs = nowMs;
    worstStaleMs = Math.max(worstStaleMs, nowMs - (lastWriteMs ?? startMs));
    nowMs += selectPollIntervalSec({ position }) * 1000;
  }
  assert.ok(
    worstStaleMs < DEFAULT_DEMOTE_STALE_MIN * 60_000,
    `entry went ${Math.round(worstStaleMs / 60_000)} min stale during the wait — the plan-1682 ` +
      `demote threshold is ${DEFAULT_DEMOTE_STALE_MIN} min, so it would have been demoted`,
  );
});

test('plan 2085: SELF_ARM_HEARTBEAT_SEC stays well under the plan-1682 demote threshold', () => {
  assert.ok(
    SELF_ARM_HEARTBEAT_SEC <= (DEFAULT_DEMOTE_STALE_MIN * 60) / 2,
    `self-arm cadence ${SELF_ARM_HEARTBEAT_SEC}s must keep >=2x margin under the ` +
      `${DEFAULT_DEMOTE_STALE_MIN}-min demote threshold or a near-head waiter can go stale between bumps`,
  );
});

// THE plan-2085 regression: a waiter following the CANONICAL (flagless) wait instruction
// that sits in the queue past the demote threshold must NOT be demote-eligible when it
// reaches head. Simulates the watcher's own poll/heartbeat math over a 40-minute wait,
// then feeds the resulting head entry into landing-queue-lib's REAL demoteVerdict —
// so the test breaks if the self-arm default is removed, if its cadence drifts past the
// demote threshold, or if the near tier stops covering the head-approach window.
test('plan 2085 regression: a flagless waiter past the demote threshold reaches head demote-FRESH', () => {
  const min = 60_000;
  const t0 = Date.UTC(2026, 6, 19, 12, 0, 0);
  const { heartbeatEverySec } = parseWatchArgs(['2085-slug']); // the canonical flagless launch
  let lastHeartbeatAtMs = t0; // enqueue stamped the entry fresh at t0 (the loop seeds to now)
  let now = t0;
  let prevPosition = Infinity;
  const poll = (position) => {
    const hbSec = effectiveHeartbeatSec({ position, heartbeatEverySec });
    const d = shouldHeartbeatNow({
      position,
      prevPosition,
      hbSec,
      lastWriteMs: lastHeartbeatAtMs,
      cadenceSeedMs: t0,
      nowMs: now,
    });
    prevPosition = position;
    if (d.write) lastHeartbeatAtMs = now;
    now += selectPollIntervalSec({ position }) * 1000;
  };

  // 40 min deep in the queue: far poll tier. plan 3422 D3 RETIRED the "pure-read tail" this
  // test used to assert here — the deep leg now heartbeats at the self-arm cadence too, which
  // is the whole point (plan 2347 went ~124 min stale at depth and was demoted on arrival at
  // position 2). What the deep leg must guarantee is no longer "zero writes" but "never stale".
  let worstDeepStaleMs = 0;
  while (now < t0 + 40 * min) {
    poll(4);
    worstDeepStaleMs = Math.max(worstDeepStaleMs, now - lastHeartbeatAtMs);
  }
  assert.ok(
    worstDeepStaleMs < DEFAULT_DEMOTE_STALE_MIN * min,
    `the deep-tail wait went ${Math.round(worstDeepStaleMs / min)} min stale — past the ` +
      `${DEFAULT_DEMOTE_STALE_MIN}-min demote threshold (plan 3422 D3)`,
  );
  assert.ok(
    now - t0 > DEFAULT_DEMOTE_STALE_MIN * min,
    'the wait is already past the demote threshold',
  );

  // the queue drains: one poll at position 2 — the transition arm must bump immediately
  const beforeTransitionMs = lastHeartbeatAtMs;
  poll(2);
  assert.ok(
    lastHeartbeatAtMs > beforeTransitionMs,
    'the near-head transition arm bumps the heartbeat on arrival at position <= 2',
  );

  // next poll would see head; done-worktree then runs its ~26 s pre-queue preflight —
  // the exact window the plan-1999 incident's four demotes fired in. (Conservative: the
  // head-exit refresh the watcher ALSO does is deliberately not credited here.)
  const headArrivalMs = now;
  const preflightMs = 26_000;
  const entries = [
    {
      slug: '2085-slug',
      lane: 'code',
      session: '1',
      host: 'h1',
      enqueuedIso: new Date(t0).toISOString(),
      heartbeatIso: new Date(lastHeartbeatAtMs).toISOString(),
    },
    {
      slug: 'waiter-behind',
      lane: 'code',
      session: '2',
      host: 'h2',
      enqueuedIso: new Date(t0).toISOString(),
      heartbeatIso: new Date(t0).toISOString(),
    },
  ];
  const v = demoteVerdict({
    entries,
    demoter: 'waiter-behind',
    nowMs: headArrivalMs + preflightMs,
  });
  assert.equal(v.ok, false, 'a self-armed head must not be demote-eligible during preflight');
  assert.match(v.reason, /fresh/);

  // Counterfactual — the pre-2085 behavior (heartbeat never bumped since enqueue) WAS
  // demote-eligible in the same window: proves this test actually pins the livelock.
  const stale = demoteVerdict({
    entries: [{ ...entries[0], heartbeatIso: new Date(t0).toISOString() }, entries[1]],
    demoter: 'waiter-behind',
    nowMs: headArrivalMs + preflightMs,
  });
  assert.equal(
    stale.ok,
    true,
    'without the self-arm the same wait was demote-eligible (the livelock)',
  );
});

test('plan 2085: HEAD_EXIT_REFRESH_MIN_AGE_MS is a short dedupe window, far under the self-arm cadence', () => {
  assert.ok(
    HEAD_EXIT_REFRESH_MIN_AGE_MS < SELF_ARM_HEARTBEAT_SEC * 1000,
    'the head-exit dedupe window must be shorter than the self-arm cadence or the refresh never fires',
  );
});

// Loop wiring: the terminal HEAD poll refreshes the queue heartbeat before exit (no
// prior write this run → the gate fires; the write itself is a no-op under the fake-
// status dry trace, same as every other heartbeat in fake mode). Also pins the plan-2085
// banner fix: a FLAGLESS launch must report the self-armed near-head cadence, not
// silence (review [3] — the silence is what sent operators reaching for the flag).
test('plan 2085: CLI — head exit logs the pre-exit heartbeat refresh', () => {
  const r = spawnSync('node', [CLI, 'demo-slug', '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      LQW_FAKE_STATUS_JSON: JSON.stringify({
        slug: 'demo-slug',
        position: 1,
        total: 2,
        head: 'demo-slug',
      }),
    },
  });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /refreshing queue heartbeat before exit \(plan 2085\)/);
  // plan 3422 D3: the deep-position clause used to read "off" on a flagless launch. It now
  // reports a live cadence, because DEFAULT_HEARTBEAT_SEC is the self-arm cadence — the banner
  // is the operator's only view of what the watcher will actually do, so it has to say so.
  assert.match(
    r.stderr,
    /heartbeat at deep positions: every \d+s, self-armed every \d+s at position <=2 \(plan 2085\)/,
    'the flagless startup banner must report BOTH the deep-position and near-head cadences',
  );
});

// ── plan 1682: demoteSentinelStep — the demote-sentinel's pure clock bookkeeping ──
// (review 1682 [5]) The invariants pinned here are exactly the regressions the review
// named: resetting the observation clock on a mere re-poll, failing to gate on
// kind === 'waiting', and ignoring the retry throttle.

test('demoteSentinelStep — a head CHANGE resets the observation clock and never attempts', () => {
  const s = demoteSentinelStep({
    head: 'new-head',
    kind: 'waiting',
    nowMs: 1_000_000,
    observedHead: 'old-head',
    headSinceMs: 0,
    nextDemoteMs: 0,
  });
  assert.equal(s.attempt, false);
  assert.equal(s.observedHead, 'new-head');
  assert.equal(s.headSinceMs, 1_000_000, 'clock restarts at the change');
});

test('demoteSentinelStep — a re-poll of the SAME head does NOT reset the clock; attempts only past staleMs', () => {
  const staleMs = 15 * 60_000;
  const t0 = 1_000_000;
  // under the threshold: no attempt, clock untouched
  const early = demoteSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t0 + staleMs - 1,
    observedHead: 'hog',
    headSinceMs: t0,
    nextDemoteMs: 0,
  });
  assert.equal(early.attempt, false);
  assert.equal(early.headSinceMs, t0, 're-poll must not restart the observation clock');
  // past the threshold: attempt, and the retry gate advances
  const due = demoteSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t0 + staleMs,
    observedHead: 'hog',
    headSinceMs: t0,
    nextDemoteMs: 0,
  });
  assert.equal(due.attempt, true);
  assert.equal(due.nextDemoteMs, t0 + staleMs + DEMOTE_RETRY_MS);
});

test('demoteSentinelStep — only waiting polls attempt; head/gone kinds never do', () => {
  for (const kind of ['head', 'gone']) {
    const s = demoteSentinelStep({
      head: 'hog',
      kind,
      nowMs: 100 * 60_000,
      observedHead: 'hog',
      headSinceMs: 0,
      nextDemoteMs: 0,
    });
    assert.equal(s.attempt, false, `kind=${kind} must never attempt`);
  }
});

test('demoteSentinelStep — attempts are throttled by nextDemoteMs regardless of outcome', () => {
  const staleMs = 15 * 60_000;
  const t1 = 100 * 60_000;
  const first = demoteSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t1,
    observedHead: 'hog',
    headSinceMs: 0,
    nextDemoteMs: 0,
    staleMs,
  });
  assert.equal(first.attempt, true);
  // next poll lands inside the retry window → suppressed, gate unchanged
  const inWindow = demoteSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t1 + DEMOTE_RETRY_MS - 1,
    observedHead: 'hog',
    headSinceMs: 0,
    nextDemoteMs: first.nextDemoteMs,
    staleMs,
  });
  assert.equal(inWindow.attempt, false);
  assert.equal(inWindow.nextDemoteMs, first.nextDemoteMs);
  // once the window passes, the attempt fires again
  const after = demoteSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t1 + DEMOTE_RETRY_MS,
    observedHead: 'hog',
    headSinceMs: 0,
    nextDemoteMs: first.nextDemoteMs,
    staleMs,
  });
  assert.equal(after.attempt, true);
});

// ── plan 2266: stealSentinelStep — the same pure clock bookkeeping, for the mechanical
// steal attempt. Mirrors the demoteSentinelStep suite above exactly (shared core —
// sentinelStep — so a regression in one would show in both); the one behavioral
// difference pinned here is the STALE threshold (45 min, not 15) and its OWN clock never
// being confused with the demote sentinel's.

test('stealSentinelStep — a head CHANGE resets the observation clock and never attempts', () => {
  const s = stealSentinelStep({
    head: 'new-head',
    kind: 'waiting',
    nowMs: 1_000_000,
    observedHead: 'old-head',
    headSinceMs: 0,
    nextStealMs: 0,
  });
  assert.equal(s.attempt, false);
  assert.equal(s.observedHead, 'new-head');
  assert.equal(s.headSinceMs, 1_000_000, 'clock restarts at the change');
});

test('stealSentinelStep — a re-poll of the SAME head does NOT reset the clock; attempts only past the 45-min staleMs', () => {
  const staleMs = DEFAULT_STEAL_STALE_MIN * 60_000;
  const t0 = 1_000_000;
  const early = stealSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t0 + staleMs - 1,
    observedHead: 'hog',
    headSinceMs: t0,
    nextStealMs: 0,
  });
  assert.equal(early.attempt, false);
  assert.equal(early.headSinceMs, t0, 're-poll must not restart the observation clock');
  const due = stealSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t0 + staleMs,
    observedHead: 'hog',
    headSinceMs: t0,
    nextStealMs: 0,
  });
  assert.equal(due.attempt, true);
  assert.equal(due.nextStealMs, t0 + staleMs + STEAL_RETRY_MS);
});

test('stealSentinelStep — only waiting polls attempt; head/gone kinds never do', () => {
  for (const kind of ['head', 'gone']) {
    const s = stealSentinelStep({
      head: 'hog',
      kind,
      nowMs: 100 * 60_000,
      observedHead: 'hog',
      headSinceMs: 0,
      nextStealMs: 0,
    });
    assert.equal(s.attempt, false, `kind=${kind} must never attempt`);
  }
});

test('stealSentinelStep — attempts are throttled by nextStealMs regardless of outcome', () => {
  const staleMs = DEFAULT_STEAL_STALE_MIN * 60_000;
  const t1 = 100 * 60_000;
  const first = stealSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t1,
    observedHead: 'hog',
    headSinceMs: 0,
    nextStealMs: 0,
    staleMs,
  });
  assert.equal(first.attempt, true);
  const inWindow = stealSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t1 + STEAL_RETRY_MS - 1,
    observedHead: 'hog',
    headSinceMs: 0,
    nextStealMs: first.nextStealMs,
    staleMs,
  });
  assert.equal(inWindow.attempt, false);
  assert.equal(inWindow.nextStealMs, first.nextStealMs);
  const after = stealSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t1 + STEAL_RETRY_MS,
    observedHead: 'hog',
    headSinceMs: 0,
    nextStealMs: first.nextStealMs,
    staleMs,
  });
  assert.equal(after.attempt, true);
});

test('stealSentinelStep — the 45-min steal threshold is longer than the 15-min demote threshold, so a hog is demoted well before it would ever be mechanically stolen', () => {
  assert.ok(DEFAULT_STEAL_STALE_MIN > DEFAULT_DEMOTE_STALE_MIN);
});

// ── plan 2331 (sonnet-review fix): reapSentinelStep — the same pure clock bookkeeping,
// for the auto-reap attempt. Mirrors the stealSentinelStep suite above exactly (shared
// core — sentinelStep — so a regression in one would show in both). This suite exists
// because the review caught that reap had been wired ONLY into done-worktree.mjs's
// in-process --wait loop — which this file's own header comment (line 71-74) already
// documents as dormant in the real flow, since a normal self-managed wait launches THIS
// watcher detached instead — so reap structurally never fired for the predominant wait
// path until this sentinel + its wiring into the main loop were added.

test('reapSentinelStep — a head CHANGE resets the observation clock and never attempts', () => {
  const s = reapSentinelStep({
    head: 'new-head',
    kind: 'waiting',
    nowMs: 1_000_000,
    observedHead: 'old-head',
    headSinceMs: 0,
    nextReapMs: 0,
  });
  assert.equal(s.attempt, false);
  assert.equal(s.observedHead, 'new-head');
  assert.equal(s.headSinceMs, 1_000_000, 'clock restarts at the change');
});

test('reapSentinelStep — a re-poll of the SAME head does NOT reset the clock; attempts only past the 45-min staleMs', () => {
  const staleMs = DEFAULT_REAP_STALE_MIN * 60_000;
  const t0 = 1_000_000;
  const early = reapSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t0 + staleMs - 1,
    observedHead: 'hog',
    headSinceMs: t0,
    nextReapMs: 0,
  });
  assert.equal(early.attempt, false);
  assert.equal(early.headSinceMs, t0, 're-poll must not restart the observation clock');
  const due = reapSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t0 + staleMs,
    observedHead: 'hog',
    headSinceMs: t0,
    nextReapMs: 0,
  });
  assert.equal(due.attempt, true);
  assert.equal(due.nextReapMs, t0 + staleMs + REAP_RETRY_MS);
});

test('reapSentinelStep — only waiting polls attempt; head/gone kinds never do', () => {
  for (const kind of ['head', 'gone']) {
    const s = reapSentinelStep({
      head: 'hog',
      kind,
      nowMs: 100 * 60_000,
      observedHead: 'hog',
      headSinceMs: 0,
      nextReapMs: 0,
    });
    assert.equal(s.attempt, false, `kind=${kind} must never attempt`);
  }
});

test('reapSentinelStep — attempts are throttled by nextReapMs regardless of outcome', () => {
  const staleMs = DEFAULT_REAP_STALE_MIN * 60_000;
  const t1 = 100 * 60_000;
  const first = reapSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t1,
    observedHead: 'hog',
    headSinceMs: 0,
    nextReapMs: 0,
    staleMs,
  });
  assert.equal(first.attempt, true);
  const inWindow = reapSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t1 + REAP_RETRY_MS - 1,
    observedHead: 'hog',
    headSinceMs: 0,
    nextReapMs: first.nextReapMs,
    staleMs,
  });
  assert.equal(inWindow.attempt, false);
  assert.equal(inWindow.nextReapMs, first.nextReapMs);
  const after = reapSentinelStep({
    head: 'hog',
    kind: 'waiting',
    nowMs: t1 + REAP_RETRY_MS,
    observedHead: 'hog',
    headSinceMs: 0,
    nextReapMs: first.nextReapMs,
    staleMs,
  });
  assert.equal(after.attempt, true);
});

test('reapSentinelStep — the 45-min reap threshold matches the mechanical-steal threshold (both target a dead head, just verified two different ways)', () => {
  assert.equal(DEFAULT_REAP_STALE_MIN, DEFAULT_STEAL_STALE_MIN);
});

// plan 2551 (review round 2): the freshness ceiling must exceed the worst-case runtime of the
// thing it guards — a keep-hot `--prep` IS the full gate battery, run synchronously by this
// watcher. battery-lock.mjs already derives that worst case (retry included) and encodes it as
// DEFAULT_STALE_MIN for exactly the same reason, so the two are pinned together here rather than
// left as two independently-drifting numbers. A ceiling BELOW the battery would mark a watcher
// stale precisely while it was doing the most useful work it ever does.
test('plan 2738: fakeStatusFor — a payload ARRAY is a per-poll script, last entry repeating', () => {
  const one = JSON.stringify({ position: 2, total: 3 });
  assert.equal(fakeStatusFor(one, 0), one, 'a single payload keeps its plan-968 meaning');
  assert.equal(fakeStatusFor(one, 7), one);
  const script = JSON.stringify([{ position: 3 }, { position: 2 }, { position: 1 }]);
  assert.equal(JSON.parse(fakeStatusFor(script, 0)).position, 3);
  assert.equal(JSON.parse(fakeStatusFor(script, 1)).position, 2);
  assert.equal(JSON.parse(fakeStatusFor(script, 2)).position, 1);
  // past the end the queue simply stops moving — never an out-of-range crash mid-trace
  assert.equal(JSON.parse(fakeStatusFor(script, 9)).position, 1);
  assert.throws(() => fakeStatusFor('[]', 0), /empty poll script/);
});

// ── plan 9304: the 60 s limit ends the watcher's WAIT, never the ping itself ─────────────────
// The old call killed the ping at the limit, whatever it was doing: a slow push, a slow local ref
// step or the fallback write was cut off and nothing reached the queue. `fakeCli` is a stand-in
// for `landing-queue.mjs heartbeat <slug>`: it appends to `log` when it starts, "publishes" (a
// marker file) and prints the real success line after `sendMs`, and exits after `sweepMs` more.
function fakeCli({ sendMs = 0, sweepMs = 0, fail = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'queue-ping-'));
  const cli = join(dir, 'cli.mjs');
  const log = join(dir, 'starts');
  const published = join(dir, 'published');
  writeFileSync(
    cli,
    `import { appendFileSync, writeFileSync } from 'node:fs';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
appendFileSync(${JSON.stringify(log)}, 'x');
await wait(${sendMs});
if (${fail}) process.exit(5);
writeFileSync(${JSON.stringify(published)}, '');
console.log(\`heartbeat \${process.argv[3]} (ref)\`);
await wait(${sweepMs});
`,
  );
  return {
    cli,
    starts: () => (existsSync(log) ? readFileSync(log, 'utf8').length : 0),
    published: () => existsSync(published),
  };
}
async function until(cond, ms = 15_000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return cond();
}

test('plan 9304: a ping slower than the wake bound still reaches the queue, and only one runs at a time', async () => {
  const f = fakeCli({ sendMs: 1500 });
  const lines = [];
  const sender = createHeartbeatSender({ cli: f.cli, wakeBoundMs: 500, log: (l) => lines.push(l) });
  const t0 = Date.now();
  assert.equal(await sender.ping('s'), 'running');
  assert.ok(Date.now() - t0 < 1400, 'the watcher stops waiting at the bound');
  assert.equal(sender.lastSentMs, null, 'not counted as sent before it is');
  assert.equal(await sender.ping('s'), 'running', 'the next poll does not start a second ping');
  assert.equal(f.starts(), 1);
  assert.ok(await until(() => sender.lastSentMs != null), 'the ping finished after the bound');
  assert.equal(f.published(), true);
  assert.ok(sender.lastSentMs - t0 < 500, 'recorded at its START, the time its stamp carries');
  assert.ok(lines.some((l) => /not confirmed/.test(l)));
});

test('plan 9304: a ping that was published before its sweep overran counts as sent, not as failed', async () => {
  const f = fakeCli({ sweepMs: 1500 });
  const lines = [];
  const sender = createHeartbeatSender({ cli: f.cli, wakeBoundMs: 700, log: (l) => lines.push(l) });
  assert.equal(await sender.ping('s'), 'sent');
  assert.notEqual(sender.lastSentMs, null);
  const t0 = Date.now();
  assert.equal(await sender.ping('s', { join: true }), 'sent');
  assert.ok(Date.now() - t0 < 300, 'at the head, a ping already sent is not waited for');
  assert.deepEqual(
    lines.filter((l) => /failed|not confirmed/.test(l)),
    [],
  );
});

test('plan 9304: a failed ping is reported and the next one starts afresh; a hung one is given up', async () => {
  const lines = [];
  const bad = fakeCli({ fail: true });
  const s1 = createHeartbeatSender({
    cli: bad.cli,
    wakeBoundMs: 10_000,
    log: (l) => lines.push(l),
  });
  assert.equal(await s1.ping('s'), 'failed');
  assert.equal(s1.lastSentMs, null);
  assert.ok(lines.some((l) => /heartbeat failed \(non-fatal\)/.test(l)));
  assert.equal(await s1.ping('s'), 'failed');
  assert.equal(bad.starts(), 2);

  const hung = fakeCli({ sendMs: 60_000 });
  const s2 = createHeartbeatSender({
    cli: hung.cli,
    wakeBoundMs: 100,
    giveUpMs: 700,
    log: (l) => lines.push(l),
  });
  assert.equal(await s2.ping('s'), 'running');
  assert.ok(
    await until(() => lines.some((l) => /gave up/.test(l))),
    'a hung ping cannot block the rest',
  );
  assert.ok(await until(() => hung.starts() === 1));
  assert.equal(hung.published(), false);
});

test('plan 9304: an unsent ping dies with its watcher, so it cannot stamp an entry that has left', async () => {
  const f = fakeCli({ sendMs: 900 });
  const r = spawnSync(
    'node',
    [
      '--input-type=module',
      '-e',
      `const { createHeartbeatSender } = await import(${JSON.stringify(pathToFileURL(CLI).href)});
      const s = createHeartbeatSender({ cli: ${JSON.stringify(f.cli)}, wakeBoundMs: 400 });
      process.exit((await s.ping('s')) === 'running' ? 0 : 1);`,
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.starts(), 1);
  await new Promise((done) => setTimeout(done, 1000));
  assert.equal(f.published(), false);
});

// The real CLI against a real origin whose pre-receive hook holds the ping's push past the bound.
test('plan 9304: real ping — a slow push, a slow refused push with its fallback, and the sweep all complete', async () => {
  const s = makeOriginAndClones();
  const hook = (verdict) =>
    writeFileSync(
      join(s.origin, 'hooks', 'pre-receive'),
      `#!/bin/sh\nwhile read -r _ _ ref; do case "$ref" in *queue-heartbeat*) sleep 2; exit ${verdict};; esac; done\n`,
      { mode: 0o755 },
    );
  const cli = join(dirname(CLI), 'landing-queue.mjs');
  const before = process.cwd();
  try {
    const quiet = { LQ_NO_MUTATE_SWEEP: '1' };
    lq(s.B, ['enqueue', 'head', '--lane', 'free', '--session', 'h'], quiet);
    lq(s.A, ['enqueue', 'me', '--lane', 'free', '--session', 'm'], quiet);
    const row = () =>
      queueDocOnOrigin(s.A)
        .split('\n')
        .find((l) => l.startsWith('| me |'));
    const rowBefore = row();
    const ref = () =>
      execFileSync('git', ['ls-remote', s.origin, `${HEARTBEAT_REF_PREFIX}me`], {
        encoding: 'utf8',
      });
    process.chdir(s.A); // the CLI resolves its queue from the working directory, as in a real wait

    hook(0);
    const slow = createHeartbeatSender({ cli, wakeBoundMs: 1000, log: () => {} });
    assert.equal(await slow.ping('me'), 'running');
    assert.equal(ref(), '', 'not on origin yet when the watcher moves on');
    assert.ok(await until(() => slow.lastSentMs != null));
    assert.notEqual(ref(), '', 'the slow push arrived');
    const stamp = join(s.A, '.git', 'landing-queue-sweep.json');
    assert.ok(await until(() => existsSync(stamp)), 'the throttled sweep behind it still ran');
    assert.equal(row(), rowBefore, 'no fallback write was needed');

    hook(1);
    const refused = createHeartbeatSender({ cli, wakeBoundMs: 1000, log: () => {} });
    assert.equal(await refused.ping('me'), 'running');
    assert.ok(await until(() => refused.lastSentMs != null));
    assert.notEqual(row(), rowBefore, 'the fallback wrote the queue document');
    assert.equal(lqJson(s.B, ['status', 'me'], quiet).position, 2);
  } finally {
    process.chdir(before);
    s.cleanup();
  }
});
