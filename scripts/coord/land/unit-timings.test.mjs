import { scrubGitRepoSelectors } from '../child-env.mjs';
scrubGitRepoSelectors();
// name-pair of a genuinely new module (plan 5094)
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { trackedMkdtempSync } from '../../test-helpers/tracked-tmpdir.mjs';
const mkdtempSync = trackedMkdtempSync();
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { readTimings, recordReadings, TIMINGS_REF } from './unit-timings.mjs';
import { coordRef } from '../coord-refs.mjs';
function fakeGit({ reject = false, failure = false } = {}) {
  let doc = {};
  let pending;
  let pushes = 0;
  let tip = 'old';
  const gitImpl = (_cwd, args, opts = {}) => {
    switch (args[0]) {
      case 'fetch':
        return '';
      case 'for-each-ref':
        return tip;
      case 'show':
        return JSON.stringify(doc);
      case 'hash-object':
        pending = JSON.parse(opts.input);
        return 'blob';
      case 'mktree':
        return 'tree';
      case 'commit-tree':
        return 'commit';
      case 'update-ref':
        return '';
      case 'push':
        pushes++;
        if (failure) throw new Error('network down');
        if (reject && pushes === 1) {
          doc.rival = [{ seconds: 10, iso: '2026-10-20', box: { remote: true }, blob: 'old' }];
          throw new Error('! [rejected] commit -> coord/land-timings (non-fast-forward)');
        }
        doc = pending;
        tip = 'commit';
        return '';
      default:
        throw new Error(`unexpected git ${args}`);
    }
  };
  return { gitImpl, pushes: () => pushes };
}
const row = (i) => ({
  unit: 'file.py',
  seconds: i,
  iso: `2026-10-${String(i + 1).padStart(2, '0')}`,
  box: { remote: true, cpus: 4, env: 'full' },
  blob: 'old',
});
test('CAS retries non-ff and preserves rival data', () => {
  const fake = fakeGit({ reject: true });
  assert.equal(TIMINGS_REF, coordRef('land-timings'));
  assert.equal(recordReadings('.', [row(1)], { ...fake, sleep: () => {} }).ok, true);
  assert.equal(fake.pushes(), 2);
  assert.equal(readTimings('.', fake).rival[0].seconds, 10);
});
test('write failures and malformed input are best-effort warnings', () => {
  const result = recordReadings('.', [row(1)], fakeGit({ failure: true }));
  assert.equal(result.ok, false);
  assert.match(result.warning, /network down/);
  assert.equal(recordReadings('.', [{ seconds: -1 }], fakeGit()).ok, false);
});
test('last five retained; stale blobs are returned unchanged', () => {
  const fake = fakeGit();
  recordReadings(
    '.',
    Array.from({ length: 8 }, (_, i) => row(i)),
    fake,
  );
  const rows = readTimings('.', fake)['file.py'];
  assert.deepEqual(
    rows.map((r) => r.seconds),
    [3, 4, 5, 6, 7],
  );
  assert.equal(rows[0].blob, 'old');
});
test('absent remote is empty; fetch faults and corrupt documents throw', () => {
  assert.deepEqual(
    readTimings('.', {
      gitImpl: (_cwd, args) => {
        if (args[0] === 'fetch') throw new Error('missing');
        return '';
      },
    }),
    {},
  );
  assert.throws(
    () =>
      readTimings('.', {
        gitImpl: () => {
          throw new Error('offline');
        },
      }),
    /offline/,
  );
  assert.throws(() =>
    readTimings('.', { gitImpl: (_cwd, args) => (args[0] === 'show' ? 'broken' : 'sha') }),
  );
});

test('real git bootstrap and append round-trip leaves master untouched', () => {
  const root = mkdtempSync(join(tmpdir(), 'land-timings-'));
  const origin = join(root, 'origin.git');
  const clone = join(root, 'clone');
  const git = (cwd, args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git(root, ['init', '--bare', origin]);
    git(root, ['clone', origin, clone]);
    git(clone, ['config', 'user.name', 'Timings Test']);
    git(clone, ['config', 'user.email', 'timings@example.test']);
    git(clone, ['-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'initial']);
    const head = git(clone, ['rev-parse', 'HEAD']);
    assert.deepEqual(readTimings(clone), {});
    assert.equal(recordReadings(clone, [row(1)]).ok, true);
    assert.equal(recordReadings(clone, [row(2)]).ok, true);
    assert.deepEqual(
      readTimings(clone)['file.py'].map((r) => r.seconds),
      [1, 2],
    );
    assert.equal(git(clone, ['rev-parse', 'HEAD']), head);
    assert.equal(git(clone, ['status', '--porcelain']), '');
    assert.equal(git(origin, ['log', '--format=%s', TIMINGS_REF]).split('\n').length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R3 blob lookup bounds argv and isolates a failing chunk', async () => {
  const { resolveFileBlobs } = await import('./unit-timings.mjs');
  const paths = Array.from({ length: 100 }, (_, i) => `${i}-${'x'.repeat(900)}.mjs`);
  const calls = [];
  const blobs = resolveFileBlobs('.', paths, (_cmd, args) => {
    calls.push(args);
    if (calls.length === 2) throw new Error('lookup failed');
    return args
      .slice(4)
      .map((p) => `100644 blob abc\t${p}\0`)
      .join('');
  });
  assert.ok(calls.length > 2);
  for (const args of calls) assert.ok(args.join(' ').length < 24000);
  for (const [i, args] of calls.entries())
    for (const path of args.slice(4)) assert.equal(blobs.has(path), i !== 1);
});
