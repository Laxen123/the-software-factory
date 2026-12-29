// scripts/sol-run.test.mjs — name-paired process tests for sol-run.mjs (plan 3912).
// plan 5588: the operator's Codex account switch never reaches this file's Codex spawns.
import { isolateCodexAccount } from '../test-helpers/codex-account-isolation.mjs';
isolateCodexAccount();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  childCommand,
  createIdentityCapture,
  INTERNAL_ERROR,
  isExpectedStdinRace,
  KILL_CONFIRM_MS,
  KILL_FAILED,
  MAX_IDENTITY_BYTES,
  parseArgs,
  rolloutFiles,
  rolloutForThread,
  run,
  writeLog,
} from './sol-run.mjs';
import { forceKillPids, isAlive } from '../test-helpers/kill-tree-test-lib.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const WRAPPER = fileURLToPath(new URL('./sol-run.mjs', import.meta.url));

function fixture(source) {
  const dir = mkdtempSync(join(tmpdir(), 'sol-run-test-'));
  const child = join(dir, 'fake-child.mjs');
  const cwd = join(dir, 'worktree');
  const sessions = join(dir, 'sessions');
  mkdirSync(cwd);
  mkdirSync(sessions);
  writeFileSync(
    child,
    // plan 4005 T3: a runaway-fixture backstop, not a timing assertion. It was 5s, close enough to
    // real fixture lifetimes that a merely SLOW child on a loaded box could be shot with exit 99 and
    // read as a test failure. It is unref'd, so it never holds a healthy child open, and it stays
    // far below node --test's own 900s per-test cap.
    //
    // DERIVED, not a second fixed number (round-3 finding 5d4a80, correcting this plan's own round-2
    // change). Deriving ROLLOUT_FIXTURE_LIFETIME_MS from the quiet window closed one silent coupling
    // and opened another against a hardcoded 60s: raise DEFAULT_TEST_QUIET_MS past ~29.5s and the
    // derived lifetime would exceed the backstop, so every rollout fixture would be shot with exit 99
    // — a configuration that looks valid and fails obscurely. The floor keeps the old 60s for every
    // other fixture; the derivation guarantees the backstop is always the OUTER bound.
    `const fixtureSelfDestruct = setTimeout(() => process.exit(99), ${Math.max(60_000, ROLLOUT_FIXTURE_LIFETIME_MS + 30_000)});\nfixtureSelfDestruct.unref();\n${source}`,
  );
  writeFileSync(join(dir, 'prompt.txt'), 'test prompt');
  return { dir, child, cwd, sessions, prompt: join(dir, 'prompt.txt'), log: join(dir, 'run.log') };
}

// plan 4005 T3: 1500ms, not the 140ms every test here used to inherit. The quiet window is the
// budget a fake child has to get born and say something, so it is measured against REAL process
// startup — and a `node` spawn on a box running a parallel battery routinely costs more than 140ms,
// at which point the module correctly reports STALLED_OUT (3) and the test reads it as a bug. That
// is ambient load deciding the verdict, and it is why this file failed under `--load 3` on a
// DIFFERENT test almost every run (observed: "a wall-clock jump alone does not expire the quiet
// window", then "a child that emits no thread.started event resumes with --last") while passing
// alone every time. 1500ms clears loaded spawn cost by an order of magnitude; the only cost is that
// a test which deliberately stalls now waits 1500ms to be noticed instead of 140ms.
//
// A test whose subject IS the window's own arithmetic overrides this through `extra` (the value
// flags are applied in order, so a later --quiet-ms wins) rather than relying on the default.
const DEFAULT_TEST_QUIET_MS = '1500';

// plan 4005 (review findings 29b9ce, then faa201/2ddf83/f64ec8): the lifetime of the three
// rollout-growth fixtures, DERIVED rather than tracked alongside the window.
//
// The ordering is load-bearing and fails SILENTLY in the dangerous direction: the fixture must
// outlive the quiet window, because the window elapsing mid-life is what makes the growth/liveness
// check run at all. Raise DEFAULT_TEST_QUIET_MS past a hardcoded lifetime and every one of those
// three tests still PASSES — having exercised nothing, while rollout liveness could be broken. A
// second hand-maintained constant is exactly the kind of coupling a later edit breaks without any
// test going red, so the relationship is expressed in code instead of in a comment asking the next
// reader to preserve it.
const ROLLOUT_FIXTURE_LIFETIME_MS = Number(DEFAULT_TEST_QUIET_MS) * 2 + 1000;

function invoke(f, extra = [], envOverrides = {}, execOptions = {}) {
  const args = [
    WRAPPER,
    '--model',
    'fake-sol',
    '--sandbox',
    'fake',
    '--cwd',
    f.cwd,
    '--prompt-file',
    f.prompt,
    '--log',
    f.log,
    '--sessions-dir',
    f.sessions,
    '--fake-child',
    f.child,
    '--quiet-ms',
    DEFAULT_TEST_QUIET_MS,
    '--poll-ms',
    '20',
    ...extra,
  ];
  return new Promise((resolve, reject) => {
    // A nested Node process must not inherit the test runner's IPC role; it is
    // an ordinary CLI child, exactly as the production wrapper is.
    const env = { ...process.env, ...envOverrides };
    delete env.NODE_TEST_CONTEXT;
    execFile(process.execPath, args, { env, ...execOptions }, (error, stdout, stderr) => {
      if (error && error.code == null) reject(error);
      else resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

function killFixtureChild(
  f,
  {
    platform = process.platform,
    aliveFn = isAlive,
    readProcFile = readFileSync,
    forceKillFn = forceKillPids,
  } = {},
) {
  let pid;
  try {
    pid = Number(readFileSync(join(f.dir, 'fake-child.pid'), 'utf8'));
  } catch {
    return;
  }
  if (!Number.isInteger(pid) || pid <= 0 || platform !== 'linux') return;
  try {
    if (!aliveFn(pid)) return;
    const argv = readProcFile(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    if (!argv.includes(f.child)) return;
    forceKillFn([pid]);
  } catch {
    // Identity could not be verified; leaking a test fixture is safer than
    // killing a recycled pid that belongs to another session.
  }
}

test('fixture cleanup requires the fixture path as a whole argv element', () => {
  const f = fixture('');
  const killed = [];
  try {
    writeFileSync(join(f.dir, 'fake-child.pid'), '4321');
    const linuxSymbols = {
      platform: 'linux',
      aliveFn: () => true,
      forceKillFn: (pids) => killed.push(...pids),
    };
    killFixtureChild(f, {
      ...linuxSymbols,
      readProcFile: () => `node\0${f.child}-lookalike\0`,
    });
    assert.deepEqual(killed, [], 'a substring match must not authorize the kill');
    killFixtureChild(f, {
      ...linuxSymbols,
      readProcFile: () => `node\0${f.child}\0`,
    });
    assert.deepEqual(killed, [4321]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a wall-clock jump alone does not expire the quiet window', async () => {
  const f = fixture(`
    import { writeSync } from 'node:fs';
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'clock-id' }) + '\\n');
    setTimeout(() => process.exit(0), 100);
  `);
  const realDateNow = Date.now;
  try {
    const options = parseArgs([
      '--model',
      'fake-sol',
      '--sandbox',
      'fake',
      '--cwd',
      f.cwd,
      '--prompt-file',
      f.prompt,
      '--log',
      f.log,
      '--sessions-dir',
      f.sessions,
      '--fake-child',
      f.child,
      // plan 4005 T3: 5000ms, not the 140ms this test used to pin. The fake child exits at 100ms,
      // so the old margin against a GENUINE (monotonic) quiet-window expiry was 40ms — less than
      // one process spawn under parallel-session load, which made this test fail as STALLED_OUT (3)
      // on every loaded run while passing alone. What the test actually discriminates is unchanged:
      // the faked wall clock below jumps 60_000ms, still an order of magnitude past this window, so
      // a wall-clock implementation would expire it and the real monotonic one does not.
      '--quiet-ms',
      '5000',
      '--poll-ms',
      '20',
      '--max-resumes',
      '0',
    ]);
    let wallNow = 0;
    Date.now = () => wallNow;
    setTimeout(() => {
      wallNow = 60_000;
    }, 10);
    assert.equal(await run(options), 0);
    assert.doesNotMatch(readFileSync(f.log, 'utf8'), /quiet window elapsed/);
  } finally {
    Date.now = realDateNow;
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a stalled start is killed and resumed, and the successful resume exits zero', async () => {
  const f = fixture(`
    import { mkdirSync, writeFileSync, writeSync } from 'node:fs';
    import { join } from 'node:path';
    const mode = process.argv[2];
    const threadId = mode === 'resume' ? 'resumed-session-id' : 'owned-session-id';
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\\n');
    if (mode === 'resume') {
      writeSync(1, 'target=' + process.argv[5] + '\\n');
      process.exit(0);
    }
    const sessions = process.argv[3], cwd = process.argv[4];
    mkdirSync(join(sessions, '2026', '09', '10'), { recursive: true });
    writeFileSync(join(sessions, '2026', '09', '10', 'rollout-now-owned-session-id.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { cwd, session_id: 'owned-session-id' } }) + '\\n');
    setInterval(() => {}, 1000);
  `);
  try {
    const result = await invoke(f, ['--max-resumes', '2']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(readFileSync(f.log, 'utf8'), /thread.started[\s\S]*resuming \(1\/2\)/);
    assert.match(
      readFileSync(f.log, 'utf8'),
      /resume target owned-session-id[\s\S]*target=owned-session-id/,
    );
    assert.doesNotMatch(readFileSync(f.log, 'utf8'), /resume target --last/);
    assert.match(result.stdout, /SOL_RUN_EXIT=0/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test(
  'a SIGTERM-ignoring stalled child is force-killed before resume',
  { skip: process.platform === 'win32' },
  async () => {
    // platform-assert-ok: SIGTERM handlers are POSIX-only; Windows taskkill is already forced.
    const f = fixture(`
    import { writeSync } from 'node:fs';
    const mode = process.argv[2];
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'force-kill-id' }) + '\\n');
    if (mode === 'resume') process.exit(0);
    process.on('SIGTERM', () => writeSync(1, 'ignored-sigterm\\n'));
    setInterval(() => {}, 1000);
  `);
    try {
      const started = Date.now();
      const result = await invoke(f, ['--max-resumes', '1']);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(Date.now() - started >= 2_000, 'force kill should follow the named grace period');
      assert.match(readFileSync(f.log, 'utf8'), /ignored-sigterm[\s\S]*resuming \(1\/1\)/);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  },
);

test(
  'an unconfirmed live child is detached and the wrapper exits KILL_FAILED promptly',
  { skip: process.platform === 'win32' },
  async () => {
    // platform-assert-ok: SIGTERM handlers are POSIX-only; Windows taskkill is already forced.
    const f = fixture(`
    import { writeFileSync, writeSync } from 'node:fs';
    import { join } from 'node:path';
    writeFileSync(join(process.argv[3], '..', 'fake-child.pid'), String(process.pid));
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'kill-failure-id' }) + '\\n');
    process.on('SIGTERM', () => writeSync(1, 'ignored-sigterm\\n'));
    setInterval(() => {}, 1000);
  `);
    try {
      // plan 4005 T3: this test keeps the OLD tight 140ms window instead of inheriting
      // DEFAULT_TEST_QUIET_MS, and the two numbers below are coupled on purpose. The 4s execFile
      // budget is deliberately SHORTER than the wrapper's own KILL_CONFIRM_MS (5s): that gap is what
      // proves "promptly" — an implementation that sat out the whole confirm window would blow the
      // budget. So the budget has to cover `quietMs + the kill path`, and the file-wide 1500ms
      // window ate it (measured: 4034ms, i.e. exactly the cap). Restoring 140ms here is safe in a way
      // it is not elsewhere: this child stalls deliberately and immediately, so a SHORT window can
      // only make the stall verdict this test wants arrive sooner — the false-stall race that
      // motivated raising the default needs a child that was supposed to speak, and this one never is.
      const result = await invoke(
        f,
        ['--max-resumes', '1', '--quiet-ms', '140'],
        { SOL_RUN_TEST_KILL_FAILURE: '1' },
        { timeout: 4_000 },
      );
      const log = readFileSync(f.log, 'utf8');
      assert.equal(result.code, 4, result.stderr);
      assert.match(log, /could not be confirmed dead[\s\S]*refusing to resume/);
      assert.doesNotMatch(log, /resuming \(/);
      assert.match(result.stdout, /SOL_RUN_EXIT=4/);
    } finally {
      killFixtureChild(f);
      rmSync(f.dir, { recursive: true, force: true });
    }
  },
);

test(
  'a confirmTreeFn reporting survivors marks the kill unconfirmed and names them in the log (plan 3929)',
  { skip: process.platform === 'win32' },
  async () => {
    // platform-assert-ok: SIGTERM handlers are POSIX-only; Windows taskkill is already forced.
    const f = fixture(`
    import { writeSync } from 'node:fs';
    const mode = process.argv[2];
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'tree-survivor-id' }) + '\\n');
    if (mode === 'resume') process.exit(0);
    process.on('SIGTERM', () => writeSync(1, 'ignored-sigterm\\n'));
    setInterval(() => {}, 1000);
  `);
    try {
      const options = parseArgs([
        '--model',
        'fake-sol',
        '--sandbox',
        'fake',
        '--cwd',
        f.cwd,
        '--prompt-file',
        f.prompt,
        '--log',
        f.log,
        '--sessions-dir',
        f.sessions,
        '--fake-child',
        f.child,
        '--quiet-ms',
        '140',
        '--poll-ms',
        '20',
        '--max-resumes',
        '1',
      ]);
      // The real child DOES die (default killFn/confirmFn are untouched) — only
      // the injected tree confirmation lies about a survivor, proving the
      // KILL_FAILED path is driven by confirmTreeFn, not just the direct child.
      options.confirmTreeFn = async () => ({
        dead: false,
        survivors: [{ pid: 424242, ppid: 1 }],
      });
      const exitCode = await run(options);
      assert.equal(exitCode, KILL_FAILED);
      const log = readFileSync(f.log, 'utf8');
      assert.match(log, /could not be confirmed dead[\s\S]*refusing to resume/);
      assert.match(log, /surviving pid\(s\): 424242 \(ppid 1\)/);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  },
);

test(
  'the tree confirm shares the same 5000ms budget as the direct-child confirm, and the failure log line matches it (D5, plan 3929 round 1)',
  { skip: process.platform === 'win32' },
  async () => {
    // platform-assert-ok: SIGTERM handlers are POSIX-only; Windows taskkill is already forced.
    // Pre-fix, confirmTreeFn was called with no options object at all, so it
    // silently ran on confirmTreeDead's own 2000ms default while the log
    // line unconditionally claimed 5000ms — a grandchild reaped at 2-5s
    // produced an unnecessary KILL_FAILED with a false timeout in the log.
    const f = fixture(`
    import { writeSync } from 'node:fs';
    const mode = process.argv[2];
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'budget-id' }) + '\\n');
    if (mode === 'resume') process.exit(0);
    process.on('SIGTERM', () => writeSync(1, 'ignored-sigterm\\n'));
    setInterval(() => {}, 1000);
  `);
    try {
      const options = parseArgs([
        '--model',
        'fake-sol',
        '--sandbox',
        'fake',
        '--cwd',
        f.cwd,
        '--prompt-file',
        f.prompt,
        '--log',
        f.log,
        '--sessions-dir',
        f.sessions,
        '--fake-child',
        f.child,
        '--quiet-ms',
        '140',
        '--poll-ms',
        '20',
        '--max-resumes',
        '1',
      ]);
      let capturedOpts;
      options.confirmTreeFn = async (pid, snapshot, opts) => {
        capturedOpts = opts;
        return { dead: false, survivors: [{ pid: 1, ppid: 1 }] };
      };
      const exitCode = await run(options);
      assert.equal(exitCode, KILL_FAILED);
      assert.equal(capturedOpts?.timeoutMs, KILL_CONFIRM_MS);
      assert.match(
        readFileSync(f.log, 'utf8'),
        new RegExp(`could not be confirmed dead within ${KILL_CONFIRM_MS}ms`),
      );
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  },
);

test(
  'a grandchild surviving a CLEAN SIGTERM is still caught — the tree confirm no longer runs only on the SIGKILL path (D6, plan 3929 round 1)',
  { skip: process.platform === 'win32' },
  async () => {
    // platform-assert-ok: no SIGTERM handler in the fixture is POSIX-specific
    // only insofar as SIGTERM itself is; win32 has no SIGTERM path to pin —
    // taskkill /T /F is already the forced whole-tree kill there.
    //
    // Models the commoner branch this defect hid: the DIRECT child obeys
    // SIGTERM and exits within the grace period (terminated === true), so
    // pre-fix the confirm-tree call lived only inside `if (!terminated)` and
    // never ran at all here — a grandchild that ignored the very same
    // SIGTERM went completely unreported and sol-run resumed straight into
    // it. No SIGTERM handler in this fixture, so the direct child dies
    // cleanly and promptly; the injected confirmTreeFn stands in for "a
    // surviving grandchild the real /proc walk would have found".
    const f = fixture(`
    import { writeSync } from 'node:fs';
    const mode = process.argv[2];
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'sigterm-tree-id' }) + '\\n');
    if (mode === 'resume') process.exit(0);
    setInterval(() => {}, 1000);
  `);
    try {
      const options = parseArgs([
        '--model',
        'fake-sol',
        '--sandbox',
        'fake',
        '--cwd',
        f.cwd,
        '--prompt-file',
        f.prompt,
        '--log',
        f.log,
        '--sessions-dir',
        f.sessions,
        '--fake-child',
        f.child,
        '--quiet-ms',
        '140',
        '--poll-ms',
        '20',
        '--max-resumes',
        '1',
      ]);
      let calls = 0;
      options.confirmTreeFn = async () => {
        calls += 1;
        return { dead: false, survivors: [{ pid: 555555, ppid: 1 }] };
      };
      const exitCode = await run(options);
      assert.equal(
        calls,
        1,
        'confirmTreeFn must run on the SIGTERM-success path too, not only after SIGKILL',
      );
      assert.equal(exitCode, KILL_FAILED);
      const log = readFileSync(f.log, 'utf8');
      assert.match(log, /could not be confirmed dead[\s\S]*refusing to resume/);
      assert.match(log, /surviving pid\(s\): 555555 \(ppid 1\)/);
      assert.doesNotMatch(log, /resuming \(/);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  },
);

test('CODEX_HOME supplies the default sessions directory', () => {
  const f = fixture('');
  try {
    const options = parseArgs(
      [
        '--model',
        'fake-sol',
        '--sandbox',
        'fake',
        '--cwd',
        f.cwd,
        '--prompt-file',
        f.prompt,
        '--log',
        f.log,
      ],
      { CODEX_HOME: join(f.dir, 'custom-codex') },
    );
    assert.equal(options.sessionsDir, join(f.dir, 'custom-codex', 'sessions'));
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

// plan 5588: a temp home stands in for the operator's (os.homedir() reads USERPROFILE on Windows
// and HOME elsewhere, at call time), so the account registry read is a fixture, never the real one.
function withTempHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'sol-run-home-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn(home);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  }
}

const REAL_ARGS = (f) => [
  '--model',
  'fake-sol',
  '--sandbox',
  'fake',
  '--cwd',
  f.cwd,
  '--prompt-file',
  f.prompt,
  '--log',
  f.log,
];

test('CODEX_ACCOUNT picks the writer home, its sessions directory and the file-store argv', () => {
  const f = fixture('');
  try {
    withTempHome((home) => {
      const workHome = join(home, '.codex-work');
      mkdirSync(join(home, '.codex'), { recursive: true });
      mkdirSync(workHome, { recursive: true });
      writeFileSync(join(workHome, 'auth.json'), '{}');
      writeFileSync(
        join(home, '.codex', 'accounts.json'),
        JSON.stringify({ version: 2, accounts: { work: workHome } }),
      );
      const options = parseArgs(REAL_ARGS(f), { CODEX_ACCOUNT: 'work' });
      assert.equal(options.codexAccount.account, 'work');
      assert.equal(options.codexAccount.env.CODEX_HOME, workHome);
      assert.equal(options.sessionsDir, join(workHome, 'sessions'));
      for (const invocation of [
        childCommand(options, false, null),
        childCommand(options, true, 'owned-session-id'),
      ]) {
        assert.deepEqual(invocation.args.slice(0, 3), [
          'exec',
          '-c',
          'cli_auth_credentials_store="file"',
        ]);
      }
    });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('an unknown CODEX_ACCOUNT stops the wrapper before any child starts (exit 5)', async () => {
  const f = fixture('');
  // The child's home is the fixture dir, which holds no account registry at all.
  const env = { ...process.env, CODEX_ACCOUNT: 'no-such-account', HOME: f.dir, USERPROFILE: f.dir };
  delete env.CODEX_HOME;
  delete env.NODE_TEST_CONTEXT;
  try {
    const result = await new Promise((resolve, reject) => {
      execFile(process.execPath, [WRAPPER, ...REAL_ARGS(f)], { env }, (error, stdout, stderr) => {
        if (error && error.code == null) reject(error);
        else resolve({ code: error?.code ?? 0, stdout, stderr });
      });
    });
    assert.equal(result.code, INTERNAL_ERROR, result.stderr);
    assert.match(result.stderr, /CODEX_ACCOUNT=no-such-account/);
    assert.match(result.stdout, /SOL_RUN_EXIT=5/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('--effort reaches both a start and a resume, and an unknown level is refused', () => {
  const f = fixture('');
  try {
    const options = parseArgs([...REAL_ARGS(f), '--effort', 'xhigh'], {});
    for (const resume of [false, true])
      assert.ok(
        childCommand(options, resume, 'owned-session-id').args.includes(
          'model_reasoning_effort="xhigh"',
        ),
      );
    assert.throws(() => parseArgs([...REAL_ARGS(f), '--effort', 'huge'], {}), /--effort must be/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('cloud start and resume both reuse the mandatory hook-trust arguments', () => {
  const f = fixture('');
  // plan 3958 review (key 10k7z8u): codexHookTrustArgs' own default now resolves the codex-auth
  // env var NAME from `options.cwd`'s coord.config.json rather than a neutral literal — this
  // fixture's `cwd` carries no coord.config.json of its own, so it must declare one explicitly
  // here (a fixture name, not any real project's) rather than relying on either the generic
  // default or on whatever directory this test process happens to be launched from.
  const authVar = 'FIXTURE_CODEX_AUTH';
  writeFileSync(join(f.cwd, 'coord.config.json'), JSON.stringify({ codexAuthEnvVar: authVar }));
  const prior = process.env[authVar];
  try {
    process.env[authVar] = 'test-auth';
    const options = {
      model: 'fake-sol',
      sandbox: 'danger-full-access',
      cwd: f.cwd,
      promptFile: f.prompt,
    };
    for (const invocation of [
      childCommand(options, false, null),
      childCommand(options, true, 'owned-session-id'),
    ]) {
      assert.ok(invocation.command);
      assert.ok(invocation.args.includes('--dangerously-bypass-hook-trust'));
      assert.ok(invocation.args.includes('approval_policy="never"'));
    }
    assert.ok(childCommand(options, true, 'owned-session-id').args.includes('owned-session-id'));
  } finally {
    if (prior == null) delete process.env[authVar];
    else process.env[authVar] = prior;
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('rollout lookup matches the captured thread id in the filename', () => {
  const f = fixture('');
  const rollout = join(f.sessions, 'rollout-2026-09-10T18-03-27-owned-id.jsonl');
  try {
    writeFileSync(rollout, '{}\n');
    assert.equal(rolloutForThread(f.sessions, 'owned-id')?.path, rollout);
    assert.equal(rolloutForThread(f.sessions, 'different-id'), null);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('an unreadable directory does not hide a good rollout elsewhere in the scan', () => {
  const f = fixture('');
  const bad = join(f.sessions, 'a-bad');
  const good = join(f.sessions, 'b-good');
  const rollout = join(good, 'rollout-now-good-id.jsonl');
  mkdirSync(bad);
  mkdirSync(good);
  writeFileSync(rollout, '{}\n');
  try {
    const files = rolloutFiles(f.sessions, (dir, options) => {
      if (dir === bad) throw Object.assign(new Error('simulated EACCES'), { code: 'EACCES' });
      return readdirSync(dir, options);
    });
    assert.deepEqual(files, [rollout]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('repeated stalls exhaust the per-run resume allowance and exit STALLED_OUT', async () => {
  const f = fixture(
    `import { writeSync } from 'node:fs'; writeSync(1, process.argv[2] + '\\n'); setInterval(() => {}, 1000);`,
  );
  try {
    const result = await invoke(f, ['--max-resumes', '1']);
    assert.equal(result.code, 3, result.stderr);
    assert.match(readFileSync(f.log, 'utf8'), /resuming \(1\/1\)/);
    assert.match(result.stdout, /SOL_RUN_EXIT=3/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a child that emits no thread.started event resumes with --last', async () => {
  const f = fixture(`
    import { writeSync } from 'node:fs';
    const mode = process.argv[2];
    if (mode === 'resume') {
      writeSync(1, 'target=' + process.argv[5] + '\\n');
      process.exit(0);
    }
    writeSync(1, 'not-json\\n');
    setInterval(() => {}, 1000);
  `);
  try {
    const result = await invoke(f, ['--max-resumes', '1']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      readFileSync(f.log, 'utf8'),
      /source-2 rollout liveness was unavailable[\s\S]*resume target --last[\s\S]*target=--last/,
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('thread identity after more than the byte bound still supplies the resume target', async () => {
  const f = fixture(`
    import { writeSync } from 'node:fs';
    const mode = process.argv[2];
    if (mode === 'resume') {
      writeSync(1, 'target=' + process.argv[5] + '\\n');
      process.exit(0);
    }
    writeSync(1, ('ordinary output\\n').repeat(${Math.ceil(MAX_IDENTITY_BYTES / 16) + 1}));
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'late-id' }) + '\\n');
    setInterval(() => {}, 1000);
  `);
  try {
    const result = await invoke(f, ['--max-resumes', '1']);
    const log = readFileSync(f.log, 'utf8');
    assert.equal(result.code, 0, result.stderr);
    assert.match(log, /resume target late-id[\s\S]*target=late-id/);
    assert.doesNotMatch(log, /resume target --last/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('an oversized unterminated line is discarded and capture resumes at the next line', () => {
  const identity = createIdentityCapture();
  identity.push(Buffer.from('x'.repeat(MAX_IDENTITY_BYTES + 1)));
  identity.push(
    Buffer.from('\n' + JSON.stringify({ type: 'thread.started', thread_id: 'later-id' }) + '\n'),
  );
  assert.equal(identity.sessionId, 'later-id');
});

test('empty, whitespace-only, and non-string thread ids do not stop later capture', () => {
  const identity = createIdentityCapture();
  for (const thread_id of ['', '   ', 42])
    identity.push(Buffer.from(JSON.stringify({ type: 'thread.started', thread_id }) + '\n'));
  identity.push(
    Buffer.from(JSON.stringify({ type: 'thread.started', thread_id: ' valid-id ' }) + '\n'),
  );
  assert.equal(identity.sessionId, 'valid-id');
});

test('identity carry remains within the per-line bound during newline-free stdout', () => {
  const identity = createIdentityCapture();
  for (let sent = 0; sent < MAX_IDENTITY_BYTES * 3; sent += 1024)
    identity.push(Buffer.alloc(1024, 120));
  assert.ok(identity.maxCarryBytesSeen <= MAX_IDENTITY_BYTES);
  assert.ok(identity.carryBytes <= MAX_IDENTITY_BYTES);
});

test('a child exit code survives the wrapper and final status line', async () => {
  const f = fixture(`process.exit(7);`);
  try {
    const result = await invoke(f);
    assert.equal(result.code, 7, result.stderr);
    assert.match(result.stdout, /SOL_RUN_EXIT=7/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a missing prompt file exits with the internal error status contract', async () => {
  const f = fixture('process.exit(0);');
  try {
    rmSync(f.prompt);
    const result = await invoke(f);
    assert.equal(result.code, INTERNAL_ERROR);
    assert.match(result.stdout, new RegExp(`SOL_RUN_EXIT=${INTERNAL_ERROR}`));
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

// Plan 3942. The platform is a PARAMETER here and each platform's own SYMBOL is supplied
// explicitly (vetapp CLAUDE.md: never fake `platform` without faking its symbols) — so this
// runs identically on Windows, Linux and macOS and cannot go green by accident on the one
// platform that happened to have the code already.
test('isExpectedStdinRace: every platform name for the fast-child-exit race classifies as expected', () => {
  for (const [platform, code] of [
    ['posix', 'EPIPE'],
    ['windows', 'EOF'],
    ['either (write after end)', 'ERR_STREAM_WRITE_AFTER_END'],
    ['either (destroyed)', 'ERR_STREAM_DESTROYED'],
  ]) {
    assert.equal(
      isExpectedStdinRace({ code }),
      true,
      `${platform}: ${code} must read as the expected race`,
    );
  }
});

test('isExpectedStdinRace: a real stdin fault is NOT the race, and a codeless error never is', () => {
  for (const error of [
    { code: 'ENOSPC' },
    { code: 'EACCES' },
    { code: 'EOFX' },
    {},
    null,
    undefined,
    { code: 7 },
  ]) {
    assert.equal(
      isExpectedStdinRace(error),
      false,
      `${JSON.stringify(error)} must keep the louder wording`,
    );
  }
});

test('a fast child exit during a large prompt write preserves the child exit code', async () => {
  const f = fixture(`process.exit(7);`);
  try {
    writeFileSync(f.prompt, 'x'.repeat(512 * 1024));
    const result = await invoke(f);
    assert.equal(result.code, 7, result.stderr);
    assert.match(result.stdout, /SOL_RUN_EXIT=7/);
    // The CODE varies by platform (EPIPE on POSIX, EOF on Windows, ERR_STREAM_* either way);
    // the WORDING is what this asserts. `child stdin closed` is the expected-race branch —
    // the unexpected branch says `child stdin error while writing`, so a mis-classification
    // still fails here. Predicate-level per-platform coverage is the test below.
    assert.match(readFileSync(f.log, 'utf8'), /child stdin closed.*(?:EPIPE|EOF|ERR_STREAM_)/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('matching rollout growth keeps a stdout-quiet child alive', async () => {
  // plan 4005 T3: what matters is the ABSOLUTE stall this fixture can absorb before a gap between
  // two rollout appends is mistaken for silence — `quietMs - tick` — not the ratio between them. An
  // event-loop stall produces a gap of its own length whatever the tick is set to, so shrinking the
  // tick alone buys only the tick: at 140/35 this survived a 105ms stall, and at 140/5 still only
  // 135ms. Raising the WINDOW is what buys headroom, which DEFAULT_TEST_QUIET_MS now does for the
  // whole file: 1500ms against a 50ms tick is ~1450ms of absorbable stall. The tick stays at 50ms
  // rather than going finer because a finer one adds synchronous disk writes to an already
  // I/O-contended battery without buying meaningful headroom (review finding 169e4e). The child must still
  // OUTLIVE the window or the growth check never runs and this test would pass vacuously — hence
  // ROLLOUT_FIXTURE_LIFETIME_MS below, derived as 2x the window + 1s so the window always elapses
  // with room to spare no matter what the window is set to.
  const f = fixture(`
    import { appendFileSync, mkdirSync, writeFileSync, writeSync } from 'node:fs';
    import { join } from 'node:path';
    const sessions = process.argv[3], cwd = process.argv[4];
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'live-id' }) + '\\n');
    mkdirSync(join(sessions, '2026', '09', '10'), { recursive: true });
    const rollout = join(sessions, '2026', '09', '10', 'rollout-now-live-id.jsonl');
    writeFileSync(rollout, JSON.stringify({ cwd }) + '\\n');
    const timer = setInterval(() => appendFileSync(rollout, JSON.stringify({ event: Date.now() }) + '\\n'), 50);
    setTimeout(() => { clearInterval(timer); process.exit(0); }, ${ROLLOUT_FIXTURE_LIFETIME_MS});
  `);
  try {
    const result = await invoke(f, ['--max-resumes', '1']);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(readFileSync(f.log, 'utf8'), /resuming/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a resumed child stays alive from growth in its previously captured rollout', async () => {
  // plan 4005 T3: the file's 1500ms window against a 50ms tick — ~1450ms of absorbable event-loop
  // stall before a gap between appends reads as a second silence. See the sibling "matching rollout
  // growth" test above for why the window, not the tick ratio, is what buys that headroom. The
  // resumed phase exits at ROLLOUT_FIXTURE_LIFETIME_MS so the window genuinely elapses while the rollout is growing
  // (otherwise the liveness check this test exists for never runs). The "start" phase's 1000ms no-op
  // interval is only a keep-alive — it never writes, so it is not part of this race.
  const f = fixture(`
    import { appendFileSync, mkdirSync, writeFileSync, writeSync } from 'node:fs';
    import { join } from 'node:path';
    const mode = process.argv[2], sessions = process.argv[3];
    const dir = join(sessions, '2026', '09', '10');
    const rollout = join(dir, 'rollout-now-known-resume-id.jsonl');
    if (mode === 'start') {
      writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'known-resume-id' }) + '\\n');
      mkdirSync(dir, { recursive: true });
      writeFileSync(rollout, '{}\\n');
      setInterval(() => {}, 1000);
    } else {
      const timer = setInterval(() => appendFileSync(rollout, '{}\\n'), 50);
      setTimeout(() => { clearInterval(timer); process.exit(0); }, ${ROLLOUT_FIXTURE_LIFETIME_MS});
    }
  `);
  try {
    const result = await invoke(f, ['--max-resumes', '1']);
    const log = readFileSync(f.log, 'utf8');
    assert.equal(result.code, 0, result.stderr);
    assert.match(log, /resume target known-resume-id/);
    assert.doesNotMatch(log, /source-2 rollout liveness was unavailable/);
    assert.equal((log.match(/resuming \(/g) ?? []).length, 1);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a resumed child rebinds liveness when its own thread id replaces the resume target', async () => {
  // plan 4005 T3: the file's 1500ms window against a 20ms pre-switch delay and a 50ms post-switch
  // tick, so every gap this fixture can produce sits well over a second inside the window — see the
  // "matching rollout growth" test above for why the window is what buys that. The replacement phase
  // exits at ROLLOUT_FIXTURE_LIFETIME_MS so the window elapses while the REPLACEMENT rollout is the one growing, which is
  // the rebind this test exists to prove; at the old 300ms exit a larger window would never elapse
  // and the test would pass without exercising it.
  const f = fixture(`
    import { appendFileSync, mkdirSync, writeFileSync, writeSync } from 'node:fs';
    import { join } from 'node:path';
    const mode = process.argv[2], sessions = process.argv[3];
    const dir = join(sessions, '2026', '09', '10');
    mkdirSync(dir, { recursive: true });
    if (mode === 'start') {
      writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'prior-id' }) + '\\n');
      writeFileSync(join(dir, 'rollout-now-prior-id.jsonl'), '{}\\n');
      setInterval(() => {}, 1000);
    } else {
      writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'prior-id' }) + '\\n');
      setTimeout(() => {
        writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'replacement-id' }) + '\\n');
        const rollout = join(dir, 'rollout-now-replacement-id.jsonl');
        writeFileSync(rollout, '{}\\n');
        const timer = setInterval(() => appendFileSync(rollout, '{}\\n'), 50);
        setTimeout(() => { clearInterval(timer); process.exit(0); }, ${ROLLOUT_FIXTURE_LIFETIME_MS});
      }, 20);
    }
  `);
  try {
    const result = await invoke(f, ['--max-resumes', '1']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal((readFileSync(f.log, 'utf8').match(/resuming \(/g) ?? []).length, 1);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a sibling rollout in the same cwd is never followed for liveness', async () => {
  const f = fixture(`
    import { appendFileSync, mkdirSync, writeFileSync, writeSync } from 'node:fs';
    import { join } from 'node:path';
    const mode = process.argv[2], sessions = process.argv[3], cwd = process.argv[4];
    if (mode === 'resume') process.exit(0);
    writeSync(1, JSON.stringify({ type: 'thread.started', thread_id: 'owned-id' }) + '\\n');
    const dir = join(sessions, '2026', '09', '10');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'rollout-now-owned-id.jsonl'), JSON.stringify({ cwd }) + '\\n');
    const sibling = join(dir, 'rollout-now-sibling-id.jsonl');
    writeFileSync(sibling, JSON.stringify({ cwd }) + '\\n');
    setInterval(() => appendFileSync(sibling, '{}\\n'), 35);
  `);
  try {
    const result = await invoke(f, ['--max-resumes', '1']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(readFileSync(f.log, 'utf8'), /resume target owned-id/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('late handler logging is a no-op after the log stream is ended or destroyed', () => {
  for (const dispose of [(log) => log.end(), (log) => log.destroy()]) {
    const log = new PassThrough();
    let writes = 0;
    log.on('data', () => {
      writes += 1;
    });
    dispose(log);
    assert.doesNotThrow(() => writeLog(log, 'late output'));
    assert.equal(writes, 0);
  }
});

test('--cloud defaults to danger-full-access, takes only the read-only sandbox, and refuses --fake-child in either order', () => {
  const base = ['--model', 'm', '--cwd', 'c', '--prompt-file', 'p', '--log', 'l'];
  assert.equal(parseArgs(['--cloud', ...base]).sandbox, 'danger-full-access');
  assert.equal(parseArgs([...base, '--cloud']).sandbox, 'danger-full-access');
  // plan 8822: a cloud review runs read-only; a writer passes no sandbox at all.
  assert.equal(parseArgs(['--cloud', '--sandbox', 'read-only', ...base]).sandbox, 'read-only');
  assert.equal(parseArgs(['--sandbox', 'read-only', '--cloud', ...base]).sandbox, 'read-only');
  assert.equal(parseArgs([...base, '--sandbox', 'read-only', '--cloud']).sandbox, 'read-only');
  for (const mode of ['workspace-write', 'danger-full-access', '', 'READ-ONLY']) {
    for (const argv of [
      ['--cloud', '--sandbox', mode, ...base],
      ['--sandbox', mode, '--cloud', ...base],
      // A second --sandbox cannot widen an accepted one.
      ['--cloud', '--sandbox', 'read-only', ...base, '--sandbox', mode],
    ]) {
      assert.throws(() => parseArgs(argv), /--cloud refuses --sandbox/, argv.join(' '));
    }
  }
  assert.throws(
    () => parseArgs(['--cloud', '--fake-child', 'x', ...base]),
    /--cloud refuses --fake-child/,
  );
  assert.throws(
    () => parseArgs(['--fake-child', 'x', '--cloud', ...base]),
    /--cloud refuses --fake-child/,
  );
  // A trailing bare --sandbox gets the cloud refusal, not a generic parse error.
  assert.throws(() => parseArgs(['--cloud', ...base, '--sandbox']), /--cloud refuses --sandbox/);
  for (const extra of [
    ['--sessions-dir', 'd'],
    ['--quiet-ms', '1'],
    ['--quiet-min', '1'],
    ['--poll-ms', '1'],
    ['--max-resumes', '0'],
  ]) {
    assert.throws(
      () => parseArgs(['--cloud', ...base, ...extra]),
      new RegExp(`--cloud refuses ${extra[0]}`),
    );
  }
  assert.throws(
    () => parseArgs(['--sandbox', 'x', ...base, '--quiet-ms', 'Infinity']),
    /must be positive/,
  );
  assert.equal(
    parseArgs(['--sandbox', 'danger-full-access', ...base]).sandbox,
    'danger-full-access',
  );
});

test('a read-only cloud run carries read-only on the start and on every resume', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sol-run-cloud-'));
  const promptFile = join(dir, 'prompt.txt');
  writeFileSync(promptFile, 'review this');
  const options = parseArgs(
    ['--cloud', '--sandbox', 'read-only', '--model', 'm', '--cwd', dir].concat([
      '--prompt-file',
      promptFile,
      '--log',
      join(dir, 'run.log'),
    ]),
    {},
  );
  const start = childCommand(options, false, null).args;
  assert.equal(start[start.indexOf('--sandbox') + 1], 'read-only');
  const resume = childCommand(options, true, 'owned-session-id').args;
  assert.ok(resume.includes('sandbox_mode="read-only"'), resume.join(' '));
  for (const args of [start, resume]) {
    assert.ok(!args.some((arg) => arg.includes('danger-full-access')), args.join(' '));
  }
});

test('the spawned child cannot see parent API keys', async () => {
  const f = fixture(`
    import { writeSync } from 'node:fs';
    writeSync(1, JSON.stringify({
      codex: process.env.CODEX_API_KEY ?? null,
      openai: process.env.OPENAI_API_KEY ?? null,
      batch: process.env.OPENAI_BATCH_API_KEY ?? null,
    }) + '\\n');
  `);
  try {
    const result = await invoke(f, [], {
      CODEX_API_KEY: 'fake-codex-key',
      OPENAI_API_KEY: 'fake-openai-key',
      OPENAI_BATCH_API_KEY: 'fake-batch-key',
    });
    assert.equal(result.code, 0, result.stderr);
    const log = readFileSync(f.log, 'utf8');
    assert.ok(
      log.includes(
        JSON.stringify({
          codex: null,
          openai: null,
          batch: null,
        }),
      ),
      log,
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('the writer carries its parent session as COORD_SESSION_ID', async () => {
  const none = {
    COORD_SESSION_ID: '',
    CLAUDE_CODE_SESSION_ID: '',
    CODEX_SESSION_ID: '',
    CODEX_THREAD_ID: '',
    GROK_SESSION_ID: '',
  };
  const cases = [
    [{ CLAUDE_CODE_SESSION_ID: 'claude-parent' }, 'claude-parent'],
    [{ CLAUDE_CODE_SESSION_ID: 'claude-parent', COORD_SESSION_ID: 'explicit' }, 'explicit'],
    // two hosts disagree: no owner is guessed
    [{ CLAUDE_CODE_SESSION_ID: 'claude-parent', CODEX_THREAD_ID: 'codex-thread' }, ''],
  ];
  for (const [parent, expected] of cases) {
    const f = fixture(`
      import { writeSync } from 'node:fs';
      writeSync(1, JSON.stringify({ owner: process.env.COORD_SESSION_ID ?? '' }) + '\\n');
    `);
    try {
      const result = await invoke(f, [], { ...none, ...parent });
      assert.equal(result.code, 0, result.stderr);
      const log = readFileSync(f.log, 'utf8');
      assert.ok(log.includes(JSON.stringify({ owner: expected })), log);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  }
});

test('a cloud start and resume both carry the plain-HTTPS settings, and a local one does not (plan 9334)', () => {
  const f = fixture('');
  const authVar = 'FIXTURE_CODEX_AUTH';
  writeFileSync(join(f.cwd, 'coord.config.json'), JSON.stringify({ codexAuthEnvVar: authVar }));
  const prior = { [authVar]: process.env[authVar], remote: process.env.CLAUDE_CODE_REMOTE };
  const options = {
    model: 'fake-sol',
    sandbox: 'danger-full-access',
    cwd: f.cwd,
    promptFile: f.prompt,
    codexAccount: { home: join(f.dir, 'home'), args: ['-c', 'cli_auth_credentials_store="file"'] },
  };
  const providers = (args) => args.filter((a) => a === 'model_provider="oai-https"').length;
  try {
    process.env[authVar] = 'test-auth';
    process.env.CLAUDE_CODE_REMOTE = 'true';
    const start = childCommand(options, false, null).args;
    const resume = childCommand(options, true, 'owned-session-id').args;
    for (const args of [start, resume]) {
      assert.deepEqual(args.slice(0, 5), [
        'exec',
        '-c',
        'cli_auth_credentials_store="file"',
        '-c',
        'model_provider="oai-https"',
      ]);
      assert.equal(providers(args), 1);
      assert.ok(args.includes('model_providers.oai-https.supports_websockets=false'));
      assert.ok(args.includes('--dangerously-bypass-hook-trust'));
    }
    // `codex exec resume` takes the parent command's settings only before the word itself.
    assert.ok(
      resume.indexOf('model_providers.oai-https.supports_websockets=false') <
        resume.indexOf('resume'),
    );
    assert.equal(start[start.indexOf('--sandbox') + 1], 'danger-full-access');
    assert.ok(resume.includes('sandbox_mode="danger-full-access"'));

    delete process.env.CLAUDE_CODE_REMOTE;
    for (const resumed of [false, true])
      assert.equal(providers(childCommand(options, resumed, 'owned-session-id').args), 0);
  } finally {
    if (prior[authVar] == null) delete process.env[authVar];
    else process.env[authVar] = prior[authVar];
    if (prior.remote == null) delete process.env.CLAUDE_CODE_REMOTE;
    else process.env.CLAUDE_CODE_REMOTE = prior.remote;
    rmSync(f.dir, { recursive: true, force: true });
  }
});
