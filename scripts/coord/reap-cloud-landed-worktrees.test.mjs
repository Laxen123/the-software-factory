// New-file justification: name-pair of the genuinely new reaper module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyWorktrees,
  reapCloudLandedWorktrees,
  runReapAndReport,
  reapSummary,
} from './reap-cloud-landed-worktrees.mjs';
// front-door-ok: the detached child's body; its CLI front door (--remove) is exercised by the real-spawn test below, these seams pin its refusals.
import { removeOneDetachedTarget } from './reap-cloud-landed-worktrees.mjs';
import { removeWorktreeDirLadder } from './land/teardown.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// front-door-ok: the in-flight marker and the deferral marker are cross-process files the parent, the child and the sweep share; these readers are their contract.
import {
  spawnDetachedReapRemoval,
  spawnDetachedReapSweep,
  reapSweepMarkerDir,
  reapInflightPath,
  readReapInflight,
  claimReapInflight,
  clearReapInflight,
  readDeferredEntries,
} from './sweep-deferred-worktrees.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { scrubGitRepoSelectors } from './child-env.mjs';

scrubGitRepoSelectors(); // the child tests git-init a temp repo (plan 4876)

const mkdtempSync = trackedMkdtempSync();

const dir = '/main/.claude/worktrees/4785-short';
const branch = 'worktree-4785-short-and-full';
const entry = { path: dir, branch, head: 'tip' };
function fixture(platform = 'linux') {
  return {
    platform,
    root: '/main/.claude/worktrees',
    cwd: '/main',
    folders: [{ path: dir, isDirectory: true }],
    archivedIds: new Set(['4785']),
    subjects: [`4785: cloud-land hand-off of ${branch} @ abcd`],
    queuedSlugs: new Set(),
    byPath: {
      [dir]: {
        status: '',
        held: false,
        processes: [],
        patchEquivalent: false,
        handoffCovered: true,
        hasGit: false,
        branchesCovered: true,
      },
    },
  };
}
for (const platform of ['win32', 'linux']) {
  test(`class A and untracked output, full branch slug (${platform})`, () => {
    const f = fixture(platform);
    f.byPath[dir].status = '?? output/';
    f.byPath[dir].untracked = ['?? output/'];
    const [r] = classifyWorktrees([entry], f);
    assert.equal(r.class, 'A');
    assert.equal(r.slug, branch.slice(9));
    assert.deepEqual(r.untracked, ['?? output/']);
  });
  for (const [name, edit] of [
    ['archive', (f) => f.archivedIds.clear()],
    ['hand-off', (f) => (f.byPath[dir].handoffCovered = false)],
    ['tracked dirt', (f) => (f.byPath[dir].status = ' M file')],
    ['unreadable status', (f) => (f.byPath[dir].status = null)],
    ['claim', (f) => (f.byPath[dir].held = true)],
    ['unknown claim', (f) => (f.byPath[dir].held = null)],
    ['queue', (f) => f.queuedSlugs.add(branch.slice(9))],
    ['unknown queue', (f) => (f.queuedSlugs = null)],
    ['process', (f) => (f.byPath[dir].processes = [{ CommandLine: 'node ' + dir }])],
    ['unknown process', (f) => (f.byPath[dir].processes = null)],
    ['cwd', (f) => (f.cwd = dir + '/child')],
    ['junction', (f) => (f.folders[0].symlink = true)],
    ['non-directory', (f) => (f.folders[0].isDirectory = false)],
    ['containment', (f) => (f.root = '/other')],
  ])
    test(`A fails ${name} (${platform})`, () => {
      const f = fixture(platform);
      edit(f);
      const [r] = classifyWorktrees([entry], f);
      assert.equal(r.class, 'report-only');
      assert.ok(r.reasons.length);
    });
  test(`patch-equivalent land without hand-off (${platform})`, () => {
    const f = fixture(platform);
    f.subjects = [];
    f.byPath[dir].patchEquivalent = true;
    assert.equal(classifyWorktrees([entry], f)[0].class, 'A');
  });
  test(`class B husk and both branch/git guards (${platform})`, () => {
    const f = fixture(platform);
    assert.equal(classifyWorktrees([], f)[0].class, 'B');
    f.byPath[dir].hasGit = true;
    assert.match(classifyWorktrees([], f)[0].reasons.join(), /\.git/);
    f.byPath[dir].hasGit = false;
    f.byPath[dir].branchesCovered = false;
    assert.match(classifyWorktrees([], f)[0].reasons.join(), /branch commits/);
  });
}
test('4789 handed off but not archived, agents, non-worktree files', () => {
  const f = fixture();
  f.archivedIds.clear();
  assert.equal(classifyWorktrees([entry], f)[0].class, 'report-only');
  f.folders = [
    { path: '/main/.claude/worktrees/agent-abc', isDirectory: true },
    { path: '/main/.claude/worktrees/report.diff', isDirectory: false },
  ];
  const rows = classifyWorktrees([], f);
  assert.match(rows[0].reasons.join(), /agent worktree/);
  assert.match(rows[1].reasons.join(), /not a directory/);
});
test('Windows case/slash normalization protects own cwd', () => {
  const f = fixture('win32');
  f.cwd = '\\MAIN\\.claude\\worktrees\\4785-short';
  assert.match(classifyWorktrees([entry], f)[0].reasons.join(), /current session/);
});
function runnerDeps({ platform = 'linux', husk = false } = {}) {
  const calls = [],
    removed = [],
    markers = [];
  const deps = {
    planIo: () => ({ list: () => deps.git('/main', ['ls-tree']).split('\n') }),
    platform,
    cwd: '/main',
    exists: () => false,
    pwshExe: () => 'fake-pwsh',
    run: () => {
      throw new Error('unexpected process invocation');
    },
    folders: () => [{ path: dir, isDirectory: true }],
    queue: () => ({ fetched: true, fault: null, parsed: { entries: [] } }),
    claim: () => ({ held: false }),
    listProcessRows: () => [],
    listOpenFileHolders: () => [],
    remove: (...args) => removed.push(args),
    recordDeferred: (...args) => markers.push(args),
    git: (cwd, args) => {
      calls.push({ cwd, args });
      switch (args[0]) {
        case 'fetch':
          return '';
        case 'worktree':
          return husk ? '' : `worktree ${dir}\nHEAD tip\nbranch refs/heads/${branch}\n`;
        case 'ls-tree':
          return 'docs/superpowers/plans/archive/4785-short.md';
        case 'log':
          return `4785: cloud-land hand-off of ${branch} @ abcd`;
        case 'for-each-ref':
          return `refs/heads/${branch}\nrefs/remotes/origin/${branch}`;
        case 'rev-parse':
          return 'handoff';
        case 'merge-base':
          return '';
        case 'status':
          return '?? output/file';
        case 'cherry':
          return '- equivalent';
        case 'rev-list':
          return args.includes('--count') ? '1' : '';
        case 'show':
          return '2026-10-01T00:00:00Z';
        default:
          throw new Error('unexpected git: ' + args);
      }
    },
  };
  return { deps, calls, removed, markers };
}
for (const platform of ['win32', 'linux'])
  for (const husk of [false, true]) {
    test(`runner fetch, dry-run, apply and injected symbols (${platform}, husk=${husk})`, () => {
      const { deps, calls, removed } = runnerDeps({ platform, husk });
      const dry = reapCloudLandedWorktrees('/main', { deps });
      assert.equal(dry.rows[0].class, husk ? 'B' : 'A');
      assert.equal(removed.length, 0);
      assert.deepEqual(calls[0].args, ['fetch', 'origin']);
      const applied = reapCloudLandedWorktrees('/main', { apply: true, deps });
      assert.equal(applied.removed.length, 1);
      assert.equal(removed.length, 1);
      assert.equal(removed[0][2].platform, platform);
      assert.ok(calls.every((c) => !c.args.some((a) => a === 'master')));
    });
  }
test('one failed attempt writes one deferred marker and continues', () => {
  const { deps, markers } = runnerDeps();
  let tries = 0;
  deps.remove = () => {
    tries++;
    throw new Error('locked');
  };
  const r = reapCloudLandedWorktrees('/main', { apply: true, deps });
  assert.equal(tries, 1);
  assert.equal(r.deferred.length, 1);
  assert.equal(markers.length, 1);
  assert.equal(markers[0][1].reason, 'cloud-landed-reap');
  assert.equal(markers[0][1].branch, branch);
});
test('maxRemovals leaves the rest of the candidates for a later run', () => {
  const { deps, removed } = runnerDeps();
  const capped = reapCloudLandedWorktrees('/main', { apply: true, deps, maxRemovals: 0 });
  assert.equal(removed.length, 0);
  assert.equal(capped.leftForLater, 1);
  assert.match(reapSummary(capped), /1 left for a later run/);
  const open = reapCloudLandedWorktrees('/main', { apply: true, deps, maxRemovals: 1 });
  assert.equal(open.removed.length, 1);
  assert.equal(open.leftForLater, 0);
});
test('concurrent claim blocks removal on the recheck', () => {
  const { deps, removed } = runnerDeps();
  let reads = 0;
  deps.claim = () => ({ held: ++reads > 1 });
  const r = reapCloudLandedWorktrees('/main', { apply: true, deps });
  assert.equal(removed.length, 0);
  assert.equal(r.rows[0].class, 'report-only');
});
const clashError = () =>
  Object.assign(new Error('fetch'), {
    stderr: 'error: fetching ref refs/remotes/origin/master failed: incorrect old value provided',
  });
test('plan 6924: a fetch that clashes once and then succeeds keeps every row judged', () => {
  const { deps } = runnerDeps();
  const git = deps.git;
  let fetches = 0;
  deps.sleep = () => {};
  deps.git = (cwd, args, extra) => {
    if (args[0] === 'fetch' && ++fetches === 1) throw clashError();
    return git(cwd, args, extra);
  };
  const r = reapCloudLandedWorktrees('/main', { deps });
  assert.equal(fetches, 2);
  assert.doesNotMatch(reapSummary(r), /fetch failed/);
  assert.ok(r.rows.every((row) => !row.reasons?.includes('fetch failed')));
});
test('plan 6924: a fetch that clashes twice still reports fetch failed on every row', () => {
  const { deps } = runnerDeps();
  const git = deps.git;
  let fetches = 0;
  deps.sleep = () => {};
  deps.git = (cwd, args, extra) => {
    if (args[0] === 'fetch') {
      fetches++;
      throw clashError();
    }
    return git(cwd, args, extra);
  };
  const r = reapCloudLandedWorktrees('/main', { apply: true, deps });
  assert.equal(fetches, 2, 'one retry, never more');
  assert.match(reapSummary(r), /fetch failed/);
  assert.ok(r.rows.every((row) => row.class === 'report-only'));
});
test('fetch failure reports every row and unknown queue removes nothing', () => {
  const { deps, removed } = runnerDeps();
  const git = deps.git;
  deps.git = (cwd, args) => {
    if (args[0] === 'fetch') throw new Error('offline');
    return git(cwd, args);
  };
  const failed = reapCloudLandedWorktrees('/main', { apply: true, deps });
  assert.ok(failed.rows.every((r) => r.class === 'report-only'));
  assert.match(reapSummary(failed), /fetch failed/);
  deps.git = git;
  deps.queue = () => {
    throw new Error('offline');
  };
  assert.equal(
    reapCloudLandedWorktrees('/main', { apply: true, deps }).rows[0].class,
    'report-only',
  );
  assert.equal(removed.length, 0);
});
test('husk checks all matching local and remote full slugs', () => {
  const { deps, calls, removed } = runnerDeps({ husk: true });
  const git = deps.git;
  deps.git = (cwd, args) =>
    args[0] === 'rev-list' && args[1].startsWith('refs/remotes') ? 'unlanded' : git(cwd, args);
  assert.equal(
    reapCloudLandedWorktrees('/main', { apply: true, deps }).rows[0].class,
    'report-only',
  );
  assert.equal(removed.length, 0);
  assert.ok(calls.some((c) => c.args[0] === 'rev-list' && c.args[1] === `refs/heads/${branch}`));
});
for (const platform of ['win32', 'linux']) {
  test(`shared ladder preserves rung order and surviving-dir throw (${platform})`, () => {
    const calls = [];
    assert.throws(
      () =>
        removeWorktreeDirLadder('/main', dir, {
          platform,
          exists: () => true,
          pwshExe: () => 'fake-pwsh',
          run: (cmd, args) => {
            calls.push([cmd, args]);
          },
        }),
      /dir still present/,
    );
    assert.deepEqual(calls[0], ['git', ['-C', '/main', 'worktree', 'remove', '--force', dir]]);
    assert.deepEqual(calls[1], [
      'git',
      ['-C', '/main', 'worktree', 'remove', '--force', '--force', dir],
    ]);
    if (platform === 'win32') {
      assert.equal(calls[2][0], 'fake-pwsh');
      assert.match(calls[2][1][2], /\\\\\?\\/);
      assert.deepEqual(calls[3], ['cmd', ['/c', 'rmdir', '/s', '/q', dir.replace(/\//g, '\\')]]);
    } else assert.deepEqual(calls[2], ['rm', ['-rf', dir]]);
    assert.deepEqual(calls.at(-1), ['git', ['-C', '/main', 'worktree', 'prune', '-v']]);
  });
  test(`shared ladder with a guard that answers failed only prunes, then throws (${platform})`, () => {
    const calls = [];
    assert.throws(
      () =>
        removeWorktreeDirLadder('/main', dir, {
          platform,
          exists: () => true,
          pwshExe: () => 'fake-pwsh',
          run: (cmd, args) => calls.push([cmd, args]),
          disarm: () => 'failed',
        }),
      /link inside the worktree is still armed/,
    );
    assert.deepEqual(calls, [['git', ['-C', '/main', 'worktree', 'prune', '-v']]]);
  });
  test(`shared ladder stops escalating after git succeeds (${platform})`, () => {
    const calls = [];
    assert.equal(
      removeWorktreeDirLadder('/main', dir, {
        platform,
        exists: () => false,
        pwshExe: () => 'unused',
        run: (cmd, args) => calls.push([cmd, args]),
      }),
      true,
    );
    assert.equal(calls.length, 2);
  });
}

test('a husk with a shortened slug is protected by its full landing-queue slug', () => {
  const f = fixture();
  f.queuedSlugs.add(branch.slice(9));
  assert.match(classifyWorktrees([], f)[0].reasons.join(), /queued/);
});

for (const [name, ancestor, cherry, expected] of [
  ['tip equals handoff', true, '+ unlanded', 'A'],
  ['tip precedes handoff', true, '+ unlanded', 'A'],
  ['tip ahead with new work', false, '+ unlanded', 'report-only'],
  ['tip ahead with landed patch', false, '- landed', 'A'],
  ['unknown handoff', null, '+ unlanded', 'report-only'],
])
  test(name, () => {
    const { deps } = runnerDeps();
    const git = deps.git;
    let cherries = 0;
    deps.git = (cwd, args) => {
      if (args[0] === 'rev-parse' && args[2] === 'HEAD')
        return name === 'tip equals handoff' ? 'handoff' : 'tip';
      if (args[0] === 'rev-parse' && ancestor === null) throw new Error('unknown');
      if (args[0] === 'merge-base' && !ancestor) throw new Error('not ancestor');
      if (args[0] === 'cherry') {
        cherries++;
        return cherry;
      }
      return git(cwd, args);
    };
    assert.equal(reapCloudLandedWorktrees('/main', { deps }).rows[0].class, expected);
    assert.equal(cherries, ancestor === true ? 0 : 1);
  });

test('date-prefixed archive names do not authorize plan 2026; cheap facts only', () => {
  const { deps, calls } = runnerDeps();
  const git = deps.git;
  deps.git = (cwd, args) =>
    args[0] === 'ls-tree'
      ? 'docs/superpowers/plans/archive/2026-10-12-legacy.md'
      : git(cwd, args).replaceAll('4785', '2026');
  deps.folders = () => [{ path: dir.replace('4785', '2026'), isDirectory: true }];
  const r = reapCloudLandedWorktrees('/main', { deps });
  assert.ok(r.rows.every((row) => row.class === 'report-only'));
  assert.ok(
    !calls.some((c) => ['status', 'cherry', 'rev-list', 'show', 'merge-base'].includes(c.args[0])),
  );
});

for (const platform of ['win32', 'linux'])
  test(`one classification snapshot and fresh reads per removal (${platform})`, () => {
    const { deps, removed } = runnerDeps({ platform });
    const secondDir = dir.replace('4785', '4786');
    const secondBranch = branch.replace('4785', '4786');
    const git = deps.git;
    deps.folders = () => [dir, secondDir].map((path) => ({ path, isDirectory: true }));
    deps.git = (cwd, args) => {
      const out = git(cwd, args);
      if (args[0] === 'worktree')
        return out + `\nworktree ${secondDir}\nHEAD tip\nbranch refs/heads/${secondBranch}\n`;
      if (args[0] === 'ls-tree' || args[0] === 'log')
        return out + '\n' + out.replaceAll('4785', '4786');
      return out;
    };
    let processReads = 0,
      queueReads = 0,
      claimReads = 0;
    deps.listProcessRows = () => {
      processReads++;
      return [];
    };
    deps.queue = () => {
      queueReads++;
      return { fetched: true, parsed: { entries: [] } };
    };
    deps.claim = () => {
      claimReads++;
      return { held: false };
    };
    reapCloudLandedWorktrees('/main', { deps });
    assert.equal(processReads, 1);
    assert.equal(queueReads, 1);
    assert.equal(claimReads, 2);
    processReads = queueReads = claimReads = 0;
    deps.remove = (...args) => {
      assert.equal(processReads, removed.length + 2);
      assert.equal(queueReads, removed.length + 2);
      removed.push(args);
    };
    reapCloudLandedWorktrees('/main', { apply: true, deps });
    assert.equal(processReads, 3);
    assert.equal(queueReads, 3);
    assert.equal(claimReads, 4);
    assert.equal(removed.length, 2);
    deps.listProcessRows = () => [{ commandLine: `node "${dir}/script.mjs"` }];
    assert.equal(reapCloudLandedWorktrees('/main', { deps }).rows[0].class, 'report-only');
    deps.listProcessRows = () => {
      throw new Error('unreadable');
    };
    assert.match(
      reapCloudLandedWorktrees('/main', { deps }).rows[0].reasons.join(),
      /process list unreadable/,
    );
  });

test('call-site report names every removed dir and untracked files', () => {
  const { deps } = runnerDeps();
  const writes = [];
  const original = process.stderr.write;
  process.stderr.write = (s) => {
    writes.push(s);
    return true;
  };
  try {
    // The inline report (plan 5921 made the wired default detached; this pins the inline lines).
    runReapAndReport('/main', { detach: false, deps: { ...deps, spawnRemoval: null } });
  } finally {
    process.stderr.write = original;
  }
  assert.match(writes.join(''), /REMOVED .*4785-short; untracked files: 1 \(\?\? output\/file\)/);
  assert.match(writes.join(''), /plus ignored files/);
});

for (const platform of ['win32', 'linux']) {
  for (const fact of ['queue', 'process', 'queue error', 'process error', 'claim error'])
    test(`fresh ${fact} skips without a deferred marker (${platform})`, () => {
      const { deps, removed, markers } = runnerDeps({ platform });
      let reads = 0;
      if (fact.startsWith('queue'))
        deps.queue = () => {
          if (++reads > 1 && fact.endsWith('error')) throw new Error('offline');
          return {
            fetched: true,
            parsed: { entries: reads > 1 ? [{ slug: branch.slice(9) }] : [] },
          };
        };
      else if (fact.startsWith('process'))
        deps.listProcessRows = () => {
          if (++reads > 1 && fact.endsWith('error')) throw new Error('offline');
          return reads > 1 ? [{ commandLine: `node "${dir}/script.mjs"` }] : [];
        };
      else
        deps.claim = () => {
          if (++reads > 1) throw new Error('offline');
          return { held: false };
        };
      const r = reapCloudLandedWorktrees('/main', { apply: true, deps });
      assert.equal(reads, 2);
      assert.equal(r.rows[0].class, 'report-only');
      assert.equal(removed.length, 0);
      assert.equal(markers.length, 0);
    });

  test(`plain substring process match skips (${platform})`, () => {
    const { deps, removed, markers } = runnerDeps({ platform });
    const target = platform === 'win32' ? dir.toUpperCase().replaceAll('/', '\\') : dir;
    deps.listProcessRows = () => [{ commandLine: `node prefix${target}-suffix` }];
    const r = reapCloudLandedWorktrees('/main', { apply: true, deps });
    assert.match(r.rows[0].reasons.join(), /live process/);
    assert.equal(removed.length, 0);
    assert.equal(markers.length, 0);
  });
}

for (const fact of ['queue', 'process', 'lsof'])
  test(`a ${fact} holder appearing after the first removal protects the next candidate`, () => {
    const { deps, removed, markers } = runnerDeps({ platform: 'linux' });
    const secondDir = dir.replace('4785', '4786');
    const secondBranch = branch.replace('4785', '4786');
    const git = deps.git;
    deps.folders = () => [dir, secondDir].map((path) => ({ path, isDirectory: true }));
    deps.git = (cwd, args) => {
      const out = git(cwd, args);
      if (args[0] === 'worktree')
        return out + `\nworktree ${secondDir}\nHEAD tip\nbranch refs/heads/${secondBranch}\n`;
      if (args[0] === 'ls-tree' || args[0] === 'log')
        return out + '\n' + out.replaceAll('4785', '4786');
      return out;
    };
    deps.queue = () => ({
      fetched: true,
      parsed: {
        entries: fact === 'queue' && removed.length ? [{ slug: secondBranch.slice(9) }] : [],
      },
    });
    deps.listProcessRows = () =>
      fact === 'process' && removed.length ? [{ commandLine: `node ${secondDir}/script.mjs` }] : [];
    const lsofDirs = [];
    deps.listOpenFileHolders = (path, { platform }) => {
      assert.equal(platform, 'linux');
      lsofDirs.push(path);
      return fact === 'lsof' && removed.length ? ['123'] : [];
    };
    const r = reapCloudLandedWorktrees('/main', { apply: true, deps });
    assert.deepEqual(
      removed.map((args) => args[1]),
      [dir],
    );
    assert.equal(r.rows.find((row) => row.dir === secondDir).class, 'report-only');
    assert.deepEqual(lsofDirs, [dir, secondDir]);
    assert.equal(markers.length, 0);
  });

for (const outcome of [
  'holder',
  'error',
  'missing',
  'unknown error',
  'malformed',
  'empty',
  'no matches',
])
  test(`fresh POSIX lsof ${outcome}`, () => {
    const { deps, removed, markers } = runnerDeps({ platform: 'linux' });
    delete deps.listOpenFileHolders;
    let reads = 0;
    deps.run = (cmd, args) => {
      reads++;
      assert.equal(cmd, 'lsof');
      assert.deepEqual(args, ['-t', '+D', dir]);
      if (outcome === 'missing') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      if (outcome === 'unknown error') throw Object.assign(new Error('unknown'), { status: 1 });
      if (outcome === 'error')
        throw Object.assign(new Error('denied'), {
          status: 1,
          stdout: '',
          stderr: 'permission denied',
        });
      if (outcome === 'no matches')
        throw Object.assign(new Error('no matches'), { status: 1, stdout: '', stderr: '' });
      return outcome === 'holder' ? '123\n456' : outcome === 'malformed' ? 'unknown' : '';
    };
    reapCloudLandedWorktrees('/main', { deps });
    assert.equal(reads, 0);
    const r = reapCloudLandedWorktrees('/main', { apply: true, deps });
    assert.equal(reads, 1);
    const eligible = ['empty', 'no matches'].includes(outcome);
    assert.equal(r.rows[0].class, eligible ? 'A' : 'report-only');
    assert.equal(removed.length, eligible ? 1 : 0);
    assert.equal(markers.length, 0);
  });

test('sibling git reads retain isolated env and disable optional locks', () => {
  const { deps } = runnerDeps();
  const git = deps.git;
  delete deps.git;
  deps.planIo = () => ({ list: () => git('/main', ['ls-tree']).split('\n') });
  let statuses = 0;
  deps.exec = (cmd, args, options) => {
    assert.equal(cmd, 'git');
    assert.equal(options.env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(options.env.GIT_DIR, undefined);
    if (args[2] === 'status') statuses++;
    return git(args[1], args.slice(2));
  };
  delete deps.run;
  reapCloudLandedWorktrees('/main', { deps });
  assert.equal(statuses, 1);
});

test('tip advance during removal recheck refuses unlanded work', () => {
  const { deps, removed } = runnerDeps();
  const git = deps.git;
  let heads = 0;
  deps.git = (cwd, args) => {
    if (args[0] === 'rev-parse' && args[2] === 'HEAD') return ++heads === 1 ? 'handoff' : 'new-tip';
    if (args[0] === 'merge-base' && args[2] === 'new-tip') throw new Error('ahead');
    if (args[0] === 'cherry') return '+ new-patch';
    return git(cwd, args);
  };
  assert.equal(
    reapCloudLandedWorktrees('/main', { apply: true, deps }).rows[0].class,
    'report-only',
  );
  assert.equal(removed.length, 0);
});

// ---- plan 5921: the wired path hands each removal to a detached child ----

// The wired seam, redirected at a temp MAIN for its marker/log files, with a fake spawn.
function detachedSeam({ isAlive } = {}) {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const spawns = [],
    logs = [];
  const seam = (_MAIN, target) =>
    spawnDetachedReapRemoval(tmpMain, target, {
      spawn: (o) => {
        spawns.push(o);
        return { pid: process.pid, on() {}, unref() {} };
      },
      openLog: () => 'fake-fd',
      log: (s) => logs.push(s),
      ...(isAlive ? { isAlive } : {}),
    });
  return { tmpMain, spawns, logs, seam };
}
const quietly = (fn) => {
  const original = process.stderr.write;
  const writes = [];
  process.stderr.write = (s) => (writes.push(s), true);
  try {
    return { r: fn(), writes: writes.join('') };
  } finally {
    process.stderr.write = original;
  }
};

test('wired path spawns one detached child per candidate and never removes in the parent (5921)', () => {
  const { deps, removed } = runnerDeps();
  const d = detachedSeam();
  deps.spawnRemoval = d.seam;
  const { r, writes } = quietly(() => runReapAndReport('/main', { detach: false, deps }));
  assert.equal(removed.length, 0, 'the ladder is not called in the parent');
  assert.equal(d.spawns.length, 1);
  assert.deepEqual(d.spawns[0].childArgs.slice(0, 6), [
    '--remove',
    resolve(dir),
    '--branch',
    branch,
    '--main',
    d.tmpMain,
  ]);
  assert.equal(d.spawns[0].childArgs[6], '--token');
  assert.equal(d.spawns[0].wtPath, d.tmpMain, "the child's cwd is MAIN, never the doomed dir");
  assert.ok(d.spawns[0].env && typeof d.spawns[0].env === 'object');
  assert.equal(r.spawned.length, 1);
  assert.equal(r.spawned[0].pid, process.pid);
  assert.equal(readReapInflight(d.tmpMain, dir).pid, process.pid, 'in-flight marker written');
  assert.match(reapSummary(r), /1 removal\(s\) running detached/);
  assert.match(writes, /1 removal\(s\) running detached/);
  assert.match(d.logs[0], /^reap: removing .*4785-short detached \(log .*reap-cloud-landed\.log\)/);
  assert.match(d.logs[1], new RegExp(`running detached \\(pid ${process.pid}\\)`));
});

test('a live in-flight marker skips the dir; a dead one is cleared and respawned (5921)', () => {
  const { deps } = runnerDeps();
  const d = detachedSeam();
  deps.spawnRemoval = d.seam;
  reapCloudLandedWorktrees('/main', { apply: true, deps });
  const again = reapCloudLandedWorktrees('/main', { apply: true, deps });
  assert.equal(d.spawns.length, 1, 'no second remover while the marker pid is alive');
  assert.equal(again.inflight.length, 1);
  assert.equal(again.spawned.length, 0);
  assert.match(reapSummary(again), /1 in-flight skipped/);

  const dead = detachedSeam({ isAlive: () => false });
  writeFileSync(
    (mkdirSync(join(dead.tmpMain, '.scratch', 'reap-inflight'), { recursive: true }),
    reapInflightPath(dead.tmpMain, dir)),
    JSON.stringify({ pid: 999999, dir }),
  );
  deps.spawnRemoval = dead.seam;
  const respawn = reapCloudLandedWorktrees('/main', { apply: true, deps });
  assert.equal(dead.spawns.length, 1, 'a dead-pid marker no longer blocks the dir');
  assert.equal(respawn.spawned.length, 1);
});

test('the wired cap counts spawned and deferred; a failed spawn records one deferral (5921)', () => {
  const { deps, markers } = runnerDeps();
  const d = detachedSeam();
  deps.spawnRemoval = d.seam;
  const capped = reapCloudLandedWorktrees('/main', { apply: true, deps, maxRemovals: 0 });
  assert.equal(d.spawns.length, 0);
  assert.equal(capped.leftForLater, 1);
  deps.spawnRemoval = () => {
    throw new Error('spawn EAGAIN');
  };
  const failed = reapCloudLandedWorktrees('/main', { apply: true, deps, maxRemovals: 1 });
  assert.equal(failed.deferred.length, 1);
  assert.equal(markers.length, 1);
  assert.equal(markers[0][1].reason, 'cloud-landed-reap');
});

test('a failed detached spawn clears its own in-flight marker (5921)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  assert.throws(
    () =>
      spawnDetachedReapRemoval(
        tmpMain,
        { dir, slug: 's', branch },
        { spawn: () => ({ on() {} }), openLog: () => 'fd', log: () => {} },
      ),
    /did not start/,
  );
  assert.equal(existsSync(reapInflightPath(tmpMain, dir)), false);
});

// The child, against a real temp git repo with an injected run.
function gitRepoWithWorktree(name = '4785-wt', wtBranch = 'worktree-4785-wt') {
  const main = mkdtempSync(join(tmpdir(), 'reap-child-'));
  const g = (...args) =>
    execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  g('init', '-q', '-b', 'master');
  g('commit', '-q', '--allow-empty', '-m', 'root');
  const wt = join(main, '.claude', 'worktrees', name);
  g('update-ref', 'refs/remotes/origin/master', 'master');
  g('worktree', 'add', '-q', '-b', wtBranch, wt);
  writeFileSync(join(wt, 'untracked.txt'), 'x');
  return { main, wt, g };
}
const realRun = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
// The child's full recheck against the real temp repo; only the off-box facts are injected
// (no origin to fetch, plan archive, claim, queue, process and holder lists).
const realReapDeps = () => ({
  git: (d, args) => (args[0] === 'fetch' ? '' : realRun('git', ['-C', d, ...args])),
  planIo: () => ({ list: () => ['docs/superpowers/plans/archive/4785-wt.md'] }),
  claim: () => ({ held: false }),
  queue: () => ({ fetched: true, fault: null, parsed: { entries: [] } }),
  listProcessRows: () => [],
  listOpenFileHolders: () => [],
});

test('child removes a registered worktree, prunes it and clears its in-flight marker (5921)', () => {
  const { main, wt, g } = gitRepoWithWorktree();
  const claim = claimReapInflight(main, { dir: wt });
  assert.equal(claim.claimed, true);
  const r = removeOneDetachedTarget(main, wt, {
    branch: 'worktree-4785-wt',
    token: claim.token, // a child clears only the claim it holds (6940)
    run: realRun,
    reapDeps: realReapDeps(),
  });
  assert.equal(r.status, 'removed');
  assert.equal(existsSync(wt), false);
  assert.doesNotMatch(g('worktree', 'list', '--porcelain'), /4785-wt/);
  assert.equal(existsSync(reapInflightPath(main, wt)), false);
});

// plan 6924 Task 6: the removal child's own process row names the folder (`--remove <folder>`).
const childCommandLine = (main, wt) =>
  `node reap-cloud-landed-worktrees.mjs 4785-wt --remove ${wt} --branch worktree-4785-wt --main ${main} --token t`;
test("plan 6924: the child's own process row does not block its removal", () => {
  const { main, wt } = gitRepoWithWorktree();
  const claim = claimReapInflight(main, { dir: wt });
  const r = removeOneDetachedTarget(main, wt, {
    branch: 'worktree-4785-wt',
    token: claim.token, // a child clears only the claim it holds (6940)
    run: realRun,
    reapDeps: {
      ...realReapDeps(),
      listProcessRows: () => [{ pid: process.pid, commandLine: childCommandLine(main, wt) }],
    },
  });
  assert.equal(r.status, 'removed');
  assert.equal(existsSync(wt), false);
  assert.equal(existsSync(reapInflightPath(main, wt)), false);
});
test('plan 6924: the same row under another pid still refuses the removal', () => {
  const { main, wt } = gitRepoWithWorktree();
  claimReapInflight(main, { dir: wt });
  const r = removeOneDetachedTarget(main, wt, {
    branch: 'worktree-4785-wt',
    run: realRun,
    reapDeps: {
      ...realReapDeps(),
      listProcessRows: () => [{ pid: process.pid + 1, commandLine: childCommandLine(main, wt) }],
    },
  });
  assert.equal(r.status, 'refused');
  assert.match(JSON.stringify(r), /live process or process list unreadable/);
  assert.equal(existsSync(wt), true);
});

test('child refuses a dir outside the worktrees root, naming it (5921)', () => {
  const { main } = gitRepoWithWorktree();
  const outside = join(main, 'not-a-worktree');
  mkdirSync(outside);
  assert.throws(
    () => removeOneDetachedTarget(main, outside, { branch: null, run: realRun }),
    (e) => e.message.includes(outside) && /refused/.test(e.message),
  );
  assert.equal(existsSync(outside), true);
  const nested = join(main, '.claude', 'worktrees', '4785-wt', 'sub');
  assert.throws(() => removeOneDetachedTarget(main, nested, { run: realRun }), /refused/);
});

test('child refuses a dir registered to a different branch (5921)', () => {
  const { main, wt } = gitRepoWithWorktree();
  assert.throws(
    () => removeOneDetachedTarget(main, wt, { branch: 'worktree-someone-else', run: realRun }),
    /registered to worktree-4785-wt/,
  );
  assert.equal(existsSync(wt), true);
  assert.equal(readDeferredEntries(main).length, 0, 'a refusal records no deferral');
});

test('child ladder throw writes one cloud-landed-reap deferral and clears the marker (5921)', () => {
  const { main, wt } = gitRepoWithWorktree();
  const claim = claimReapInflight(main, { dir: wt });
  const r = removeOneDetachedTarget(main, wt, {
    branch: 'worktree-4785-wt',
    token: claim.token, // a child clears only the claim it holds (6940)
    slug: '4785-wt',
    reapDeps: realReapDeps(),
    run: () => '',
    exists: () => true,
    platform: 'linux',
  });
  assert.equal(r.status, 'deferred');
  const entries = readDeferredEntries(main);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reason, 'cloud-landed-reap');
  assert.equal(entries[0].branch, 'worktree-4785-wt');
  assert.equal(existsSync(reapInflightPath(main, wt)), false);
});

const readLog = (p) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
};
test('a real detached child runs the CLI child mode and re-runs the recheck (5921)', async () => {
  const { main, wt, g } = gitRepoWithWorktree();
  const r = spawnDetachedReapRemoval(
    main,
    { dir: wt, slug: '4785-wt', branch: 'worktree-4785-wt' },
    { log: () => {} },
  );
  assert.equal(r.status, 'spawned');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !/reap-child: (removed|deferred|refused) /.test(readLog(r.log)))
    await new Promise((res) => setTimeout(res, 100));
  // The temp repo has no origin, so the child's own recheck (fetch first) must refuse: the
  // parent's verdict alone never authorizes the delete.
  assert.match(readLog(r.log), /reap-child: refused .*fetch failed/);
  assert.equal(existsSync(wt), true);
  assert.match(g('worktree', 'list', '--porcelain'), /4785-wt/);
  assert.equal(existsSync(reapInflightPath(main, wt)), false, 'the child clears its own marker');
});

// ---- plan 5921 review round 1 ----
test('child reruns the full safety recheck for its one dir before deleting (5921 r1)', () => {
  const { main, wt } = gitRepoWithWorktree();
  const calls = [];
  const r = removeOneDetachedTarget(main, wt, {
    branch: 'worktree-4785-wt',
    run: realRun,
    reap: (m, o) => {
      calls.push([m, o]);
      return {
        rows: [{ dir: wt, class: 'report-only', reasons: ['claim held or unreadable'] }],
        removed: [],
        deferred: [],
      };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].apply, true);
  assert.equal(calls[0][1].deps.onlyDir, wt);
  assert.equal(calls[0][1].deps.spawnRemoval, null, 'the child deletes inline, it never re-spawns');
  assert.equal(r.status, 'refused');
  assert.match(r.error, /claim held/);
  assert.equal(existsSync(wt), true, 'a failed recheck deletes nothing');
  assert.equal(readDeferredEntries(main).length, 0);
});

test('onlyDir limits a reap run to that one dir (5921 r1)', () => {
  const { deps, removed } = runnerDeps();
  const other = reapCloudLandedWorktrees('/main', {
    apply: true,
    deps: { ...deps, onlyDir: '/main/.claude/worktrees/elsewhere' },
  });
  assert.equal(other.rows.length, 0);
  assert.equal(removed.length, 0);
  const own = reapCloudLandedWorktrees('/main', { apply: true, deps: { ...deps, onlyDir: dir } });
  assert.equal(own.removed.length, 1);
});

test('the child is told the parent MAIN spelling (5921 r1)', () => {
  const { deps } = runnerDeps();
  const d = detachedSeam();
  deps.spawnRemoval = d.seam;
  reapCloudLandedWorktrees('/main', { apply: true, deps });
  const a = d.spawns[0].childArgs;
  assert.equal(a[a.indexOf('--main') + 1], d.tmpMain);
});

test('a parent never overwrites an in-flight marker another caller has since claimed (5921 r1)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const r = spawnDetachedReapRemoval(
    tmpMain,
    { dir, slug: 's', branch },
    {
      openLog: () => 'fd',
      log: () => {},
      spawn: (o) => {
        // The child exits at once and clears its own marker; a second caller then claims the dir.
        const token = o.childArgs[o.childArgs.indexOf('--token') + 1];
        clearReapInflight(tmpMain, dir, token);
        assert.equal(claimReapInflight(tmpMain, { dir }, { pid: 424242 }).claimed, true);
        return { pid: process.pid, on() {}, unref() {} };
      },
    },
  );
  assert.equal(r.status, 'spawned');
  assert.equal(readReapInflight(tmpMain, dir).pid, 424242, "the second caller's claim survives");
});

test('a child clears only its own in-flight marker (5921 r1)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  claimReapInflight(tmpMain, { dir }, { pid: 7 });
  clearReapInflight(tmpMain, dir, 'not-the-owner-token');
  assert.equal(readReapInflight(tmpMain, dir).pid, 7);
});

// ---- plan 5921 review round 2 ----
test('a stale-marker clear never erases a claim taken after it was judged (5921 r2)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const path = reapInflightPath(tmpMain, dir);
  mkdirSync(join(tmpMain, '.scratch', 'reap-inflight'), { recursive: true });
  writeFileSync(path, JSON.stringify({ pid: 999999, dir })); // legacy, tokenless, dead
  let raced = false;
  const r = claimReapInflight(
    tmpMain,
    { dir },
    {
      isAlive: ({ pid }) => {
        if (!raced) {
          // Between this caller's read and its clear, another caller clears the stale marker
          // and claims the dir.
          raced = true;
          unlinkSync(reapInflightPath(tmpMain, dir)); // another caller's clear
          assert.equal(claimReapInflight(tmpMain, { dir }, { pid: 5150 }).claimed, true);
          return false;
        }
        return pid === 5150;
      },
    },
  );
  assert.equal(r.claimed, false);
  assert.equal(readReapInflight(tmpMain, dir).pid, 5150, 'the newer claim survives');
});

test('a filesystem without hard links still claims (5921 r2)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const link = () => {
    throw Object.assign(new Error('no links'), { code: 'EPERM' });
  };
  assert.equal(claimReapInflight(tmpMain, { dir }, { link }).claimed, true);
  assert.equal(claimReapInflight(tmpMain, { dir }, { link }).claimed, false, 'second is in-flight');
});

// ---- plan 6940: pid-only claims bounded by age, claim kept after a spawn, null-token clear ----
const HOUR = 3600 * 1000;
function pidOnlyClaim(tmpMain, startedAtMs) {
  const path = reapInflightPath(tmpMain, dir);
  mkdirSync(join(tmpMain, '.scratch', 'reap-inflight'), { recursive: true });
  const body = { pid: 4242, startTime: null, token: 't', dir };
  if (startedAtMs != null) body.startedAt = new Date(startedAtMs).toISOString();
  writeFileSync(path, JSON.stringify(body) + '\n');
}
const aliveAlways = () => true;

test('a pid-only claim (no start time) older than the bound is reclaimed even when its pid is alive (6940)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const now = Date.parse('2026-11-28T12:00:00Z');
  pidOnlyClaim(tmpMain, now - 3 * HOUR);
  const r = claimReapInflight(
    tmpMain,
    { dir },
    { isAlive: aliveAlways, now, startTimeOf: () => null },
  );
  assert.equal(r.claimed, true);
});

test('a young pid-only claim with a live pid is in-flight (6940)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const now = Date.parse('2026-11-28T12:00:00Z');
  pidOnlyClaim(tmpMain, now - 10 * 60 * 1000);
  const r = claimReapInflight(
    tmpMain,
    { dir },
    { isAlive: aliveAlways, now, startTimeOf: () => null },
  );
  assert.deepEqual(r, { claimed: false, pid: 4242 });
});

test('a pid-only claim with no readable startedAt is never trusted (6940)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  pidOnlyClaim(tmpMain, null);
  const r = claimReapInflight(tmpMain, { dir }, { isAlive: aliveAlways, startTimeOf: () => null });
  assert.equal(r.claimed, true);
});

test('a spawn that returned a pid keeps its claim when the sidecar write throws (6940)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const said = [];
  const r = spawnDetachedReapRemoval(
    tmpMain,
    { dir, slug: 's', branch },
    {
      openLog: () => 'fd',
      log: (m) => said.push(m),
      // A folder squatting the sidecar's own name makes the sidecar rename throw.
      spawn: (o) => {
        const token = o.childArgs[o.childArgs.indexOf('--token') + 1];
        mkdirSync(reapInflightPath(tmpMain, dir).replace(/\.json$/, `.${token}.pid`));
        return { pid: 4242, on() {}, unref() {} };
      },
    },
  );
  assert.equal(r.status, 'spawned');
  assert.ok(
    said.some((m) => /sidecar/.test(m)),
    'the failed write is logged',
  );
  assert.ok(readReapInflight(tmpMain, dir)?.token, 'the claim is kept, holding its token');
});

test('clearReapInflight with no token leaves an existing marker (6940)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  claimReapInflight(tmpMain, { dir }, { pid: 7 });
  clearReapInflight(tmpMain, dir);
  assert.equal(readReapInflight(tmpMain, dir).pid, 7);
});

test('a claim stays live while its child runs, even after the spawner exits (5921 r2)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const isAlive = ({ pid }) => pid === 4242;
  const first = spawnDetachedReapRemoval(
    tmpMain,
    { dir, slug: 's', branch },
    {
      pid: 999999, // the spawner, dead by the time the next caller looks
      isAlive,
      openLog: () => 'fd',
      log: () => {},
      spawn: () => ({ pid: 4242, on() {}, unref() {} }),
    },
  );
  assert.equal(first.status, 'spawned');
  assert.equal(readReapInflight(tmpMain, dir).pid, 999999, 'the marker itself is never rewritten');
  const second = spawnDetachedReapRemoval(
    tmpMain,
    { dir },
    { isAlive, log: () => {}, spawn: () => assert.fail('no second remover') },
  );
  assert.deepEqual(second, { status: 'in-flight', pid: 4242 });
});

// ---- plan 5921 review round 3 ----
test('once a child pid is recorded, only the child keeps the claim live (5921 r3)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const isAlive = ({ pid }) => pid === process.pid; // the spawner lives on, the child died
  spawnDetachedReapRemoval(
    tmpMain,
    { dir, slug: 's', branch },
    {
      isAlive,
      openLog: () => 'fd',
      log: () => {},
      spawn: () => ({ pid: 4242, on() {}, unref() {} }),
    },
  );
  assert.equal(claimReapInflight(tmpMain, { dir }, { isAlive }).claimed, true);
});

test('without hard links, a displaced newer claim is still put back (5921 r3)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-detached-'));
  const link = () => {
    throw Object.assign(new Error('no links'), { code: 'EPERM' });
  };
  mkdirSync(join(tmpMain, '.scratch', 'reap-inflight'), { recursive: true });
  writeFileSync(reapInflightPath(tmpMain, dir), JSON.stringify({ pid: 999999, dir }));
  let raced = false;
  const r = claimReapInflight(
    tmpMain,
    { dir },
    {
      link,
      isAlive: ({ pid }) => {
        if (!raced) {
          raced = true;
          unlinkSync(reapInflightPath(tmpMain, dir)); // another caller's clear
          assert.equal(claimReapInflight(tmpMain, { dir }, { pid: 5150, link }).claimed, true);
          return false;
        }
        return pid === 5150;
      },
    },
  );
  assert.equal(r.claimed, false);
  assert.equal(readReapInflight(tmpMain, dir)?.pid, 5150);
});

// ---- plan 6099: the wired call sites hand the whole reap to ONE detached sweep ----

function sweepSeam() {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-sweep-'));
  const spawns = [],
    logs = [];
  const spawnSweep = (_MAIN, o) =>
    spawnDetachedReapSweep(tmpMain, o, {
      spawn: (x) => {
        spawns.push(x);
        return { pid: process.pid, on() {}, unref() {} };
      },
      openLog: () => 'fake-fd',
      log: (s) => logs.push(s),
    });
  return { tmpMain, spawns, logs, spawnSweep };
}

test('the wired default starts one detached sweep and runs no git itself (6099)', () => {
  const seam = sweepSeam();
  const deps = {
    git: () => {
      throw new Error('the caller must not run the reaper git reads');
    },
  };
  const callerCwd = '/main/.claude/worktrees/my-own';
  const { r } = quietly(() =>
    runReapAndReport('/main', { deps, cwd: callerCwd, spawnSweep: seam.spawnSweep }),
  );
  assert.equal(r.status, 'spawned');
  assert.equal(seam.spawns.length, 1);
  const args = seam.spawns[0].childArgs;
  assert.deepEqual(args.slice(0, 5), [
    '--sweep',
    '--main',
    seam.tmpMain,
    '--cwd',
    resolve(callerCwd),
  ]);
  assert.equal(args[5], '--token');
  assert.equal(seam.spawns[0].wtPath, seam.tmpMain, "the sweep's cwd is MAIN");
  assert.match(seam.logs[0], /^reap: sweep starting detached \(log /);
  assert.ok(seam.logs[1].includes(`sweep running detached (pid ${process.pid})`), seam.logs[1]);
  assert.equal(
    readReapInflight(seam.tmpMain, reapSweepMarkerDir(seam.tmpMain)).childPid,
    process.pid,
    'the sweep marker names its child',
  );
});

test('a live sweep makes the next call skip; a dead one is replaced (6099)', () => {
  const seam = sweepSeam();
  quietly(() => runReapAndReport('/main', { spawnSweep: seam.spawnSweep }));
  const { r, writes } = quietly(() => runReapAndReport('/main', { spawnSweep: seam.spawnSweep }));
  assert.equal(r.status, 'in-flight');
  assert.equal(seam.spawns.length, 1, 'no second sweep while the first is alive');
  assert.match(writes, /a sweep is already running/);
  const replaced = spawnDetachedReapSweep(
    seam.tmpMain,
    {},
    {
      spawn: (x) => (seam.spawns.push(x), { pid: process.pid, on() {}, unref() {} }),
      openLog: () => 'fake-fd',
      log: () => {},
      isAlive: () => false,
    },
  );
  assert.equal(replaced.status, 'spawned', 'a sweep whose child died is cleared and restarted');
});

test('the sweep marker and a removal marker never share a slot (6099)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-sweep-key-'));
  const root = reapSweepMarkerDir(tmpMain);
  assert.equal(resolve(root), resolve(join(tmpMain, '.claude', 'worktrees')));
  assert.notEqual(reapInflightPath(tmpMain, root), reapInflightPath(tmpMain, join(root, 'x')));
});

test('a dry run starts no sweep (6099)', () => {
  const seam = sweepSeam();
  const { r, writes } = quietly(() =>
    runReapAndReport('/main', { apply: false, spawnSweep: seam.spawnSweep }),
  );
  assert.equal(r, null);
  assert.equal(seam.spawns.length, 0);
  assert.match(writes, /not run on a dry run/);
});

test('a failed sweep spawn never throws to the caller and clears its marker (6099)', () => {
  const tmpMain = mkdtempSync(join(tmpdir(), 'reap-sweep-fail-'));
  const spawnSweep = (_M, o) =>
    spawnDetachedReapSweep(tmpMain, o, {
      spawn: () => ({ pid: undefined, on() {} }),
      openLog: () => 'fake-fd',
      log: () => {},
    });
  const { r, writes } = quietly(() => runReapAndReport('/main', { spawnSweep }));
  assert.equal(r, null);
  assert.match(writes, /reap: skipped \(detached reap child did not start\)/);
  assert.equal(existsSync(reapInflightPath(tmpMain, reapSweepMarkerDir(tmpMain))), false);
});

test("the inline reap the sweep runs still refuses the caller's own worktree (6099)", () => {
  const { deps, removed } = runnerDeps();
  delete deps.cwd;
  const { r } = quietly(() =>
    runReapAndReport('/main', { detach: false, cwd: dir, deps: { ...deps, spawnRemoval: null } }),
  );
  assert.equal(removed.length, 0);
  assert.ok(r.rows[0].reasons.includes('current session cwd'), r.rows[0].reasons.join('; '));
});

test('a real detached sweep runs the CLI sweep mode and clears its marker (6099)', async () => {
  const { main, wt, g } = gitRepoWithWorktree();
  const r = spawnDetachedReapSweep(main, { cwd: main }, { log: () => {} });
  assert.equal(r.status, 'spawned');
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !/reap-sweep: finished in /.test(readLog(r.log)))
    await new Promise((res) => setTimeout(res, 100));
  const log = readLog(r.log);
  assert.match(log, /reap-sweep: pid \d+ started/);
  // The temp repo has no origin: the sweep's own fetch fails, so every row is report-only.
  assert.match(log, /reap: removed 0 .*fetch failed/);
  assert.equal(existsSync(wt), true);
  assert.match(g('worktree', 'list', '--porcelain'), /4785-wt/);
  assert.equal(
    existsSync(reapInflightPath(main, reapSweepMarkerDir(main))),
    false,
    'the sweep clears its own marker',
  );
});
