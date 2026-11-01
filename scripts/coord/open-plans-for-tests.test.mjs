import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// plan 4392 T-D1. New test file because open-plans-for-tests.mjs is a genuinely new module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { matchPlans, needlesFor, formatHit, run } from './open-plans-for-tests.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const REPLAY = 'backend/tests/price-resolver.test.ts';
const P = 'docs/superpowers/plans/';

test('needlesFor expands a suite:test id to the id, test part and file part', () => {
  assert.deepEqual(needlesFor('pytest:backend/scripts/t.py::test_x'), [
    'pytest:backend/scripts/t.py::test_x',
    'backend/scripts/t.py::test_x',
    'backend/scripts/t.py',
  ]);
  assert.deepEqual(needlesFor('a\\b.test.ts'), ['a/b.test.ts']);
});

test('matchPlans: in-progress body naming the file is a hit, formatted id folder slug', () => {
  const plans = [
    { path: `${P}in-progress/4654-Infra-price-resolver-tests.md`, body: `fixes ${REPLAY} pins` },
    { path: `${P}ready/4700-Other-thing.md`, body: 'nothing relevant' },
  ];
  const hits = matchPlans(plans, [REPLAY]);
  assert.deepEqual(hits.map(formatHit), ['4654 in-progress Infra-price-resolver-tests']);
});

test('matchPlans: no hit and non-plan paths are ignored', () => {
  const plans = [
    { path: `${P}ready/4700-Other.md`, body: 'x' },
    { path: `${P}FOG.md`, body: REPLAY },
  ];
  assert.deepEqual(matchPlans(plans, [REPLAY]), []);
});

test('matchPlans: a skip-log id matches on its file part', () => {
  const plans = [{ path: `${P}waiting-grill/4800-Q-x.md`, body: `see ${REPLAY}` }];
  assert.equal(matchPlans(plans, [`vitest-backend:${REPLAY}`]).length, 1);
});

function sh(cwd, args, date) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}),
    },
  });
  assert.equal(r.status, 0, r.stderr);
}

test('integration: active lanes only, even for a plan archived in the last hour, exit codes', () => {
  const root = mkdtempSync(join(tmpdir(), 'open-plans-'));
  sh(root, ['init', '-q']);
  const add = (rel, body, date) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), body);
    sh(root, ['add', '.']);
    sh(root, ['commit', '-q', '-m', rel], date);
  };
  add(`${P}in-progress/4654-Infra-live.md`, REPLAY, '2026-10-09T10:00:00Z');
  add(`${P}archive/4000-Old-done.md`, REPLAY, '2026-09-01T10:00:00Z');
  const archivedOnly = 'backend/tests/still-red.test.ts';
  add(`${P}archive/4601-Fresh-done.md`, `${REPLAY}\n${archivedOnly}`, new Date().toISOString());
  const lines = [];
  const code = run(['--ref', 'HEAD', '--repo', root, REPLAY], { out: (l) => lines.push(l) });
  assert.equal(code, 0);
  assert.deepEqual(lines, ['4654 in-progress Infra-live']);
  const archivedLines = [];
  assert.equal(
    run(['--ref', 'HEAD', '--repo', root, archivedOnly], { out: (l) => archivedLines.push(l) }),
    1,
  );
  assert.deepEqual(archivedLines, []);
  assert.equal(run(['--ref', 'HEAD', '--repo', root, 'nope/none.test.ts'], { out: () => {} }), 1);
  assert.equal(run([], { err: () => {} }), 2);
  assert.equal(run(['--bogus', 'x'], { err: () => {} }), 2);
});
