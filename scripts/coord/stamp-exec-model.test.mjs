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
    [['1000', 'sol', '--why-yours', 'a legal risk'], 'requires --move'],
    [['1000', 'sol', '--spec-review', 'sha', '--provenance', 'model/typo'], 'invalid --provenance'],
    [['1000', 'sol', '--spec-review'], 'missing its value'],
    [['1000', 'sol', '--cloud-exec', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--env', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--move', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--blocked-by', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--unblock', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--reason', '--dry'], 'flag-shaped'],
    [['1000', 'sol', '--typo'], 'unknown flag'],
    [['--help'], 'unknown flag'],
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

// --- plan 5896: the plan tools tell the truth -----------------------------------------------
import {
  readFileSync as readFixtureFile,
  rmSync as rmFixtureFile,
  writeFileSync as writeFixtureFile,
} from 'node:fs';
import { join as joinFixture } from 'node:path';
import {
  stubProseBody,
  DEFAULT_BODY,
  withVetappMutationBanner,
} from '../test-helpers/stamp-exec-model-fixtures.mjs';

// S3 + task 5: a stub parked in waiting-operator/ is stamped and routed to ready/ in ONE call,
// judged against the --move target; ready/ holds no file at all (plan 5400 Phase 2: no git mv).
test('stamp-exec-model: a stub in waiting-operator/ is spec-stamped and moved to an EMPTY ready/ in one call (plan 5896 S3)', () => {
  const repo = withVetappMutationBanner(
    makeIsolatedRepo({ startFolder: 'waiting-operator', body: stubProseBody() }),
  );
  try {
    rmFixtureFile(joinFixture(repo.dir, 'docs/superpowers/plans/ready/.gitkeep'));
    repo.g('add', '-A');
    repo.g('commit', '-qm', 'empty ready/');
    repo.g('push', '-q', 'origin', 'master');
    assert.equal(
      repo.g('ls-tree', '--name-only', 'origin/master', 'docs/superpowers/plans/ready/'),
      '',
    );
    const r = runTool(
      repo.dir,
      [
        '1000',
        'claude',
        '--spec-review',
        'abc1234',
        '--provenance',
        'test/high',
        '--move',
        'ready',
      ],
      repo.toolPath('stamp-exec-model.mjs'),
    );
    assert.equal(r.code, 0, r.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    const after = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(after, /^stage: specced$/m);
    assert.match(after, /^\*\*Status:\*\* 📋 READY/m);
    assert.doesNotMatch(after, /STUB/);
  } finally {
    repo.cleanup();
  }
});

// plan 8627: the combined form writes the three lines a park for the operator needs.
test('8627: the combined --move into waiting-operator/ takes the three --why flags', () => {
  const repo = withVetappMutationBanner(makeIsolatedRepo({ body: DEFAULT_BODY }));
  try {
    const configPath = joinFixture(repo.dir, 'coord.config.json');
    const config = JSON.parse(readFixtureFile(configPath, 'utf8'));
    writeFixtureFile(configPath, JSON.stringify({ ...config, requireWhySection: true }));
    repo.g('commit', '-aqm', 'plan 8627 test fixture: requireWhySection');
    repo.g('push', '-q', 'origin', 'master');
    const park = (...why) =>
      runTool(
        repo.dir,
        [
          ...['1000', 'claude', '--move', 'waiting-operator'],
          ...['--blocked-by', '[axis: policy] which one'],
          ...['--unblock', 'decision', ...why],
        ],
        repo.toolPath('stamp-exec-model.mjs'),
      );
    const without = park();
    assert.notEqual(without.code, 0, without.stdout);
    assert.match(without.stderr, /Why it is yours[\s\S]*--why-yours/);
    const partial = park('--why-yours', 'a legal risk');
    assert.equal(partial.code, 2, partial.stderr);
    assert.match(partial.stderr, /all three or none/);
    const ok = park(
      ...['--why-yours', 'a legal risk', '--why-you-do', 'say yes', '--why-then', 'it is built'],
    );
    assert.equal(ok.code, 0, ok.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('show', 'origin/master:docs/superpowers/plans/waiting-operator/1000-Other-foo.md'),
      /## Why this waits for you\n\n\*\*Why it is yours:\*\* a legal risk/,
    );
  } finally {
    repo.cleanup();
  }
});

// S4: the combined form forwards --claude-dir-ok / --husky-ok to the folded cloud-exec axis.
test('stamp-exec-model: the combined --cloud-exec form forwards --claude-dir-ok and --husky-ok (plan 5896 S4)', () => {
  const body = DEFAULT_BODY.replace(
    'Body.',
    'Edits `.claude/settings.json` and `.husky/pre-push`.',
  );
  const repo = makeIsolatedRepo({ body });
  try {
    const tool = repo.toolPath('stamp-exec-model.mjs');
    const refused = runTool(repo.dir, ['1000', 'claude', '--cloud-exec', 'true'], tool);
    assert.notEqual(refused.code, 0, refused.stdout);
    assert.match(refused.stderr, /REFUSING cloudExec: true/);
    const r = runTool(
      repo.dir,
      [
        '1000',
        'claude',
        '--cloud-exec',
        'true',
        '--claude-dir-ok',
        'operator runs it attended',
        '--husky-ok',
        'operator runs it attended',
      ],
      tool,
    );
    assert.equal(r.code, 0, r.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    const after = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(after, /^cloudExec: true$/m);
    assert.match(after, /operator runs it attended/);
    const bare = runTool(repo.dir, ['1000', 'claude', '--claude-dir-ok', 'why'], tool);
    assert.equal(bare.code, 2);
    assert.match(bare.stderr, /--claude-dir-ok requires --cloud-exec/);
  } finally {
    repo.cleanup();
  }
});

test('drafts cannot receive a review stamp even for a mechanical exemption', (t) => {
  const repo = makeIsolatedRepo({ startFolder: 'drafts', body: stubProseBody() });
  t.after(() => repo.cleanup());
  const run = (...flags) =>
    runTool(repo.dir, ['1000', 'sol', ...flags], repo.toolPath('stamp-exec-model.mjs'));
  const refused = run('--spec-review', 'exempt-mechanical');
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /still being discussed/);
  const ordinary = run('--dry');
  assert.equal(ordinary.code, 0, ordinary.stderr);
});
