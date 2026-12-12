// scripts/queued-run.test.mjs — battery for the manual/debug test-queue wrapper
// (plan 1785). Covers: arg parsing (the wrapped command's own flags pass through
// VERBATIM), exit-code forwarding (F4: code ?? 1), spawn-failure handling, the
// full-CLI round trip, and the acceptance pin — a wrapped run writes a ticket
// into the queue dir while it executes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs,
  runQueued,
  injectPytestParallelism,
  clampFailOpenCommand,
  widenHeadCommand,
  loadPytestPolicy,
} from './queued-run.mjs';
import { spawnWithTreeKill } from './kill-tree.mjs';
import { PYTEST_XDIST_MIN_FILES, vitestWorkerCount, pytestWorkerCount } from './pytest-workers.mjs';
import { failOpenEnv, TEST_SLOT_HEAD_WAIT_MARKER } from './test-queue.mjs';
import { CPU_CLASS_DEMOTED } from './session-priority.mjs';
import { isAlive as alive, forceKillPids } from '../test-helpers/kill-tree-test-lib.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'queued-run.mjs');

function runCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // plan 6991 S9: a test spawn of the CLI never pays a PowerShell start for the CPU cap join.
      env: { ...process.env, TEST_QUEUE_DISABLE: '1', VETAPP_CPU_CAP: '0', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// ── plan 3969: injectPytestParallelism ──────────────────────────────────────
// Pure-function cases only, plus one CLI round-trip at the end. A stub
// xdistArgsForTargets replicates pytestXdistArgsForTargets's CONTRACT (the
// PYTEST_XDIST_MIN_FILES floor, any non-.py target always triggers) with a
// fixed worker count — so the machine's real CPU count never enters an
// assertion, while still proving injectPytestParallelism hands the real
// target list to whatever policy function it is given.
const STUB_FLAGS = ['-n', 'STUB', '--dist', 'loadfile'];
function stubXdistArgsForTargets(targets) {
  const list = Array.from(targets ?? []);
  const includesNonFileTarget = list.some((t) => !String(t).endsWith('.py'));
  if (includesNonFileTarget || list.length >= PYTEST_XDIST_MIN_FILES) return [...STUB_FLAGS];
  return [];
}

let PYTEST_FIXTURE_DIR;
function pyFile(name) {
  const p = join(PYTEST_FIXTURE_DIR, name);
  writeFileSync(p, '# fixture\n');
  return p;
}

test('injectPytestParallelism fixtures: set up a scratch dir with real files/dirs', () => {
  PYTEST_FIXTURE_DIR = mkdtempSync(join(tmpdir(), 'queued-run-pytest-fixtures-'));
  mkdirSync(join(PYTEST_FIXTURE_DIR, 'a-dir'));
});

test('injectPytestParallelism: a directory target gets the flags, inserted after the pytest token', () => {
  const dir = join(PYTEST_FIXTURE_DIR, 'a-dir');
  const logged = [];
  const { cmd, args } = injectPytestParallelism(
    { cmd: 'pytest', args: [dir] },
    {
      cwd: PYTEST_FIXTURE_DIR,
      xdistArgsForTargets: stubXdistArgsForTargets,
      log: (m) => logged.push(m),
    },
  );
  assert.equal(cmd, 'pytest');
  assert.deepEqual(args, [...STUB_FLAGS, dir]);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /injecting pytest parallelism/);
  assert.match(logged[0], /-n STUB --dist loadfile/);
  assert.match(logged[0], /scripts\/pytest-workers\.mjs/);
});

test('injectPytestParallelism: python -X utf8 -m pytest <dir> is recognised, flags land right after `pytest`', () => {
  const dir = join(PYTEST_FIXTURE_DIR, 'a-dir');
  const { cmd, args } = injectPytestParallelism(
    { cmd: 'python', args: ['-X', 'utf8', '-m', 'pytest', '-q', dir] },
    { cwd: PYTEST_FIXTURE_DIR, xdistArgsForTargets: stubXdistArgsForTargets, log: () => {} },
  );
  assert.equal(cmd, 'python');
  assert.deepEqual(args, ['-X', 'utf8', '-m', 'pytest', ...STUB_FLAGS, '-q', dir]);
});

test('injectPytestParallelism: 16 .py files meet the PYTEST_XDIST_MIN_FILES floor and get the flags', () => {
  const files = Array.from({ length: PYTEST_XDIST_MIN_FILES }, (_, i) => pyFile(`t${i}.py`));
  const { args } = injectPytestParallelism(
    { cmd: 'pytest', args: files },
    { cwd: PYTEST_FIXTURE_DIR, xdistArgsForTargets: stubXdistArgsForTargets, log: () => {} },
  );
  assert.deepEqual(args, [...STUB_FLAGS, ...files]);
});

test('injectPytestParallelism: 2 .py files stay below the floor — untouched', () => {
  const files = [pyFile('u0.py'), pyFile('u1.py')];
  const result = injectPytestParallelism(
    { cmd: 'pytest', args: files },
    { cwd: PYTEST_FIXTURE_DIR, xdistArgsForTargets: stubXdistArgsForTargets, log: () => {} },
  );
  assert.deepEqual(result.args, files);
});

test('injectPytestParallelism: a single .py file is untouched, with or without a ::selector', () => {
  const file = pyFile('single.py');
  for (const target of [file, `${file}::test_thing`]) {
    const result = injectPytestParallelism(
      { cmd: 'pytest', args: [target] },
      { cwd: PYTEST_FIXTURE_DIR, xdistArgsForTargets: stubXdistArgsForTargets, log: () => {} },
    );
    assert.deepEqual(result.args, [target], `expected no injection for ${target}`);
  }
});

// ── plan 3969 fix round 1, F1 (findings dcd233 + f507e9) ────────────────────
// A TARGETLESS pytest run names no target at all, so pytest discovers from the
// CWD — the biggest sweep there is. Before this fix `pytestTargetsIn([])`
// yielded `[]` and `xdistArgsForTargets([])` stayed below the 16-file floor,
// so the wrapper left it serial even though worktree-guard.sh's deny already
// calls this shape sweep-shaped and sends the session to this wrapper. The fix
// hands the policy function the same shape it would see for an explicit `.`
// directory target (a single non-.py-ending path) whenever no real target
// resolved, so the CWD-implicit case meets the sweep floor the same way an
// explicit directory does.
test('injectPytestParallelism: a bare `pytest` with no args at all injects (implicit CWD sweep)', () => {
  const logged = [];
  const result = injectPytestParallelism(
    { cmd: 'pytest', args: [] },
    {
      cwd: PYTEST_FIXTURE_DIR,
      xdistArgsForTargets: stubXdistArgsForTargets,
      log: (m) => logged.push(m),
    },
  );
  assert.deepEqual(result.args, STUB_FLAGS);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /injecting pytest parallelism/);
  assert.match(logged[0], /implicit CWD/i);
});

test('injectPytestParallelism: `python -X utf8 -m pytest` alone (no target) injects', () => {
  const result = injectPytestParallelism(
    { cmd: 'python', args: ['-X', 'utf8', '-m', 'pytest'] },
    { cwd: PYTEST_FIXTURE_DIR, xdistArgsForTargets: stubXdistArgsForTargets, log: () => {} },
  );
  assert.deepEqual(result.args, ['-X', 'utf8', '-m', 'pytest', ...STUB_FLAGS]);
});

test('injectPytestParallelism: `pytest -n 4` ALONE (no target) still skips injection — the explicit-flag rule is unchanged', () => {
  const logged = [];
  const result = injectPytestParallelism(
    { cmd: 'pytest', args: ['-n', '4'] },
    {
      cwd: PYTEST_FIXTURE_DIR,
      xdistArgsForTargets: stubXdistArgsForTargets,
      log: (m) => logged.push(m),
    },
  );
  assert.deepEqual(result.args, ['-n', '4']);
  assert.equal(logged.length, 0);
});

for (const [label, args] of [
  ['-n 4', ['-n', '4']],
  ['-n4', ['-n4']],
  ['--numprocesses=4', ['--numprocesses=4']],
  ['--dist load', ['--dist', 'load']],
  ['-p no:xdist', ['-p', 'no:xdist']],
]) {
  test(`injectPytestParallelism: an explicit ${label} is left alone, no log line`, () => {
    const dir = join(PYTEST_FIXTURE_DIR, 'a-dir');
    const logged = [];
    const original = [...args, dir];
    const result = injectPytestParallelism(
      { cmd: 'pytest', args: original },
      {
        cwd: PYTEST_FIXTURE_DIR,
        xdistArgsForTargets: stubXdistArgsForTargets,
        log: (m) => logged.push(m),
      },
    );
    assert.deepEqual(result.args, original);
    assert.equal(logged.length, 0);
  });
}

test('injectPytestParallelism: a -k expression value is not mistaken for a real target, and (F1) injects as an implicit CWD sweep', () => {
  // "not-a-real-path" resolves to nothing on the filesystem, so it is ignored
  // like any other unrecognised word — the wrapper never enumerates pytest's
  // value-taking flags, the filesystem check is the rule. With NO real target
  // recognised, this is the same targetless shape as a bare `pytest`: it still
  // discovers from CWD, so F1 says it must still inject.
  const logged = [];
  const result = injectPytestParallelism(
    { cmd: 'pytest', args: ['-k', 'not-a-real-path'] },
    {
      cwd: PYTEST_FIXTURE_DIR,
      xdistArgsForTargets: stubXdistArgsForTargets,
      log: (m) => logged.push(m),
    },
  );
  assert.deepEqual(result.args, [...STUB_FLAGS, '-k', 'not-a-real-path']);
  assert.equal(logged.length, 1);
});

test('injectPytestParallelism: a non-pytest command is untouched', () => {
  const result = injectPytestParallelism(
    { cmd: 'vitest', args: ['run'] },
    { cwd: PYTEST_FIXTURE_DIR, xdistArgsForTargets: stubXdistArgsForTargets, log: () => {} },
  );
  assert.deepEqual(result, { cmd: 'vitest', args: ['run'] });
});

test('injectPytestParallelism: python -m coverage pytest is NOT a pytest run (module is coverage, not pytest)', () => {
  const result = injectPytestParallelism(
    { cmd: 'python', args: ['-m', 'coverage', 'pytest'] },
    { cwd: PYTEST_FIXTURE_DIR, xdistArgsForTargets: stubXdistArgsForTargets, log: () => {} },
  );
  assert.deepEqual(result.args, ['-m', 'coverage', 'pytest']);
});

test('injectPytestParallelism cleanup', () => {
  rmSync(PYTEST_FIXTURE_DIR, { recursive: true, force: true });
});

// CLI round-trip: a stand-in `pytest` executable (a node -e script, NOT real
// pytest — the real 40-minute sweep must never run from this battery) proves
// the CLI wiring (parseArgs → injectPytestParallelism → runQueued) actually
// reaches the child with the injected argv, not just the pure function.
//
// plan 3969 fix round 1, F4 (finding 0d9ef0): POSIX-only, explicitly. The
// stand-in is written as an EXTENSIONLESS file and spawned directly (no
// shell) — on Windows, `spawn` without a shell resolves an executable only
// through PATHEXT extensions (.exe/.cmd/.bat/…), finds none for a bare
// `pytest` file, and the child never starts, so this test would go red on
// the Windows scripts battery and block an UNRELATED session's local push
// (CLAUDE.md: a test exercising an environment-specific branch must make
// that environment a PARAMETER). This is a SKIP, not a deletion, because the
// injection LOGIC itself needs no platform-specific coverage — every
// argv-shaping assertion this round-trip pins (flags land right after the
// pytest token, ahead of the real target) is already covered, platform-
// independently, by the pure-function injectPytestParallelism cases above.
test(
  'CLI: the injected argv reaches the child process (stand-in pytest, not the real one)',
  { skip: process.platform === 'win32' },
  async () => {
    // platform-assert-ok: this round-trip spawns an EXTENSIONLESS stand-in
    // `pytest` executable directly (no shell), which only a POSIX exec can
    // run without a PATHEXT-recognised extension; Windows coverage of the
    // injection LOGIC itself comes from the pure-function cases above.
    const dir = mkdtempSync(join(tmpdir(), 'queued-run-pytest-cli-'));
    try {
      const targetDir = join(dir, 'sweep-target');
      mkdirSync(targetDir);
      const standInPath = join(dir, 'pytest');
      writeFileSync(
        standInPath,
        '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
      );
      chmodSync(standInPath, 0o755);
      const { code, stdout, stderr } = await runCli([standInPath, targetDir], {
        // PYTEST_WORKERS=1 is never clamped (the per-slot ceiling is >= 1 on any
        // host), so this stays deterministic regardless of this box's real CPU
        // or memory budget.
        PYTEST_WORKERS: '1',
      });
      assert.equal(code, 0);
      const argv = JSON.parse(stdout);
      assert.deepEqual(argv, ['-n', '1', '--dist', 'loadfile', targetDir]);
      assert.match(stderr, /queued-run: injecting pytest parallelism/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('parseArgs: bare command, default label derives from the command', () => {
  const p = parseArgs(['vitest', 'run']);
  assert.equal(p.cmd, 'vitest');
  assert.deepEqual(p.args, ['run']);
  assert.equal(p.label, 'manual:vitest');
});

test('parseArgs: --label is consumed; the wrapped command keeps its own flags verbatim', () => {
  const p = parseArgs([
    '--label',
    'debug-sweep',
    'pnpm',
    '--filter',
    '@vetapp/backend',
    'exec',
    'vitest',
    'run',
  ]);
  assert.equal(p.label, 'debug-sweep');
  assert.equal(p.cmd, 'pnpm');
  assert.deepEqual(p.args, ['--filter', '@vetapp/backend', 'exec', 'vitest', 'run']);
});

test('parseArgs: -- separator ends flag parsing (a command literally named --label survives)', () => {
  const p = parseArgs(['--', '--label', 'x']);
  assert.equal(p.cmd, '--label');
  assert.deepEqual(p.args, ['x']);
});

test('parseArgs: a --label AFTER the command belongs to the command, not to us', () => {
  const p = parseArgs(['node', '--label', 'x']);
  assert.equal(p.cmd, 'node');
  assert.deepEqual(p.args, ['--label', 'x']);
});

test('parseArgs: missing command / dangling --label throw with usage', () => {
  assert.throws(() => parseArgs([]), /usage/i);
  assert.throws(() => parseArgs(['--label']), /--label/);
  assert.throws(() => parseArgs(['--label', 'x']), /usage/i);
});

test('CLI: forwards exit code 0', async () => {
  const { code } = await runCli(['node', '-e', 'process.exit(0)']);
  assert.equal(code, 0);
});

test('CLI: forwards a non-zero exit code verbatim', async () => {
  const { code } = await runCli(['node', '-e', 'process.exit(3)']);
  assert.equal(code, 3);
});

// NOTE: this pins CLI arg-FORWARDING only (queued-run must not mangle args on
// the way to spawnWithTreeKill). The real F1 pin — cmd.exe escaping for
// .cmd/.bat shims — lives in kill-tree.test.mjs's win32-only tests; a bare
// `node` here spawns node.exe directly and never touches that path.
test('CLI: a space-containing arg reaches the wrapped command intact (arg-forwarding pin)', async () => {
  const { code, stdout } = await runCli([
    'node',
    '-e',
    'process.stdout.write(process.argv[1])',
    'foo bar baz',
  ]);
  assert.equal(code, 0);
  assert.equal(stdout, 'foo bar baz');
});

test('CLI: spawn failure (unknown command) exits 1 with a message, never hangs', async () => {
  const { code, stderr } = await runCli(['definitely-not-a-real-command-1785']);
  assert.equal(code, 1);
  assert.match(stderr, /queued-run: failed to spawn/);
});

// Plan-1813 acceptance: SIGTERM to ONLY the wrapper's pid must take down the
// wrapped command AND the workers it forked (the Linux cloud-drain orphan the
// plan closes), then release the slot. Runs the REAL CLI against a scratch
// queue via TEST_QUEUE_DIR — TEST_QUEUE_DISABLE=1 can't carry this test, it
// skips acquire's SIGTERM wiring entirely. POSIX-only: Windows has no
// deliverable SIGTERM, and taskkill /T owns that platform.
test(
  'CLI (POSIX): SIGTERM to the wrapper kills the wrapped command and its forked workers, then frees the slot',
  { skip: process.platform === 'win32' },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'queued-run-sigterm-'));
    // Tracked outside the try so the finally can SIGKILL-sweep whatever was
    // actually spawned — a timeout or assertion firing BEFORE the SIGTERM
    // under test must not leak the wrapper/wrapped/worker trio (review finding).
    let wrapper;
    let wrappedPid;
    let workerPid;
    try {
      // The wrapped command forks a worker (the pytest/Playwright shape),
      // reports both pids on stdout, then idles until killed.
      const wrappedSrc = [
        "const { spawn } = require('node:child_process');",
        "const w = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        "console.log(process.pid + ' ' + w.pid);",
        'setInterval(() => {}, 1000);',
      ].join('\n');
      const env = { ...process.env, TEST_QUEUE_DIR: dir, VETAPP_CPU_CAP: '0' };
      delete env.TEST_QUEUE_DISABLE; // must exercise the real acquire path
      wrapper = spawn(process.execPath, [SCRIPT, 'node', '-e', wrappedSrc], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      [wrappedPid, workerPid] = await new Promise((resolve, reject) => {
        let buf = '';
        wrapper.stdout.on('data', (d) => {
          buf += d;
          const m = buf.match(/(\d+) (\d+)/);
          if (m) resolve([Number(m[1]), Number(m[2])]);
        });
        wrapper.once('error', reject);
        setTimeout(
          () => reject(new Error(`wrapped command never reported pids (got: ${buf})`)),
          10_000,
        ).unref();
      });
      assert.ok(alive(wrappedPid) && alive(workerPid), 'precondition: wrapped tree is alive');
      // The signal goes to the WRAPPER ONLY — the whole point of the plan.
      wrapper.kill('SIGTERM');
      const code = await new Promise((resolve) => {
        wrapper.once('close', (c) => resolve(c));
        setTimeout(() => resolve('timeout'), 10_000).unref();
      });
      assert.notEqual(code, 'timeout', 'wrapper must exit on SIGTERM');
      let treeDead = false;
      for (let i = 0; i < 160 && !treeDead; i++) {
        treeDead = !alive(wrappedPid) && !alive(workerPid);
        if (!treeDead) await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(
        treeDead,
        true,
        `descendants survived: wrapped=${alive(wrappedPid)} worker=${alive(workerPid)}`,
      );
      // …and the exit path released the ticket (exit-handler ordering: tree
      // kill FIRST, slot release second — both must have run).
      assert.equal(
        readdirSync(dir).some((n) => /^\d+-\d+\.json$/.test(n)),
        false,
        'expected the ticket to be released after the SIGTERM teardown',
      );
    } finally {
      forceKillPids([workerPid, wrappedPid, wrapper?.pid]);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// Plan 2716 acceptance 2: a `low` session's queued run executes at the below-normal CPU class.
// Asserted against the REAL OS through os.getPriority on the REAL spawned pid — not a stubbed
// setPriority — because the claim being made is that the OS accepted the demotion, not that we
// called a function. No skip needed on any platform: os.setPriority only ever LOWERS here, which
// needs no privilege anywhere.
async function pollFor(predicate, { tries = 200, everyMs = 25 } = {}) {
  for (let i = 0; i < tries; i++) {
    const v = predicate();
    if (v) return v;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return null;
}

// plan 4236 T4: priority orders queue ADMISSION only — an admitted `low` job is no longer demoted
// (only the plan-3226 head yield demotes, and runQueued here passes yieldToHead: false).
for (const [tier, expectDemoted] of [
  ['low', false],
  ['high', false], // NO elevation, and no demotion either — spec-pinned
]) {
  test(`runQueued: a ${tier}-tier run ${expectDemoted ? 'demotes' : 'leaves'} the child's CPU class`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `queued-run-cpu-${tier}-`));
    try {
      const pidFile = join(dir, 'child.pid');
      const stopFile = join(dir, 'stop-signal');
      // The child announces its pid, then idles until told to stop. The parent's applyCpuClass
      // runs synchronously on the pid spawn() returned — long before the child gets far enough
      // to write this file — so reading the priority after the file appears is not racy.
      const running = runQueued(
        {
          label: `cpu-${tier}`,
          cmd: process.execPath,
          args: [
            '-e',
            'const fs=require("fs");fs.writeFileSync(process.argv[1],String(process.pid));' +
              'setInterval(()=>{if(fs.existsSync(process.argv[2]))process.exit(0)},25)',
            pidFile,
            stopFile,
          ],
        },
        { tier, spawnOpts: { stdio: 'ignore' }, queueOpts: { dir } },
      );
      const pid = await pollFor(() => {
        try {
          return Number(readFileSync(pidFile, 'utf8')) || null;
        } catch {
          return null;
        }
      });
      assert.ok(pid, 'the wrapped child never reported its pid');
      const priority = os.getPriority(pid);
      writeFileSync(stopFile, '');
      assert.equal(await running, 0);
      if (expectDemoted) {
        assert.equal(
          priority,
          CPU_CLASS_DEMOTED,
          `expected the low-tier child at nice ${CPU_CLASS_DEMOTED}, got ${priority}`,
        );
      } else {
        // The AMBIENT class is a parameter, never the literal 0. applyCpuClass is a no-op for
        // every tier without a head yield (plan 4236 T4), so a high-tier child simply INHERITS whatever class this test
        // process runs at — and that is not always the default: when a `priority: low` plan
        // lands, done-worktree runs the whole battery from a below-normal parent, so the child
        // reports nice 10 and a hardcoded 0 fails on an unrelated diff. Asserting equality with
        // the parent states the real contract (no elevation, no demotion) at any ambient class.
        assert.equal(
          priority,
          os.getPriority(process.pid),
          `a ${tier}-tier child must inherit the parent's CPU class unchanged, neither elevated nor demoted`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// Plan 3226 acceptance: a yielding run demotes the child's CPU class even at a non-low tier —
// mirrors the low-tier case above, but the demotion reason is `opts.yieldToHead`, not the tier.
test("runQueued: a yielding run demotes the child's CPU class even at 'high' tier (axis 2)", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-cpu-yield-'));
  try {
    const pidFile = join(dir, 'child.pid');
    const stopFile = join(dir, 'stop-signal');
    const running = runQueued(
      {
        label: 'cpu-yield',
        cmd: process.execPath,
        args: [
          '-e',
          'const fs=require("fs");fs.writeFileSync(process.argv[1],String(process.pid));' +
            'setInterval(()=>{if(fs.existsSync(process.argv[2]))process.exit(0)},25)',
          pidFile,
          stopFile,
        ],
      },
      { tier: 'high', yieldToHead: true, spawnOpts: { stdio: 'ignore' }, queueOpts: { dir } },
    );
    const pid = await pollFor(() => {
      try {
        return Number(readFileSync(pidFile, 'utf8')) || null;
      } catch {
        return null;
      }
    });
    assert.ok(pid, 'the wrapped child never reported its pid');
    const priority = os.getPriority(pid);
    writeFileSync(stopFile, '');
    assert.equal(await running, 0);
    assert.equal(
      priority,
      CPU_CLASS_DEMOTED,
      `expected the yielding child at nice ${CPU_CLASS_DEMOTED}, got ${priority}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runQueued: the run holds a ticket in the queue dir while executing (acceptance pin)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-test-'));
  try {
    // Deterministic child: it exits as soon as the stop-file appears, so the
    // test pays only the actual assertion time, not a hardcoded sleep (this
    // battery runs on every scripts/ push — wall-clock is a gate tax).
    const stopFile = join(dir, 'stop-signal');
    const running = runQueued(
      {
        label: 'ticket-pin',
        cmd: process.execPath,
        args: [
          '-e',
          'const fs=require("fs");setInterval(()=>{if(fs.existsSync(process.argv[1]))process.exit(0)},25)',
          stopFile,
        ],
      },
      { spawnOpts: { stdio: 'ignore' }, queueOpts: { dir } },
    );
    // Poll for the ticket while the child idles — it must exist DURING the run.
    let sawTicket = false;
    for (let i = 0; i < 160 && !sawTicket; i++) {
      await new Promise((r) => setTimeout(r, 25));
      sawTicket = readdirSync(dir).some((n) => /^\d+-\d+\.json$/.test(n));
    }
    assert.equal(sawTicket, true, 'expected a queue ticket to exist during the wrapped run');
    writeFileSync(stopFile, '');
    const code = await running;
    assert.equal(code, 0);
    // …and the ticket is released after.
    assert.equal(
      readdirSync(dir).some((n) => /^\d+-\d+\.json$/.test(n)),
      false,
      'expected the ticket to be released after the run',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// plan 4096 S10: the worker policy is an OPTIONAL module now (loaded by the CLI through
// scripts/coord/optional-import.mjs). With no policy supplied, a sweep-shaped pytest command is
// queued exactly as typed — never an invented worker count.
test('plan 4096 S10: injectPytestParallelism leaves the command untouched when no worker policy is supplied', () => {
  const input = { cmd: 'pytest', args: ['.'] };
  for (const xdistArgsForTargets of [undefined, null]) {
    assert.deepEqual(
      injectPytestParallelism(input, {
        cwd: PYTEST_FIXTURE_DIR,
        xdistArgsForTargets,
        log: () => {},
      }),
      input,
    );
  }
});

// ── plan 4236 T2 (H2): a fail-opened run is clamped, an admitted one is untouched ──────────────
test('plan 4236 T2: clampFailOpenCommand rewrites node --test to --test-concurrency=2', () => {
  assert.deepEqual(
    clampFailOpenCommand({
      cmd: '/opt/node/bin/node',
      args: ['--test', '--test-timeout=900000', '--test-concurrency=9', 'a.test.mjs'],
    }).args,
    ['--test', '--test-concurrency=2', '--test-timeout=900000', 'a.test.mjs'],
  );
  // absent → appended right after --test; a separate-value form is dropped whole
  assert.deepEqual(clampFailOpenCommand({ cmd: 'node.exe', args: ['--test', 'a.test.mjs'] }).args, [
    '--test',
    '--test-concurrency=2',
    'a.test.mjs',
  ]);
  assert.deepEqual(
    clampFailOpenCommand({ cmd: 'node', args: ['--test', '--test-concurrency', '9', 'b.mjs'] })
      .args,
    ['--test', '--test-concurrency=2', 'b.mjs'],
  );
  // a plain node script (not a --test run) is untouched
  assert.deepEqual(clampFailOpenCommand({ cmd: 'node', args: ['tool.mjs', '--test'] }).args, [
    'tool.mjs',
    '--test',
  ]);
});

test('plan 4236 T2: clampFailOpenCommand clamps a pytest -n (never widens a smaller one)', () => {
  assert.deepEqual(
    clampFailOpenCommand({ cmd: 'python', args: ['-m', 'pytest', '-n', '9', '--dist', 'loadfile'] })
      .args,
    ['-m', 'pytest', '-n', '2', '--dist', 'loadfile'],
  );
  assert.deepEqual(clampFailOpenCommand({ cmd: 'pytest', args: ['-nauto', 'x'] }).args, [
    '-n2',
    'x',
  ]);
  assert.deepEqual(clampFailOpenCommand({ cmd: 'pytest', args: ['--numprocesses=1'] }).args, [
    '--numprocesses=1',
  ]);
  assert.deepEqual(clampFailOpenCommand({ cmd: 'git', args: ['-n', '9'] }).args, ['-n', '9']);
});

async function runWithRecordedSpawn(queueOpts, extraOpts = {}) {
  // The queue's own bypass would short-circuit both cases; it is a parameter here, never ambient.
  delete process.env.TEST_QUEUE_DISABLE;
  const seen = [];
  const code = await runQueued(
    { label: 'fail-open-pin', cmd: 'node', args: ['--test', 'x.test.mjs'] },
    {
      tier: 'medium',
      announceAdmitted: () => {},
      queueOpts: { log: () => {}, ...queueOpts },
      ...extraOpts,
      spawn: (cmd, args, opts) => {
        seen.push({ cmd, args, env: opts.env });
        // delegate to a real, trivially-exiting child so the exit wiring stays real
        return spawnWithTreeKill(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      },
    },
  );
  return { code, seen };
}

test('plan 4236 T2: runQueued clamps a run the queue did NOT admit (env flag + argv =2)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'queued-run-failopen-'));
  try {
    // A queue dir that cannot be created (its parent is a FILE) fails open at setup — the same
    // bail() every fail-open exit shares, with no real waiting.
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, '');
    const { code, seen } = await runWithRecordedSpawn({ dir: join(blocker, 'queue') });
    assert.equal(code, 0);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].args, ['--test', '--test-concurrency=2', 'x.test.mjs']);
    assert.equal(seen[0].env?.TEST_QUEUE_FAIL_OPEN, '1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4236 T2: runQueued leaves a genuinely admitted run untouched (negative control)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-admitted-'));
  try {
    const { code, seen } = await runWithRecordedSpawn({ dir });
    assert.equal(code, 0);
    assert.deepEqual(seen[0].args, ['--test', 'x.test.mjs']);
    assert.equal(seen[0].env, undefined, 'no env override on an admitted run');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 5310 S3: runQueued hands the child its vitest width, computed on the FINAL env', async () => {
  const root = mkdtempSync(join(tmpdir(), 'queued-run-vitest-width-'));
  try {
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, '');
    const sawEnv = [];
    const withVitestSlotWorkers = (env) => {
      sawEnv.push(env);
      return { ...env, VITEST_SLOT_WORKERS: env.TEST_QUEUE_FAIL_OPEN === '1' ? '2' : '7' };
    };
    // Fail-open: the clamp env is applied first, so the width describes the clamped run.
    const failOpen = await runWithRecordedSpawn(
      { dir: join(blocker, 'queue') },
      { withVitestSlotWorkers },
    );
    assert.equal(failOpen.seen[0].env.VITEST_SLOT_WORKERS, '2');
    assert.equal(sawEnv[0].TEST_QUEUE_FAIL_OPEN, '1');
    // Admitted: the width rides the inherited env.
    const admitted = await runWithRecordedSpawn(
      { dir: join(root, 'q2') },
      { withVitestSlotWorkers },
    );
    assert.equal(admitted.seen[0].env.VITEST_SLOT_WORKERS, '7');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// gpt-review r1 (1e1933 / 172e56 / 8fd10a / 87bf88): the clamp must see through a node option's
// separate value, never WIDEN an explicit narrower concurrency, and must survive the remote
// worker ceiling in the runner policy.
test('plan 4236 T2 (r3): only a run whose FIRST arg is --test is rewritten — anything else is untouched', () => {
  // gpt-review r1-r3: node's option grammar cannot be parsed without its option table, so every
  // heuristic for "options before --test" mis-reads some shape. The rule is exact instead: every
  // committed caller emits `node --test …`, and any other shape keeps the pre-4236 behaviour.
  for (const args of [
    ['--test-concurrency', '12', '--test', 'a.test.mjs'],
    ['--import', './loader.mjs', '--test', 'a.test.mjs'],
    ['--title', 'test runner', '--test', 'a.test.mjs'],
    ['tool.mjs', '--test'],
    ['./tools/run', '--test'],
    ['-e', 'x', '--test'],
  ])
    assert.deepEqual(clampFailOpenCommand({ cmd: 'node', args }).args, args, args.join(' '));
});

test('plan 4236 T2 (r1): an explicit node --test concurrency at or below the clamp is kept', () => {
  assert.deepEqual(
    clampFailOpenCommand({ cmd: 'node', args: ['--test', '--test-concurrency=1', 'a.test.mjs'] })
      .args,
    ['--test', '--test-concurrency=1', 'a.test.mjs'],
  );
});

test('plan 4236 T2 (r1): the fail-open env clamps vitest/pytest even under the remote ceiling', () => {
  const remote = { CLAUDE_CODE_REMOTE: 'true', TEST_QUEUE_CONCURRENCY: '2' };
  const env = failOpenEnv(remote);
  assert.equal(env.TEST_QUEUE_FAIL_OPEN, '1');
  assert.equal(vitestWorkerCount(16, env, { budget: null }), 2);
  assert.equal(pytestWorkerCount(16, env, { budget: null }), 2);
  // a narrower explicit override is never widened
  assert.equal(failOpenEnv({ ...remote, VITEST_WORKERS: '1' }).VITEST_WORKERS, '1');
  assert.equal(failOpenEnv({ ...remote, PYTEST_WORKERS: '8' }).PYTEST_WORKERS, '2');
});

// gpt-review r2 (586d28) / r3 (302d84): a zero or junk value is clamped; a MISSING separate value
// (a malformed command node itself must reject) is left untouched rather than silently repaired.
test('plan 4236 T2 (r2): a zero or junk --test-concurrency is replaced by the clamp, not kept', () => {
  for (const bad of ['0', '-1', 'abc'])
    assert.deepEqual(
      clampFailOpenCommand({
        cmd: 'node',
        args: ['--test', `--test-concurrency=${bad}`, 'a.test.mjs'],
      }).args,
      ['--test', '--test-concurrency=2', 'a.test.mjs'],
      bad,
    );
});

test('plan 4236 T2 (r3): a --test-concurrency with no value is left for node to reject', () => {
  const args = ['--test', 'a.test.mjs', '--test-concurrency'];
  assert.deepEqual(clampFailOpenCommand({ cmd: 'node', args }).args, args);
});

// ── plan 4248: a landing-queue head run is never clamped and runs at the whole-box budget ──────
// Every width here is an injected getter (`headWidths`) — the machine's CPU count and free memory
// never enter an assertion.
const HEAD_WIDTHS = { testConcurrency: () => 18, pytestWorkers: () => 6 };

test('plan 4248: widenHeadCommand widens a baked-in node --test / pytest width, never narrows', () => {
  assert.deepEqual(
    widenHeadCommand(
      { cmd: 'node', args: ['--test', '--test-concurrency=9', 'a.test.mjs'] },
      HEAD_WIDTHS,
    ),
    {
      cmd: 'node',
      args: ['--test', '--test-concurrency=18', 'a.test.mjs'],
      widened: [{ flag: '--test-concurrency', from: '9', to: '18' }],
    },
  );
  // separate-value form, and node's last-wins reading: only the LAST flag decides
  assert.deepEqual(
    widenHeadCommand(
      { cmd: 'node', args: ['--test', '--test-concurrency=2', '--test-concurrency', '9', 'b.mjs'] },
      HEAD_WIDTHS,
    ).args,
    ['--test', '--test-concurrency=2', '--test-concurrency', '18', 'b.mjs'],
  );
  // pytest: -n N / -nN / --numprocesses=N / --numprocesses N
  assert.deepEqual(
    widenHeadCommand(
      { cmd: 'python', args: ['-m', 'pytest', 'backend/scripts', '-n', '3', '--dist', 'loadfile'] },
      HEAD_WIDTHS,
    ).args,
    ['-m', 'pytest', 'backend/scripts', '-n', '6', '--dist', 'loadfile'],
  );
  assert.deepEqual(widenHeadCommand({ cmd: 'pytest', args: ['-n2', 'x'] }, HEAD_WIDTHS).args, [
    '-n6',
    'x',
  ]);
  assert.deepEqual(
    widenHeadCommand({ cmd: 'pytest', args: ['--numprocesses=1'] }, HEAD_WIDTHS).args,
    ['--numprocesses=6'],
  );
  // WIDEN-ONLY: a value at/above the whole-box figure is kept, and nothing is reported
  const wide = widenHeadCommand({ cmd: 'pytest', args: ['-n', '12', 'x'] }, HEAD_WIDTHS);
  assert.deepEqual(wide.args, ['-n', '12', 'x']);
  assert.deepEqual(wide.widened, []);
  assert.deepEqual(
    widenHeadCommand({ cmd: 'node', args: ['--test', '--test-concurrency=18'] }, HEAD_WIDTHS).args,
    ['--test', '--test-concurrency=18'],
  );
});

test('plan 4248: widenHeadCommand leaves non-numeric, absent, and non-test shapes exactly as typed', () => {
  for (const [cmd, args] of [
    ['pytest', ['-n', 'auto', 'x']], // non-numeric
    ['pytest', ['x', '-q']], // no width in argv: the WHOLE_BOX env reaches pytest-workers instead
    ['node', ['--test', 'a.test.mjs']], // no explicit concurrency
    ['node', ['tool.mjs', '--test-concurrency=2']], // not a --test run
    ['git', ['log', '-n', '3']], // not a test command at all
    ['node', ['--test', 'a.test.mjs', '--test-concurrency']], // malformed: node rejects it
  ]) {
    const r = widenHeadCommand({ cmd, args }, HEAD_WIDTHS);
    assert.deepEqual(r.args, args, `${cmd} ${args.join(' ')}`);
    assert.deepEqual(r.widened, []);
  }
  // no pytest policy supplied (the optional module is absent) ⇒ no pytest widening
  assert.deepEqual(
    widenHeadCommand({ cmd: 'pytest', args: ['-n', '3'] }, { testConcurrency: () => 18 }).args,
    ['-n', '3'],
  );
  // a getter that answers nothing usable never widens
  assert.deepEqual(
    widenHeadCommand({ cmd: 'pytest', args: ['-n', '3'] }, { pytestWorkers: () => 0 }).args,
    ['-n', '3'],
  );
});

async function runHeadWithRecordedSpawn(queueOpts, { cmd, args, spawnEnv } = {}) {
  delete process.env.TEST_QUEUE_DISABLE; // a parameter here, never ambient
  const seen = [];
  const code = await runQueued(
    { label: 'head-pin', cmd: cmd ?? 'node', args: args ?? ['--test', 'x.test.mjs'] },
    {
      tier: 'high',
      landingHead: true,
      headWidths: HEAD_WIDTHS,
      announceAdmitted: () => {},
      announceHeadWait: () => {},
      queueOpts: { log: () => {}, ...queueOpts },
      ...(spawnEnv ? { spawnOpts: { env: spawnEnv } } : {}),
      spawn: (c, a, opts) => {
        seen.push({ cmd: c, args: a, env: opts.env });
        return spawnWithTreeKill(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      },
    },
  );
  return { code, seen };
}

test('plan 4248: a head run the queue fail-opened is UNCLAMPED and carries TEST_QUEUE_WHOLE_BOX=1', async () => {
  const root = mkdtempSync(join(tmpdir(), 'queued-run-head-failopen-'));
  try {
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, '');
    const { code, seen } = await runHeadWithRecordedSpawn(
      { dir: join(blocker, 'queue') }, // setup bail: admitted false
      { args: ['--test', '--test-concurrency=9', 'x.test.mjs'], spawnEnv: { PATH: 'p' } },
    );
    assert.equal(code, 0);
    assert.equal(seen.length, 1);
    // never the plan-4236 clamp (=2); widened to the whole-box figure instead
    assert.deepEqual(seen[0].args, ['--test', '--test-concurrency=18', 'x.test.mjs']);
    assert.equal(seen[0].env.TEST_QUEUE_WHOLE_BOX, '1');
    assert.equal(seen[0].env.TEST_QUEUE_FAIL_OPEN, undefined);
    assert.equal(seen[0].env.PYTEST_WORKERS, undefined);
    assert.equal(seen[0].env.PATH, 'p', 'the caller-supplied env is kept, only the flag is added');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4248: an admitted head run gets the whole-box env and its pytest -n widened at award', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-head-admitted-'));
  try {
    const { code, seen } = await runHeadWithRecordedSpawn(
      { dir },
      {
        cmd: 'python',
        args: ['-m', 'pytest', 'backend/scripts', '-n', '3', '--dist', 'loadfile'],
        spawnEnv: { PATH: 'p' },
      },
    );
    assert.equal(code, 0);
    assert.deepEqual(seen[0].args, [
      '-m',
      'pytest',
      'backend/scripts',
      '-n',
      '6',
      '--dist',
      'loadfile',
    ]);
    assert.equal(seen[0].env.TEST_QUEUE_WHOLE_BOX, '1');
    assert.equal(readdirSync(dir).filter((n) => n.endsWith('.json')).length, 0, 'slot released');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4248: on a remote sandbox a head run keeps its argv (the min(4, cpu) ceiling stays)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-head-remote-'));
  try {
    const { seen } = await runHeadWithRecordedSpawn(
      { dir },
      {
        args: ['--test', '--test-concurrency=4', 'x.test.mjs'],
        spawnEnv: { CLAUDE_CODE_REMOTE: 'true' },
      },
    );
    assert.deepEqual(seen[0].args, ['--test', '--test-concurrency=4', 'x.test.mjs']);
    assert.equal(seen[0].env.TEST_QUEUE_WHOLE_BOX, '1');
    // …and the runner policy still answers the remote ceiling under the whole-box flag
    assert.equal(pytestWorkerCount(20, seen[0].env, { budget: null }), 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The NON-head half (a fail-opened ordinary run is still clamped to 2, env flag + argv) is the
// unchanged plan-4236 test above ('runQueued clamps a run the queue did NOT admit').

// ── plan 4248 (orchestrator decision S13): the child announces the head wait, BEFORE any wait ───
async function runRecordingAnnouncements({ landingHead, dir }) {
  delete process.env.TEST_QUEUE_DISABLE; // a parameter here, never ambient
  const events = [];
  const ticketsNow = () => readdirSync(dir).filter((n) => /^\d+-\d+\.json$/.test(n)).length;
  const code = await runQueued(
    { label: 'head-marker-pin', cmd: 'node', args: ['-e', '0'] },
    {
      tier: 'high',
      landingHead,
      headWidths: HEAD_WIDTHS,
      announceHeadWait: () => events.push({ what: 'head-wait', ticketsOnDisk: ticketsNow() }),
      announceAdmitted: () => events.push({ what: 'admitted', ticketsOnDisk: ticketsNow() }),
      queueOpts: { dir, log: () => {} },
      spawn: () =>
        spawnWithTreeKill(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' }),
    },
  );
  return { code, events };
}

test('plan 4248 (S13): a head run announces the head-wait marker once, BEFORE its ticket exists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-head-marker-'));
  try {
    const { code, events } = await runRecordingAnnouncements({ landingHead: true, dir });
    assert.equal(code, 0);
    assert.deepEqual(events, [
      { what: 'head-wait', ticketsOnDisk: 0 }, // before withTestSlot wrote any ticket
      { what: 'admitted', ticketsOnDisk: 1 }, // the admission marker, from inside the slot
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4248 (S13): a non-head run never writes the head-wait marker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-nonhead-marker-'));
  try {
    const { code, events } = await runRecordingAnnouncements({ landingHead: false, dir });
    assert.equal(code, 0);
    assert.deepEqual(
      events.map((e) => e.what),
      ['admitted'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4248 (S13): the default head announcement writes the shared marker line to STDERR', async () => {
  // Only stderr is intercepted: node's test runner reports through this process's stdout, so
  // patching stdout would swallow the runner's own output. The default writer is stderr-only by
  // construction (the admission marker's reasoning: stdout belongs to the wrapped command).
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-head-marker-stream-'));
  const err = [];
  const realErr = process.stderr.write;
  process.stderr.write = (chunk) => {
    err.push(String(chunk));
    return true;
  };
  try {
    delete process.env.TEST_QUEUE_DISABLE;
    await runQueued(
      { label: 'head-marker-stream', cmd: 'node', args: ['-e', '0'] },
      {
        tier: 'high',
        landingHead: true,
        headWidths: HEAD_WIDTHS,
        announceAdmitted: () => {},
        queueOpts: { dir, log: () => {} },
        spawn: () =>
          spawnWithTreeKill(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' }),
      },
    );
  } finally {
    process.stderr.write = realErr;
    rmSync(dir, { recursive: true, force: true });
  }
  const line = TEST_SLOT_HEAD_WAIT_MARKER + String.fromCharCode(10);
  assert.equal(err.filter((c) => c === line).length, 1, err.join(''));
});

// ── plan 4627: award-time re-size of an ordinary run, and the admitted-width line ──────────────
// The sibling is a ticket file written into a private queue dir, judged live by an injected probe;
// every width is an injected getter — the machine's CPU count and free memory never enter.
import { commandWidth } from './queued-run.mjs';
import {
  BUSY_SIBLINGS_ENV,
  RAMPING_WORKERS_ENV,
  TEST_SLOT_WIDTH_MARKER,
  parseAdmittedWidthLine,
} from './test-queue.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

function writeSiblingTicket(dir, { pid = 777, ageMs = 600_000, workers } = {}) {
  const now = Date.now(); // ambient-load-ok: only the ticket's freshness window reads it
  writeFileSync(
    join(dir, `${now - ageMs}-${pid}.json`),
    JSON.stringify({
      pid,
      host: os.hostname(),
      label: 'sibling',
      tier: 'normal',
      startedWaiting: now - ageMs,
      heartbeat: now,
      startedRunning: now - ageMs,
      ...(workers ? { workers } : {}),
    }),
  );
}

async function runSlotRecorded(dir, { args, slotWidths, landingHead = false }) {
  delete process.env.TEST_QUEUE_DISABLE;
  const events = [];
  const code = await runQueued(
    { label: 'slot-4627', cmd: 'python', args },
    {
      tier: 'medium',
      landingHead,
      slotWidths,
      headWidths: slotWidths,
      announceHeadWait: () => {},
      announceAdmitted: () => events.push({ what: 'admitted' }),
      announceWidth: (line) => events.push({ what: 'width', line }),
      queueOpts: { dir, log: () => {}, holderLiveness: () => 'LIVE', startToken: null },
      // no CLAUDE_CODE_REMOTE in the child env: the re-size is a local-box rule
      spawnOpts: { env: { PATH: 'p' } },
      spawn: (c, a, opts) => {
        events.push({ what: 'spawn', args: a, env: opts.env });
        return spawnWithTreeKill(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      },
    },
  );
  return { code, events };
}

test('plan 4627 T3: beside a busy sibling an ordinary run re-sizes -n at award and carries the occupancy env', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-4627-busy-'));
  try {
    writeSiblingTicket(dir);
    const { code, events } = await runSlotRecorded(dir, {
      args: ['-m', 'pytest', '-n', '3', 'backend/scripts'],
      slotWidths: { pytestWorkers: () => 6 },
    });
    assert.equal(code, 0);
    const spawned = events.find((e) => e.what === 'spawn');
    assert.deepEqual(spawned.args, ['-m', 'pytest', '-n', '6', 'backend/scripts']);
    assert.equal(spawned.env[BUSY_SIBLINGS_ENV], '1');
    assert.equal(spawned.env[RAMPING_WORKERS_ENV], '0');
    // the width line goes out BEFORE the admission marker, which goes out before the spawn
    assert.deepEqual(
      events.map((e) => e.what),
      ['width', 'admitted', 'spawn'],
    );
    assert.deepEqual(parseAdmittedWidthLine(events[0].line), {
      flag: '-n',
      from: 3,
      to: 6,
      head: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4627 T3: with the sibling slot EMPTY the run keeps its argv and env, but still reports its width', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-4627-empty-'));
  try {
    const { events } = await runSlotRecorded(dir, {
      args: ['-m', 'pytest', '-n', '3', 'backend/scripts'],
      slotWidths: { pytestWorkers: () => assert.fail('an empty occupancy must not re-size') },
    });
    const spawned = events.find((e) => e.what === 'spawn');
    assert.deepEqual(spawned.args, ['-m', 'pytest', '-n', '3', 'backend/scripts']);
    assert.deepEqual(spawned.env, { PATH: 'p' });
    assert.equal(events[0].line, `${TEST_SLOT_WIDTH_MARKER} -n 3 3 slot`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4627 T3: the re-size is widen-only — a budget below the argv keeps the argv', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-4627-narrow-'));
  try {
    writeSiblingTicket(dir);
    const { events } = await runSlotRecorded(dir, {
      args: ['-m', 'pytest', '-n', '5', 'backend/scripts'],
      slotWidths: { pytestWorkers: () => 2 },
    });
    assert.deepEqual(events.find((e) => e.what === 'spawn').args, [
      '-m',
      'pytest',
      '-n',
      '5',
      'backend/scripts',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4627 T1: a head run reports its widened width with the head tag', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-4627-head-'));
  try {
    const { events } = await runSlotRecorded(dir, {
      args: ['-m', 'pytest', '-n', '4', 'backend/scripts'],
      slotWidths: { pytestWorkers: () => 10 },
      landingHead: true,
    });
    assert.deepEqual(parseAdmittedWidthLine(events.find((e) => e.what === 'width').line), {
      flag: '-n',
      from: 4,
      to: 10,
      head: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4627 review r1: a node --test run records its width AND kind on its ticket (the battery ramp charge)', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'queued-run-4627-kind-'));
  try {
    let onDisk = null;
    const code = await runQueued(
      { label: 'kind-4627', cmd: 'node', args: ['--test', '--test-concurrency=4', 'x.test.mjs'] },
      {
        tier: 'medium',
        announceAdmitted: () => {},
        announceWidth: () => {},
        queueOpts: { dir, log: () => {}, startToken: null },
        spawn: () => {
          const name = readdirSync(dir).find((n) => n.endsWith('.json'));
          onDisk = JSON.parse(readFileSync(join(dir, name), 'utf8'));
          return spawnWithTreeKill(process.execPath, ['-e', 'process.exit(0)'], {
            stdio: 'ignore',
          });
        },
      },
    );
    assert.equal(code, 0);
    assert.equal(onDisk.workers, 4);
    assert.equal(onDisk.workerKind, 'node-test');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4627: commandWidth reads the width widenHeadCommand would, and -n 0 is never widened', () => {
  assert.deepEqual(commandWidth({ cmd: 'python', args: ['-m', 'pytest', '-n', '4', 'x'] }), {
    flag: '-n',
    value: 4,
  });
  assert.deepEqual(commandWidth({ cmd: 'python', args: ['-m', 'pytest', '--numprocesses=7'] }), {
    flag: '-n',
    value: 7,
  });
  assert.deepEqual(
    commandWidth({
      cmd: 'node',
      args: ['--test', '--test-concurrency=2', '--test-concurrency', '9'],
    }),
    { flag: '--test-concurrency', value: 9 },
  );
  assert.equal(commandWidth({ cmd: 'python', args: ['-m', 'pytest', '-n', 'auto'] }), null);
  assert.equal(commandWidth({ cmd: 'python', args: ['-m', 'pytest', 'x'] }), null);
  assert.equal(commandWidth({ cmd: 'node', args: ['tool.mjs', '--test-concurrency=3'] }), null);
  // `-n 0` is pytest's explicit serial: neither a width nor something to widen
  assert.equal(commandWidth({ cmd: 'python', args: ['-m', 'pytest', '-n', '0'] }), null);
  assert.deepEqual(
    widenHeadCommand({ cmd: 'python', args: ['-m', 'pytest', '-n', '0'] }, HEAD_WIDTHS).args,
    ['-m', 'pytest', '-n', '0'],
  );
});

// Fresh and --resume lands both hand the same python -m pytest argv to queued-run;
// resume state is consumed upstream, so only the label differs at this seam.
async function run4639Head(
  label,
  { workers = 3, policy = pytestWorkerCount, command, env = {} } = {},
) {
  const logs = [];
  const seen = [];
  const code = await runQueued(
    {
      label,
      cmd: 'python',
      args: ['-m', 'pytest', 'backend/scripts', '-n', String(workers), '--dist', 'loadfile'],
      ...command,
    },
    {
      tier: 'high',
      landingHead: true,
      cpu: 9,
      pytestWorkerCount: policy,
      workerBudgetOpts: {
        freemem: () => 20.72e9,
        budget: {
          perWorkerAggregateBytes: 1_485_763_926,
          perWorkerPeakBytes: 2_090_049_536,
          controllerPeakBytes: 265_089_024,
        },
        log: (line) => logs.push(line),
      },
      spawnOpts: { env: { VETAPP_CPU_CAP_PERCENT: '100', ...env } },
      withTestSlot: async (_label, run) =>
        run({
          admitted: true,
          occupancy: { busySiblings: 1, rampingSiblingWorkers: 4, rampingBatteryWorkers: 0 },
        }),
      announceHeadWait: () => {},
      announceAdmitted: () => {},
      announceWidth: () => {},
      log: (line) => logs.push(line),
      spawn: (_cmd, args, opts) => {
        seen.push({ args, env: opts.env });
        const child = new EventEmitter();
        // No real child liveness, process priority, queue, or platform probe.
        queueMicrotask(() => child.emit('close', 0));
        return child;
      },
    },
  );
  assert.equal(code, 0);
  return { logs, seen };
}

for (const label of ['4639 fresh preflight', '4639 --resume LAND_BLOCKED_HOLDING preflight']) {
  test(`plan 4681 T1: ${label} widens -n 3 using the whole free pool`, async () => {
    const { logs, seen } = await run4639Head(label);
    const args = seen[0].args;
    assert.equal(Number(args[args.indexOf('-n') + 1]), 8);
    assert.ok(Number(args[args.indexOf('-n') + 1]) > 3);
    assert.equal(seen[0].env.TEST_QUEUE_WHOLE_BOX, '1');
    assert.equal(logs.length, 2);
    assert.match(logs[0], /whole-box budget.*memory caps workers at 8/);
    assert.match(logs[1], /running 8 worker\(s\).*widened from 3 to 8 by the whole-box budget/);
  });
}

test('plan 4681 T1: head emits one summary alongside the policy when its baked width is larger', async () => {
  const { logs, seen } = await run4639Head('kept head', { workers: 9 });
  assert.equal(seen[0].args[seen[0].args.indexOf('-n') + 1], '9');
  assert.equal(logs.length, 2);
  assert.match(logs[1], /running 9 worker\(s\).*kept.*whole-box target was not larger/);
});

test('plan 4681 T1: an absent optional pytest policy logs the retained head width and missing module', async () => {
  const url = new URL('./pytest-workers.mjs', import.meta.url).href;
  const policy = await loadPytestPolicy(async () => {
    throw Object.assign(new Error('injected absent policy'), { code: 'ERR_MODULE_NOT_FOUND', url });
  });
  assert.equal(policy, null);
  const { logs, seen } = await run4639Head('missing policy head', {
    policy: policy?.pytestWorkerCount ?? null,
  });
  assert.equal(seen[0].args[seen[0].args.indexOf('-n') + 1], '3');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /running 3 worker\(s\).*missing policy scripts\/pytest-workers\.mjs/);
  const failure = new Error('broken policy dependency');
  await assert.rejects(
    loadPytestPolicy(async () => {
      throw failure;
    }),
    (err) => err === failure,
  );
});
test('plan 4681 r1: a head command without a worker width emits no summary', async () => {
  const { logs, seen } = await run4639Head('git head', {
    command: { cmd: 'git', args: ['status', '--short'] },
  });
  assert.deepEqual(seen[0].args, ['status', '--short']);
  assert.deepEqual(logs, []);
});

test('plan 4681 r1: head policy retains override clamp diagnostics', async () => {
  const { logs, seen } = await run4639Head('override head', {
    env: { PYTEST_WORKERS: '12' },
  });
  assert.equal(seen[0].args[seen[0].args.indexOf('-n') + 1], '8');
  assert.equal(logs.length, 3);
  assert.match(logs[0], /whole-box budget.*memory caps workers at 8/);
  assert.match(logs[1], /PYTEST_WORKERS=12.*clamping to 8/);
  assert.match(logs[2], /running 8 worker/);
});

test('plan 4681 r1: a remote head says widening was skipped without claiming an argv ceiling', async () => {
  const { logs, seen } = await run4639Head('remote head', {
    workers: 8,
    env: { CLAUDE_CODE_REMOTE: 'true' },
  });
  assert.equal(seen[0].args[seen[0].args.indexOf('-n') + 1], '8');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /running 8 worker.*widening is skipped on a remote sandbox/);
  assert.doesNotMatch(logs[0], /ceiling/);
});

test('plan 6991: runQueued joins the shared CPU cap first, before the slot and the spawn; without joinCap nothing joins', async () => {
  const runOnce = async (withJoin) => {
    const order = [];
    const code = await runQueued(
      { label: 'cap-order', cmd: 'node', args: ['-e', '0'] },
      {
        tier: 'normal',
        ...(withJoin && {
          joinCap: () => {
            order.push('join');
            return true;
          },
        }),
        announceAdmitted: () => {},
        announceWidth: () => {},
        withTestSlot: async (_label, run) => {
          order.push('slot');
          return run({ admitted: true });
        },
        spawn: () => {
          order.push('spawn');
          const child = new EventEmitter();
          queueMicrotask(() => child.emit('close', 0));
          return child;
        },
      },
    );
    assert.equal(code, 0);
    return order;
  };
  assert.deepEqual(await runOnce(true), ['join', 'slot', 'spawn']);
  assert.deepEqual(await runOnce(false), ['slot', 'spawn']);
});
