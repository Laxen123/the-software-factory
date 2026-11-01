// plan 5394: the migrated CLI had no name-paired test, so the push gate would select nothing
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from './cloud-land.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
const cli = fileURLToPath(new URL('./cloud-land.mjs', import.meta.url));

for (const [argv, message] of [
  [['slug', '--typo'], /unknown flag --typo/],
  [['slug', '--dry-run=yes'], /flag --dry-run takes no value/],
  [['bounce', 'slug'], /drain-side bounce counter/],
  [['route-local', 'slug'], /fit-check local route/],
  [['slug', '--gates-cloud-safe'], /S2 land-gate assertion/],
  [['slug', '--fit-override'], /cloud fit check/],
]) {
  test(`plan 5394: cloud-land refuses ${argv.join(' ')} before repository work`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cloud-land-argv-'));
    const r = spawnSync(process.execPath, [cli, ...argv], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, message);
    assert.match(r.stderr, /usage: node scripts\/cloud-land\.mjs/);
    assert.equal(r.stdout, '');
    assert.doesNotMatch(r.stderr, /not a git repository/);
  });
}

test('plan 5394: cloud-land keeps dry-run ordering, repeated flags and extra positionals', () => {
  const previousMain = process.env.COORD_MAIN_DIR;
  const originalError = console.error;
  const root = mkdtempSync(join(tmpdir(), 'cloud-land-accepted-'));
  process.env.COORD_MAIN_DIR = root;
  try {
    for (const [argv, dryRun] of [
      [['slug'], false],
      [['--dry-run', 'slug'], true],
      [['first', 'slug', '--dry-run', '--dry-run'], true],
      [['first', 'bounce', '--dry-run'], true],
      [['first', 'route-local', '--dry-run'], true],
    ]) {
      const errors = [];
      console.error = (message) => errors.push(message);
      let reaped = false;
      const status = main(argv, {
        reap: (dir, options) => {
          assert.equal(dir, root);
          assert.equal(options.apply, !dryRun);
          reaped = true;
        },
      });
      assert.equal(reaped, true, `parser accepted ${argv.join(' ')}`);
      assert.equal(status, 2);
      // The intentionally absent repository stops the command after parsing, before writes.
      assert.deepEqual(errors, ['cloud-land: git fetch origin master failed']);
    }
  } finally {
    console.error = originalError;
    if (previousMain === undefined) delete process.env.COORD_MAIN_DIR;
    else process.env.COORD_MAIN_DIR = previousMain;
  }
});

for (const repair of [
  'stamped',
  'different-branch',
  'read-failed',
  'unavailable',
  'still-null',
  'absent',
]) {
  test(`plan 5485: MAIN scripts and verify repair (${repair})`, () => {
    const root = mkdtempSync(join(tmpdir(), 'cloud-land-main-'));
    const wtPath = join(root, 'stale-worktree');
    const branch = 'worktree-5485-Coord-test';
    const rel = 'docs/superpowers/plans/in-progress/5485-Coord-test.md';
    let body = '---\npriority: medium\n---\n# Test\n';
    if (repair === 'different-branch') body = '---\nadoptBranch: worktree-other\n---\n';
    const succeeds = repair === 'stamped' || repair === 'different-branch';
    let released = false;
    const spawns = [];
    let snapshotReads = 0;
    const errors = [];
    const previousError = console.error;
    console.error = (m) => errors.push(m);
    try {
      const result = main(['5485-Coord-test'], {
        resolveMain: () => root,
        reap: () => {},
        git: (_cwd, args) => {
          if (args[0] === 'worktree') return `worktree ${wtPath}\nbranch refs/heads/${branch}\n`;
          if (args[0] === 'ls-remote') return `abc\trefs/heads/${branch}`;
          if (args[0] === 'status' || args[0] === 'diff') return '';
          if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return '';
          if (args[0] === 'rev-parse' || args[0] === 'merge-base') return 'abc';
          if (args[0] === 'log') return 'new coord fix';
          return '';
        },
        readSnapshot: () => {
          const absent = repair === 'absent' && snapshotReads++ > 0;
          return {
            io: { list: () => (absent ? [] : [rel]), read: () => body },
            readPlan: () => (absent ? null : { path: rel, statusFolder: 'in-progress' }),
          };
        },
        claimStatus: () => ({
          held: !released,
          youAreHolder: true,
          holder: { sessionUuid: 'test' },
        }),
        reviewFacts: () => ({ review: { sha: 'abc', verdict: 'PASS' }, findingsOpen: null }),
        spawnSync: (_node, args, options) => {
          spawns.push(args[0]);
          assert.equal(options.cwd, wtPath);
          if (args[0].endsWith('release-claim.mjs')) released = true;
          if (args[0].endsWith('plan-adopt-branch.mjs')) {
            if (succeeds) body = `---\nadoptBranch: ${branch}\n---\n`;
            if (repair === 'read-failed' || repair === 'unavailable') return { status: 1 };
          }
          return { status: 0 };
        },
      });
      assert.equal(result, succeeds ? 0 : 1, errors.join('\n'));
      assert.equal(released, succeeds);
      assert.ok(spawns.length >= 3);
      assert.equal(
        spawns.filter((p) => p.endsWith('plan-adopt-branch.mjs')).length,
        repair === 'absent' ? 0 : 1,
      );
      for (const path of spawns) assert.equal(path, join(root, 'scripts', path.split('/').pop()));
      assert.equal(errors.filter((m) => /MAIN.*behind/.test(m)).length, 1);
      if (repair === 'read-failed')
        assert.match(errors.join('\n'), /step "verify" FAILED.*plan-adopt-branch.*exited 1/);
      if (repair === 'absent') {
        assert.match(
          errors.join('\n'),
          /plan 5485 is no longer in the plan store at verify \(archived or moved by another session\); adoptBranch not checked/,
        );
        assert.doesNotMatch(errors.join('\n'), /read-failed/);
      }
    } finally {
      console.error = previousError;
    }
  });
}

test('plan 5490: hand-off verify reads a moved record stamp and releases the claim', () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-land-moved-'));
  const wtPath = join(root, 'worktree');
  const branch = 'worktree-5490-Coord-test';
  const record = {
    originalPath: 'docs/superpowers/plans/waiting-blocked/5490-Coord-test.md',
    path: 'docs/superpowers/plans/ready/5490-Coord-test.md',
    statusFolder: 'ready',
  };
  let body = `---\npriority: medium\n---\n# Test\n`;
  const events = [];
  let released = false;
  let verified = false;
  const result = main(['5490-Coord-test'], {
    resolveMain: () => root,
    reap: () => {},
    git: (_cwd, args) => {
      if (args[0] === 'worktree') return `worktree ${wtPath}\nbranch refs/heads/${branch}\n`;
      if (args[0] === 'ls-remote') return `abc\trefs/heads/${branch}`;
      if (args[0] === 'status' || args[0] === 'diff') return '';
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return '';
      if (args[0] === 'rev-parse' || args[0] === 'merge-base') return 'abc';
      return '';
    },
    readSnapshot: () => ({
      io: {
        list: () => [record.path],
        read: (rel) => {
          assert.equal(rel, record.path);
          if (body.includes(`adoptBranch: ${branch}`)) {
            assert.equal(released, false, 'verify must read before release');
            events.push('read-stamp');
            verified = true;
          }
          return body;
        },
      },
      readPlan: () => record,
    }),
    claimStatus: () => ({ held: !released, youAreHolder: true, holder: { sessionUuid: 'test' } }),
    reviewFacts: () => ({ review: { sha: 'abc', verdict: 'PASS' }, findingsOpen: null }),
    spawnSync: (_node, args, options) => {
      assert.equal(options.cwd, wtPath);
      // Already ready: verify repairs the missing stamp via plan-adopt-branch.
      if (args[0].endsWith('plan-adopt-branch.mjs')) {
        events.push('repair-stamp');
        body = `---\npriority: medium\nadoptBranch: ${branch}\n---\n# Test\n`;
      }
      if (args[0].endsWith('release-claim.mjs')) {
        assert.equal(verified, true, 'verify must re-read the stamp after repair');
        events.push('release');
        released = true;
      }
      return { status: 0 };
    },
  });
  assert.equal(result, 0);
  assert.equal(verified, true);
  assert.equal(released, true);
  assert.deepEqual(events, ['repair-stamp', 'read-stamp', 'release']);
});
