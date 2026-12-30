// Name-paired tests for the new weekly-cleanup module and its CLI (plan 6954).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { scrubGitRepoSelectors } from './child-env.mjs';
import { reapCloudLandedWorktrees } from './reap-cloud-landed-worktrees.mjs';
import { claimReapInflight, clearReapInflight } from './sweep-deferred-worktrees.mjs';
import { main, runWeeklyCleanup } from './weekly-cleanup.mjs';

scrubGitRepoSelectors();

const now = new Date('2026-11-29T23:30:00Z');
const date = '2026-11-29';
const queue = { fetched: true, fault: null, parsed: { entries: [] } };
const reapResult = (fields = {}) => ({ rows: [], removed: [], deferred: [], ...fields });
const sweepResult = () => ({ swept: [], kept: [], dropped: [] });
const candidate = (dir) => ({ dir, class: 'A', reasons: [] });

function fixture(t) {
  const MAIN = realpathSync(mkdtempSync(join(tmpdir(), 'weekly-cleanup-')));
  t.after(() => rmSync(MAIN, { recursive: true, force: true }));
  const stateDir = join(MAIN, '.scratch', 'weekly-cleanup');
  const markerDir = join(MAIN, '.scratch', 'sweep-fixture');
  const root = join(MAIN, '.claude', 'worktrees');
  mkdirSync(root, { recursive: true });
  const logs = [];
  const output = [];
  const errors = [];
  const env = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: MAIN,
    USERPROFILE: MAIN,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(MAIN, 'empty-gitconfig'),
    GIT_TEMPLATE_DIR: join(MAIN, 'git-template'),
  };
  mkdirSync(env.GIT_TEMPLATE_DIR);
  writeFileSync(env.GIT_CONFIG_GLOBAL, '');
  const options = {
    env,
    now,
    stateDir,
    cwd: MAIN,
    out: (line) => output.push(line),
    err: (line) => errors.push(line),
    deps: {
      reap: () => reapResult(),
      retire: () => ({ eligible: 0, deleted: 0, kept: 0, retry: [] }),
      sweep: sweepResult,
      sweepMarkerDir: () => markerDir,
      claimMarker: () => ({ claimed: true, token: 'fixture-token' }),
      clearMarker: () => {},
      freeBytes: () => 1024,
      formatBytes: (bytes) => `${bytes / 1024} KB`,
      listProcessRows: () => [],
      readQueue: () => queue,
      exists: existsSync,
      remove: () => assert.fail('unexpected removal'),
      spawnDetached: () => assert.fail('unexpected child'),
      isolatedEnv: () => env,
      writeRunLog: (entry, context) => {
        assert.deepEqual(context, { cwd: MAIN, env, now });
        logs.push(entry);
        return { ok: true };
      },
    },
  };
  return {
    MAIN,
    root,
    markerDir,
    stateDir,
    logs,
    output,
    errors,
    options,
    folder(name) {
      const dir = join(root, name);
      mkdirSync(dir);
      return dir;
    },
    report: () => readFileSync(join(stateDir, `${date}.md`), 'utf8'),
    run: () => runWeeklyCleanup(MAIN, options).code,
    cli: (argv, cwd = MAIN) => main(argv, { ...options, cwd }),
    git(dir, ...args) {
      // This tiny repo's Git commands completed within one second on the plan 6954 build box.
      return execFileSync('git', ['-C', dir, ...args], {
        env,
        timeout: 10_000,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trimEnd();
    },
  };
}

function tempRepo(f) {
  f.git(f.MAIN, 'init', '-q', '-b', 'master');
}

function tempRepoWithWorktree(f) {
  tempRepo(f);
  const tree = f.git(f.MAIN, 'write-tree');
  const head = f.git(
    f.MAIN,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit-tree',
    tree,
    '-m',
    'Fixture root',
  );
  f.git(f.MAIN, 'update-ref', 'refs/heads/master', head);
  f.git(f.MAIN, 'update-ref', 'refs/remotes/origin/master', head);
  const dir = join(f.root, '4785-wt');
  f.git(f.MAIN, 'worktree', 'add', '-q', '-b', 'worktree-4785-wt', dir);
  return dir;
}

test('attempts five candidates inline without handing the reaper a cap', (t) => {
  const f = fixture(t);
  const rows = Array.from({ length: 5 }, (_, i) => candidate(f.folder(`plan-${i + 1}`)));
  const removed = [];
  const cleared = [];
  const ladderOptions = { run() {}, pwshExe() {}, exists: existsSync, platform: process.platform };
  f.options.deps.reap = (dir, options) => {
    assert.equal(dir, f.MAIN);
    assert.equal(options.apply, true);
    assert.equal(Object.hasOwn(options, 'maxRemovals'), false);
    assert.deepEqual(Object.keys(options.deps).sort(), [
      'cwd',
      'listProcessRows',
      'queue',
      'remove',
    ]);
    for (const row of rows) options.deps.remove(dir, row.dir, ladderOptions);
    return reapResult({ rows, removed: rows });
  };
  f.options.deps.remove = (mainDir, dir, options) => {
    assert.equal(mainDir, f.MAIN);
    assert.equal(options, ladderOptions);
    rmdirSync(dir);
    removed.push(dir);
  };
  f.options.deps.claimMarker = (mainDir, { dir }) => {
    assert.equal(mainDir, f.MAIN);
    return { claimed: true, token: `token for ${dir}` };
  };
  f.options.deps.clearMarker = (mainDir, dir, token) => {
    assert.equal(mainDir, f.MAIN);
    assert.equal(token, `token for ${dir}`);
    cleared.push(dir);
  };
  const readings = [1024, 2048];
  f.options.deps.freeBytes = (dir) => {
    assert.equal(dir, f.MAIN);
    return readings.shift();
  };
  assert.equal(f.run(), 0);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(
    removed,
    rows.map((row) => row.dir),
  );
  assert.deepEqual(cleared, [...removed, f.markerDir]);
  const report = f.report();
  assert.doesNotMatch(report, /^ALARM:/m);
  assert.equal(report.match(/— deleted$/gm).length, 5);
  assert.match(report, /Folders before cleanup: 5/);
  assert.match(report, /Folders after cleanup: 0/);
  assert.match(report, /Free space before cleanup: 1 KB/);
  assert.match(report, /Free space after cleanup: 2 KB/);
});

test('runs the sweep after reaping and supplies a spawner that starts nothing', (t) => {
  const f = fixture(t);
  const order = [];
  const dir = f.folder('teardown-deferred');
  f.options.deps.reap = () => {
    order.push('reap');
    return reapResult();
  };
  f.options.deps.sweep = (mainDir, options) => {
    order.push('sweep');
    assert.equal(mainDir, f.MAIN);
    assert.equal(options.dry, false);
    assert.deepEqual(options.spawnReapRemoval(mainDir, { dir }), {
      status: 'left-for-inline-reap',
    });
    rmdirSync(dir);
    return { ...sweepResult(), swept: [{ dir }] };
  };
  assert.equal(f.run(), 0);
  assert.deepEqual(order, ['reap', 'sweep']);
  assert.match(f.report(), /teardown-deferred — deleted/);
  assert.doesNotMatch(f.report(), /^ALARM:/m);
});

test('--dry-run writes a dry report and uses read-only deletion modes', (t) => {
  const f = fixture(t);
  tempRepo(f);
  const dir = f.folder('candidate');
  f.options.deps.reap = (_, { apply }) => {
    assert.equal(apply, false);
    return reapResult({ rows: [candidate(dir)] });
  };
  f.options.deps.sweep = (_, { dry }) => {
    assert.equal(dry, true);
    return sweepResult();
  };
  assert.equal(f.cli(['--dry-run']), 0);
  assert.match(f.report(), /^# Weekly cleanup 2026-11-29 \(dry run\)/);
  assert.match(f.report(), /candidate — left: .*\[candidate\]/);
  assert.doesNotMatch(f.report(), /^ALARM:/m);
  assert.equal(f.logs[0].outcome, 'dry-run');
});

test('each S6 condition raises its own alarm and only alarms prefix the log subject', (t) => {
  const cases = [
    [
      (f) => () => reapResult({ rows: [candidate(f.folder('candidate'))] }),
      /found candidates but removed no folders/,
    ],
    [() => () => reapResult({ fetchFailed: true }), /could not fetch origin/],
    [() => () => reapResult({ planReadFailed: true }), /plan store could not be read/],
    [
      (f) => {
        f.options.deps.listProcessRows = () => null;
        return (_, { deps }) => {
          assert.equal(deps.listProcessRows({}), null);
          return reapResult();
        };
      },
      /process list could not be read/,
    ],
    [
      (f) => {
        f.options.deps.readQueue = () => ({ fetched: false, fault: null });
        return (dir, { deps }) => {
          assert.equal(deps.queue(dir).fetched, false);
          return reapResult();
        };
      },
      /landing queue could not be read/,
    ],
    [
      () => () => {
        throw new Error('fixture failed');
      },
      /reaper threw/,
    ],
    [() => () => reapResult(), null],
  ];
  for (const [reaper, alarm] of cases) {
    const f = fixture(t);
    f.options.deps.reap = reaper(f);
    assert.equal(f.run(), 0);
    const lines = f.report().match(/^ALARM:.+$/gm) ?? [];
    assert.equal(lines.length, alarm ? 1 : 0);
    assert.equal(f.logs.length, 1);
    assert.equal(f.logs[0].subject.startsWith('ALARM:'), Boolean(alarm));
    assert.equal(f.logs[0].outcome, alarm ? 'alarm' : 'clean');
    if (alarm) assert.match(lines[0], alarm);
  }
});

test('a thrown cleanup step still writes the report and exits zero', (t) => {
  const f = fixture(t);
  tempRepo(f);
  f.options.deps.freeBytes = () => {
    throw new Error('statfs fixture failure');
  };
  assert.equal(f.cli([]), 0);
  assert.match(
    f.report(),
    /^ALARM: Reading free space before cleanup threw\. statfs fixture failure/m,
  );
  assert.match(f.report(), /Free space after cleanup: unknown/);

  const blocked = join(f.MAIN, 'blocked-report-directory');
  writeFileSync(blocked, 'This file prevents creation of the report directory.');
  f.options.stateDir = blocked;
  assert.equal(f.cli([]), 2);
  assert.match(f.errors.at(-1), /Could not write the weekly cleanup report/);
});

test('a failed run log write adds one line and exits zero', (t) => {
  const f = fixture(t);
  tempRepo(f);
  f.options.deps.writeRunLog = ({ file }) => {
    assert.ok(existsSync(file));
    return { ok: false, reason: 'fixture write refused' };
  };
  assert.equal(f.cli([]), 0);
  assert.deepEqual(f.report().match(/^Run log was not written\..+$/gm), [
    'Run log was not written. fixture write refused',
  ]);
});

test('a reported removal still on disk is listed as left', (t) => {
  const f = fixture(t);
  const row = candidate(f.folder('still-here'));
  f.options.deps.reap = () => reapResult({ rows: [row], removed: [row] });
  assert.equal(f.run(), 0);
  assert.match(f.report(), /still-here — left: .*\[reported removed\]/);
  assert.match(f.report(), /Deleted: 0/);
  assert.match(f.report(), /^ALARM: The reaper found candidates but removed no folders/m);
});

test('counts a folder that disappears without a reported removal separately', (t) => {
  const f = fixture(t);
  const dir = f.folder('disappeared');
  f.options.deps.reap = () => {
    rmdirSync(dir);
    return reapResult();
  };
  assert.equal(f.run(), 0);
  assert.match(f.report(), /^- disappeared — gone: removed by something else during the run$/m);
  assert.match(f.report(), /^- Deleted: 0\n- Left: 0\n- Gone: 1$/m);
});

test('counts a folder removed before a throw as deleted without an alarm', (t) => {
  const f = fixture(t);
  const row = candidate(f.folder('removed-before-throw'));
  f.options.deps.remove = (_, dir) => {
    rmdirSync(dir);
    throw new Error('git worktree prune failed');
  };
  f.options.deps.reap = (mainDir, { deps }) => {
    assert.throws(() => deps.remove(mainDir, row.dir), /git worktree prune failed/);
    return reapResult({ rows: [row], deferred: [row] });
  };
  assert.equal(f.run(), 0);
  const report = f.report();
  assert.match(report, /^- removed-before-throw — deleted$/m);
  assert.match(report, /^- Deleted: 1\n- Left: 0\n- Gone: 0$/m);
  assert.doesNotMatch(report, /^ALARM:/m);
  assert.equal(f.logs[0].outcome, 'clean');
});

test('reports an individual removal throw as a deferral without an alarm', (t) => {
  const f = fixture(t);
  const stuck = candidate(f.folder('stuck'));
  const removed = candidate(f.folder('removed'));
  f.options.deps.remove = () => {
    throw new Error('folder is locked');
  };
  f.options.deps.reap = (mainDir, { deps }) => {
    assert.throws(() => deps.remove(mainDir, stuck.dir), /folder is locked/);
    rmdirSync(removed.dir);
    return reapResult({ rows: [stuck, removed], removed: [removed], deferred: [stuck] });
  };
  assert.equal(f.run(), 0);
  const report = f.report();
  assert.match(report, /stuck — left: .*\[cloud-landed-reap\]/);
  assert.doesNotMatch(report, /^ALARM:/m);
});

test('leaves a real temporary worktree whose removal marker a live owner holds', (t) => {
  const f = fixture(t);
  const dir = tempRepoWithWorktree(f);
  const markerOptions = {
    isAlive: () => true,
    startTimeOf: () => 'fixture process start',
    now: now.getTime(),
  };
  assert.equal(claimReapInflight(f.MAIN, { dir }, { ...markerOptions, pid: 4242 }).claimed, true);
  f.options.deps.claimMarker = (mainDir, target) =>
    claimReapInflight(mainDir, target, markerOptions);
  f.options.deps.clearMarker = clearReapInflight;
  let removalCalls = 0;
  f.options.deps.remove = () => {
    removalCalls++;
  };
  let result;
  f.options.deps.reap = (mainDir, options) => {
    result = reapCloudLandedWorktrees(mainDir, {
      ...options,
      deps: {
        ...options.deps,
        git: (gitDir, args) => (args[0] === 'fetch' ? '' : f.git(gitDir, ...args)),
        planIo: () => ({ list: () => ['docs/superpowers/plans/archive/4785-wt.md'] }),
        claim: () => ({ held: false }),
        listOpenFileHolders: () => [],
        recordDeferred: () => {},
      },
    });
    return result;
  };
  assert.equal(f.run(), 0);
  assert.equal(result.deferred.length, 1);
  assert.equal(removalCalls, 0);
  assert.ok(existsSync(dir));
  assert.match(
    f.report(),
    /4785-wt — left: Being removed by another cleanup run\. \[REAP_INFLIGHT\]/,
  );
  assert.match(f.report(), /Left because another remover holds the folder: 1/);
});

test('a held sweep marker leaves the reaper free to proceed', (t) => {
  const f = fixture(t);
  const reap = t.mock.method(f.options.deps, 'reap');
  const clear = t.mock.method(f.options.deps, 'clearMarker');
  f.options.deps.claimMarker = () => ({ claimed: false, pid: 4242 });
  assert.equal(f.run(), 0);
  assert.equal(reap.mock.callCount(), 1);
  assert.equal(clear.mock.callCount(), 0);
  assert.match(
    f.report(),
    /The deferred sweep was skipped: another cleanup sweep held the sweep marker/,
  );
});

for (const held of [true, false]) {
  test(`does not call the deferred sweep when the marker is ${held ? 'held' : 'unreadable'}`, (t) => {
    const f = fixture(t);
    f.options.deps.claimMarker = () => {
      if (held) return { claimed: false, pid: 4242 };
      throw new Error('marker read failed');
    };
    const sweep = t.mock.method(f.options.deps, 'sweep');
    assert.equal(f.run(), 0);
    assert.equal(sweep.mock.callCount(), 0);
    assert.doesNotMatch(f.report(), /^ALARM:/m);
    if (!held) assert.match(f.report(), /the sweep marker could not be checked/);
  });
}

test('--detach starts one child in MAIN with the starter cwd and prints its pid and log path', (t) => {
  const f = fixture(t);
  const dir = tempRepoWithWorktree(f);
  const calls = [];
  const child = new EventEmitter();
  child.pid = 4242;
  let unrefs = 0;
  child.unref = () => {
    unrefs++;
  };
  let reaps = 0;
  let sweeps = 0;
  f.options.deps.reap = () => {
    reaps++;
    return reapResult();
  };
  f.options.deps.sweep = () => {
    sweeps++;
    return sweepResult();
  };
  f.options.deps.spawnDetached = (args) => {
    calls.push(args);
    return child;
  };
  assert.equal(f.cli(['--detach', '--dry-run'], dir), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].MAIN, f.MAIN);
  assert.equal(calls[0].wtPath, f.MAIN);
  assert.deepEqual(calls[0].env, f.options.env);
  assert.deepEqual(calls[0].childArgs, ['--cwd', dir, '--dry-run']);
  assert.equal(child.listenerCount('error'), 1);
  assert.equal(unrefs, 1);
  assert.equal(reaps, 0);
  assert.equal(sweeps, 0);
  const log = join(f.stateDir, `${date}.log`);
  assert.ok(existsSync(log));
  assert.deepEqual(f.output, [`Weekly cleanup started with pid 4242. Log: ${log}`]);

  const failedChild = new EventEmitter();
  f.options.deps.spawnDetached = () => failedChild;
  assert.equal(f.cli(['--detach'], dir), 2);
  assert.match(f.errors.at(-1), /detached cleanup child did not start/);
  assert.doesNotThrow(() => failedChild.emit('error', new Error('fixture spawn failure')));
  assert.equal(reaps, 0);
  assert.equal(sweeps, 0);
});

test('passes --cwd to the reaper and ignores the detached child positionals', (t) => {
  const f = fixture(t);
  tempRepo(f);
  const dir = f.folder('caller');
  const cwds = [];
  f.options.deps.reap = (_, { deps }) => {
    cwds.push(deps.cwd);
    return reapResult();
  };
  assert.equal(f.cli(['weekly-cleanup', f.MAIN, '--cwd', dir]), 0);
  assert.deepEqual(cwds, [dir]);
});
test('weekly WIP retry respects dry run and reports a refused delete', (t) => {
  const f = fixture(t);
  const seen = [];
  f.options.deps.retire = (_, opts) => {
    seen.push(opts.dry);
    return { eligible: 1, deleted: 0, kept: 0, retry: ['a'.repeat(40)] };
  };
  f.options.dry = true;
  f.run();
  f.options.dry = false;
  f.run();
  assert.deepEqual(seen, [true, false]);
  assert.match(f.report(), /a{40}/);
});

// Plan 9313: large saved copies of the plan list are reported and left in place.
const LIMIT = 100_000_000;
const listHeader = (space = 2) =>
  JSON.stringify(
    { source: 'plans', sha: 'a'.repeat(40), policySha: 'b'.repeat(40), plans: [{ key: '001' }] },
    null,
    space,
  );

// A file under .scratch that begins with `head` and is `size` bytes long, sparse where it can be.
function saved(f, name, head, size = LIMIT + 1) {
  const file = join(f.MAIN, '.scratch', name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, head);
  truncateSync(file, size);
  return file;
}
const savedLines = (f) =>
  readFileSync(join(f.options.stateDir, `${date}.md`), 'utf8')
    .split('\n')
    .filter((line) => /saved plan list|^WARNING:/i.test(line));

for (const dry of [false, true])
  test(`reports large saved plan lists and leaves them in place${dry ? ' on a dry run' : ''}`, (t) => {
    const f = fixture(t);
    f.options.dry = dry;
    const utf16 = (text) => Buffer.from(`\ufeff${text}`, 'utf16le');
    const matches = new Map([
      ['list.json', saved(f, 'list.json', listHeader(), LIMIT + 5)],
      ['a/b/compact.json', saved(f, 'a/b/compact.json', listHeader(0))],
      ['a/windows.txt', saved(f, 'a/windows.txt', utf16(listHeader().replaceAll('\n', '\r\n')))],
      ['a/bom.json', saved(f, 'a/bom.json', `\ufeff${listHeader()}`)],
    ]);
    // Windows allows no line break in a file name.
    if (process.platform !== 'win32')
      matches.set('a/new\nline.json', saved(f, 'a/new\nline.json', listHeader()));
    const read = JSON.stringify({ source: 'plans', sha: 'a', policySha: 'b', plan: { key: '1' } });
    saved(f, 'at-the-limit.json', listHeader(), LIMIT);
    saved(f, 'small.json', listHeader(), 5000);
    saved(f, 'unrelated.bin', 'video');
    saved(f, 'one-plan.json', read);
    saved(f, 'nested.json', `{"note":${listHeader()}}`);
    saved(f, 'quoted.json', `{"source":"plans","sha":"x","note":"\\"plans\\": [","rows":[]}`);
    saved(f, 'words.md', `Run it and read ${listHeader()}`);
    const outside = join(f.MAIN, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'list.json'), listHeader());
    truncateSync(join(outside, 'list.json'), LIMIT + 1);
    symlinkSync(outside, join(f.MAIN, '.scratch', 'linked-folder'), 'junction');
    if (process.platform !== 'win32')
      symlinkSync(join(outside, 'list.json'), join(f.MAIN, '.scratch', 'linked.json'));
    let bytesRead = 0;
    f.options.deps.readBytes = (...args) => {
      const n = readSync(...args);
      bytesRead += n;
      return n;
    };

    assert.equal(f.run(), 0, f.errors.join('\n'));
    const total = matches.size * (LIMIT + 1) + 4;
    assert.deepEqual(savedLines(f), [
      ...[...matches.keys()]
        .sort()
        .map(
          (name) =>
            `- Saved plan list left in place: ${JSON.stringify(name)} (${name === 'list.json' ? LIMIT + 5 : LIMIT + 1} bytes)`,
        ),
      `- Saved plan lists over ${LIMIT} bytes: ${matches.size}, ${total} bytes in all`,
    ]);
    assert.doesNotMatch(f.report(), /policySha/);
    assert.equal(f.logs[0].file, join(f.stateDir, `${date}.md`));
    assert.equal(f.logs[0].outcome, dry ? 'dry-run' : 'clean');
    // Ten files over the limit were looked at, 4,096 bytes each at most.
    assert.ok(bytesRead > 0 && bytesRead <= 10 * 4096, String(bytesRead));
    for (const [name, file] of [...matches, ['outside', join(outside, 'list.json')]]) {
      assert.equal(statSync(file).size, name === 'list.json' ? LIMIT + 5 : LIMIT + 1, name);
      const head = Buffer.alloc(100);
      const fd = openSync(file, 'r');
      readSync(fd, head, 0, 100, 0);
      closeSync(fd);
      assert.ok(head.toString('latin1').replaceAll('\0', '').includes('source'), name);
    }
  });

test('says zero when a complete scan finds no saved plan list, and when there is no scratch folder', (t) => {
  const f = fixture(t);
  const zero = [`- Saved plan lists over ${LIMIT} bytes: 0, 0 bytes in all`];
  // The report folder itself lives under .scratch, so keep it elsewhere for the first run.
  f.options.stateDir = join(f.MAIN, 'reports');
  assert.equal(existsSync(join(f.MAIN, '.scratch')), false);
  assert.equal(f.run(), 0);
  assert.deepEqual(savedLines(f), zero);
  saved(f, 'notes/unrelated.bin', 'video');
  assert.equal(f.run(), 0);
  assert.deepEqual(savedLines(f), zero);
});

test('a linked scratch folder is not followed', (t) => {
  const f = fixture(t);
  f.options.stateDir = join(f.MAIN, 'reports');
  const outside = join(f.MAIN, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'list.json'), listHeader());
  truncateSync(join(outside, 'list.json'), LIMIT + 1);
  symlinkSync(outside, join(f.MAIN, '.scratch'), 'junction');
  assert.equal(f.run(), 0);
  assert.deepEqual(savedLines(f), [
    `- Saved plan lists over ${LIMIT} bytes: 0 found in an incomplete scan, 0 bytes in all`,
    'WARNING: The saved plan list scan skipped ".scratch". [link or junction]',
  ]);
});

test('an unreadable, vanished or swapped entry is a warning, and the scan goes on', (t) => {
  const f = fixture(t);
  saved(f, 'blocked/list.json', listHeader());
  saved(f, 'gone.json', listHeader());
  saved(f, 'locked.json', listHeader());
  saved(f, 'swapped.json', listHeader());
  saved(f, 'z.json', listHeader());
  const other = saved(f, 'other.bin', 'video');
  const failWith = (code) => {
    throw Object.assign(new Error(`fixture ${code}`), { code });
  };
  let fds = 0;
  Object.assign(f.options.deps, {
    listFolder: (dir) => (dir.endsWith('blocked') ? failWith('EACCES') : readdirSync(dir)),
    lstat: (path, options) =>
      path.endsWith('gone.json') ? failWith('ENOENT') : lstatSync(path, options),
    openFile: (path, flags) => {
      if (path.endsWith('locked.json')) failWith('EBUSY');
      const fd = openSync(path.endsWith('swapped.json') ? other : path, flags);
      fds++;
      return fd;
    },
    closeFile: (fd) => {
      fds--;
      closeSync(fd);
    },
  });
  assert.equal(f.run(), 0);
  assert.deepEqual(savedLines(f), [
    `- Saved plan list left in place: "z.json" (${LIMIT + 1} bytes)`,
    `- Saved plan lists over ${LIMIT} bytes: 1 found in an incomplete scan, ${LIMIT + 1} bytes in all`,
    'WARNING: The saved plan list scan skipped "blocked". [EACCES]',
    'WARNING: The saved plan list scan skipped "gone.json". [ENOENT]',
    'WARNING: The saved plan list scan skipped "locked.json". [EBUSY]',
    'WARNING: The saved plan list scan skipped "swapped.json". [changed during the scan]',
  ]);
  assert.equal(fds, 0, 'every opened file was closed');
  // A warning is no alarm: the outcome stays what the cleanup itself gave.
  assert.equal(f.logs[0].outcome, 'clean');
});
