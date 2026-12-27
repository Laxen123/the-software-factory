// New test FILE justification (CLAUDE.md § "A new `scripts/*.test.mjs` FILE requires a one-line
// justification"): the name-pair of a genuinely new module, scripts/coord/push-tests-runner.mjs
// (plan 5282).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeSuite } from './name-paired-tests.mjs';
import {
  FAIL,
  NOT_RUN,
  PASS,
  batchFiles,
  createVitestParser,
  expandRun,
  main,
  parsePytestFailures,
  parseTapFailures,
  resolveWall,
  runPushTests,
  suiteResult,
  telemetryRow,
  testChildEnv,
} from './push-tests-runner.mjs';
import { summarizeTelemetry } from './gate-rerun-report.mjs';

test('resolveWall preserves CLI and configured limits outside Codex Cloud', () => {
  assert.equal(resolveWall({ cliWall: 5, wallSeconds: 1200, env: {} }), 5);
  const options = { wallSeconds: 1200, noWallEnv: ['CLAUDE_CODE_REMOTE'] };
  const claudeCloud = { CLAUDE_CODE_REMOTE: 'true' };
  assert.equal(resolveWall({ ...options, cliWall: 5, env: claudeCloud }), 5);
  assert.equal(resolveWall({ ...options, env: claudeCloud }), 0);
  assert.equal(
    resolveWall({ wallSeconds: 1200, noWallEnv: ['REMOTE'], env: { REMOTE: 'true' } }),
    0,
  );
  for (const v of ['1', '0', 'false', 'no', 'yes', 'TRUE'])
    assert.equal(
      resolveWall({ wallSeconds: 1200, noWallEnv: ['REMOTE'], env: { REMOTE: v } }),
      1200,
      v,
    );
  assert.equal(
    resolveWall({ wallSeconds: 1200, noWallEnv: ['REMOTE'], env: { REMOTE: '' } }),
    1200,
  );
  assert.equal(resolveWall({ wallSeconds: 0, env: {} }), 0);
});

test('resolveWall disables the timeout in Codex Cloud even with an explicit CLI value', () => {
  const env = { VETAPP_CODEX_CLOUD: 'vetapp-v2' };
  assert.equal(resolveWall({ wallSeconds: 1200, env }), 0);
  assert.equal(resolveWall({ cliWall: 5, wallSeconds: 1200, env }), 0);
});

test('expandRun spreads the files at the placeholder', () => {
  assert.deepEqual(expandRun(['node', '--test', '{files}', '-x'], ['a', 'b']), [
    'node',
    '--test',
    'a',
    'b',
    '-x',
  ]);
});

test('parseTapFailures reads top-level and nested not-ok lines, deduped', () => {
  const tap =
    'ok 1 - fine\n# Subtest: g\n    not ok 1 - inner # TODO\nnot ok 2 - g\nnot ok 2 - g\n';
  assert.deepEqual(parseTapFailures(tap), ['inner', 'g']);
});

test('parsePytestFailures reads FAILED and ERROR summary lines', () => {
  const out =
    'x\nFAILED backend/scripts/tests/test_a.py::test_one - AssertionError\nERROR backend/scripts/tests/test_a.py::test_two\n';
  assert.deepEqual(parsePytestFailures(out), ['test_one', 'test_two']);
});

test('createVitestParser: per-file lines stream in, failures attach, ANSI and project labels ignored', () => {
  const p = createVitestParser('frontend');
  p.push(' \u001b[32m✓\u001b[39m |unit| src/a.test.ts (2 tests) 3ms\n');
  p.push(' ❯ src/b.test.tsx (2 tests | 1 failed) 9ms\n   × grp > fails here 8ms\n');
  p.push('   ✓ grp > ok 0ms\n');
  assert.equal(p.results.get('frontend/src/a.test.ts').result, PASS);
  assert.equal(p.results.get('frontend/src/b.test.tsx').result, FAIL);
  assert.deepEqual(p.results.get('frontend/src/b.test.tsx').failures, ['grp > fails here']);
  p.push(' FAIL  src/c.test.ts > collect error\n');
  p.end();
  assert.equal(p.results.get('frontend/src/c.test.ts').result, FAIL);
});

test('batchFiles keeps each batch under the limit', () => {
  const b = batchFiles(['aaaa', 'bbbb', 'cccc'], 10);
  assert.deepEqual(b, [['aaaa', 'bbbb'], ['cccc']]);
});

test('testChildEnv drops the repo selectors, the outer test context and the land/queue names', () => {
  const env = testChildEnv({
    GIT_DIR: 'x',
    git_index_file: 'y',
    GIT_CONFIG_COUNT: '1',
    PATH: 'p',
    NODE_TEST_CONTEXT: 'child-v8',
    LANDING_QUEUE_HEAD: 'slug',
    GATE_LEDGER_KEY: 'k',
  });
  assert.deepEqual(env, { GIT_CONFIG_COUNT: '1', PATH: 'p' });
});

test('test children resolve copied-script dependencies from the executing repository on each platform', () => {
  const repoRoot = join(tmpdir(), 'fixture executing repository');
  for (const [platform, separator] of [
    ['win32', ';'],
    ['linux', ':'],
  ]) {
    const env = testChildEnv(
      { node_path: ['custom-one', 'custom-two'].join(separator), NODE_TEST_CONTEXT: 'outer' },
      { repoRoot, platform },
    );
    assert.equal(
      env.NODE_PATH,
      [join(repoRoot, 'node_modules'), 'custom-one', 'custom-two'].join(separator),
    );
    assert.equal(env.node_path, undefined);
    assert.equal(env.NODE_TEST_CONTEXT, undefined);
  }
});

test('telemetry rows parse in gate-rerun-report (same format as the hook)', () => {
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const rows = [
    telemetryRow({
      ts,
      branch: 'worktree-x',
      gate: 'scripts-battery',
      result: FAIL,
      durS: 12,
      sel: 3,
      failed: ['a.test.mjs', 'b c.mjs'],
      sha: 'abc123abc123',
      trigger: 'session',
      notRun: 1,
    }),
    telemetryRow({
      ts,
      branch: 'worktree-x',
      gate: 'pytest-backend-scripts',
      result: NOT_RUN,
      durS: 0,
      sel: 1,
      trigger: 'session',
    }),
  ].join('\n');
  const r = summarizeTelemetry(rows, { days: 1 });
  assert.equal(r.malformedLines, 0);
  assert.equal(r.byTrigger.session.rows, 2);
});

test('suiteResult: any red is fail, else any not-run is not-run, else pass', () => {
  assert.equal(suiteResult([{ result: PASS }, { result: NOT_RUN }]), NOT_RUN);
  assert.equal(suiteResult([{ result: NOT_RUN }, { result: FAIL }]), FAIL);
  assert.equal(suiteResult([{ result: PASS }]), PASS);
});

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ptr-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  return dir;
}

test('runPushTests: per-file suite — pass, red with names, and the wall marks the rest not-run', async () => {
  const dir = tempRepo();
  try {
    const t = (name, body) => writeFileSync(join(dir, 'scripts', name), body);
    t('a.test.mjs', "import {test} from 'node:test'; test('ok', () => {});\n");
    t(
      'b.test.mjs',
      "import {test} from 'node:test'; import a from 'node:assert'; test('breaks', () => a.equal(1, 2));\n",
    );
    t(
      'c.test.mjs',
      "import {test} from 'node:test'; test('slow', () => new Promise((r) => setTimeout(r, 60000)));\n",
    );
    const suite = normalizeSuite({
      name: 'scripts-battery',
      family: 'node-test',
      roots: ['scripts/'],
      testPattern: '^scripts/.*\\.test\\.mjs$',
      run: ['node', '--test', '--test-reporter=tap', '{files}'],
    });
    const lines = [];
    const started = Date.now();
    const report = await runPushTests({
      files: ['scripts/a.test.mjs', 'scripts/b.test.mjs', 'scripts/c.test.mjs'],
      repoRoot: dir,
      config: { suites: [suite] },
      wallSeconds: 20,
      log: (l) => lines.push(l),
      width: () => 3,
      telemetry: false,
      jsonPath: join(dir, 'out.json'),
    });
    assert.ok(Date.now() - started < 90000, 'the wall stopped the slow file');
    const byFile = Object.fromEntries(report.suites[0].files.map((f) => [f.file, f.result]));
    assert.deepEqual(byFile, {
      'scripts/a.test.mjs': PASS,
      'scripts/b.test.mjs': FAIL,
      'scripts/c.test.mjs': NOT_RUN,
    });
    assert.equal(report.wallHit, true);
    assert.deepEqual(report.reds, [
      { suite: 'scripts-battery', file: 'scripts/b.test.mjs', tests: ['breaks'] },
    ]);
    const text = lines.join('\n');
    assert.match(text, /fix now: /);
    assert.match(text, /file a plan: node scripts\/next-plan-id\.mjs claim /);
    assert.match(text, /not run, assumed green: scripts\/c\.test\.mjs/);
    const json = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
    assert.equal(json.wallSeconds, 20);
    assert.equal(json.reds.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runPushTests: a batch (vitest-shaped) suite keeps streamed results when the wall kills it', async () => {
  const dir = tempRepo();
  try {
    mkdirSync(join(dir, 'web', 'src'), { recursive: true });
    for (const n of ['a', 'b', 'c']) writeFileSync(join(dir, 'web', 'src', `${n}.test.ts`), '');
    const fake = join(dir, 'fake-vitest.mjs');
    writeFileSync(
      fake,
      "console.log(' ✓ src/a.test.ts (1 test) 1ms');\nconsole.log(' ❯ src/b.test.ts (1 test | 1 failed) 1ms');\nconsole.log('   × it broke 1ms');\nsetTimeout(() => {}, 60000);\n",
    );
    const suite = normalizeSuite({
      name: 'vitest-frontend-direct',
      family: 'vitest-beside',
      roots: ['web/'],
      testPattern: '^web/src/.*\\.test\\.ts$',
      cwd: 'web',
      run: ['node', fake, '{files}'],
    });
    const report = await runPushTests({
      files: ['web/src/a.test.ts', 'web/src/b.test.ts', 'web/src/c.test.ts'],
      repoRoot: dir,
      config: { suites: [suite] },
      wallSeconds: 3,
      log: () => {},
      telemetry: false,
    });
    const byFile = Object.fromEntries(report.suites[0].files.map((f) => [f.file, f.result]));
    assert.deepEqual(byFile, {
      'web/src/a.test.ts': PASS,
      'web/src/b.test.ts': FAIL,
      'web/src/c.test.ts': NOT_RUN,
    });
    assert.deepEqual(report.reds[0].tests, ['it broke']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runPushTests: a vitest batch child gets VITEST_SLOT_WORKERS recomputed, never inherited (plan 5310 S3)', async () => {
  const dir = tempRepo();
  try {
    mkdirSync(join(dir, 'web', 'src'), { recursive: true });
    writeFileSync(join(dir, 'web', 'src', 'a.test.ts'), '');
    const suite = normalizeSuite({
      name: 'vitest-frontend-direct',
      family: 'vitest-beside',
      roots: ['web/'],
      testPattern: '^web/src/.*\\.test\\.ts$',
      cwd: 'web',
      run: ['vitest', 'run', '{files}'],
    });
    const seen = [];
    await runPushTests({
      files: ['web/src/a.test.ts'],
      repoRoot: dir,
      config: { suites: [suite] },
      wallSeconds: 0,
      log: () => {},
      env: { PATH: process.env.PATH ?? '', VITEST_SLOT_WORKERS: '999' },
      spawnFn: (_argv, opts) => {
        seen.push(opts.env);
        throw new Error('recorded');
      },
      telemetry: false,
    });
    assert.equal(seen.length, 1);
    assert.match(seen[0].VITEST_SLOT_WORKERS, /^[1-9]\d*$/);
    assert.notEqual(seen[0].VITEST_SLOT_WORKERS, '999');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runPushTests --dry-run selects and runs nothing', async () => {
  const dir = tempRepo();
  try {
    writeFileSync(join(dir, 'scripts', 'a.test.mjs'), "throw new Error('must not run');\n");
    const suite = normalizeSuite({
      name: 's',
      family: 'node-test',
      roots: ['scripts/'],
      testPattern: '^scripts/.*\\.test\\.mjs$',
      run: ['node', '--test', '{files}'],
    });
    let spawned = 0;
    const report = await runPushTests({
      files: ['scripts/a.mjs'],
      repoRoot: dir,
      config: { suites: [suite] },
      wallSeconds: 0,
      dryRun: true,
      log: () => {},
      spawnFn: () => {
        spawned++;
        throw new Error('no');
      },
      telemetry: false,
    });
    assert.equal(spawned, 0);
    assert.deepEqual(
      report.suites[0].files.map((f) => f.file),
      ['scripts/a.test.mjs'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main always returns 0, even on a bad argument', async () => {
  assert.equal(await main(['--bogus']), 0);
  assert.equal(await main(['--wall', 'soon']), 0);
});

test('runPushTests --trigger deploy: same results, but the deploy command decides (no push wording)', async () => {
  const dir = tempRepo();
  try {
    writeFileSync(
      join(dir, 'scripts', 'b.test.mjs'),
      "import {test} from 'node:test'; import a from 'node:assert'; test('breaks', () => a.equal(1, 2));\n",
    );
    const suite = normalizeSuite({
      name: 'scripts-battery',
      family: 'node-test',
      roots: ['scripts/'],
      testPattern: '^scripts/.*\.test\.mjs$',
      run: ['node', '--test', '--test-reporter=tap', '{files}'],
    });
    const lines = [];
    const report = await runPushTests({
      files: ['scripts/b.test.mjs'],
      repoRoot: dir,
      config: { suites: [suite] },
      wallSeconds: 0,
      trigger: 'deploy',
      log: (l) => lines.push(l),
      width: () => 1,
      telemetry: false,
    });
    assert.equal(report.reds.length, 1);
    const text = lines.join('\n');
    assert.match(text, /deploy tests: RED scripts\/b\.test\.mjs/);
    assert.match(text, /the deploy command decides/);
    assert.doesNotMatch(text, /this push|fix now:|file a plan:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runPushTests: a folder test runs at push, never in a tested deploy (plan 6217 S2)', async () => {
  const dir = tempRepo();
  try {
    mkdirSync(join(dir, 'backend', 'scripts', '__tests__'), { recursive: true });
    const scan = 'backend/scripts/__tests__/test_scan.py';
    writeFileSync(join(dir, scan), 'def test_x():\n    pass\n');
    const suite = normalizeSuite({
      name: 'pytest-backend-scripts',
      family: 'pytest',
      roots: ['backend/scripts/'],
      testPattern: '^backend/scripts/(.*/)?(test_[^/]*|[^/]*_test)\\.py$',
      run: ['python', '-m', 'pytest', '{files}'],
      folderTests: [{ test: scan, roots: ['backend/scripts/'], match: '\\.py$' }],
    });
    const selected = async (trigger) => {
      const report = await runPushTests({
        files: ['backend/scripts/x.py'],
        repoRoot: dir,
        config: { suites: [suite] },
        wallSeconds: 0,
        trigger,
        dryRun: true,
        log: () => {},
        telemetry: false,
      });
      return report.suites[0].files.map((f) => f.file);
    };
    assert.deepEqual(await selected('session'), [scan]);
    assert.deepEqual(await selected('deploy'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
