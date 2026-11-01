import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { guard } from './pre-yield-guard.mjs';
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
