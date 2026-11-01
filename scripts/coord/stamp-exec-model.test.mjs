import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatStampSuccessLine,
  assertStampableStatus,
  VALID_EXEC_MODELS,
} from './stamp-exec-model.mjs';

test('VALID_EXEC_MODELS: accepts the current claude and sol lanes', () => {
  assert.deepEqual(new Set(VALID_EXEC_MODELS), new Set(['claude', 'sol']));
  assert.equal(VALID_EXEC_MODELS.length, 2);
});

test('assertStampableStatus: refuses in-progress/, passes other statuses', () => {
  assert.throws(
    () => assertStampableStatus('in-progress', '1000-Other-foo.md'),
    /refusing to stamp .* in-progress\//,
  );
  for (const s of [
    'pending-approval',
    'ready',
    'waiting-blocked',
    'waiting-operator',
    'waiting-date',
    'waiting-trip',
  ])
    assert.doesNotThrow(() => assertStampableStatus(s, '1000-Other-foo.md'));
});

test('formatStampSuccessLine: prints the verified short sha, with legacy fallback', () => {
  assert.equal(
    formatStampSuccessLine({ stampSha: '0123456789abcdef' }),
    ' — committed + pushed 0123456789a',
  );
  assert.equal(formatStampSuccessLine({}), ' — committed + pushed');
});

import { makeIsolatedRepo } from '../test-helpers/stamp-exec-model-fixtures.mjs';
import { runTool } from '../test-helpers/isolated-plan-repo.mjs';

test('ready stamp changes only execModel, with no file or execution branch rename', () => {
  const repo = makeIsolatedRepo();
  try {
    const rel = 'docs/superpowers/plans/ready/1000-Other-foo.md';
    const before = repo.g('show', `origin/master:${rel}`);
    repo.g('push', '-q', 'origin', 'HEAD:refs/heads/worktree-1000-Other-foo');
    const heads = repo.g('ls-remote', '--heads', 'origin', 'worktree-*');
    const dry = runTool(repo.dir, ['1000', 'sol', '--dry'], repo.toolPath('stamp-exec-model.mjs'));
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /set execModel: sol/);
    assert.doesNotMatch(dry.stdout, /git mv|lease-copy|execution branch|retire/);
    const real = runTool(repo.dir, ['1000', 'sol'], repo.toolPath('stamp-exec-model.mjs'));
    assert.equal(real.code, 0, real.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    const after = repo.g('show', `origin/master:${rel}`);
    assert.equal(after.replace(/^execModel: sol\n/m, ''), before.replace(/^execModel:.*\n/m, ''));
    assert.equal(repo.g('ls-remote', '--heads', 'origin', 'worktree-*'), heads);
    assert.doesNotMatch(real.stdout + real.stderr, /renamed to|execution branch/);
  } finally {
    repo.cleanup();
  }
});

// Strict argv refusals run before repository lookup or any write.
import { spawnSync as spawnStrictCli } from 'node:child_process';
import { fileURLToPath as strictCliPath } from 'node:url';
test('stamp-exec-model: strict grammar refuses malformed argv before writes', () => {
  const cases = [
    [['1000', 'sol', 'extra'], 'at most 2'],
    [['1000', 'sol', '--spec-review', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--spec-review', 'sha', '--provenance', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--provenance', 'model/high'], 'requires --spec-review'],
    [['1000', 'sol', '--env', 'full'], 'requires --cloud-exec'],
    [['1000', 'sol', '--reason', 'reason'], 'requires --cloud-exec'],
    [['1000', 'sol', '--blocked-by', 'plan 1'], 'requires --move'],
    [['1000', 'sol', '--unblock', 'manual'], 'requires --move'],
    [['1000', 'sol', '--spec-review', 'sha', '--provenance', 'model/typo'], 'invalid --provenance'],
    [['1000', 'sol', '--spec-review'], 'missing its value'],
    [['1000', 'sol', '--cloud-exec', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--env', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--move', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--blocked-by', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--unblock', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--reason', '--dry'], 'flag-shaped'],
  ];
  for (const [argv, message] of cases) {
    const result = spawnStrictCli(
      process.execPath,
      [strictCliPath(new URL('./stamp-exec-model.mjs', import.meta.url)), ...argv],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 2, `${JSON.stringify(argv)}: ${result.stderr}`);
    assert.ok(result.stderr.includes(message), `${JSON.stringify(argv)}: ${result.stderr}`);
    assert.ok(result.stderr.includes('usage:'), result.stderr);
  }
});
