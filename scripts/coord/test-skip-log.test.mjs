import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// plan 4669: new-file justification — name-paired coverage for the genuinely new skip-log module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import {
  SKIP_LOG_REL,
  appendSkipEntries,
  isSkipped,
  mergeSkipEntries,
  parseSkipLog,
  pruneSkipEntries,
  readSkipLog,
  serializeSkipLog,
  skipKey,
  skipLogPath,
  skippedTests,
} from './test-skip-log.mjs';

const mkdtempSync = trackedMkdtempSync();
const repo = () => {
  const r = mkdtempSync(join(tmpdir(), 'skip-log-'));
  mkdirSync(join(r, 'scripts/coord'), { recursive: true });
  return r;
};
const entry = (over = {}) => ({
  test: 'scripts/a.test.mjs',
  suite: 'battery',
  kind: 'flaky',
  firstSeen: '2026-10-01T00:00:00.000Z',
  lastSeen: '2026-10-01T00:00:00.000Z',
  sha: 'abc',
  plan: '4669',
  evidence: 'timeout',
  ...over,
});
// A stand-in coordWrite: runs `mutate` against a reader over `tipText` (the log as it stands on
// the tip; null = absent) and keeps what it would publish.
const fakeCoord = (tipText = null) => {
  const calls = [];
  const fn = (root, opts) => {
    const reader = { read: (p) => (p === SKIP_LOG_REL ? tipText : null) };
    const changes = opts.mutate(reader);
    calls.push({ root, opts, changes, reader });
    return { attempts: 1, sha: 'abc' };
  };
  return { fn, calls };
};

test('parse/serialize round-trip', () => {
  const log = [entry()];
  assert.deepEqual(parseSkipLog(serializeSkipLog(log), 'p'), log);
  assert.equal(serializeSkipLog([]), '[]\n');
});

test('missing file reads as empty', () => {
  assert.deepEqual(readSkipLog(repo()), []);
});

test('malformed file throws naming the path', () => {
  const r = repo();
  writeFileSync(skipLogPath(r), '{nope');
  assert.throws(
    () => readSkipLog(r),
    (e) => e.message.includes(skipLogPath(r)),
  );
  writeFileSync(skipLogPath(r), '{}');
  assert.throws(() => readSkipLog(r), /array/);
  writeFileSync(skipLogPath(r), JSON.stringify([{ suite: 'battery' }]));
  assert.throws(() => readSkipLog(r), /missing test/);
});

test('idempotent merge keeps firstSeen, bumps lastSeen, updates kind', () => {
  const once = mergeSkipEntries([], [entry()]);
  const twice = mergeSkipEntries(once, [
    entry({
      kind: 'master-red',
      firstSeen: undefined,
      lastSeen: '2026-10-05T00:00:00.000Z',
      sha: 'def',
    }),
  ]);
  assert.equal(twice.length, 1);
  assert.equal(twice[0].firstSeen, '2026-10-01T00:00:00.000Z');
  assert.equal(twice[0].lastSeen, '2026-10-05T00:00:00.000Z');
  assert.equal(twice[0].kind, 'master-red');
  assert.equal(twice[0].sha, 'def');
});

test('same entry twice yields one entry', () => {
  assert.equal(mergeSkipEntries(mergeSkipEntries([], [entry()]), [entry()]).length, 1);
});

test('new key gets firstSeen=lastSeen=now and output is sorted', () => {
  const out = mergeSkipEntries(
    [],
    [
      entry({ firstSeen: undefined, lastSeen: undefined, test: 'z.mjs' }),
      entry({ suite: 'pytest', test: 'b.py' }),
    ],
    { now: 'NOW' },
  );
  assert.deepEqual(out.map(skipKey), ['battery:z.mjs', 'pytest:b.py']);
  assert.equal(out[0].firstSeen, 'NOW');
  assert.equal(out[0].lastSeen, 'NOW');
});

test('unknown suite / kind / missing test throw', () => {
  assert.throws(() => mergeSkipEntries([], [entry({ suite: 'nope' })]), /unknown suite/);
  assert.throws(() => mergeSkipEntries([], [entry({ kind: 'nope' })]), /unknown kind/);
  assert.throws(() => mergeSkipEntries([], [entry({ test: '' })]), /missing test/);
});

test('shared suite entries can be merged and found', () => {
  const vitest = entry({ suite: 'vitest-shared', test: 'shared/src/__tests__/a.test.ts' });
  const node = entry({ suite: 'node-test-shared', test: 'shared/scripts/b.test.mjs' });
  const log = mergeSkipEntries([], [vitest, node]);
  assert.ok(isSkipped(log, vitest.suite, vitest.test));
  assert.ok(isSkipped(log, node.suite, node.test));
});

test('isSkipped / skippedTests normalize backslashes', () => {
  const log = mergeSkipEntries([], [entry({ test: 'scripts\\a.test.mjs' })]);
  assert.ok(isSkipped(log, 'battery', 'scripts/a.test.mjs'));
  assert.ok(isSkipped(log, 'battery', 'scripts\\a.test.mjs'));
  assert.ok(!isSkipped(log, 'pytest', 'scripts/a.test.mjs'));
  assert.deepEqual(skippedTests(log, 'battery'), ['scripts/a.test.mjs']);
});

test('appendSkipEntries calls injected coordWrite; mutate reads the tip it is given', () => {
  const r = repo();
  const { fn, calls } = fakeCoord();
  appendSkipEntries(r, [entry()], { coordWrite: fn });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].opts.relPaths, [SKIP_LOG_REL]);
  assert.equal(calls[0].opts.tool, 'test-skip-log');
  assert.match(calls[0].opts.message, /^chore\(test-skip-log\): log 1 entry \(4669\)$/);
  assert.deepEqual(Object.keys(calls[0].changes), [SKIP_LOG_REL]);
  // a concurrent writer lands a different entry: the next attempt's tip carries it
  const tip = serializeSkipLog(mergeSkipEntries([], [entry({ test: 'other.mjs' })]));
  const out = calls[0].opts.mutate({ read: () => tip });
  assert.deepEqual(parseSkipLog(out[SKIP_LOG_REL], 'p').map(skipKey), [
    'battery:other.mjs',
    'battery:scripts/a.test.mjs',
  ]);
});

test('empty append/prune do not call coordWrite', () => {
  const { fn, calls } = fakeCoord();
  assert.deepEqual(appendSkipEntries(repo(), [], { coordWrite: fn }), { noop: true });
  assert.deepEqual(pruneSkipEntries(repo(), [], { coordWrite: fn }), { noop: true });
  assert.equal(calls.length, 0);
});

test('prune removes only the named keys', () => {
  const tip = serializeSkipLog(mergeSkipEntries([], [entry(), entry({ test: 'keep.mjs' })]));
  const { fn, calls } = fakeCoord(tip);
  pruneSkipEntries(repo(), ['battery:scripts/a.test.mjs'], { coordWrite: fn });
  assert.match(calls[0].opts.message, /prune 1 green entry/);
  assert.deepEqual(parseSkipLog(calls[0].changes[SKIP_LOG_REL], 'p').map(skipKey), [
    'battery:keep.mjs',
  ]);
});

// plan 5400: through the real coordWrite against a scratch origin - the write lands on
// origin/master as one commit, read from the tip (not the clone's disk), clone untouched.
test('real coordWrite: append then prune land on origin/master from a clone with no checkout churn', () => {
  const root = mkdtempSync(join(tmpdir(), 'skip-log-e2e-'));
  const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
  const origin = join(root, 'origin.git');
  const clone = join(root, 'clone');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  execFileSync('git', ['clone', '-q', origin, clone]);
  g(clone, 'config', 'user.email', 't@t.t');
  g(clone, 'config', 'user.name', 't');
  g(clone, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(clone, 'scripts/coord'), { recursive: true });
  writeFileSync(join(clone, SKIP_LOG_REL), serializeSkipLog(mergeSkipEntries([], [entry()])));
  g(clone, 'add', '-A');
  g(clone, 'commit', '-qm', 'init');
  g(clone, 'push', '-q', 'origin', 'master');
  const head = g(clone, 'rev-parse', 'HEAD').trim();
  const onOrigin = () => parseSkipLog(g(clone, 'show', `origin/master:${SKIP_LOG_REL}`), 'p');

  const cli = (entries) => {
    const json = join(root, 'entries.json');
    writeFileSync(json, JSON.stringify(entries));
    return spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'test-skip-log.mjs'), 'append', '--repo', clone, '--json', json],
      { encoding: 'utf8' },
    );
  };
  for (const plan of [undefined, '', 'not-a-plan', 0, -1, 1.5]) {
    const missing = cli([entry({ kind: 'master-red', plan })]);
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /master-red.*plan/);
  }
  const owned = cli([entry({ kind: 'master-red', plan: '5828' })]);
  assert.equal(owned.status, 0, owned.stderr);
  const flaky = cli([entry({ kind: 'flaky', plan: undefined })]);
  assert.equal(flaky.status, 0, flaky.stderr);

  const appended = appendSkipEntries(clone, [entry({ test: 'new.mjs' })]);
  assert.ok(appended.sha && !appended.noop);
  assert.deepEqual(onOrigin().map(skipKey), ['battery:new.mjs', 'battery:scripts/a.test.mjs']);
  assert.match(g(clone, 'log', '-1', '--format=%B', 'origin/master'), /Coord-Write: test-skip-log/);

  const pruned = pruneSkipEntries(clone, ['battery:scripts/a.test.mjs']);
  assert.ok(pruned.sha && !pruned.noop);
  assert.deepEqual(onOrigin().map(skipKey), ['battery:new.mjs']);
  // pruning what is already gone changes nothing: a clean no-op, no empty commit
  assert.equal(pruneSkipEntries(clone, ['battery:scripts/a.test.mjs']).noop, true);

  assert.equal(g(clone, 'rev-parse', 'HEAD').trim(), head, 'the clone checkout never moved');
  assert.equal(g(clone, 'status', '--porcelain').trim(), '', 'and carries no dirt');
});
