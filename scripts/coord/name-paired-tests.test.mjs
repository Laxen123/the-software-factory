// New test FILE justification (CLAUDE.md § "A new `scripts/*.test.mjs` FILE requires a one-line
// justification"): the name-pair of a genuinely new module, scripts/coord/name-paired-tests.mjs
// (plan 5282).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadPushTestsConfig,
  normalizeSuite,
  pairedTestsFor,
  pytestPairCandidates,
  vitestPairCandidates,
} from './name-paired-tests.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

const SUITES = [
  {
    name: 'vitest-backend',
    family: 'vitest-tests-dir',
    roots: ['backend/'],
    exclude: ['backend/node_modules/'],
    mirrorRoots: ['shared/src/'],
    srcDir: 'backend/src',
    testsDir: 'backend/tests',
    testPattern: '^backend/.*\\.(test|spec)\\.[cm]?[jt]sx?$',
    run: ['vitest', 'run', '{files}'],
    cwd: 'backend',
  },
  {
    name: 'vitest-frontend',
    family: 'vitest-beside',
    roots: ['frontend/'],
    mirrorRoots: ['shared/src/'],
    testPattern: '^frontend/(src/.*\\.(tz\\.)?test\\.tsx?|scripts/.*\\.test\\.mjs)$',
    run: ['vitest', 'run', '{files}'],
    cwd: 'frontend',
  },
  {
    name: 'pytest',
    family: 'pytest',
    roots: ['backend/scripts/'],
    testPattern: '^backend/scripts/(.*/)?(test_[^/]*|[^/]*_test)\\.py$',
    run: ['python', '-m', 'pytest', '{files}'],
  },
  {
    name: 'battery',
    family: 'node-test',
    roots: ['scripts/'],
    exclude: ['scripts/test-helpers/'],
    testPattern: '^scripts/.*\\.test\\.mjs$',
    run: ['node', '--test', '{files}'],
  },
].map(normalizeSuite);

function fakeTree(paths) {
  const set = new Set(paths);
  return {
    exists: (rel) => set.has(rel),
    listFiles: (roots) => paths.filter((p) => roots.some((r) => p.startsWith(r))),
  };
}

function select(changed, tree) {
  return pairedTestsFor(changed, { suites: SUITES, repoRoot: '/nowhere', ...fakeTree(tree) });
}

test('a changed test file runs itself, and only in the suite whose pattern collects it', () => {
  const tree = ['scripts/coord/a.test.mjs', 'backend/tests/x.test.ts'];
  const sel = select(['scripts/coord/a.test.mjs', 'backend/tests/x.test.ts'], tree);
  assert.deepEqual(sel.battery, ['scripts/coord/a.test.mjs']);
  assert.deepEqual(sel['vitest-backend'], ['backend/tests/x.test.ts']);
  assert.deepEqual(sel['vitest-frontend'], []);
  assert.deepEqual(sel.pytest, []);
});

test('node-test: X.mjs pairs X.test.mjs in the same dir; X.sh pairs X.test.mjs (S8)', () => {
  const tree = ['scripts/coord/foo.test.mjs', 'scripts/hooks/pre-push.test.mjs'];
  const sel = select(
    ['scripts/coord/foo.mjs', 'scripts/hooks/pre-push.sh', 'scripts/coord/bar.mjs'],
    tree,
  );
  assert.deepEqual(sel.battery, ['scripts/coord/foo.test.mjs', 'scripts/hooks/pre-push.test.mjs']);
});

test('node-test: X.sh with no exact pair falls back along its hyphen prefixes, first existing wins', () => {
  // The sourced pieces of a hook select the parent's self-test (review finding eff0fc).
  const tree = [
    'scripts/hooks/sample.sh',
    'scripts/hooks/sample.test.mjs',
    'scripts/hooks/pre.sh',
    'scripts/hooks/pre.test.mjs',
  ];
  const sel = select(['scripts/hooks/sample-part.sh', 'scripts/hooks/sample-extra.sh'], tree);
  assert.deepEqual(sel.battery, ['scripts/hooks/sample.test.mjs']);
});

test('node-test: a prefix test with no parent script of that stem beside it is never taken (5be7ff)', () => {
  // `alpha.test.mjs` tests some other `alpha` component; with no `alpha.sh` it is not the parent.
  const tree = ['scripts/hooks/alpha.test.mjs', 'scripts/hooks/alpha.mjs'];
  const sel = select(['scripts/hooks/alpha-beta.sh'], tree);
  assert.deepEqual(sel.battery, []);
});

test('node-test: an exact .sh pair wins over every prefix fallback', () => {
  const tree = ['scripts/hooks/sample-part.test.mjs', 'scripts/hooks/pre-push.test.mjs'];
  const sel = select(['scripts/hooks/sample-part.sh'], tree);
  assert.deepEqual(sel.battery, ['scripts/hooks/sample-part.test.mjs']);
});

test('node-test: a .sh with no pair on any prefix, or a pair only in another dir, selects nothing', () => {
  const tree = ['scripts/worktree.test.mjs', 'scripts/hooks/main-checkout-x.test.mjs'];
  const sel = select(['scripts/hooks/worktree-guard.sh', 'scripts/hooks/main-checkout.sh'], tree);
  assert.deepEqual(sel.battery, []);
});

test('node-test: a JS module never takes the prefix fallback', () => {
  const tree = ['scripts/coord/push.test.mjs'];
  const sel = select(['scripts/coord/push-tests-runner.mjs'], tree);
  assert.deepEqual(sel.battery, []);
});

test('node-test: an excluded dir never selects, and a missing pair selects nothing', () => {
  const tree = ['scripts/test-helpers/h.test.mjs'];
  const sel = select(['scripts/test-helpers/h.mjs', 'scripts/test-helpers/h.test.mjs'], tree);
  assert.deepEqual(sel.battery, []);
});

test('pytest: dash and leading underscore normalize; beside first, nearest tests/ walking up', () => {
  const suite = SUITES.find((s) => s.family === 'pytest');
  const tree = new Set([
    'backend/scripts/pipeline/test_run_pass.py',
    'backend/scripts/tests/test_seed_io.py',
    'backend/scripts/pipeline/thin/__tests__/test_thin_apply.py',
  ]);
  const exists = (r) => tree.has(r);
  assert.deepEqual(pytestPairCandidates(suite, 'backend/scripts/pipeline/run-pass.py', exists), [
    'backend/scripts/pipeline/test_run_pass.py',
  ]);
  assert.deepEqual(pytestPairCandidates(suite, 'backend/scripts/_seed_io.py', exists), [
    'backend/scripts/tests/test_seed_io.py',
  ]);
  assert.deepEqual(
    pytestPairCandidates(suite, 'backend/scripts/pipeline/thin/thin_apply.py', exists),
    ['backend/scripts/pipeline/thin/__tests__/test_thin_apply.py'],
  );
  assert.deepEqual(
    pytestPairCandidates(suite, 'backend/scripts/tests/test_seed_io.py', exists),
    [],
  );
});

test('pytest: the walk stops at the suite root', () => {
  const suite = SUITES.find((s) => s.family === 'pytest');
  const exists = (r) => r === 'backend/tests/test_x.py';
  assert.deepEqual(pytestPairCandidates(suite, 'backend/scripts/sub/x.py', exists), []);
});

test('vitest-tests-dir: backend/src/<sub>/X.ts pairs backend/tests/<sub>/X.test.ts or the flat mirror', () => {
  const tree = ['backend/tests/store/item-store.test.ts', 'backend/tests/market.test.ts'];
  const sel = select(['backend/src/store/item-store.ts', 'backend/src/routes/market.ts'], tree);
  assert.deepEqual(sel['vitest-backend'], [
    'backend/tests/market.test.ts',
    'backend/tests/store/item-store.test.ts',
  ]);
});

test('vitest-beside: X.tsx pairs __tests__/X.test.tsx and the tz project twin', () => {
  const tree = [
    'frontend/src/components/__tests__/Map.test.tsx',
    'frontend/src/lib/__tests__/dates.tz.test.ts',
    'frontend/src/lib/dates.test.ts',
  ];
  const sel = select(['frontend/src/components/Map.tsx', 'frontend/src/lib/dates.ts'], tree);
  assert.deepEqual(sel['vitest-frontend'], [
    'frontend/src/components/__tests__/Map.test.tsx',
    'frontend/src/lib/__tests__/dates.tz.test.ts',
    'frontend/src/lib/dates.test.ts',
  ]);
});

test('vitestPairCandidates is the copied plan-4392 rule (beside, __tests__, backend mirror)', () => {
  const suite = SUITES.find((s) => s.name === 'vitest-backend');
  const c = vitestPairCandidates(suite, 'backend/src/a/b.ts');
  assert.ok(c.includes('backend/src/a/b.test.ts'));
  assert.ok(c.includes('backend/src/a/__tests__/b.test.ts'));
  assert.ok(c.includes('backend/tests/a/b.test.ts'));
  assert.ok(c.includes('backend/tests/b.test.ts'));
});

test('shared/src pairs into BOTH vitest families by stem; index pairs nothing', () => {
  const tree = [
    'backend/tests/location/distance.test.ts',
    'frontend/src/lib/__tests__/verification.test.ts',
    'backend/tests/store/verification.test.ts',
    'frontend/src/app/__tests__/index.test.tsx',
  ];
  const sel = select(
    ['shared/src/distance.ts', 'shared/src/verification.ts', 'shared/src/index.ts'],
    tree,
  );
  assert.deepEqual(sel['vitest-backend'], [
    'backend/tests/location/distance.test.ts',
    'backend/tests/store/verification.test.ts',
  ]);
  assert.deepEqual(sel['vitest-frontend'], ['frontend/src/lib/__tests__/verification.test.ts']);
  assert.deepEqual(sel.battery, []);
});

test('a file no rule pairs selects nothing anywhere (no closure, no smoke set)', () => {
  const sel = select(
    ['docs/x.md', 'coord.config.json', 'backend/data/other/x.json'],
    ['scripts/coord/coord-config.test.mjs'],
  );
  for (const files of Object.values(sel)) assert.deepEqual(files, []);
});

test('normalizeSuite refuses a run template with no {files} placeholder', () => {
  assert.throws(
    () =>
      normalizeSuite({
        name: 'x',
        family: 'pytest',
        roots: ['a/'],
        testPattern: 'x',
        run: ['pytest'],
      }),
    /\{files\}/,
  );
});

test('loadPushTestsConfig: an absent block is no suites and no wall; a bad wall throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npt-'));
  try {
    writeFileSync(join(dir, 'coord.config.json'), '{}');
    assert.deepEqual(loadPushTestsConfig(dir), { wallSeconds: 0, noWallEnv: [], suites: [] });
    writeFileSync(
      join(dir, 'coord.config.json'),
      JSON.stringify({ pushTests: { wallSeconds: -1 } }),
    );
    assert.throws(() => loadPushTestsConfig(dir), /wallSeconds/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real filesystem: only existing files are returned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npt-'));
  try {
    mkdirSync(join(dir, 'scripts', 'coord'), { recursive: true });
    writeFileSync(join(dir, 'scripts', 'coord', 'a.test.mjs'), '');
    const sel = pairedTestsFor(['scripts/coord/a.mjs', 'scripts/coord/b.mjs'], {
      suites: SUITES,
      repoRoot: dir,
    });
    assert.deepEqual(sel.battery, ['scripts/coord/a.test.mjs']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("THIS repo's pushTests block loads and pairs the hook script to its self-test", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  const config = loadPushTestsConfig(repoRoot);
  if (!config.suites.length) {
    t.skip('this checkout configures no pushTests suites');
    return;
  }
  const sel = pairedTestsFor(['scripts/hooks/pre-push.sh', 'scripts/coord/name-paired-tests.mjs'], {
    suites: config.suites,
    repoRoot,
  });
  const all = Object.values(sel).flat();
  assert.ok(all.includes('scripts/hooks/pre-push.test.mjs'));
  assert.ok(all.includes('scripts/coord/name-paired-tests.test.mjs'));
  // A sourced piece of the hook alone still selects the hook's self-test.
  const core = Object.values(
    pairedTestsFor(['scripts/coord/push-guards-runner.mjs'], { suites: config.suites, repoRoot }),
  ).flat();
  assert.deepEqual(core, ['scripts/coord/push-guards-runner.test.mjs']);
});
