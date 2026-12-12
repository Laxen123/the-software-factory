import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  mkdtempSync,
  mkdirSync,
  utimesSync,
  rmSync,
  writeFileSync,
  readFileSync,
  statSync,
  existsSync,
  unlinkSync,
  truncateSync,
  symlinkSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { settleMainMirror } from './coord-git.mjs';
// front-door-ok: runHeal is main()'s report builder; its temp-root seam has no CLI flag.
import {
  collectGitLocks,
  healMasterSync,
  healStaleLocks,
  reportNeedsOperator,
  runHeal,
} from './heal-main.mjs';
const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HUSKY: '0', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mirror-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'master');
  git(dir, 'config', 'user.email', 'test@example.test');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'doc.md'), 'base');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'update-ref', 'refs/remotes/origin/master', base);
  return { dir, base };
}
test('mirror detaches, fast forwards, and removes only master retained on origin', (t) => {
  const { dir, base } = fixture(t);
  writeFileSync(join(dir, 'doc.md'), 'origin');
  git(dir, 'commit', '-am', 'origin');
  const target = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'update-ref', 'refs/remotes/origin/master', target);
  git(dir, 'reset', '--hard', base);
  const report = healMasterSync(dir, { fetch: false });
  assert.equal(report[0].status, 'fixed');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), target);
  assert.throws(() => git(dir, 'symbolic-ref', '-q', 'HEAD'));
  assert.throws(() => git(dir, 'rev-parse', '--verify', 'refs/heads/master'));
});
test('mirror preserves staged, unstaged and untracked dirt byte for byte', (t) => {
  const { dir, base } = fixture(t);
  writeFileSync(join(dir, 'doc.md'), 'staged');
  git(dir, 'add', 'doc.md');
  writeFileSync(join(dir, 'doc.md'), 'loose');
  writeFileSync(join(dir, 'new.txt'), 'new');
  const before = git(dir, 'diff', '--cached');
  const status = git(dir, 'status', '--porcelain');
  assert.notEqual(healMasterSync(dir, { fetch: false })[0].status, 'blocked');
  assert.equal(git(dir, 'diff', '--cached'), before);
  assert.equal(git(dir, 'status', '--porcelain'), status);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
  assert.equal(readFileSync(join(dir, 'doc.md'), 'utf8'), 'loose');
});
test('mirror retains local commits and divergent master even when HEAD is detached', (t) => {
  const { dir, base } = fixture(t);
  writeFileSync(join(dir, 'doc.md'), 'local');
  git(dir, 'commit', '-am', 'local');
  const local = git(dir, 'rev-parse', 'HEAD');
  assert.equal(healMasterSync(dir, { fetch: false })[0].status, 'blocked');
  git(dir, 'switch', '--detach', base);
  assert.equal(healMasterSync(dir, { fetch: false })[0].status, 'blocked');
  assert.equal(git(dir, 'rev-parse', 'master'), local);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
});
test('dry mirror inspection changes no state', (t) => {
  const { dir, base } = fixture(t);
  assert.equal(healMasterSync(dir, { dry: true })[0].status, 'would-fix');
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'master');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
});

test('unrelated attached branch is retained even when it matches origin', (t) => {
  const { dir, base } = fixture(t);
  git(dir, 'switch', '-c', 'operator-work');
  assert.equal(healMasterSync(dir, { fetch: false })[0].status, 'blocked');
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'operator-work');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
});
test('plan 5454: harness-branch detach is off by default (a clean claude/x is still refused)', (t) => {
  const { dir, base } = fixture(t);
  git(dir, 'switch', '-c', 'claude/x');
  assert.equal(healMasterSync(dir, { fetch: false })[0].status, 'blocked');
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'claude/x');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
});
test('plan 5454: an opted-in clean claude/x is detached at origin/master with its ref kept', (t) => {
  const { dir } = fixture(t);
  git(dir, 'switch', '-c', 'claude/x');
  const report = healMasterSync(dir, { fetch: false, detachBranch: (b) => b === 'claude/x' });
  assert.ok(
    report.every((x) => x.status !== 'blocked'),
    JSON.stringify(report),
  );
  assert.equal(report[0].status, 'fixed');
  assert.throws(() => git(dir, 'symbolic-ref', '-q', 'HEAD'));
  assert.equal(git(dir, 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'refs/remotes/origin/master'));
  assert.equal(git(dir, 'rev-parse', 'refs/heads/claude/x'), git(dir, 'rev-parse', 'HEAD'));
});
test('fresh main index lock is never removed', (t) => {
  const { dir } = fixture(t);
  const lock = join(dir, '.git', 'index.lock');
  writeFileSync(lock, 'live');
  const report = healStaleLocks(dir);
  assert.ok(report.some((x) => x.step === 'stale-locks' && /fresh/.test(x.detail)));
  assert.equal(readFileSync(lock, 'utf8'), 'live');
});

test('published bytes converge while unrelated staged/unstaged/untracked edits retain distinctions', (t) => {
  const { dir, base } = fixture(t);
  writeFileSync(join(dir, 'foreign.md'), 'before');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'foreign base');
  const start = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, 'doc.md'), 'published');
  git(dir, 'commit', '-am', 'published');
  const target = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '--hard', start);
  git(dir, 'update-ref', 'refs/remotes/origin/master', target);
  writeFileSync(join(dir, 'doc.md'), 'published');
  writeFileSync(join(dir, 'foreign.md'), 'staged foreign');
  git(dir, 'add', 'foreign.md');
  writeFileSync(join(dir, 'foreign.md'), 'unstaged foreign');
  writeFileSync(join(dir, 'untracked.md'), 'loose');
  const stage = git(dir, 'show', ':foreign.md');
  const diff = git(dir, 'diff', '--', 'foreign.md');
  assert.equal(healMasterSync(dir, { fetch: false })[0].status, 'fixed');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), target);
  assert.equal(git(dir, 'show', ':foreign.md'), stage);
  assert.equal(git(dir, 'diff', '--', 'foreign.md'), diff);
  assert.equal(readFileSync(join(dir, 'untracked.md'), 'utf8'), 'loose');
  assert.equal(git(dir, 'status', '--porcelain', '--', 'doc.md'), '');
});
test('third staged version of published path is retained and ff refuses', (t) => {
  const { dir, base } = fixture(t);
  writeFileSync(join(dir, 'doc.md'), 'published');
  git(dir, 'commit', '-am', 'published');
  const target = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '--hard', base);
  writeFileSync(join(dir, 'doc.md'), 'third staged');
  git(dir, 'add', '.');
  writeFileSync(join(dir, 'doc.md'), 'published');
  const stage = git(dir, 'show', ':doc.md');
  assert.throws(() => settleMainMirror(dir, target));
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
  assert.equal(git(dir, 'show', ':doc.md'), stage);
  assert.equal(readFileSync(join(dir, 'doc.md'), 'utf8'), 'published');
});
test('interrupted preparation leaves safe staged published data and retry finishes idempotently', (t) => {
  const { dir, base } = fixture(t);
  writeFileSync(join(dir, 'doc.md'), 'published');
  git(dir, 'commit', '-am', 'published');
  const target = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '--hard', base);
  writeFileSync(join(dir, 'doc.md'), 'published');
  assert.throws(() =>
    settleMainMirror(dir, target, {
      beforeFastForward: () => {
        throw new Error('fixture crash before ff');
      },
    }),
  );
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
  assert.equal(git(dir, 'show', ':doc.md'), 'published');
  assert.equal(readFileSync(join(dir, 'doc.md'), 'utf8'), 'published');
  assert.equal(settleMainMirror(dir, target).settled, true);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), target);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.equal(settleMainMirror(dir, target).settled, true);
});

test('real coordination writer resolves and publishes from a converted detached MAIN', (t) => {
  const { dir } = fixture(t);
  const origin = join(dir, 'origin.git');
  git(dir, 'clone', '--bare', dir, origin);
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'fetch', 'origin');
  assert.equal(healMasterSync(dir, { fetch: false })[0].status, 'fixed');
  const moduleUrl = new URL('./coord-git.mjs', import.meta.url).href;
  const script = `import {resolveMain,coordWrite} from ${JSON.stringify(moduleUrl)};const dir=resolveMain();const r=coordWrite(dir,{mutate:()=>({'README.md':'published from mirror\\n'}),message:'docs: detached mirror fixture',tool:'fixture'});console.log(JSON.stringify({dir,sha:r.sha}));`;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, COORD_MAIN_DIR: '', HUSKY: '0' },
  });
  assert.match(JSON.parse(output.trim()).sha, /^[a-f0-9]{40}$/);
  assert.match(git(origin, 'show', 'master:README.md'), /published from mirror/);
  assert.throws(() => git(dir, 'rev-parse', '--verify', 'refs/heads/master'));
  git(dir, 'switch', '-c', 'operator-owned');
  assert.throws(() =>
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {resolveMain} from ${JSON.stringify(moduleUrl)};resolveMain();`,
      ],
      { cwd: dir, env: { ...process.env, COORD_MAIN_DIR: '' }, stdio: 'pipe' },
    ),
  );
});

test('5489: zero-byte index refuses mirror without touching working files', (t) => {
  const { dir, base } = fixture(t);
  writeFileSync(join(dir, 'doc.md'), 'keep my work');
  writeFileSync(join(dir, '.git', 'index'), '');
  const [result] = healMasterSync(dir, { fetch: false });
  assert.equal(result.outcome, 'torn-index');
  assert.equal(result.status, 'blocked');
  assert.match(JSON.stringify(result), /"outcome":"torn-index"/);
  // plan 6870: the printed recovery never overwrites a working file.
  assert.match(result.recovery, /^git read-tree HEAD && node scripts\/heal-main\.mjs$/);
  assert.equal(spawnSync('bash', ['-n', '-c', result.recovery]).status, 0); // valid shell
  assert.doesNotMatch(result.recovery, /git checkout --|reset --mixed/);
  assert.equal(readFileSync(join(dir, 'doc.md'), 'utf8'), 'keep my work');
  assert.equal(readFileSync(join(dir, '.git', 'index')).length, 0);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
  const cli = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./heal-main.mjs', import.meta.url)), '--json'],
    {
      env: { ...process.env, COORD_MAIN_DIR: dir },
      encoding: 'utf8',
    },
  );
  assert.equal(cli.status, 1);
  const json = JSON.parse(cli.stdout);
  assert.ok(
    json.report.some((row) => row.outcome === 'torn-index' && row.recovery === result.recovery),
  );
  assert.equal(readFileSync(join(dir, 'doc.md'), 'utf8'), 'keep my work');
  git(dir, 'read-tree', 'HEAD'); // the printed first step rebuilds the index, edit kept
  assert.equal(readFileSync(join(dir, 'doc.md'), 'utf8'), 'keep my work');
  assert.equal(git(dir, 'status', '--porcelain'), 'M doc.md');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base);
});

test('5489: status truncated-index diagnostic names torn-index before mirror writes', (t) => {
  const { dir } = fixture(t);
  const calls = [];
  const [result] = healMasterSync(dir, {
    run: (args) => {
      calls.push(args);
      const e = new Error('status failed');
      e.stderr = 'fatal: index file smaller than expected';
      throw e;
    },
  });
  assert.equal(result.outcome, 'torn-index');
  assert.deepEqual(calls, [['status', '--porcelain', '--untracked-files=normal']]);
});

test('5489: heal stale locks reports held for MAIN and linked worktrees', (t) => {
  const { dir } = fixture(t);
  writeFileSync(join(dir, '.git', 'index.lock'), 'live index bytes');
  // A zero threshold is not needed: backdate only this isolated fixture lock.
  const time = new Date(Date.now() - 60_000);
  utimesSync(join(dir, '.git', 'index.lock'), time, time);
  const results = healStaleLocks(dir, {
    _sweepWorktreeIndexLocks: () => [
      { outcome: 'held', reason: 'live-git-process: 42 git add', lockPath: '/fixture/index.lock' },
    ],
  });
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.outcome, 'held');
    assert.match(
      result.detail,
      result.reason === 'lock-non-empty'
        ? /the lock file is non-empty \(a write may be in flight, or a crash left it mid-write\); spared until it is 20 minutes idle and no git process old enough to own it is running/
        : /a live git process holds it, spared/,
    );
    assert.ok(result.reason);
  }
});

test('5489 R2: dry held reasons and one probe across MAIN and worktrees', (t) => {
  const { dir } = fixture(t);
  const wt = join(dir, 'linked');
  git(dir, 'worktree', 'add', '-b', 'linked', wt);
  const locks = [join(dir, '.git/index.lock'), join(dir, '.git/worktrees/linked/index.lock')];
  for (const lock of locks) {
    writeFileSync(lock, '');
    const time = new Date(Date.now() - 60000);
    utimesSync(lock, time, time);
  }
  let calls = 0;
  const report = healStaleLocks(dir, {
    dry: true,
    probe: () => {
      calls++;
      return { live: true };
    },
  });
  assert.equal(calls, 1);
  assert.ok(report.every((row) => row.outcome === 'held'));
  writeFileSync(locks[0], 'bytes');
  const time = new Date(Date.now() - 60000);
  utimesSync(locks[0], time, time);
  const [nonempty] = healStaleLocks(dir, { dry: true, probe: () => ({ live: false }) });
  assert.match(
    nonempty.detail,
    /the lock file is non-empty \(a write may be in flight, or a crash left it mid-write\); spared until it is 20 minutes idle and no git process old enough to own it is running/,
  );
  assert.doesNotMatch(nonempty.detail, /live git process/);
});

test('5489 R2: zero-age MAIN lock is reported', (t) => {
  const { dir } = fixture(t);
  const lock = join(dir, '.git/index.lock');
  writeFileSync(lock, '');
  const time = new Date(1700000000000);
  utimesSync(lock, time, time);
  t.mock.method(Date, 'now', () => time.getTime());
  assert.match(healStaleLocks(dir)[0].detail, /present but fresh/);
});

test('5489 R3: truncated sanity blocks before mirror commands with cheap torn header', (t) => {
  const { dir } = fixture(t);
  writeFileSync(join(dir, '.git/index'), 'DIRC');
  const [result] = healMasterSync(dir, {
    indexSanityOptions: {
      exec: (_bin, args) => (args.includes('ls-tree') ? 'path\n'.repeat(1000) : 'fixture-head'),
    },
    run: () => assert.fail('mirror must not run'),
  });
  assert.equal(result.outcome, 'torn-index');
});
test('5489 R4: unknown sanity blocks without recovery commands', (t) => {
  const { dir } = fixture(t);
  const [result] = healMasterSync(dir, {
    indexSanityOptions: {
      exec: (_bin, args) => {
        if (args.includes('rev-parse')) return 'fixture-head';
        if (args.includes('ls-tree')) return 'path\n'.repeat(1000);
        assert.ok(args.includes('ls-files'), args.join(' '));
        throw new Error('corrupt index probe');
      },
    },
    run: () => assert.fail('mirror must not run'),
  });
  assert.equal(result.status, 'blocked');
  assert.match(result.detail, /probe-error: git ls-files --cached failed/);
  assert.match(result.detail, /inspect `\.git\/index` by hand before any recovery/);
  assert.doesNotMatch(result.detail, /git reset|git checkout/);
  assert.equal(Object.hasOwn(result, 'recovery'), false);
});
test('5489 R3: vanished lock during stat is absent', (t) => {
  const { dir } = fixture(t);
  const lock = join(dir, '.git/index.lock');
  writeFileSync(lock, '');
  const [result] = healStaleLocks(dir, {
    stat: () => {
      rmSync(lock);
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    },
  });
  assert.match(result.detail, /vanished|no index.lock/);
  assert.doesNotMatch(result.detail, /fresh/);
});

for (const dry of [false, true])
  test(`5489 R2: non-empty MAIN diagnosis dry=${dry}`, (t) => {
    const { dir } = fixture(t);
    const lock = join(dir, '.git/index.lock');
    writeFileSync(lock, 'bytes');
    const time = new Date(Date.now() - 60000);
    utimesSync(lock, time, time);
    const [result] = healStaleLocks(dir, { dry });
    assert.equal(result.outcome, 'held');
    assert.match(
      result.detail,
      /the lock file is non-empty \(a write may be in flight, or a crash left it mid-write\); spared until it is 20 minutes idle and no git process old enough to own it is running/,
    );
    assert.doesNotMatch(result.detail, /live git process/);
  });

for (const code of ['EPERM', 'EACCES', 'EBUSY', 'EIO'])
  test(`5489 R4: MAIN lock stat ${code} is blocked`, (t) => {
    const { dir } = fixture(t);
    const lock = join(dir, '.git/index.lock');
    writeFileSync(lock, '');
    const [result] = healStaleLocks(dir, {
      stat: () => {
        throw Object.assign(new Error(code), { code });
      },
    });
    assert.equal(result.status, 'blocked');
    assert.match(result.detail, new RegExp(code));
    assert.equal(readFileSync(lock, 'utf8'), '');
  });

test('5489 R4: ratio and staged deletions block mirror commands', (t) => {
  const { dir } = fixture(t);
  let deletionRead = false;
  const [result] = healMasterSync(dir, {
    indexSanityOptions: {
      exec: (_bin, args) => {
        if (args.includes('rev-parse')) return 'ratio-head';
        if (args.includes('ls-tree')) return 'path\n'.repeat(1000);
        if (args.includes('ls-files')) return '';
        if (args.includes('config')) return 'false';
        if (args.includes('sparse-checkout')) return '';
        assert.ok(args.includes('--diff-filter=D'));
        deletionRead = true;
        return 'path\n'.repeat(1000);
      },
    },
    run: () => assert.fail('mirror must not run'),
  });
  assert.equal(deletionRead, true);
  assert.equal(result.outcome, 'torn-index');
});

// plan 5519: the mirror settle computes without the lock and holds it only to install.
function catchUp(t, n) {
  const { dir, base } = fixture(t);
  for (let i = 0; i < n; i++) writeFileSync(join(dir, `f ${i} å.md`), `old ${i}`);
  writeFileSync(join(dir, 'gone.md'), 'gone');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'start');
  const start = git(dir, 'rev-parse', 'HEAD');
  for (let i = 0; i < n; i++) writeFileSync(join(dir, `f ${i} å.md`), `new ${i}`);
  rmSync(join(dir, 'gone.md'));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'target');
  const target = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '--hard', start);
  // Half the published bytes (and the deletion) already sit in the working tree.
  for (let i = 0; i < n; i += 2) writeFileSync(join(dir, `f ${i} å.md`), `new ${i}`);
  rmSync(join(dir, 'gone.md'));
  return { dir, base, start, target, lock: join(dir, '.git', 'index.lock') };
}
const realGit = (dir, args, opts = {}) =>
  execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    input: opts.input,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...opts.env, HUSKY: '0', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
// Each spawn costs ~460 ms of fake time (the measured per-path cost); the stub sweeper removes
// any lock it has seen for 30 s of that time, as a sibling's age-only sweeper does.
function sweepingGit(lock) {
  const calls = [];
  let now = 0;
  let seen;
  let swept = 0;
  const _git = (dir, args, opts) => {
    now += 460;
    let st;
    try {
      st = statSync(lock, { bigint: true });
    } catch {
      seen = undefined;
    }
    if (st) {
      if (!seen || seen.ino !== st.ino) seen = { ino: st.ino, at: now };
      else if (now - seen.at >= 30_000) {
        rmSync(lock);
        swept++;
        seen = undefined;
      }
    }
    calls.push({ args, locked: Boolean(st) });
    return realGit(dir, args, opts);
  };
  return { _git, calls, swept: () => swept };
}
test('5519: a catch-up of hundreds of paths completes under a 30 s sweeper, few spawns', (t) => {
  const counts = [];
  for (const n of [4, 300]) {
    const { dir, target, lock } = catchUp(t, n);
    const s = sweepingGit(lock);
    assert.equal(settleMainMirror(dir, target, { _git: s._git }).settled, true);
    assert.equal(s.swept(), 0);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target);
    assert.equal(git(dir, 'status', '--porcelain'), '');
    const firstLocked = s.calls.findIndex((c) => c.locked);
    const compute = s.calls
      .slice(0, firstLocked)
      .map((c) => c.args[0])
      .filter((a) => ['diff', 'ls-files', 'hash-object', 'config'].includes(a));
    assert.ok(compute.length <= 5, compute.join(' '));
    // Under the lock: the HEAD re-check, the index re-read and one update-index.
    const locked = s.calls.slice(firstLocked, firstLocked + 3).map((c) => c.args[0]);
    assert.deepEqual(locked, ['rev-parse', 'ls-files', 'update-index']);
    counts.push(s.calls.length);
  }
  assert.equal(counts[0], counts[1], 'spawn count does not grow with the path count');
});
test('5519: HEAD moving after the compute pass recomputes once; a second move is refused', (t) => {
  const make = () => {
    const { dir, base } = fixture(t);
    const mids = [];
    for (const name of ['mid1', 'mid2']) {
      writeFileSync(join(dir, `${name}.md`), name);
      git(dir, 'add', '.');
      git(dir, 'commit', '-m', name);
      mids.push(git(dir, 'rev-parse', 'HEAD'));
    }
    writeFileSync(join(dir, 'doc.md'), 'published');
    git(dir, 'commit', '-am', 'published');
    const target = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'reset', '--hard', base);
    return { dir, mids, target, lock: join(dir, '.git', 'index.lock') };
  };
  const once = make();
  const passes = [];
  const result = settleMainMirror(once.dir, once.target, {
    afterCompute: ({ pass }) => {
      passes.push(pass);
      if (pass === 1) git(once.dir, 'merge', '--ff-only', once.mids[0]);
    },
  });
  assert.equal(result.settled, true);
  assert.deepEqual(passes, [1, 2]);
  assert.equal(git(once.dir, 'rev-parse', 'HEAD'), once.target);
  const twice = make();
  assert.throws(
    () =>
      settleMainMirror(twice.dir, twice.target, {
        afterCompute: ({ pass }) => git(twice.dir, 'merge', '--ff-only', twice.mids[pass - 1]),
      }),
    (e) => e.outcome === 'head-moved' && /moved twice/.test(e.message),
  );
  assert.equal(git(twice.dir, 'rev-parse', 'HEAD'), twice.mids[1]);
  assert.equal(existsSync(twice.lock), false, 'own lock released');
});
function published(t) {
  const { dir, base } = fixture(t);
  writeFileSync(join(dir, 'doc.md'), 'published bytes that are long');
  git(dir, 'commit', '-am', 'published');
  const target = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '--hard', base);
  writeFileSync(join(dir, 'doc.md'), 'published bytes that are long');
  const index = join(dir, '.git', 'index');
  return { dir, base, target, index, lock: `${index}.lock`, before: readFileSync(index) };
}
test('5519: a lock replaced before the rename is neither installed nor removed', (t) => {
  const f = published(t);
  t.after(() => rmSync(f.lock, { force: true }));
  const replace = ({ lock }) => {
    unlinkSync(lock);
    writeFileSync(lock, 'x'); // a sibling's fresh, shorter lock
  };
  assert.throws(
    () => settleMainMirror(f.dir, f.target, { beforeRename: replace }),
    (e) => e.outcome === 'lock-replaced',
  );
  assert.equal(readFileSync(f.lock, 'utf8'), 'x', 'foreign lock left in place');
  assert.deepEqual(readFileSync(f.index), f.before, 'index byte-identical');
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
});
test('5519: heal-main names a lock-replaced settle in its blocked row', (t) => {
  const f = published(t);
  git(f.dir, 'update-ref', 'refs/remotes/origin/master', f.target);
  const [row] = healMasterSync(f.dir, {
    fetch: false,
    settle: () => {
      throw Object.assign(new Error('lock-replaced: fixture'), { outcome: 'lock-replaced' });
    },
  });
  assert.equal(row.status, 'blocked');
  assert.equal(row.outcome, 'lock-replaced');
  assert.match(row.detail, /rerun node scripts\/heal-main\.mjs/);
});
test('5519: a shorter file at the rename point never stays installed as the index', (t) => {
  const f = published(t);
  t.after(() => rmSync(f.lock, { force: true }));
  // Truncated in place: same inode, so only the size/ctime half of the identity catches it.
  assert.throws(
    () => settleMainMirror(f.dir, f.target, { beforeRename: ({ lock }) => truncateSync(lock, 12) }),
    (e) => e.outcome === 'lock-replaced',
  );
  assert.deepEqual(readFileSync(f.index), f.before, 'index byte-identical');
  assert.equal(readFileSync(f.lock).length, 12, 'the short file stays a lock, never the index');
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
});
test('5519: an installed index of the wrong size is replaced by the pre-install bytes', (t) => {
  const f = published(t);
  const realStat = fs.statSync;
  t.mock.method(fs, 'statSync', (p, o) =>
    p === f.index && o?.bigint ? { ...realStat(p, o), size: 1n } : realStat(p, o),
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.throws(
    () => settleMainMirror(f.dir, f.target),
    (e) => e.outcome === 'index-size-mismatch' && /previous index was restored/.test(e.message),
  );
  assert.deepEqual(readFileSync(f.index), f.before, 'index byte-identical');
  assert.equal(existsSync(f.lock), false);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
});
test('5519: the temp dir is removed even when closeSync and the lock removal throw', (t) => {
  const f = published(t);
  const made = [];
  let lockFd;
  const real = {
    mkdtempSync: fs.mkdtempSync,
    openSync: fs.openSync,
    closeSync: fs.closeSync,
    rmSync: fs.rmSync,
  };
  t.mock.method(fs, 'openSync', (p, ...rest) => {
    const fd = real.openSync(p, ...rest);
    if (p === f.lock) lockFd = fd;
    return fd;
  });
  t.mock.method(fs, 'mkdtempSync', (...a) => {
    const d = real.mkdtempSync(...a);
    made.push(d);
    return d;
  });
  t.mock.method(fs, 'closeSync', (fd) => {
    real.closeSync(fd);
    if (fd === lockFd) throw Object.assign(new Error('EIO close'), { code: 'EIO' });
  });
  t.mock.method(fs, 'rmSync', (p, o) => {
    if (p === f.lock) throw Object.assign(new Error('EPERM rm'), { code: 'EPERM' });
    return real.rmSync(p, o);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(f.lock, { force: true });
  });
  const _git = (dir, args, opts) => {
    if (args[0] === 'update-index') throw new Error('fixture: update-index dies under the lock');
    return realGit(dir, args, opts);
  };
  assert.throws(() => settleMainMirror(f.dir, f.target, { _git }), /update-index dies/);
  assert.equal(made.length, 1);
  assert.equal(existsSync(made[0]), false, 'temp dir removed');
  assert.equal(existsSync(f.lock), true, 'the failed removal is what left the lock');
});
test('5519: heal-main start sweeps hour-old mirror-index dirs and keeps fresh ones', (t) => {
  const { dir } = fixture(t);
  const root = mkdtempSync(join(tmpdir(), 'mirror-temps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = join(root, 'mirror-index-old');
  const fresh = join(root, 'mirror-index-fresh');
  const other = join(root, 'not-mirror-old');
  for (const d of [old, fresh, other]) {
    mkdirSync(d);
    writeFileSync(join(d, 'index'), 'x');
  }
  const twoHours = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(old, twoHours, twoHours);
  utimesSync(other, twoHours, twoHours);
  const dry = runHeal(dir, { fetch: false, dry: true, mirrorTempRoot: root });
  assert.equal(dry[0].status, 'would-fix');
  assert.equal(existsSync(old), true);
  const report = runHeal(dir, { fetch: false, mirrorTempRoot: root });
  assert.equal(report[0].step, 'mirror-temp');
  assert.equal(report[0].status, 'fixed');
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(other), true);
});
test('5519: --main names the MAIN checkout to heal', (t) => {
  const { dir } = fixture(t);
  const cli = (...args) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./heal-main.mjs', import.meta.url)), ...args],
      {
        cwd: tmpdir(),
        env: { ...process.env, COORD_MAIN_DIR: '' },
        encoding: 'utf8',
      },
    );
  const run = cli('--main', dir, '--dry', '--json');
  const mirror = JSON.parse(run.stdout).report.find((row) => row.step === 'mirror');
  assert.equal(mirror.status, 'would-fix', run.stderr);
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'master', 'dry changes nothing');
  const bad = cli('--main');
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage:.*--main <MAIN dir>/);
});
test('5519 r1: an index a later writer replaced after the install is never reverted', (t) => {
  const f = published(t);
  const realStat = fs.statSync;
  t.mock.method(fs, 'statSync', (p, o) => {
    const st = realStat(p, o);
    if (p !== f.index) return st;
    return o?.bigint ? { ...st, ino: st.ino + 1n, size: 3n } : { ...st, ino: st.ino + 1, size: 3 };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal(settleMainMirror(f.dir, f.target).settled, true);
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.target);
});
test(
  '5519 r1: names stdin-paths would misread still converge',
  {
    skip:
      process.platform === 'win32' &&
      'a Windows file name cannot hold `"` or a newline, so a Windows checkout never has such a path',
  },
  (t) => {
    const { dir } = fixture(t);
    const names = ['"quoted.md', 'new\nline.md'];
    for (const n of names) writeFileSync(join(dir, n), 'old');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'start');
    const start = git(dir, 'rev-parse', 'HEAD');
    for (const n of names) writeFileSync(join(dir, n), 'new');
    git(dir, 'commit', '-am', 'target');
    const target = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'reset', '--hard', start);
    for (const n of names) writeFileSync(join(dir, n), 'new');
    assert.equal(settleMainMirror(dir, target).settled, true);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target);
    assert.equal(git(dir, 'status', '--porcelain'), '');
  },
);
test('5519 r1: --main given a subdirectory heals its repository', (t) => {
  const f = published(t);
  const origin = mkdtempSync(join(tmpdir(), 'mirror-origin-'));
  t.after(() => rmSync(origin, { recursive: true, force: true }));
  git(origin, 'init', '--bare', '-q');
  git(f.dir, 'remote', 'add', 'origin', origin);
  git(f.dir, 'push', '-q', 'origin', `${f.target}:refs/heads/master`);
  mkdirSync(join(f.dir, 'sub'));
  const run = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./heal-main.mjs', import.meta.url)),
      '--main',
      join(f.dir, 'sub'),
      '--json',
    ],
    { cwd: tmpdir(), env: { ...process.env, COORD_MAIN_DIR: '' }, encoding: 'utf8' },
  );
  const mirror = JSON.parse(run.stdout).report.find((row) => row.step === 'mirror');
  assert.equal(mirror.status, 'fixed', JSON.stringify(mirror));
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.target);
});
test('5519 r2: the restore never overwrites an index a later writer installed first', (t) => {
  const f = published(t);
  const realStat = fs.statSync;
  let replaced = false;
  t.mock.method(fs, 'statSync', (p, o) => {
    const st = realStat(p, o);
    if (p !== f.index || !o?.bigint || replaced) return st;
    // Our installed index reads short, and a sibling installs its own before the restore.
    replaced = true;
    writeFileSync(`${f.index}.sibling`, 'sibling index bytes');
    fs.renameSync(`${f.index}.sibling`, f.index);
    return { ...st, size: 1n };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.throws(
    () => settleMainMirror(f.dir, f.target),
    (e) => e.outcome === 'index-size-mismatch' && /left as is/.test(e.message),
  );
  assert.equal(readFileSync(f.index, 'utf8'), 'sibling index bytes');
  assert.equal(existsSync(f.lock), false);
});
test(
  '5519 r2: --main keeps a trailing space in the checkout path',
  {
    skip:
      process.platform === 'win32' &&
      'Windows drops a trailing space from a folder name, so a checkout path cannot end in one there',
  },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'mirror-space-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, 'main ');
    mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'master');
    git(dir, 'config', 'user.email', 'test@example.test');
    git(dir, 'config', 'user.name', 'Test');
    writeFileSync(join(dir, 'doc.md'), 'base');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
    const run = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./heal-main.mjs', import.meta.url)),
        '--main',
        dir,
        '--dry',
        '--json',
      ],
      { cwd: tmpdir(), env: { ...process.env, COORD_MAIN_DIR: '' }, encoding: 'utf8' },
    );
    const mirror = JSON.parse(run.stdout).report.find((row) => row.step === 'mirror');
    assert.equal(mirror.status, 'would-fix', JSON.stringify(mirror));
  },
);
test('5519 r3: with no inode identity a short install is still refused, never restored', (t) => {
  const f = published(t);
  const realStat = fs.statSync;
  const realFstat = fs.fstatSync;
  t.mock.method(fs, 'fstatSync', (fd, o) =>
    o?.bigint ? { ...realFstat(fd, o), ino: 0n } : realFstat(fd, o),
  );
  t.mock.method(fs, 'statSync', (p, o) => {
    const st = realStat(p, o);
    if (!o?.bigint) return st;
    return p === f.index ? { ...st, ino: 0n, size: 1n } : { ...st, ino: 0n };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.throws(
    () => settleMainMirror(f.dir, f.target),
    (e) => e.outcome === 'index-size-mismatch' && /not restored/.test(e.message),
  );
  assert.equal(git(f.dir, 'rev-parse', 'HEAD'), f.base);
});

// plan 5781: heal-main names each dirty changed path: absorbed as published, or kept.
test('5781: the mirror row names paths absorbed as published and paths kept as unpublished', (t) => {
  const { dir } = fixture(t);
  writeFileSync(join(dir, 'note.md'), 'n0');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'note');
  const start = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, 'doc.md'), 'v1');
  git(dir, 'commit', '-am', 'v1');
  writeFileSync(join(dir, 'doc.md'), 'v2');
  writeFileSync(join(dir, 'note.md'), 'n1');
  git(dir, 'commit', '-am', 'v2');
  const target = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '--hard', start);
  git(dir, 'update-ref', 'refs/remotes/origin/master', target);
  writeFileSync(join(dir, 'doc.md'), 'v1'); // an earlier published version
  writeFileSync(join(dir, 'note.md'), 'n0 and my own line'); // never published
  const blocked = healMasterSync(dir, { fetch: false });
  assert.equal(blocked[0].status, 'blocked');
  assert.deepEqual(blocked[0].kept, ['note.md']);
  assert.match(blocked[0].detail, /absorbed as published: doc\.md \(rewritten to origin's bytes\)/);
  assert.match(blocked[0].detail, /note\.md: working bytes were never published/);
  assert.doesNotMatch(blocked[0].detail, /kept as unpublished work/, 'no second listing');
  assert.equal(readFileSync(join(dir, 'note.md'), 'utf8'), 'n0 and my own line');
  writeFileSync(join(dir, 'note.md'), 'n0');
  const fixed = healMasterSync(dir, { fetch: false });
  assert.equal(fixed[0].status, 'fixed');
  assert.deepEqual(fixed[0].absorbed, ['doc.md']);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), target);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

// plan 6870: a kept path carries its reason and a recovery that cannot lose work.
test('6870: the mirror row names why each path is kept and a recovery that writes nothing it should not', (t) => {
  const { dir } = fixture(t);
  writeFileSync(join(dir, 'note.md'), 'n0');
  writeFileSync(join(dir, "it's.md"), 's0');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'note');
  const start = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, 'note.md'), 'n1');
  writeFileSync(join(dir, "it's.md"), 's1');
  git(dir, 'commit', '-am', 'target');
  const target = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '--hard', start);
  git(dir, 'update-ref', 'refs/remotes/origin/master', target);
  writeFileSync(join(dir, 'note.md'), 'n0 and my own line'); // disk side: never published
  const staged = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], {
    input: 'staged only',
    encoding: 'utf8',
  }).trim();
  git(dir, 'update-index', '--cacheinfo', `100644,${staged},it's.md`); // staged side
  const [row] = healMasterSync(dir, { fetch: false });
  assert.equal(row.status, 'blocked');
  assert.deepEqual([...row.kept].sort(), ["it's.md", 'note.md']);
  const why = Object.fromEntries(row.keptReasons.map((k) => [k.path, k]));
  assert.equal(why['note.md'].side, 'disk');
  assert.equal(why['note.md'].recovery, `git -C '${dir}' diff HEAD -- 'note.md'`);
  assert.equal(why["it's.md"].side, 'staged');
  assert.doesNotMatch(why["it's.md"].recovery, /note\.md/);
  assert.match(row.detail, /note\.md: working bytes were never published/);
  assert.match(row.detail, /it's\.md: staged entry is in no published commit/);
  // The staged-side line run as printed saves the staged bytes, then unstages that path only.
  execFileSync('bash', ['-c', why["it's.md"].recovery]);
  const saved = join(dir, '.scratch', 'mirror-staged', staged.slice(0, 12));
  assert.equal(readFileSync(saved, 'utf8'), 'staged only');
  assert.equal(readFileSync(join(dir, "it's.md"), 'utf8'), 's0');
  assert.equal(readFileSync(join(dir, 'note.md'), 'utf8'), 'n0 and my own line');
  assert.equal(git(dir, 'status', '--porcelain', '--', "it's.md"), '');
});

test('6870: a staged-side kept path with no stage-0 entry gets a read-only step, never the save line', (t) => {
  const { dir } = fixture(t);
  writeFileSync(join(dir, 'note.md'), 'n0');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'note');
  const start = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, 'note.md'), 'n1');
  git(dir, 'commit', '-am', 'target');
  const target = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '--hard', start);
  git(dir, 'update-ref', 'refs/remotes/origin/master', target);
  // A detached MAIN (as the real mirror is): `switch --detach` refuses an unmerged index.
  git(dir, 'switch', '--detach', 'HEAD');
  git(dir, 'update-ref', '-d', 'refs/heads/master');
  // plan 6939: a real unmerged entry (stages 1-3) on a path the target commit changes.
  const at = (rev) => git(dir, 'rev-parse', `${rev}:note.md`);
  const stages = [
    `0 ${'0'.repeat(at(start).length)}\tnote.md`,
    `100644 ${at(start)} 1\tnote.md`,
    `100644 ${at(start)} 2\tnote.md`,
    `100644 ${at(target)} 3\tnote.md`,
  ];
  execFileSync('git', ['-C', dir, 'update-index', '--index-info'], {
    input: stages.join('\n') + '\n',
  });
  const [row] = healMasterSync(dir, { fetch: false });
  assert.equal(row.status, 'blocked');
  assert.deepEqual(row.kept, ['note.md']);
  assert.equal(
    row.keptReasons[0].recovery,
    `git -C '${dir}' diff --cached HEAD -- 'note.md' && git -C '${dir}' ls-files -s -- 'note.md'`,
  );
  assert.doesNotMatch(row.detail, /cat-file|restore --staged/);
});

test('6939: an already-current checkout with a staged entry names it in the mirror row', (t) => {
  const { dir } = fixture(t);
  const blob = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], {
    input: 'staged only',
    encoding: 'utf8',
  }).trim();
  git(dir, 'update-index', '--add', '--cacheinfo', `100644,${blob},never-committed.md`);
  const [row] = healMasterSync(dir, { fetch: false });
  assert.match(row.detail, /never-committed\.md/);
  assert.notEqual(row.status, 'clean');
});

test('6939: an already-current checkout with a clean index makes no settle call and stays clean', (t) => {
  const { dir } = fixture(t);
  git(dir, 'switch', '--detach', 'HEAD');
  git(dir, 'update-ref', '-d', 'refs/heads/master');
  let calls = 0;
  const [row] = healMasterSync(dir, {
    fetch: false,
    settle: () => {
      calls += 1;
      return {};
    },
  });
  assert.equal(calls, 0);
  assert.equal(row.status, 'clean');
});

test('6870: the mirror row names staged entries a settle left as they are', (t) => {
  const { dir, base } = fixture(t);
  const settle = () => ({ settled: true, absorbed: [], kept: [], leftStaged: ['note.md'] });
  git(dir, 'commit', '--allow-empty', '-m', 'ahead');
  git(dir, 'update-ref', 'refs/remotes/origin/master', git(dir, 'rev-parse', 'HEAD'));
  git(dir, 'reset', '--hard', base);
  const [row] = healMasterSync(dir, { fetch: false, settle });
  assert.match(row.detail, /staged entries this settle did not take \(.*\): note\.md/);
});

// ── plan 6577: heal-main sweeps git's other locks through the one gate ──
const age = (path, ms) => {
  const time = new Date(Date.now() - ms);
  utimesSync(path, time, time);
};
const OLD = 21 * 60_000;
const noGit = () => ({ live: false, processes: [] });

test('6577: heal-main clears every named git lock kind, dry and real, with one probe', (t) => {
  const { dir, base } = fixture(t);
  const g = join(dir, '.git');
  mkdirSync(join(g, 'worktrees', 'wt'), { recursive: true });
  const cases = [
    'refs/remotes/origin/x.lock',
    'packed-refs.lock',
    'HEAD.lock',
    'ORIG_HEAD.lock',
    'AUTO_MERGE.lock',
    'config.lock',
    'shallow.lock',
    'objects/maintenance.lock',
    'worktrees/wt/HEAD.lock',
    'worktrees/wt/ORIG_HEAD.lock',
    'worktrees/wt/AUTO_MERGE.lock',
  ];
  for (const rel of cases) {
    const path = join(g, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, base.trim().padEnd(40, '0').slice(0, 40) + '\n');
    age(path, OLD);
    let calls = 0;
    const probe = () => {
      calls++;
      return noGit();
    };
    const dry = healStaleLocks(dir, { dry: true, probe });
    const row = dry.find((x) => x.detail.endsWith(path));
    assert.equal(row?.status, 'would-fix', rel);
    assert.equal(existsSync(path), true, rel);
    const real = healStaleLocks(dir, { probe });
    assert.equal(real.find((x) => x.detail.endsWith(path))?.status, 'fixed', rel);
    assert.equal(existsSync(path), false, rel);
    assert.ok(calls <= 2, rel); // one per sweep
    writeFileSync(path, 'x\n');
    age(path, 60_000);
    const young = healStaleLocks(dir, { probe: noGit });
    assert.equal(young.find((x) => x.detail.endsWith(path))?.status, 'clean', rel);
    assert.equal(existsSync(path), true, rel);
    rmSync(path, { force: true });
  }
  // the cleared ref lock no longer blocks an update of that ref
  const refLock = join(g, 'refs/remotes/origin/x.lock');
  writeFileSync(refLock, base.trim() + '\n');
  age(refLock, OLD);
  assert.throws(() => git(dir, 'update-ref', 'refs/remotes/origin/x', base.trim()));
  healStaleLocks(dir, { probe: noGit });
  git(dir, 'update-ref', 'refs/remotes/origin/x', base.trim());
});

test('6577: one probe for the whole sweep, and a git process old enough spares a ref lock', (t) => {
  const { dir } = fixture(t);
  const g = join(dir, '.git');
  const locks = [
    join(g, 'HEAD.lock'),
    join(g, 'objects/maintenance.lock'),
    join(g, 'refs/heads/z.lock'),
  ];
  for (const lock of locks) {
    writeFileSync(lock, 'x\n');
    age(lock, OLD);
  }
  let calls = 0;
  const report = healStaleLocks(dir, {
    probe: () => {
      calls++;
      return {
        live: false,
        processes: [
          {
            pid: 77,
            args: 'git maintenance run',
            startMs: Date.now() - OLD - 60_000,
            maintenance: true,
          },
        ],
      };
    },
  });
  assert.equal(calls, 1);
  for (const lock of locks) {
    const row = report.find((x) => x.detail.endsWith(lock));
    assert.equal(row.status, 'blocked');
    assert.match(row.detail, /77 git maintenance run/);
    assert.equal(existsSync(lock), true);
  }
  const failed = healStaleLocks(dir, {
    probe: () => {
      throw new Error('timeout');
    },
  });
  for (const lock of locks) {
    assert.equal(failed.find((x) => x.detail.endsWith(lock)).reason, 'probe-unavailable');
    assert.equal(existsSync(lock), true);
  }
});

test('6577: the sweep touches nothing outside git lock names, and reports one clean row when idle', (t) => {
  const { dir } = fixture(t);
  const g = join(dir, '.git');
  const keep = [
    join(g, 'other.lock'),
    join(g, 'coord-publish-turn-x'),
    join(g, 'objects/pack/foo.lock'),
  ];
  mkdirSync(join(g, 'objects/pack'), { recursive: true });
  for (const p of keep) {
    writeFileSync(p, 'x');
    age(p, OLD);
  }
  mkdirSync(join(g, 'plan-view.lock'));
  age(join(g, 'plan-view.lock'), OLD);
  const target = join(g, 'linked-target');
  const link = join(g, 'refs/heads/y.lock');
  const inner = join(target, 'inner.lock');
  if (process.platform === 'win32') {
    // A file symlink needs a Windows privilege the operator's box lacks (EPERM, plan 6577 local
    // leg); a junction needs none and is the link kind E6 most needs to skip there.
    // The target holds an old lock-named file: a sweep that followed the junction would delete it.
    mkdirSync(target);
    writeFileSync(inner, 'x');
    age(inner, OLD);
    symlinkSync(target, link, 'junction');
  } else {
    writeFileSync(target, 'x');
    symlinkSync(target, link);
  }
  const report = healStaleLocks(dir, { probe: noGit });
  const mustExist = [...keep, join(g, 'plan-view.lock'), link, target];
  if (process.platform === 'win32') mustExist.push(inner);
  for (const p of mustExist) assert.equal(existsSync(p), true, p);
  assert.deepEqual(
    report.map((x) => x.status),
    ['clean'],
  );
  for (const p of [...keep, link]) rmSync(p, { force: true });
  if (process.platform === 'win32') rmSync(inner, { force: true });
  rmSync(join(g, 'plan-view.lock'), { recursive: true, force: true });
  const idle = healStaleLocks(dir, { probe: noGit });
  assert.equal(idle.length, 1);
  assert.equal(idle[0].status, 'clean');
});

test('6577: a failed probe spares an empty MAIN index.lock until 20 minutes, then clears it', (t) => {
  const { dir } = fixture(t);
  const lock = join(dir, '.git', 'index.lock');
  for (const probe of [
    () => {
      throw new Error('x');
    },
    () => undefined,
    () => ({ live: 'yes' }),
    () => ({ live: true, detail: 12 }),
  ]) {
    writeFileSync(lock, '');
    age(lock, 60_000);
    const held = healStaleLocks(dir, { probe });
    assert.equal(held[0].reason, 'probe-unavailable');
    assert.equal(existsSync(lock), true);
    age(lock, OLD);
    assert.equal(healStaleLocks(dir, { probe })[0].status, 'fixed');
    assert.equal(existsSync(lock), false);
  }
});

function writePackFiles(dir, hex, text, idleMs = OLD) {
  const stem = join(dir, '.git', 'objects', 'pack', 'pack-' + hex.repeat(40));
  const pack = stem + '.pack';
  const index = stem + '.idx';
  const keep = stem + '.keep';
  writeFileSync(pack, 'pack data');
  writeFileSync(index, 'pack index');
  writeFileSync(keep, text);
  age(keep, idleMs);
  return { pack, index, keep };
}

test('6964: pack lock collection defaults to the current hostname and ignores case', (t) => {
  const { dir } = fixture(t);
  const localHost = hostname();
  const upperHost = localHost.toUpperCase();
  const host = upperHost === localHost ? localHost.toLowerCase() : upperHost;
  const { keep } = writePackFiles(dir, 'a', `fetch-pack 123 on ${host}\n`);

  assert.deepEqual(collectGitLocks(join(dir, '.git')), [
    { path: keep, kind: 'pack-keep', pid: '123', host },
  ]);
});

test('6964: dry and real healing report a local fetch lock and preserve its pack and index', (t) => {
  const { dir } = fixture(t);
  const { pack, index, keep } = writePackFiles(dir, 'a', 'fetch-pack 123 on Test-Host\r\n');
  const opts = { hostname: 'test-host', probe: noGit };
  const dry = healStaleLocks(dir, { ...opts, dry: true });
  assert.deepEqual(
    dry.map((row) => row.status),
    ['would-fix'],
  );
  assert.match(dry[0].detail, /123 on Test-Host/);
  assert.ok(dry[0].detail.endsWith(keep));
  assert.ok(existsSync(keep));

  const report = healStaleLocks(dir, opts);
  assert.deepEqual(
    report.map((row) => row.status),
    ['fixed'],
  );
  assert.match(report[0].detail, /123 on Test-Host/);
  assert.ok(report[0].detail.endsWith(keep));
  assert.ok(!existsSync(keep));
  assert.equal(readFileSync(pack, 'utf8'), 'pack data');
  assert.equal(readFileSync(index, 'utf8'), 'pack index');
});

test('6964: a git process old enough to own the pack lock spares it even with a different pid', (t) => {
  const { dir } = fixture(t);
  const { keep } = writePackFiles(dir, 'a', 'fetch-pack 123 on test-host');
  const { mtimeMs } = statSync(keep);
  const sweep = (startMs) =>
    healStaleLocks(dir, {
      hostname: 'test-host',
      probe: () => ({
        live: true,
        processes: [{ pid: 456, args: 'git fetch', startMs }],
      }),
    });
  const held = sweep(mtimeMs - 1_000);
  assert.deepEqual(
    held.map((row) => row.status),
    ['clean'],
  );
  assert.match(held[0].detail, /456 git fetch/);
  assert.equal(reportNeedsOperator(held), false);
  assert.ok(existsSync(keep));

  assert.deepEqual(
    sweep(mtimeMs + 3_000).map((row) => row.status),
    ['fixed'],
  );
  assert.ok(!existsSync(keep));
});

test('6964: a young fetch lock is clean and requires no probe', (t) => {
  const { dir } = fixture(t);
  const { keep } = writePackFiles(dir, 'a', 'fetch-pack 123 on test-host\n', 60_000);
  let probes = 0;
  const report = healStaleLocks(dir, {
    hostname: 'test-host',
    probe: () => {
      probes++;
      return noGit();
    },
  });
  assert.deepEqual(
    report.map((row) => row.status),
    ['clean'],
  );
  assert.match(report[0].detail, /under 20 minutes/);
  assert.ok(existsSync(keep));
  assert.equal(probes, 0);
});

test('6964: foreign, empty and unrecognized keep files get one clean row each and skip the probe', (t) => {
  const { dir } = fixture(t);
  const cases = [
    ['a', 'fetch-pack 123 on other-host\n', /names another computer \(other-host\)/],
    ['b', '', /not a fetch lock/],
    ['c', 'keep this pack', /not a fetch lock/],
    ['d', 'fetch-pack 123 on test-host\n\n', /not a fetch lock/],
    ['e', 'fetch-pack 123 on test-host\r', /not a fetch lock/],
  ].map(([hex, text, reason]) => ({ ...writePackFiles(dir, hex, text), reason }));
  let probes = 0;
  const report = healStaleLocks(dir, {
    hostname: 'test-host',
    probe: () => {
      probes++;
      return noGit();
    },
  });
  assert.equal(report.length, cases.length);
  for (const { keep, reason } of cases) {
    const row = report.find((row) => row.detail.endsWith(keep));
    assert.equal(row?.status, 'clean', keep);
    assert.match(row.detail, reason);
    assert.ok(existsSync(keep));
  }
  assert.equal(probes, 0);
});

test('6964: a failed probe leaves a clean row for an old fetch lock', (t) => {
  const { dir } = fixture(t);
  const { keep } = writePackFiles(dir, 'a', 'fetch-pack 123 on test-host\n');
  const report = healStaleLocks(dir, {
    hostname: 'test-host',
    probe: () => {
      throw new Error('timeout');
    },
  });
  assert.deepEqual(
    report.map((row) => row.status),
    ['clean'],
  );
  assert.equal(report[0].reason, 'probe-unavailable');
  assert.equal(reportNeedsOperator(report), false);
  assert.ok(existsSync(keep));
});

test('6964: the sweep skips linked and non-file pack lock entries', (t) => {
  const { dir } = fixture(t);
  const { keep } = writePackFiles(dir, 'a', 'fetch-pack 123 on test-host\n');
  const target = join(dir, 'link-target');
  fs.renameSync(keep, target);
  const directory = join(dir, '.git', 'objects', 'pack', 'pack-' + 'b'.repeat(40) + '.keep');
  mkdirSync(directory);
  if (process.platform === 'win32') {
    // Directory junctions need no symlink privilege on Windows.
    symlinkSync(directory, keep, 'junction');
  } else {
    symlinkSync(target, keep);
  }
  const report = healStaleLocks(dir, { hostname: 'test-host', probe: noGit });
  assert.deepEqual(
    report.map((row) => row.detail),
    ['no stale git lock found'],
  );
  assert.ok(fs.lstatSync(keep).isSymbolicLink());
  assert.ok(existsSync(directory));
  assert.equal(readFileSync(target, 'utf8'), 'fetch-pack 123 on test-host\n');
});

test('6964: a failed pack lock delete warns without blocking heal-main', (t) => {
  const { dir } = fixture(t);
  const { keep } = writePackFiles(dir, 'a', 'fetch-pack 123 on test-host\n');
  const realRm = fs.rmSync;
  // front-door-ok: inject a filesystem failure for this path on any platform or user account.
  fs.rmSync = (path, options) => {
    if (path === keep) throw Object.assign(new Error('test delete denied'), { code: 'EPERM' });
    return realRm(path, options);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.rmSync = realRm;
    syncBuiltinESMExports();
  });

  const report = healStaleLocks(dir, { hostname: 'test-host', probe: noGit });
  assert.deepEqual(
    report.map((row) => row.status),
    ['warn'],
  );
  assert.match(report[0].detail, /123 on test-host.*delete itself failed/);
  assert.equal(reportNeedsOperator(report), false);
  assert.ok(existsSync(keep));
});
