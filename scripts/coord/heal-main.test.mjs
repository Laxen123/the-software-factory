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
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { settleMainMirror } from './coord-git.mjs';
// front-door-ok: runHeal is main()'s report builder; its temp-root seam has no CLI flag.
import { healMasterSync, healStaleLocks, runHeal } from './heal-main.mjs';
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
  assert.match(result.recovery, /git reset --mixed origin\/master/);
  assert.match(result.recovery, /git checkout -- <changed paths>/);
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
        ? /the lock file is non-empty \(a write may be in flight, or a crash left it mid-write\); spared — remove it by hand only after confirming no git process is running/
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
    /the lock file is non-empty \(a write may be in flight, or a crash left it mid-write\); spared — remove it by hand only after confirming no git process is running/,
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
      /the lock file is non-empty \(a write may be in flight, or a crash left it mid-write\); spared — remove it by hand only after confirming no git process is running/,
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
test('5519 r1: names stdin-paths would misread still converge', (t) => {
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
});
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
test('5519 r2: --main keeps a trailing space in the checkout path', (t) => {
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
    [fileURLToPath(new URL('./heal-main.mjs', import.meta.url)), '--main', dir, '--dry', '--json'],
    { cwd: tmpdir(), env: { ...process.env, COORD_MAIN_DIR: '' }, encoding: 'utf8' },
  );
  const mirror = JSON.parse(run.stdout).report.find((row) => row.step === 'mirror');
  assert.equal(mirror.status, 'would-fix', JSON.stringify(mirror));
});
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
