// scripts/coord/land/seam-exit.test.mjs — plan 5736: a land seam halt is a typed SeamExit value.
//
// NEW-FILE JUSTIFICATION (CLAUDE.md § a new scripts/*.test.mjs FILE requires one): the name-pair of
// the new module seam-exit.mjs; it also binds a fake land container (one bind per process), which
// spine.test.mjs cannot do without changing what its own spine imports see.
//
// WHAT THIS PINS. emitSeam throws a SeamExit instead of exiting, so every catch between it and the
// entry must let it through. The front doors here are the exported guards main() runs
// (runGuardedPreflight, runGuardedPhases) and the registry runner:
//   1. a keepQueue halt keeps the queue slot; a plain halt releases it;
//   2. a SeamExit thrown after the deadline has passed is NOT re-emitted as LAND_TIMEOUT;
//   3. a SeamExit through the phases catch writes no CRASH sidecar;
//   4. runStepRegistry's bestEffort mode swallows a step's failure but never a seam halt.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { SeamExit, isSeamExit } from './seam-exit.mjs';
// front-door-ok: LAND_DEPS_GROUPS is the documented contract for binding a fake land container (deps.mjs header; deps.test.mjs and seam-runner.test.mjs bind the same way).
import { bindLandDeps, LAND_DEPS_GROUPS } from './deps.mjs';
import { dequeueQueueIfHeld } from './queue.mjs';
// front-door-ok: main() has no in-process front door (plan 5375 residue); these are main()'s own two guarded regions, exported so plan 5736's halt rules are testable.
import { runGuardedPreflight, runGuardedPhases } from './spine.mjs';
import { runStepRegistry } from './registry.mjs';
import * as L from '../done-worktree-lib.mjs';

// ── the fake container: the spawn calls, the seams and the sidecars a land would make ──────────
const calls = { node: [], seams: [], sidecars: [] };
beforeEach(() => {
  calls.node.length = 0;
  calls.seams.length = 0;
  calls.sidecars.length = 0;
});

// Mirrors the production emitSeam's slot rule (dequeue unless keepQueue, then halt) and its throw.
function fakeEmitSeam(code, reason, state, { keepQueue = false } = {}) {
  calls.seams.push({ code, reason, keepQueue });
  if (!keepQueue) dequeueQueueIfHeld(state);
  throw new SeamExit(code, L.EXIT[code], { keepQueue });
}

const groups = Object.fromEntries(LAND_DEPS_GROUPS.map((g) => [g, {}]));
const D = bindLandDeps({
  ...groups,
  L,
  spawn: {
    node: (...args) => {
      calls.node.push(args.join(' '));
      return '';
    },
  },
  spine: {
    emitSeam: fakeEmitSeam,
    writeResultSidecar: (state, rec) => calls.sidecars.push(rec),
    recoverLandedMergeSha: () => null,
    landingBoardSlug: (state) => state.slug,
    stepLog: () => {},
  },
});

const dequeues = () => calls.node.filter((c) => c.startsWith('landing-queue.mjs dequeue'));
const queuedState = () => ({ slug: '5736-x', queued: true, lane: 'free' });
const ctxFor = (state) => ({
  MAIN: '/main',
  branch: 'worktree-5736-x',
  state,
  finishTeardown() {},
});
// A deadline already in the past whose phase-boundary check lets the phases run, so every throw
// below happens "after the deadline" from isLandTimeout's point of view.
const pastDeadline = () => ({ deadlineAtMs: 1, throwIfExpired() {} });
const halting =
  (code, opts) =>
  ({ state }) =>
    D.spine.emitSeam(code, `${code} for the test`, state, opts);

// ── the value ───────────────────────────────────────────────────────────────────────────────────
test('SeamExit carries the seam code, the exit code and the slot rule, and is branded', () => {
  const e = new SeamExit('QUEUE_WAIT', L.EXIT.QUEUE_WAIT, { keepQueue: true });
  assert.ok(e instanceof Error);
  assert.equal(e.name, 'SeamExit');
  assert.equal(e.code, 'QUEUE_WAIT');
  assert.equal(e.exitCode, L.EXIT.QUEUE_WAIT);
  assert.equal(e.keepQueue, true);
  assert.equal(new SeamExit('LAND_BLOCKED', 1).keepQueue, false);
  assert.equal(isSeamExit(e), true);
  assert.equal(isSeamExit(new Error('plain')), false);
  assert.equal(isSeamExit(null), false);
  assert.equal(isSeamExit({ name: 'SeamExit', exitCode: 1 }), false, 'a look-alike is not a halt');
});

// ── 1. the slot rule ──────────────────────────────────────────────────────────────────────────────
test('plan 5736: a keepQueue halt through the phases KEEPS the queue slot (the finally does not release it)', async () => {
  const state = queuedState();
  await assert.rejects(
    runGuardedPhases(D, ctxFor(state), {
      deadline: null,
      phases: [halting('QUEUE_WAIT', { keepQueue: true })],
    }),
    (e) => isSeamExit(e) && e.code === 'QUEUE_WAIT' && e.keepQueue === true,
  );
  assert.deepEqual(dequeues(), [], 'no dequeue on a keepQueue halt');
  assert.notEqual(state.dequeued, true);
});

test('plan 5736: a plain halt through the phases RELEASES the queue slot, exactly once', async () => {
  const state = queuedState();
  await assert.rejects(
    runGuardedPhases(D, ctxFor(state), { deadline: null, phases: [halting('LAND_BLOCKED')] }),
    (e) => isSeamExit(e) && e.code === 'LAND_BLOCKED' && e.keepQueue === false,
  );
  assert.equal(dequeues().length, 1, 'the halt dequeued; the finally backstop is then a no-op');
  assert.equal(state.dequeued, true);
});

test('plan 5736: a plain (non-seam) throw still releases the slot and records a CRASH sidecar', async () => {
  const state = queuedState();
  const boom = () => {
    throw new Error('boom');
  };
  await assert.rejects(
    runGuardedPhases(D, ctxFor(state), { deadline: null, phases: [boom] }),
    /boom/,
  );
  assert.equal(dequeues().length, 1);
  assert.deepEqual(
    calls.sidecars.map((s) => s.code),
    ['CRASH'],
  );
});

// ── 2. no LAND_TIMEOUT over a real seam ────────────────────────────────────────────────────────────
test('plan 5736: a SeamExit after the deadline passed is not re-emitted as LAND_TIMEOUT (phases catch)', async () => {
  const state = queuedState();
  await assert.rejects(
    runGuardedPhases(D, ctxFor(state), {
      deadline: pastDeadline(),
      phases: [halting('LAND_BLOCKED')],
    }),
    (e) => isSeamExit(e) && e.code === 'LAND_BLOCKED',
  );
  assert.deepEqual(
    calls.seams.map((s) => s.code),
    ['LAND_BLOCKED'],
  );
});

test('plan 5736: a SeamExit after the deadline passed is not re-emitted as LAND_TIMEOUT (preflight catch)', async () => {
  const landState = { current: queuedState() };
  await assert.rejects(
    runGuardedPreflight(D, {
      deadline: pastDeadline(),
      landState,
      preflight: async () => halting('PREFLIGHT_FAIL')({ state: landState.current }),
    }),
    (e) => isSeamExit(e) && e.code === 'PREFLIGHT_FAIL',
  );
  assert.deepEqual(
    calls.seams.map((s) => s.code),
    ['PREFLIGHT_FAIL'],
  );
});

test('plan 5397 (kept): a plain throw after the deadline still becomes the LAND_TIMEOUT seam', async () => {
  const state = queuedState();
  const boom = () => {
    throw new Error('git killed');
  };
  await assert.rejects(
    runGuardedPhases(D, ctxFor(state), { deadline: pastDeadline(), phases: [boom] }),
    (e) => isSeamExit(e) && e.code === 'LAND_TIMEOUT',
  );
  assert.deepEqual(
    calls.seams.map((s) => s.code),
    ['LAND_TIMEOUT'],
  );
  const landState = { current: queuedState() };
  await assert.rejects(
    runGuardedPreflight(D, { deadline: pastDeadline(), landState, preflight: boom }),
    (e) => isSeamExit(e) && e.code === 'LAND_TIMEOUT',
  );
});

test('plan 5736: preflight passes its ctx (or a pre-work { exitCode }) straight through', async () => {
  const landState = { current: {} };
  const ctx = { exitCode: 2 };
  assert.equal(
    await runGuardedPreflight(D, { deadline: null, landState, preflight: async () => ctx }),
    ctx,
  );
  assert.deepEqual(calls.seams, []);
});

// ── 3. no CRASH sidecar for a seam ─────────────────────────────────────────────────────────────────
test('plan 5736: a SeamExit through the phases catch writes no CRASH sidecar', async () => {
  const state = queuedState();
  await assert.rejects(
    runGuardedPhases(D, ctxFor(state), { deadline: null, phases: [halting('ARCHIVE_UNRESOLVED')] }),
    (e) => isSeamExit(e),
  );
  assert.deepEqual(calls.sidecars, [], 'the seam owns its sidecar; the crash path never runs');
});

test('a step that fails after a proven merge names the rerun; one before the merge does not', async (t) => {
  const failing = () => {
    throw Object.assign(new Error('push still rejected; re-run.'), { publishExhausted: true });
  };
  const said = async (state) => {
    const write = t.mock.method(process.stderr, 'write', () => true);
    await assert.rejects(
      runGuardedPhases(D, ctxFor(state), { deadline: null, phases: [failing] }),
      /still rejected/,
    );
    const text = write.mock.calls.map((c) => c.arguments[0]).join('');
    write.mock.restore();
    return text;
  };
  const merged = await said({ ...queuedState(), slug: '811-Price-x', mergeSha: 'a'.repeat(40) });
  assert.match(merged, /merge is on origin\/master \(aaaaaaaaaaaa\), but a step after it failed/);
  assert.match(merged, /`node scripts\/done-worktree\.mjs 811-Price-x`/);
  assert.doesNotMatch(await said(queuedState()), /merge is on origin/);
});

// ── 4. best-effort registry entries ────────────────────────────────────────────────────────────────
test('plan 5736: runStepRegistry bestEffort records a failing step but lets a seam halt through', async () => {
  const ran = await runStepRegistry(
    [
      {
        name: 'fails',
        order: 1,
        run: () => {
          throw new Error('sweep failed');
        },
      },
      { name: 'ok', order: 2, run: () => {} },
    ],
    {},
    { bestEffort: true },
  );
  assert.deepEqual(
    ran.map((r) => [r.name, r.ok]),
    [
      ['fails', false],
      ['ok', true],
    ],
  );
  let after = false;
  await assert.rejects(
    runStepRegistry(
      [
        {
          name: 'halts',
          order: 1,
          run: () => {
            throw new SeamExit('PREFLIGHT_FAIL', 1);
          },
        },
        {
          name: 'after',
          order: 2,
          run: () => {
            after = true;
          },
        },
      ],
      {},
      { bestEffort: true },
    ),
    (e) => isSeamExit(e) && e.code === 'PREFLIGHT_FAIL',
  );
  assert.equal(after, false, 'nothing runs after a seam halt');
});
