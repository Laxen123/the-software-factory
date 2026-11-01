// New test file justification: per-file cloud chunk budget (plan 4567)
// Category subfolders.
import { test } from 'node:test';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  assert,
  boardWith,
  createMovePlanTestSupport,
  parseMoveTarget,
  statusOf,
  statusPathOf,
  syncBoardPlanRefs,
} from './move-plan-test-support.mjs';
const { makeRepoWithPlan, makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

// ── Category subfolders (plan 2678) ────────────────────────────────────────
// A move target may name an optional one-level category folder — `move-plan 050
// parked/denmark` — purely so related plans clump in the operator's explorer. The
// STATUS (segment 0) still drives every gate, stamp and board-row state.

test('parseMoveTarget: bare status stays flat; a category is split off the status', () => {
  assert.deepEqual(parseMoveTarget('parked'), {
    status: 'parked',
    category: null,
    path: 'parked',
  });
  assert.deepEqual(parseMoveTarget('parked/denmark'), {
    status: 'parked',
    category: 'denmark',
    path: 'parked/denmark',
  });
});

// Without these three, an illegal target would be CREATED as a folder on master by the
// `git mv` (ensureMvDestDir mkdirs recursively) and only caught later by the pre-push
// corpus lint — after the move had already landed.
test('parseMoveTarget: two levels, an uppercase category, and a category under archive/ all throw', () => {
  assert.throws(() => parseMoveTarget('parked/a/b'), /EXACTLY one/);
  assert.throws(() => parseMoveTarget('parked/Denmark'), /lowercase/);
  assert.throws(() => parseMoveTarget('archive/done'), /stays FLAT/);
});

// statusOf answers "which lifecycle state", statusPathOf answers "which directory" —
// conflating them made `ready/` → `ready/infra/` look like a no-op move and refuse.
test('statusOf keeps meaning the STATUS; statusPathOf carries the category', () => {
  const flat = 'docs/superpowers/plans/ready/050-Infra-foo.md';
  const nested = 'docs/superpowers/plans/parked/denmark/050-Infra-foo.md';
  assert.equal(statusOf(flat), 'ready');
  assert.equal(statusPathOf(flat), 'ready');
  assert.equal(statusOf(nested), 'parked');
  assert.equal(statusPathOf(nested), 'parked/denmark');
});

// The board ref must name the file an operator can actually open — and lint-board's
// BOARD_SUBFOLDER_DRIFT compares that ref against the real on-disk location, so a
// status-only rewrite here would immediately fail the next push's board lint.
test('syncBoardPlanRefs: a categorised target repaths the row to the FULL path', () => {
  const content = boardWith(
    '| 050-Infra-foo | `abc` | 🔄 ACTIVE | `in-progress/050-Infra-foo.md` · session 1946 | 2026-07-19 | — |',
  );
  const r = syncBoardPlanRefs(content, {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-Infra-foo.md',
    target: 'parked/denmark',
  });
  assert.equal(r.changed, true);
  assert.equal(r.rows, 1);
  assert.match(r.content, /`parked\/denmark\/050-Infra-foo\.md` · session 1946/);
  assert.doesNotMatch(r.content, /in-progress\/050-Infra-foo\.md/);
});

// End-to-end: the plan lands in the nested folder on origin AND docs/INDEX.md's bullet
// names the real path — the two surfaces that silently dropped a nested plan before.
test('move-plan: a categorised target moves the file into the subfolder end-to-end', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(repo.dir, ['050', 'parked/denmark'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /parked\/denmark\/050-Infra-foo\.md/, 'plan should be in parked/denmark/');
    assert.doesNotMatch(tree, /plans\/ready\/050-Infra-foo\.md/, 'plan should have left ready/');
  } finally {
    repo.cleanup();
  }
});

// Re-clumping INSIDE one status (`ready/` → `ready/infra/`) is a legitimate move; the
// pre-2678 status-only comparison refused it as "already in ready/".
test('move-plan: re-clumping within the same status is allowed, not a no-op refusal', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready/infra'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /ready\/infra\/050-Infra-foo\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

// The CLI must refuse an illegal target BEFORE the irreversible git mv, and say why.
test('move-plan: CLI rejects an uppercase category target with a self-explaining message', () => {
  const repo = makeRepoWithPlan();
  try {
    const res = runMovePlan(repo.dir, ['050', 'parked/Denmark']);
    assert.notEqual(res.code, 0);
    assert.match(`${res.stdout}${res.stderr}`, /lowercase/);
  } finally {
    repo.cleanup();
  }
});
