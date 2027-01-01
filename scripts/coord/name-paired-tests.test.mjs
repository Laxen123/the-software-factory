// New test FILE justification (CLAUDE.md § "A new `scripts/*.test.mjs` FILE requires a one-line
// justification"): the name-pair of a genuinely new module, scripts/coord/name-paired-tests.mjs
// (plan 5282).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  folderTestsFor,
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

test("THIS repo's pushTests block runs the glossary test when docs/PIPELINE.md is pushed (plan 6326)", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  const config = loadPushTestsConfig(repoRoot);
  if (!config.suites.length) {
    t.skip('this checkout configures no pushTests suites');
    return;
  }
  const sel = pairedTestsFor(['docs/PIPELINE.md'], { suites: config.suites, repoRoot });
  for (const [suite, files] of Object.entries(sel)) {
    if (suite === 'scripts-battery') {
      assert.deepEqual(files, ['scripts/project/lint-pipeline-doc.test.mjs']);
    } else {
      assert.deepEqual(files, [], `suite ${suite} selects nothing for docs/PIPELINE.md`);
    }
  }
  assert.ok('scripts-battery' in sel, 'the scripts-battery suite is configured');
});

test("THIS repo's pushTests block runs the lint test when a step runbook is pushed, and nothing else (plan 6913)", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  const config = loadPushTestsConfig(repoRoot);
  if (!config.suites.length) {
    t.skip('this checkout configures no pushTests suites');
    return;
  }
  const sel = pairedTestsFor(['docs/runbooks/pipeline/glossary.md'], {
    suites: config.suites,
    repoRoot,
  });
  for (const [suite, files] of Object.entries(sel)) {
    if (suite === 'scripts-battery') {
      assert.deepEqual(files, ['scripts/project/lint-pipeline-doc.test.mjs']);
    } else {
      assert.deepEqual(files, [], `suite ${suite} selects nothing for a step runbook`);
    }
  }
  assert.ok('scripts-battery' in sel, 'the scripts-battery suite is configured');
});

test("THIS repo's pushTests block runs the bench self-score test and the render-store pin test when a bench key file is pushed, and nothing else (plans 6934 and 7152)", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  const config = loadPushTestsConfig(repoRoot);
  if (!config.suites.length) {
    t.skip('this checkout configures no pushTests suites');
    return;
  }
  const BENCH_KEY = 'backend/data/price-pipeline/thin-bench/expected/clinic-025.json'; // project-word-ok: this repo's real bench key path; the test pins this repo's own pushTests block and skips where none is configured
  const sel = pairedTestsFor([BENCH_KEY], {
    suites: config.suites,
    repoRoot,
  });
  const SELF_SCORE = 'backend/scripts/price-pipeline/thin/test_thin_bench_self_score.py'; // project-word-ok: this repo's real bench self-score test path; the test pins this repo's own pushTests block and skips where none is configured
  const PIN_TEST = 'scripts/project/render-store-test-pins.test.mjs'; // project-word-ok: real render-store pin test in pushTests
  const SEAT_FLAGS = 'backend/scripts/price-pipeline/thin/test_thin_flags_every_key_stray_is_a.py'; // project-word-ok: real reader of every bench key (plan 7220)
  assert.deepEqual(sel['pytest-backend-scripts'], [SELF_SCORE, SEAT_FLAGS].sort());
  assert.deepEqual(sel['scripts-battery'], [PIN_TEST]);
  for (const [suite, files] of Object.entries(sel)) {
    if (suite === 'pytest-backend-scripts' || suite === 'scripts-battery') continue;
    assert.deepEqual(files, [], `suite ${suite} selects nothing for a bench key file`);
  }
});

test("THIS repo's pushTests block pairs the pin file with the render-store pin test and skips that test for store index files (plan 7152)", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  const { suites } = loadPushTestsConfig(repoRoot);
  if (!suites.length) {
    t.skip('this checkout configures no pushTests suites');
    return;
  }
  const pinFile = 'backend/scripts/price-pipeline/test-pinned-render-hashes.json'; // project-word-ok: real pin manifest under a pushTests root
  const currentIndex =
    'backend/data/price-pipeline/render-store/clinic-001/playwright/_current.json'; // project-word-ok: real render-store index path outside the pushTests roots for this test
  const pinTest = 'scripts/project/render-store-test-pins.test.mjs'; // project-word-ok: real render-store pin test in pushTests
  const options = { suites, repoRoot };
  assert.deepEqual(pairedTestsFor([pinFile], options)['scripts-battery'], [pinTest]);
  assert.deepEqual(pairedTestsFor([currentIndex], options)['scripts-battery'], []);
});

test("THIS repo's pushTests block pairs site text, the on-call fixture and a snapshot (plan 7149)", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  const { suites } = loadPushTestsConfig(repoRoot);
  if (!suites.length) {
    t.skip('this checkout configures no pushTests suites');
    return;
  }
  const textFile = 'shared/data/app-content.json'; // project-word-ok: real text root in pushTests
  const fixture = 'shared/src/__tests__/fixtures/shared-rota-label.json'; // project-word-ok: real fixture root in pushTests
  const snapshot = 'frontend/src/app/__tests__/__snapshots__/route-metadata-snapshot.test.ts.snap'; // project-word-ok: real snapshot for push selection
  const metadata = 'frontend/src/app/__tests__/route-metadata-snapshot.test.ts'; // project-word-ok: real snapshot test in pushTests
  const guidance = 'frontend/src/lib/clinic-profile/__tests__/akut-guidance.test.ts'; // project-word-ok: real fixture reader in pushTests
  const dossier = 'backend/scripts/akut-availability/build-recheck-dossier.test.mjs'; // project-word-ok: real fixture reader in pushTests
  const availability = 'backend/scripts/__tests__/test_apply_1077_availability.py'; // project-word-ok: real fixture reader in pushTests
  const frontendRoot = 'frontend/'; // project-word-ok: real suite root for the file listing
  const { 'frontend-files': frontendFiles } = folderTestsFor([textFile], {
    repoRoot,
    suites: [
      {
        name: 'frontend-files',
        family: 'vitest-beside',
        roots: [frontendRoot],
        testPattern: '.',
        run: ['vitest', '{files}'],
        folderTests: [{ testMatch: '.', roots: [textFile] }],
      },
    ],
  });
  const ownerCopy = frontendFiles.filter((file) => /[/.]owner-copy\.test\.tsx?$/.test(file));
  assert.ok(ownerCopy.length > 0, 'the frontend suite has owner-copy tests');
  const frontendCopyTests = [
    ...ownerCopy,
    metadata,
    guidance,
    'frontend/src/lib/__tests__/foreign-copy-swedish-facts.test.ts', // project-word-ok: real copy test in pushTests
    'frontend/src/lib/__tests__/foreign-copy-uk-facts.test.ts', // project-word-ok: real copy test in pushTests (plan 8245)
    'frontend/src/lib/__tests__/foreign-copy-dutch-words.test.ts', // project-word-ok: real copy test in pushTests (plan 8556)
    'frontend/src/lib/__tests__/foreign-copy-france-words.test.ts', // project-word-ok: real copy test in pushTests (plan 8577)
    'frontend/src/lib/__tests__/foreign-copy-de.test.ts', // project-word-ok: real copy test in pushTests (plan 9052)
    'frontend/src/lib/__tests__/foreign-copy-cafr.test.ts', // project-word-ok: real copy test in pushTests (plan 8984)
    'frontend/src/lib/__tests__/befr-copy.test.ts', // project-word-ok: real copy test in pushTests (plan 9590)
    'frontend/src/lib/__tests__/foreign-copy-canada.test.ts', // project-word-ok: real copy test in pushTests (plan 9590)
    'frontend/src/components/clinic-profile/__tests__/JustNuCard.test.tsx', // project-word-ok: real copy test in pushTests
    'frontend/src/lib/__tests__/build-city-anchor-sentence.test.ts', // project-word-ok: real copy test in pushTests
    'frontend/src/app/_components/Landing/__tests__/index.copy.test.tsx', // project-word-ok: real copy test in pushTests (plan 7220)
    'frontend/src/lib/__tests__/data-credits.test.ts', // project-word-ok: real app-content reader in pushTests (plan 8077)
    'frontend/src/lib/__tests__/metodik-page-constants.test.ts', // project-word-ok: real app-content reader in pushTests (plan 8077)
    'frontend/src/lib/__tests__/visitor-text-dashes.test.ts', // project-word-ok: real copy test in pushTests (plan 9264)
  ].sort();
  const siteGuide = 'backend/tests/price-question-site-guide.owner-copy.test.ts'; // project-word-ok: real copy test in pushTests (plan 8421)
  const opts = { suites, repoRoot };
  assert.deepEqual(pairedTestsFor([textFile], opts), {
    'vitest-backend-direct': [dossier, siteGuide],
    'vitest-frontend-direct': frontendCopyTests,
    'pytest-backend-scripts': [availability],
    'scripts-battery': [],
  });
  assert.deepEqual(pairedTestsFor([fixture], opts), {
    'vitest-backend-direct': [dossier],
    'vitest-frontend-direct': [guidance],
    'pytest-backend-scripts': [availability],
    'scripts-battery': [],
  });
  assert.deepEqual(pairedTestsFor([snapshot], opts), {
    'vitest-backend-direct': [],
    'vitest-frontend-direct': [metadata],
    'pytest-backend-scripts': [],
    'scripts-battery': [],
  });
});

test("THIS repo's pushTests block runs the tests that read a pushed data, prompt or vocabulary file (plan 7220)", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  const { suites } = loadPushTestsConfig(repoRoot);
  if (!suites.length) {
    t.skip('this checkout configures no pushTests suites');
    return;
  }
  const opts = { suites, repoRoot };
  const picks = (file, suite, o = opts) => pairedTestsFor([file], o)[suite] ?? [];

  const landingCopy = 'frontend/src/app/_components/Landing/__tests__/index.copy.test.tsx'; // project-word-ok: real copy test in pushTests
  const homeVisitDk = 'frontend/src/lib/__tests__/dk-shown-prices-6897-home-visit.test.ts'; // project-word-ok: real reader of the home-visit price module in pushTests
  const breakdown = 'frontend/src/lib/price/__tests__/price-breakdown.test.ts'; // project-word-ok: real reader of the home-visit price module in pushTests
  const rulings = 'backend/scripts/price-pipeline/test_rulings.py'; // project-word-ok: real reader of the ruling stores in pushTests
  const shape = 'backend/scripts/price-pipeline/thin/test_thin_shape.py'; // project-word-ok: real reader of the shaper prompt in pushTests
  const leanJudge = 'backend/scripts/price-pipeline/thin/test_run_thin_judge_scope_none.py'; // project-word-ok: real reader of the qualifier vocabulary in pushTests
  const seatFlags = 'backend/scripts/price-pipeline/thin/test_thin_flags_every_key_stray_is_a.py'; // project-word-ok: real reader of the four flag-naming prompts in pushTests
  const fe = 'vitest-frontend-direct';
  const py = 'pytest-backend-scripts';
  const thinSchema = 'backend/scripts/price-pipeline/thin/lib_thin_schema.py'; // project-word-ok: real schema of the shaper's answer

  const proofStrip = 'frontend/src/app/_components/Landing/ProofStrip.tsx'; // project-word-ok: real landing component
  const hembesok = 'frontend/src/lib/price/hembesok.ts'; // project-word-ok: real home-visit price module
  const rulingInputs = [
    'backend/data/price-pipeline/manual-edit-causes.json', // project-word-ok: real cause register
    'backend/data/price-pipeline/manual-edit-open-lines.json', // project-word-ok: real open lines file
    // Selection matches by path, so these per-record names need not be on disk (a sparse
    // worktree omits their data folder, and one such file may come and go); both
    // were real files on 2026-12-02.
    'backend/data/price-pipeline/kept-back-releases/clinic-033.json', // project-word-ok: real kept-back release
    'backend/data/price-pipeline/rulings/clinic-001.json', // project-word-ok: real ruling store
  ];
  const prompts = 'backend/scripts/price-pipeline/thin/prompts/'; // project-word-ok: real prompt folder
  const shapePrompt = `${prompts}shape.md`;
  const extractPrompt = `${prompts}extract.md`; // the shaper test reads it too (D85 B, test_thin_shape.py:893)
  const flagPrompts = [
    shapePrompt,
    extractPrompt,
    `${prompts}shape_check.md`,
    `${prompts}shape_check_other.md`,
  ];
  const unreadPrompt = `${prompts}judge_objection.md`; // read by neither the shaper test nor the flags test
  const gbPack = 'backend/scripts/price-pipeline/market_packs/gb.md'; // project-word-ok: real market pack
  const vocabulary = 'backend/scripts/price-pipeline/thin/qualifier-vocabulary.json'; // project-word-ok: real qualifier vocabulary
  const benchKey = 'backend/data/price-pipeline/thin-bench/expected/clinic-025.json'; // project-word-ok: real signed bench key the flags test globs

  assert.ok(picks(proofStrip, fe).includes(landingCopy));
  assert.ok(picks(hembesok, fe).includes(homeVisitDk));
  assert.ok(picks(hembesok, fe).includes(breakdown));
  for (const file of rulingInputs) {
    assert.ok(picks(file, py).includes(rulings), `${file} selects ${rulings}`);
  }
  for (const file of [shapePrompt, extractPrompt, gbPack, vocabulary]) {
    assert.ok(picks(file, py).includes(shape), `${file} selects ${shape}`);
  }
  for (const file of [...flagPrompts, vocabulary, benchKey]) {
    assert.ok(picks(file, py).includes(seatFlags), `${file} selects ${seatFlags}`);
  }
  assert.ok(
    !picks(unreadPrompt, py).includes(shape),
    'a prompt it does not read does not select the shaper test',
  );
  assert.ok(
    !picks(unreadPrompt, py).includes(seatFlags),
    'a prompt it does not read does not select the flags test',
  );
  assert.ok(picks(vocabulary, py).includes(leanJudge));
  // Every new shaper field changes the lean step's stored answers (plan 9500).
  assert.ok(picks(thinSchema, py).includes(leanJudge), `${thinSchema} selects ${leanJudge}`);

  // A tested deploy gains nothing: with the rows off, no probe selects any of these tests.
  const paired = [landingCopy, homeVisitDk, breakdown, rulings, shape, leanJudge, seatFlags];
  const probes = [
    proofStrip,
    hembesok,
    ...rulingInputs,
    ...flagPrompts,
    gbPack,
    vocabulary,
    benchKey,
    thinSchema,
  ];
  const deploy = Object.values(pairedTestsFor(probes, { ...opts, folderTests: false })).flat();
  for (const file of paired) {
    assert.ok(!deploy.includes(file), `a tested deploy does not select ${file}`);
  }
});

test("THIS repo's pushTests block runs the tests that pin a pushed emergency, wall-predicate, render or prompt file (plan 7706)", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  const { suites } = loadPushTestsConfig(repoRoot);
  if (!suites.length) {
    t.skip('this checkout configures no pushTests suites');
    return;
  }
  const opts = { suites, repoRoot };
  const picks = (file, suite) => pairedTestsFor([file], opts)[suite] ?? [];
  const fe = 'vitest-frontend-direct';
  const py = 'pytest-backend-scripts';
  const pp = 'backend/scripts/price-pipeline/'; // project-word-ok: real pipeline folder in pushTests
  const emergencyFiles = [
    'frontend/src/lib/price/akut.ts', // project-word-ok: real emergency module both tests reach
    'shared/src/display-row/akut-for.ts', // project-word-ok: real shared emergency stage both tests reach
  ];
  const rows = [
    // [suite, test, the files it pins]
    [fe, 'frontend/src/lib/__tests__/price.akut.test.ts', emergencyFiles], // project-word-ok: real reader of the two emergency files
    [fe, 'frontend/src/lib/__tests__/akut-home-only-treatment-fee-7146.test.ts', emergencyFiles], // project-word-ok: real reader of the two emergency files
    [
      py,
      `${pp}test_render_store_read.py`,
      [
        '_price_fingerprint.py',
        '_render_integrity.py',
        'lib_artefacts.py',
        'lib_url_drift.py',
        'lib_capture_version.py',
      ].map((f) => `${pp}${f}`),
    ],
    [
      py,
      'backend/scripts/tests/test_assert_render_invariants.py',
      [
        '_render-all.py',
        'lib-accordion-expand.js',
        'lib_accordion_expand.py',
        'lib-live-capture.mjs',
        'lib-capture-sequence.js',
        'lib_capture_sequence.py',
        'lib-persistent-widgets.js',
        'lib_persistent_widgets.py',
        'rescreenshot-degraded.py',
        'lib_tab_expand.py',
      ].map((f) => `${pp}${f}`),
    ],
    [
      py,
      `${pp}thin/test_thin_shown_price_fix.py`,
      [`${pp}thin/prompts/shape.md`, `${pp}thin/prompts/judge_objection.md`],
    ],
    // Plan 8665: split off the script's own name-paired test, whose helpers it imports.
    [
      py,
      `${pp}thin/test_prove_prompt_change_bench.py`,
      [`${pp}thin/prove-prompt-change.py`, `${pp}thin/test_prove_prompt_change.py`],
    ],
    // Plan 8077: the credits test pins the scanned JSON inputs, region borders and drawings, map
    // manifests and generated copy; the methodology test pins app content, the quarterly data and
    // loader, the methodology page and the exception source.
    [
      fe,
      'frontend/src/lib/__tests__/data-credits.test.ts',
      [
        'backend/src/data/postal-codes-se.json',
        'frontend/src/data/scb-vet-kpi.json',
        'shared/data/app-content.json',
        'shared/data/price-index/se.json',
        'shared/src/generated/app-content/copy.se.ts',
        'frontend/src/lib/lan/se-lan-boundaries.json',
        'frontend/src/lib/lan/no-fylke-svg.json',
        'frontend/src/lib/clinic-profile/clinic-map-manifest.json', // project-word-ok: real map manifest folder
        'frontend/src/lib/city-map-manifest.json',
      ],
    ],
    [
      fe,
      'frontend/src/lib/__tests__/metodik-page-constants.test.ts',
      [
        'shared/data/app-content.json',
        'shared/src/generated/app-content/copy.se.ts',
        'shared/data/price-index/se.json',
        'frontend/src/lib/prisatlas/quarterly-index.ts',
        'frontend/src/lib/prisatlas/quarterly-source.ts',
        'frontend/src/lib/prisatlas/__tests__/quarterly-fixture.ts',
        'frontend/src/app/metodik/page.tsx',
        'frontend/src/lib/__tests__/foreign-copy-swedish-facts.exceptions.ts',
      ],
    ],
  ];
  for (const [suite, pinned, files] of rows) {
    for (const file of files)
      assert.ok(picks(file, suite).includes(pinned), `${file} selects ${pinned}`);
  }
  // Plan 8077: both app-content readers run once for app content, and neither is added for a
  // per-record data shard, a test fixture or an unrelated module.
  const credits = 'frontend/src/lib/__tests__/data-credits.test.ts';
  const methodology = 'frontend/src/lib/__tests__/metodik-page-constants.test.ts';
  const forContent = picks('shared/data/app-content.json', fe);
  assert.equal(forContent.filter((test) => test === credits).length, 1);
  assert.equal(forContent.filter((test) => test === methodology).length, 1);
  for (const unrelated of [
    'backend/src/data/seed/clinics/SE/clinic-001.json', // project-word-ok: real clinic shard folder
    'frontend/src/lib/__tests__/fixtures/5197-frozen/metodik-clinic-930.json', // project-word-ok: real test fixture
    'frontend/src/lib/__tests__/fixtures/x-map-manifest.json',
    'frontend/src/lib/lan/se-lan.ts',
    'frontend/src/lib/price/akut.ts', // project-word-ok: real unrelated module
  ]) {
    assert.ok(!picks(unrelated, fe).includes(credits), `${unrelated} does not select ${credits}`);
    assert.ok(
      !picks(unrelated, fe).includes(methodology),
      `${unrelated} does not select ${methodology}`,
    );
  }
  // A tested deploy gains nothing: with the rows off, no pinned file selects any of these tests.
  const all = [...new Set(rows.flatMap(([, , files]) => files))];
  const deploy = Object.values(pairedTestsFor(all, { ...opts, folderTests: false })).flat();
  for (const [, pinned] of rows)
    assert.ok(!deploy.includes(pinned), `a tested deploy does not select ${pinned}`);
});

test("THIS repo's pushTests block runs the tests that hold two languages' constants or saved lists together (plan 9532)", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  const { suites } = loadPushTestsConfig(repoRoot);
  if (!suites.length) {
    t.skip('this checkout configures no pushTests suites');
    return;
  }
  const picks = (file, suite) => pairedTestsFor([file], { suites, repoRoot })[suite] ?? [];
  const evidence = 'backend/tests/clinic-messages-evidence.test.ts'; // project-word-ok: real reader of the finder's constants in pushTests
  const germanImport = 'backend/scripts/__tests__/test_import_merge_de.py'; // project-word-ok: real reader of the directory list in pushTests
  for (const file of [
    'backend/scripts/find-clinic-emails.py', // project-word-ok: real holder of the audit version
    'backend/scripts/_clinic_email.py', // project-word-ok: real holder of the rule label
  ]) {
    assert.ok(picks(file, 'vitest-backend-direct').includes(evidence), `${file} selects it`);
  }
  const vocabulary = 'backend/scripts/_market_vocab.py'; // project-word-ok: real directory lists
  assert.ok(picks(vocabulary, 'pytest-backend-scripts').includes(germanImport));
});

// ── folderTests (plans 6217 and 7149) ──

const REG = 'backend/scripts/__tests__/test_4015_market_registry.py';
const SE = 'backend/scripts/__tests__/test_no_se_default_literals.py';
const GATE = 'frontend/src/lib/__tests__/market-literal-gate.test.ts';
const FOLDER_SUITES = [
  {
    name: 'pytest',
    family: 'pytest',
    roots: ['backend/scripts/'],
    testPattern: '^backend/scripts/(.*/)?(test_[^/]*|[^/]*_test)\\.py$',
    run: ['python', '-m', 'pytest', '{files}'],
    folderTests: [
      { test: REG, roots: ['backend/scripts/'], match: '\\.py$' },
      { test: SE, roots: ['backend/scripts/'] },
    ],
  },
  {
    name: 'vitest-frontend',
    family: 'vitest-beside',
    roots: ['frontend/'],
    exclude: ['frontend/node_modules/'],
    testPattern: '^frontend/(src/.*\\.(tz\\.)?test\\.tsx?|scripts/.*\\.test\\.mjs)$',
    run: ['vitest', 'run', '{files}'],
    folderTests: [{ test: GATE, roots: ['frontend/src/'], match: '\\.tsx?$' }],
  },
].map(normalizeSuite);

function folderSelect(changed, opts = {}) {
  return pairedTestsFor(changed, {
    suites: FOLDER_SUITES,
    repoRoot: '/nowhere',
    ...fakeTree([REG, SE, GATE]),
    ...opts,
  });
}

test('folderTests: a pushed .py under backend/scripts selects both backend folder tests', () => {
  const sel = folderSelect(['backend/scripts/sweep/new_script.py']);
  assert.deepEqual(sel.pytest, [REG, SE]);
  assert.deepEqual(sel['vitest-frontend'], []);
});

test('folderTests: a pushed .tsx under frontend/src selects the frontend gate', () => {
  const sel = folderSelect(['frontend/src/app/page.tsx']);
  assert.deepEqual(sel['vitest-frontend'], [GATE]);
  assert.deepEqual(sel.pytest, []);
});

test('folderTests: a match regex narrows the hit (README selects the ="SE" test only)', () => {
  assert.deepEqual(folderSelect(['backend/scripts/README.md']).pytest, [SE]);
});

test('folderTests: a file outside every folder selects none', () => {
  const sel = folderSelect(['docs/runbooks/push-gate-tiering.md']);
  assert.deepEqual(sel, { pytest: [], 'vitest-frontend': [] });
});

test('folderTests: a folder test that is also changed by name is selected once', () => {
  assert.deepEqual(folderSelect([REG]).pytest, [REG, SE]);
});

test('folderTests: a changed file under the suite exclude does not count as a hit', () => {
  assert.deepEqual(folderSelect(['frontend/node_modules/x/index.ts'])['vitest-frontend'], []);
});

test('folderTests: false (a tested deploy) selects none of the folder tests', () => {
  const sel = folderSelect(['backend/scripts/sweep/new_script.py', 'frontend/src/app/page.tsx'], {
    folderTests: false,
  });
  assert.deepEqual(sel, { pytest: [], 'vitest-frontend': [] });
});

test('folderTestsFor names only the tests a folder hit added', () => {
  assert.deepEqual(
    folderTestsFor(['backend/scripts/README.md', 'frontend/src/a.ts'], { suites: FOLDER_SUITES }),
    { pytest: [SE], 'vitest-frontend': [GATE] },
  );
});

test('folderTests: a bad row fails config load with the pushTests wording', () => {
  const base = FOLDER_SUITES[0];
  const raw = (folderTests) => ({
    name: 'p',
    family: 'pytest',
    roots: ['backend/scripts/'],
    testPattern: base.testRx.source,
    run: ['python', '{files}'],
    folderTests,
  });
  assert.throws(
    () => normalizeSuite(raw('nope')),
    /pushTests config: suite p: folderTests must be a list/,
  );
  assert.throws(
    () => normalizeSuite(raw([{ test: 'backend/scripts/plain.py', roots: ['backend/scripts/'] }])),
    /does not match the suite's testPattern/,
  );
  assert.throws(
    () => normalizeSuite(raw([{ test: 'other/test_x.py', roots: ['backend/scripts/'] }])),
    /does not match the suite's testPattern|not under the suite's roots/,
  );
  assert.throws(
    () => normalizeSuite(raw([{ test: REG, roots: [] }])),
    /roots must be a non-empty list/,
  );
  assert.throws(
    () => normalizeSuite(raw([{ test: REG, roots: ['backend/scripts/'], match: '(' }])),
    /match does not compile/,
  );
  const dir = mkdtempSync(join(tmpdir(), 'npt-folder-'));
  try {
    writeFileSync(
      join(dir, 'coord.config.json'),
      JSON.stringify({ pushTests: { suites: [raw([{ test: REG }])] } }),
    );
    assert.throws(
      () => loadPushTestsConfig(dir),
      /folderTests\[0\]\.roots must be a non-empty list/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('folderTests: absent reads as an empty list', () => {
  assert.deepEqual(SUITES[0].folderTests, []);
});

const COPY_SOURCE = 'shared/data/app-content.json'; // project-word-ok: plan 7149 deploy acceptance input
const COPY_TEST = 'app/src/a.owner-copy.test.ts';
const SECOND_COPY_TEST = 'app/src/owner-copy.test.ts';
const SNAPSHOT_TEST = 'app/src/__tests__/route.test.ts';
const SNAPSHOT = 'app/src/__tests__/__snapshots__/route.test.ts.snap';
const COPY_ROW = { testMatch: '[/.]owner-copy\\.test\\.ts$', roots: [COPY_SOURCE] };
const COPY_SUITE = {
  name: 'copy',
  family: 'vitest-beside',
  roots: ['app/'],
  exclude: ['app/excluded/'],
  mirrorRoots: ['common/'],
  testPattern: '^app/.*\\.test\\.ts$',
  run: ['vitest', '{files}'],
  folderTests: [COPY_ROW],
};

test('testMatch lists the suite once for a mirror and multiple matching rows, and never on a miss', () => {
  const suites = [
    {
      ...COPY_SUITE,
      folderTests: [COPY_ROW, { ...COPY_ROW, testMatch: 'a\\.owner-copy' }],
    },
  ];
  const tree = fakeTree([
    SECOND_COPY_TEST,
    COPY_TEST,
    SNAPSHOT_TEST,
    'app/src/b.owner-copy.test.js',
    'app/excluded/c.owner-copy.test.ts',
  ]);
  const listings = [];
  const listFiles = (roots) => {
    listings.push(roots);
    return tree.listFiles(roots);
  };
  const opts = { suites, exists: tree.exists, listFiles };
  assert.deepEqual(pairedTestsFor(['docs/a.md'], opts), { copy: [] });
  assert.deepEqual(listings, []);
  assert.deepEqual(pairedTestsFor([COPY_SOURCE], opts), { copy: [COPY_TEST, SECOND_COPY_TEST] });
  assert.deepEqual(listings, [['app/']]);
  listings.length = 0;
  assert.deepEqual(pairedTestsFor([COPY_SOURCE, 'common/route.ts'], opts), {
    copy: [SNAPSHOT_TEST, COPY_TEST, SECOND_COPY_TEST],
  });
  assert.deepEqual(listings, [['app/']]);
});

test('config load rejects both selectors, neither selector and an invalid testMatch regex', () => {
  const dir = mkdtempSync(join(tmpdir(), 'npt-test-match-'));
  try {
    for (const [row, error] of [
      [{ ...COPY_ROW, test: COPY_TEST }, ' must have exactly one of test or testMatch'],
      [{ roots: COPY_ROW.roots }, ' must have exactly one of test or testMatch'],
      [{ ...COPY_ROW, testMatch: '(' }, '\\.testMatch does not compile'],
    ]) {
      const suite = { ...COPY_SUITE, folderTests: [row] };
      writeFileSync(
        join(dir, 'coord.config.json'),
        JSON.stringify({ pushTests: { suites: [suite] } }),
      );
      assert.throws(() => loadPushTestsConfig(dir), {
        message: new RegExp('^pushTests config: suite copy: folderTests\\[0\\]' + error),
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('folderTestsFor needs a file listing only when a testMatch row hits', () => {
  const suites = [COPY_SUITE];
  const { listFiles } = fakeTree([COPY_TEST, SECOND_COPY_TEST, SNAPSHOT_TEST]);
  assert.deepEqual(folderTestsFor([COPY_SOURCE], { suites, listFiles }), {
    copy: [COPY_TEST, SECOND_COPY_TEST],
  });
  assert.deepEqual(folderTestsFor(['docs/a.md'], { suites }), { copy: [] });
  assert.throws(
    () => folderTestsFor([COPY_SOURCE], { suites }),
    /suite copy: folderTests\[0\]\.testMatch requires repoRoot or listFiles/,
  );
});

test('a vitest snapshot selects its own test when it exists', () => {
  const suites = [COPY_SUITE];
  assert.deepEqual(pairedTestsFor([SNAPSHOT], { suites, ...fakeTree([SNAPSHOT_TEST]) }), {
    copy: [SNAPSHOT_TEST],
  });
  assert.deepEqual(pairedTestsFor([SNAPSHOT], { suites, ...fakeTree([]) }), { copy: [] });
});

test('a tested deploy skips both the copy-holding tests and the snapshot pair (plan 7149)', () => {
  assert.deepEqual(
    pairedTestsFor([COPY_SOURCE, SNAPSHOT], {
      suites: [COPY_SUITE],
      ...fakeTree([COPY_TEST, SNAPSHOT_TEST]),
      folderTests: false,
    }),
    { copy: [] },
  );
});

test('folderTests: a listed test missing on disk stays selected, so its run prints red, never silence', () => {
  const sel = pairedTestsFor(['backend/scripts/x.py'], {
    suites: FOLDER_SUITES,
    repoRoot: '/nowhere',
    ...fakeTree([SE]),
  });
  assert.deepEqual(sel.pytest, [REG, SE]);
});

test('folderTests: a root spelled without its trailing slash never matches a sibling folder', () => {
  const suite = normalizeSuite({
    name: 'p',
    family: 'pytest',
    roots: ['backend/scripts'],
    testPattern: '^backend/scripts/(.*/)?(test_[^/]*|[^/]*_test)\\.py$',
    run: ['python', '{files}'],
    folderTests: [{ test: REG, roots: ['backend/scripts'] }],
  });
  const pick = (f) =>
    pairedTestsFor([f], { suites: [suite], repoRoot: '/nowhere', ...fakeTree([REG]) }).p;
  assert.deepEqual(pick('backend/scripts-old/new.py'), []);
  assert.deepEqual(pick('backend/scripts/new.py'), [REG]);
});

test('a root of `./` (empty once normalized) still covers the whole repo', () => {
  const suite = normalizeSuite({
    name: 'b',
    family: 'node-test',
    roots: ['./'],
    testPattern: '\\.test\\.mjs$',
    run: ['node', '--test', '{files}'],
  });
  const sel = pairedTestsFor(['tools/a.mjs'], {
    suites: [suite],
    repoRoot: '/nowhere',
    ...fakeTree(['tools/a.test.mjs']),
  });
  assert.deepEqual(sel.b, ['tools/a.test.mjs']);
});

test('folderTests: a listed test under the suite exclude fails config load, never drops silently', () => {
  assert.throws(
    () =>
      normalizeSuite({
        name: 'f',
        family: 'vitest-beside',
        roots: ['frontend/'],
        exclude: ['frontend/src/lib/'],
        testPattern: '^frontend/src/.*\\.test\\.tsx?$',
        run: ['vitest', '{files}'],
        folderTests: [{ test: GATE, roots: ['frontend/src/'] }],
      }),
    /folderTests\[0\]\.test is under the suite's exclude/,
  );
});

test('roots `.`, `./` and `/` all mean the whole repo', () => {
  for (const root of ['.', './', '/']) {
    const suite = normalizeSuite({
      name: 'n',
      family: 'node-test',
      roots: [root],
      testPattern: '\\.test\\.mjs$',
      run: ['node', '{files}'],
    });
    const sel = pairedTestsFor(['tools/a.mjs'], {
      suites: [suite],
      repoRoot: '/nowhere',
      ...fakeTree(['tools/a.test.mjs']),
    });
    assert.deepEqual(sel.n, ['tools/a.test.mjs'], `root ${root}`);
  }
});

test('an empty or whole-repo exclude entry fails config load', () => {
  for (const bad of ['', '.', './', '/']) {
    assert.throws(
      () =>
        normalizeSuite({
          name: 'x',
          family: 'node-test',
          roots: ['scripts/'],
          exclude: [bad],
          testPattern: '\\.test\\.mjs$',
          run: ['node', '{files}'],
        }),
      /exclude entries must be paths below the repo root/,
      `exclude ${JSON.stringify(bad)}`,
    );
  }
});

test("THIS repo's pushTests block runs the wall predicate pin test when the shared wall table is pushed, and nothing else (plan 8135)", (t) => {
  const repoRoot = repoRootFrom(import.meta.dirname);
  // Plan 8122 added a row to this table and nothing ran the predicate's version pin until the
  // daily full suite (plan 8135): the table feeds `_render_integrity._CHALLENGE_PAGE_RE`.
  const WALLS = 'backend/data/price-pipeline/render-walls.json'; // project-word-ok: this repo's real shared wall table; the test pins this repo's own pushTests block and skips only in a checkout without the table
  const PIN = 'backend/scripts/price-pipeline/test_render_store_read.py'; // project-word-ok: this repo's real wall predicate pin test
  if (!existsSync(join(repoRoot, WALLS))) {
    t.skip('this checkout has no shared wall table');
    return;
  }
  // Where the table exists, a missing or empty pushTests block is a failure, never a skip: the
  // pin test would silently stop running on a table change (plan 8135 review wgh6ml / eb0531).
  const config = loadPushTestsConfig(repoRoot);
  assert.ok(config.suites.length > 0, 'coord.config.json configures no pushTests suites');
  const sel = pairedTestsFor([WALLS], { suites: config.suites, repoRoot });
  assert.deepEqual(sel['pytest-backend-scripts'], [PIN]);
  for (const [suite, files] of Object.entries(sel)) {
    if (suite === 'pytest-backend-scripts') continue;
    assert.deepEqual(files, [], `suite ${suite} selects nothing for the wall table`);
  }
});
