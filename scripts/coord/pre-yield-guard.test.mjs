import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
  readFileSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { guard, statusRecords } from './pre-yield-guard.mjs';
import { withEnvVar } from '../test-helpers/with-env-var.mjs';
const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HUSKY: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'park-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'master');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.test');
  writeFileSync(join(dir, 'a.md'), 'base');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'base');
  return dir;
}

test('generated MAIN views are excluded while support files and session dirt remain visible', (t) => {
  const dir = fixture(t);
  writeFileSync(
    join(dir, 'coord.config.json'),
    JSON.stringify({
      handoffDir: 'docs/handoff',
      planStore: { authority: 'coord/plans' },
    }),
  );
  git(dir, 'add', 'coord.config.json');
  git(dir, 'commit', '-m', 'plans authority');
  for (const path of [
    'docs/superpowers/plans/ready/5450-Coord-x.md',
    'docs/handoff/board.md',
    'docs/superpowers/plans/archive/5450-Coord-x.md.tmp.123',
    'docs/handoff/board.md.tmp.456',
  ]) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), 'generated');
  }
  assert.equal(guard(dir, { log: () => {} }).dirty, false);
  for (const path of ['docs/superpowers/plans/FOG.md', 'docs/handoff/sessions/history.md']) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), 'human edit');
  }
  assert.deepEqual(guard(dir, { log: () => {} }).paths.sort(), [
    'docs/handoff/sessions/history.md',
    'docs/superpowers/plans/FOG.md',
  ]);
});
test('report leaves staged/unstaged state, HEAD and stash untouched', (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.md'), 'stage');
  git(dir, 'add', '.');
  writeFileSync(join(dir, 'a.md'), 'loose');
  const state = [
    git(dir, 'rev-parse', 'HEAD'),
    git(dir, 'diff', '--cached'),
    git(dir, 'diff'),
    git(dir, 'stash', 'list'),
  ];
  const r = guard(dir, { log: () => {} });
  assert.equal(r.mode, 'report');
  assert.deepEqual(
    [
      git(dir, 'rev-parse', 'HEAD'),
      git(dir, 'diff', '--cached'),
      git(dir, 'diff'),
      git(dir, 'stash', 'list'),
    ],
    state,
  );
});
test('explicit snapshot is create-only and captures working bytes using private index', (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.md'), 'stage');
  git(dir, 'add', '.');
  writeFileSync(join(dir, 'a.md'), 'loose');
  writeFileSync(join(dir, 'new name.md'), 'new');
  const staged = git(dir, 'diff', '--cached');
  const head = git(dir, 'rev-parse', 'HEAD');
  const options = {
    snapshot: true,
    slug: 'test',
    now: new Date('2026-10-28T00:00:00Z'),
    log: () => {},
  };
  // Pin Git's commit clock too: a second-boundary crossing must not change the snapshot SHA.
  withEnvVar(
    { GIT_AUTHOR_DATE: options.now.toISOString(), GIT_COMMITTER_DATE: options.now.toISOString() },
    () => {
      const r = guard(dir, options);
      assert.equal(r.mode, 'snapshot');
      assert.match(r.ref, /^refs\/heads\/coord\/parked\/test\//);
      assert.equal(git(dir, 'show', r.ref + ':a.md'), 'loose');
      assert.equal(git(dir, 'show', r.ref + ':new name.md'), 'new');
      assert.equal(git(dir, 'diff', '--cached'), staged);
      assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
      assert.throws(() => guard(dir, options));
      assert.equal(git(dir, 'rev-parse', r.ref), r.sha);
    },
  );
});
test('young dirt is report gated', (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'a.md'), 'fresh');
  assert.equal(guard(dir, { ageThresholdMs: 90000, log: () => {} }).skipped, 'too-fresh');
});

test('snapshot retains executable mode and deleted paths while leaving original index intact', (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, 'run.sh'), 'echo before');
  // Snapshot captures working-tree modes too; keep disk and index executable bits in agreement.
  chmodSync(join(dir, 'run.sh'), 0o755);
  git(dir, 'add', 'run.sh');
  git(dir, 'update-index', '--chmod=+x', 'run.sh');
  git(dir, 'commit', '-m', 'executable');
  writeFileSync(join(dir, 'run.sh'), 'echo after');
  unlinkSync(join(dir, 'a.md'));
  const index = git(dir, 'ls-files', '--stage');
  const status = git(dir, 'status', '--porcelain');
  const r = guard(dir, { snapshot: true, slug: 'modes', log: () => {} });
  assert.match(git(dir, 'ls-tree', r.ref, 'run.sh'), /^100755/);
  assert.equal(git(dir, 'ls-tree', r.ref, 'a.md'), '');
  assert.equal(git(dir, 'ls-files', '--stage'), index);
  assert.equal(git(dir, 'status', '--porcelain'), status);
});

// Plan 6928 cut 1: `--untracked-files=all` skips the index's untracked cache and took 18 s on
// MAIN; `normal` takes 1 s. The slow listing now runs only when `normal` folds a directory, and
// the guard reports exactly the records the slow listing gives, in the same order.
test('the all-files listing runs only for a folded directory, and the records match it exactly', (t) => {
  const dir = fixture(t);
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'docs', 'kept.md'), 'base');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'docs');
  const traceDir = mkdtempSync(join(tmpdir(), 'park-trace-'));
  t.after(() => rmSync(traceDir, { recursive: true, force: true }));
  const trace = join(traceDir, 'trace.txt');
  const allListing = () =>
    execFileSync(
      'git',
      ['-C', dir, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'],
      { encoding: 'utf8' },
    )
      .split('\0')
      .filter(Boolean);
  const run = () => {
    writeFileSync(trace, '');
    const out = withEnvVar({ GIT_TRACE: trace }, () => ({
      records: statusRecords(dir),
      paths: guard(dir, { log: () => {} }).paths,
    }));
    return { ...out, slow: /--untracked-files=all/.test(readFileSync(trace, 'utf8')) };
  };
  // Loose dirt only: an edit, a delete, a new file in a tracked folder and one at the root.
  writeFileSync(join(dir, 'a.md'), 'edit');
  unlinkSync(join(dir, 'docs', 'kept.md'));
  writeFileSync(join(dir, 'docs', 'new.md'), 'new');
  writeFileSync(join(dir, 'root new.md'), 'new');
  let r = run();
  assert.equal(r.slow, false, 'no folded directory: the all-files listing must not run');
  assert.deepEqual(r.records, allListing());
  assert.deepEqual(r.paths, ['a.md', 'docs/kept.md', 'docs/new.md', 'root new.md']);
  // A wholly untracked folder (nested files too) and a nested repository: `normal` folds both.
  mkdirSync(join(dir, 'newdir', 'sub'), { recursive: true });
  writeFileSync(join(dir, 'newdir', 'd.md'), 'new');
  writeFileSync(join(dir, 'newdir', 'sub', 'c.md'), 'new');
  mkdirSync(join(dir, 'nested'));
  git(join(dir, 'nested'), 'init', '-b', 'master');
  writeFileSync(join(dir, 'nested', 'n.md'), 'inner');
  r = run();
  assert.equal(r.slow, true, 'a folded directory needs the all-files listing');
  assert.deepEqual(r.records, allListing());
  assert.ok(r.paths.includes('newdir/d.md') && r.paths.includes('newdir/sub/c.md'));
  assert.ok(!r.paths.includes('newdir/'), 'the folded record never reaches the report');
});

// Plan 6928 cut 2: the hook finds its own checkout by parameter expansion instead of
// `dirname` + `pwd` in a subshell. It must still run from its own checkout whatever the
// session's folder, for a path written with either separator, and report the same message.
const HOOK = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'hooks',
  'park-master-dirt-on-stop.sh',
);
test('the Stop hook runs from its own checkout and reports aged dirt as one systemMessage', (t) => {
  const dir = fixture(t);
  const elsewhere = mkdtempSync(join(tmpdir(), 'park-cwd-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const runHook = (hookPath) =>
    spawnSync('bash', [hookPath], {
      cwd: elsewhere,
      encoding: 'utf8',
      env: { ...process.env, COORD_MAIN_DIR: dir },
    });
  const paths = [...new Set([HOOK, HOOK.replace(/\\/g, '/')])];
  for (const p of paths) {
    const clean = runHook(p);
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(clean.stdout, '', 'a clean MAIN says nothing');
  }
  writeFileSync(join(dir, 'aged.md'), 'left behind');
  const old = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(join(dir, 'aged.md'), old, old);
  for (const p of paths) {
    const r = runHook(p);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(Object.keys(JSON.parse(r.stdout)), ['systemMessage']);
    assert.equal(
      JSON.parse(r.stdout).systemMessage,
      'pre-yield-guard: aged MAIN dirt left in place (publish named doc paths with scripts/push-master.mjs):\n  "aged.md"',
    );
  }
});
