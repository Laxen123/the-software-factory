import { scrubGitRepoSelectors } from '../child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/land/seam-runner.test.mjs — the name-pair of scripts/coord/land/seam-runner.mjs.
// NEW-FILE JUSTIFICATION: the name-pair of a genuinely new module (plan 5282 moved the seam driver
// out of gates-runner.mjs and `requireSpine` out of scripts/project/land-gates.mjs, then deleted
// both). The cases below moved with the code from gates-runner.test.mjs and land-gates.test.mjs.
//
// FAKE-DEPS STRATEGY. The seam driver reaches `landDeps()` for `L.MARKER_FAMILIES` and
// `spine.emitSeam`, and its marker-table halt (preflight.mjs) reads `spawn.run` (one
// `git rev-parse HEAD`, answered from `queueShas()`) and `spine.findSessionFile` (null, so the
// table short-circuits to its "no session entry found" line and never reads a session document).
// Every other container group is an inert `{ marker }` placeholder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindLandDeps, LAND_DEPS_GROUPS } from './deps.mjs';
import { buildRegistries } from './registry.mjs';
import { SeamExit, isSeamExit } from './seam-exit.mjs';
import {
  runLandSeamStep,
  runLandSeamPhase,
  landSeamCheck,
  CONTAINER_READS,
} from './seam-runner.mjs';

const seams = [];
let shaQueue = [];

/** Fill the queue the marker table's `rev-parse HEAD` drains from, in call order. */
function queueShas(...shas) {
  shaQueue = [...shas];
}

function bindFakeDeps() {
  const deps = {};
  for (const name of LAND_DEPS_GROUPS) deps[name] = { marker: name };
  deps.env = { DRY: false, IS_PREP: false, PREP_NO_REBASE: false };
  deps.spawn = {
    run: (cmd, args) => {
      if (cmd !== 'git') throw new Error(`seam-runner.test.mjs: unfaked spawn.run(${cmd})`);
      if (args.includes('rev-parse')) {
        if (!shaQueue.length) {
          throw new Error(
            'seam-runner.test.mjs: sha queue exhausted — call queueShas() before this scenario',
          );
        }
        return shaQueue.shift();
      }
      throw new Error(`seam-runner.test.mjs: unfaked git subcommand: ${args.join(' ')}`);
    },
  };
  deps.L = {
    // SYNTHETIC on purpose: the driver is generic, so a test proving it looks the key up in
    // whatever table the host supplies is a stronger pin than one that would still pass if the
    // driver had hardcoded this repo's own family names.
    MARKER_FAMILIES: { alpha: { label: 'Alpha' }, beta: { label: 'Beta' } },
  };
  deps.spine = {
    emitSeam: (code, message, state) => {
      // plan 5736: like the real emitSeam, this halts by throwing a SeamExit; it also records the
      // halt, which is why every halting scenario below reads its outcome off `seams`.
      seams.push({ code, message, state });
      throw new SeamExit(code, 1);
    },
    findSessionFile: () => null,
  };
  return bindLandDeps(deps);
}

bindFakeDeps();

function resetSpies() {
  seams.length = 0;
  shaQueue = [];
}

function makeState(overrides = {}) {
  return { branch: 'worktree-x', slug: 'x', worktreeLock: null, ...overrides };
}

test('CONTAINER_READS names exactly the container members the seam driver reads', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(CONTAINER_READS)), {
    spine: ['emitSeam'],
  });
});

// ── plan 4056: runLandSeamStep, the ONE generic landSeam driver (finding `elukwb`) ──────────────
//
// Three hand-written wrappers used to spell the same seven-step shape around three registered
// seams whose own `check(ctx)` was a one-line pure translation. These cases pin the shape itself,
// against SYNTHETIC entries: the driver is generic, so proving it against this repo's own three
// seams would leave "it hardcoded them" indistinguishable from "it read their declarations".
// The adopters' own declarations are pinned by their registration modules' name-paired tests.
//
// `emitSeam` is faked to RECORD AND THROW a SeamExit, exactly as the real one halts (plan 5736).
// Every case that can reach a halt runs through `halted()` and asserts on `seams`.

/** A landSeams registry holding ONE entry, with whatever fields a scenario declares. */
function seamRegistryWith(entry) {
  return buildRegistries({
    landSeams: [{ where: 'test', entries: [{ name: 'seam-under-test', order: 2.67, ...entry }] }],
  });
}

function seamCtx(overrides = {}) {
  return {
    state: makeState(),
    MAIN: '/main',
    slug: 'x',
    wtPath: '/wt',
    handoffLayout: 'sessions',
    resumedPast: () => false,

    changed: ['scripts/x.mjs'],
    ...overrides,
  };
}

const HOLD = { ok: false, seam: 'SEAM_UNDER_TEST', message: 'held' };

/** Run a scenario that must HALT: returns the SeamExit it threw, and fails if it returned. */
function halted(fn) {
  try {
    fn();
  } catch (e) {
    if (isSeamExit(e)) return e;
    throw e;
  }
  assert.fail('expected the scenario to halt with a SeamExit');
}
const CLEAR = { ok: true, seam: null, message: '' };

test('seam driver step 1: an entry whose applies() says no runs nothing and reports no marker', () => {
  resetSpies();
  let checked = false;
  let lookedUp = false;
  const registries = seamRegistryWith({
    applies: () => false,
    seamCode: 'RESUME_CODE',
    markerFamily: {
      key: 'alpha',
      lookup: () => {
        lookedUp = true;
        return 'FOUND';
      },
      recorder: 'record-alpha.mjs',
    },
    check: () => {
      checked = true;
      return HOLD;
    },
  });
  const out = runLandSeamStep(registries, 'seam-under-test', seamCtx());
  assert.deepEqual(out, { applicable: false, resumed: false, marker: null });
  assert.equal(lookedUp, false, 'an inapplicable seam does not even look its marker up');
  assert.equal(checked, false);
  assert.deepEqual(seams, []);
});

test('seam driver step 1: applies() sees the changed-file list as its diff argument, and the whole ctx as its second', () => {
  resetSpies();
  const seen = [];
  const registries = seamRegistryWith({
    applies: (diff, c) => {
      seen.push({ diff, layout: c.handoffLayout });
      return false;
    },
    check: () => CLEAR,
  });
  runLandSeamStep(registries, 'seam-under-test', seamCtx({ changed: ['a.mjs', 'b.mjs'] }));
  assert.deepEqual(seen, [{ diff: ['a.mjs', 'b.mjs'], layout: 'sessions' }]);
});

test('seam driver step 2: the marker lookup runs OUTSIDE the --resume guard (plan 3972), so a waived seam still arms the re-proof', () => {
  resetSpies();
  let checked = false;
  const registries = seamRegistryWith({
    seamCode: 'RESUME_CODE',
    markerFamily: { key: 'alpha', lookup: () => 'FOUND', recorder: 'record-alpha.mjs' },
    check: () => {
      checked = true;
      return HOLD;
    },
  });
  const out = runLandSeamStep(
    registries,
    'seam-under-test',
    seamCtx({ resumedPast: (code) => code === 'RESUME_CODE' }),
  );
  assert.deepEqual(out, { applicable: true, resumed: true, marker: 'FOUND' });
  assert.equal(checked, false, 'the seam itself is waived');
  assert.deepEqual(seams, [], 'and nothing halts');
});

test('seam driver step 3: --resume matches the entry OWN seamCode, not any other code', () => {
  resetSpies();
  const registries = seamRegistryWith({ seamCode: 'RESUME_CODE', check: () => CLEAR });
  const out = runLandSeamStep(
    registries,
    'seam-under-test',
    seamCtx({ resumedPast: (code) => code === 'SOME_OTHER_CODE' }),
  );
  assert.equal(out.resumed, false, 'a different waived code must not skip this seam');
});

test('seam driver step 4: the found marker reaches the entry check() on ctx.seamMarker, so no projection field is needed', () => {
  resetSpies();
  const seenMarkers = [];
  const registries = seamRegistryWith({
    markerFamily: { key: 'alpha', lookup: () => 'UPHELD', recorder: 'record-alpha.mjs' },
    check: (c) => {
      seenMarkers.push(c.seamMarker);
      return CLEAR;
    },
  });
  const out = runLandSeamStep(registries, 'seam-under-test', seamCtx());
  assert.deepEqual(seenMarkers, ['UPHELD']);
  assert.deepEqual(out, { applicable: true, resumed: false, marker: 'UPHELD' });
});

test('seam driver step 6: a marker-backed hold halts WITH the marker-status table appended (plan 2086)', () => {
  resetSpies();
  queueShas('sha1');
  const registries = seamRegistryWith({
    markerFamily: { key: 'alpha', lookup: () => null, recorder: 'record-alpha.mjs' },
    check: () => HOLD,
  });
  halted(() => runLandSeamStep(registries, 'seam-under-test', seamCtx()));
  assert.equal(seams.length, 1);
  assert.equal(seams[0].code, 'SEAM_UNDER_TEST');
  assert.match(
    seams[0].message,
    /^held\n\nrecord status for x:/,
    'the halt reason is the seam message, then the table',
  );
});

test('seam driver step 6: a seam declaring NO markerFamily halts BARE — no lookup or record table', () => {
  resetSpies();
  const registries = seamRegistryWith({ seamCode: 'RESUME_CODE', check: () => HOLD });
  halted(() => runLandSeamStep(registries, 'seam-under-test', seamCtx({})));
  assert.equal(seams.length, 1);
  assert.equal(seams[0].code, 'SEAM_UNDER_TEST');
  assert.equal(seams[0].message, 'held', 'bare emitSeam: no table appended');
});

// ── plan 4066 task 3 (finding `92nebq`): runLandSeamPhase, the generic seam-phase driver ────────
//
// The driver decides exactly ONE thing — WHICH registered landSeams it drives through
// runLandSeamStep: exactly the ones declaring `seamCode`, in the registry's own order. Everything
// below drives SYNTHETIC entries rather than this repo's own five seams, deliberately: a test built
// on the real roster would still pass if the driver hardcoded these names, which is the coupling the fold exists to delete.
// The REAL roster this driver selects from this repo's own registry (exactly status-flip,
// conclusion-review, wiki-checkpoint — never review-marker/findings-open) is pinned separately, in
// done-worktree.test.mjs, beside the sibling test that pins those five seams' full declared order.

/** A landSeams registry of `{ name, order, seamCode?, check }` specs; each seam logs its own call. */
function seamPhaseRegistry(specs, log) {
  return buildRegistries({
    landSeams: [
      {
        where: 'test',
        entries: specs.map((s) => ({
          name: s.name,
          order: s.order,
          ...(s.seamCode ? { seamCode: s.seamCode } : {}),
          check: (c) => {
            log.push({ name: s.name, ctx: c });
            return s.result ?? CLEAR;
          },
        })),
      },
    ],
  });
}

test('seam-phase driver: drives ONLY the entries declaring `seamCode`, in the registry order — an entry with none is never even checked', () => {
  resetSpies();
  const log = [];
  const registries = seamPhaseRegistry(
    [
      { name: 'no-code-early', order: 2.5 }, // e.g. review-marker: no seamCode, no --resume valve
      { name: 'no-code-mid', order: 2.55 }, // e.g. findings-open: likewise
      { name: 'late', order: 2.68, seamCode: 'LATE_CODE' },
      { name: 'early', order: 2.67, seamCode: 'EARLY_CODE' },
      { name: 'mid', order: 2.672, seamCode: 'MID_CODE' },
    ],
    log,
  );
  const out = runLandSeamPhase(registries, seamCtx());
  assert.deepEqual(
    out.ran,
    ['early', 'mid', 'late'],
    'registration order must not decide it, and neither may declaring no seamCode — the declared `order` among the seamCode-bearing entries does',
  );
  assert.deepEqual(
    log.map((c) => c.name),
    ['early', 'mid', 'late'],
    'the two entries with no seamCode are never checked at all — not merely excluded from `ran`',
  );
});

test('seam-phase driver: ONE ctx, shared by every driven entry — no seam is handed a narrower view than its siblings', () => {
  resetSpies();
  const log = [];
  const registries = seamPhaseRegistry(
    [
      { name: 'a', order: 2.67, seamCode: 'A' },
      { name: 'b', order: 2.68, seamCode: 'B' },
    ],
    log,
  );
  runLandSeamPhase(registries, seamCtx({ marker: 'the-land-ctx' }));
  for (const call of log) assert.equal(call.ctx.marker, 'the-land-ctx');
});

test('seam-phase driver: `markers` maps each DRIVEN name to the marker runLandSeamStep found for it — `null` for a seam with no markerFamily', () => {
  resetSpies();
  const log = [];
  const registries = buildRegistries({
    landSeams: [
      {
        where: 'test',
        entries: [
          { name: 'bare', order: 2.67, seamCode: 'BARE', check: () => CLEAR },
          {
            name: 'marked',
            order: 2.68,
            seamCode: 'MARKED',
            markerFamily: { key: 'alpha', lookup: () => 'FOUND', recorder: 'record-alpha.mjs' },
            check: () => CLEAR,
          },
        ],
      },
    ],
  });
  const out = runLandSeamPhase(registries, seamCtx());
  assert.deepEqual(out.ran, ['bare', 'marked']);
  assert.deepEqual(
    out.markers,
    { bare: null, marked: 'FOUND' },
    'a seam with no markerFamily maps to null (never absent, and never undefined) — a caller ' +
      'reading `markers[name]` for an unregistered/undriven name gets undefined instead, which ' +
      'stays distinguishable from a driven-but-marker-less seam',
  );
});

test('seam-phase driver: a HALTING entry still reaches runLandSeamStep’s own halt path (emitSeam), same as calling it by hand', () => {
  resetSpies();
  const registries = seamPhaseRegistry(
    [{ name: 'held', order: 2.67, seamCode: 'HELD', result: HOLD }],
    [],
  );
  halted(() => runLandSeamPhase(registries, seamCtx()));
  assert.equal(seams[0].code, 'SEAM_UNDER_TEST');
  assert.equal(seams[0].message, 'held');
});

// plan 5740 review round 1 (findings a6cc4c, c59d1c, 9cb856, 8ac522): a seam result is produced at
// run time, by a plugin the typecheck may never see, so its verdict stays strict: a stringified
// `ok` is a bug in the seam, never a pass.
test('landSeamCheck refuses a non-boolean ok, and a failure with no seam code', () => {
  const reg = (result) =>
    buildRegistries({
      landSeams: [{ where: 'p.mjs', entries: [{ name: 's', order: 1, check: () => result }] }],
    });
  assert.throws(
    () => landSeamCheck(reg({ ok: 'false', seam: 'BLOCK', message: '' }), 's', {}),
    /non-boolean "ok"/,
  );
  assert.throws(
    () => landSeamCheck(reg({ ok: false, seam: null, message: '' }), 's', {}),
    /no "seam" code/,
  );
  assert.throws(() => landSeamCheck(reg(undefined), 's', {}), /non-boolean "ok"/);
  assert.throws(
    () => landSeamCheck(reg({ ok: false, seam: 42, message: '' }), 's', {}),
    /no "seam" code/,
  );
  assert.equal(landSeamCheck(reg({ ok: true, seam: null, message: '' }), 's', {}), null);
  assert.deepEqual(landSeamCheck(reg({ ok: false, seam: 'BLOCK', message: 'm' }), 's', {}), {
    code: 'BLOCK',
    reason: 'm',
  });
});
