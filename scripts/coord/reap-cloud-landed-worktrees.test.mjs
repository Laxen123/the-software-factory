// New-file justification: name-pair of the genuinely new reaper module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyWorktrees,
  reapCloudLandedWorktrees,
  runReapAndReport,
  reapSummary,
} from './reap-cloud-landed-worktrees.mjs';
import { removeWorktreeDirLadder } from './land/teardown.mjs';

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
    runReapAndReport('/main', { deps });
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
