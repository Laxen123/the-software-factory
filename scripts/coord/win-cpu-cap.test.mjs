// New test-file justification: name-paired tests for the new win-cpu-cap.mjs module.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scriptFile } from '../test-helpers/repo-script-path.mjs';

import {
  applySessionCpuClass,
  getWindowsProcess,
  main as applySessionMain,
  readHookSource,
  resolveSessionProcess,
} from '../hooks/apply-session-cpu-class.mjs';
import {
  DEFAULT_CPU_CAP_PERCENT,
  HEAVY_CAP_JOB_NAME,
  applyWindowsSessionPriority,
  cpuCapPercent,
  describeHeavyCpuCap,
  findScriptsFile,
  joinHeavyCpuCap,
  parseJoinLine,
} from './win-cpu-cap.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const TARGET = {
  pid: 4242,
  parentPid: 100,
  imageName: 'claude.exe',
  startTimeUtcTicks: '638921088000000000',
};
const processLookup = (rows) => (pid) => {
  const row = rows.find((entry) => entry.ProcessId === pid);
  if (!row) return null;
  return {
    pid: row.ProcessId,
    parentPid: row.ParentProcessId,
    imageName: row.Name,
    startTimeUtcTicks: row.StartTimeUtcTicks ?? String(638921088000000000n + BigInt(pid)),
  };
};

test('plan 6991: the heavy-run cap has its own job name and defaults to 90 percent', () => {
  assert.equal(HEAVY_CAP_JOB_NAME, String.raw`Local\vetapp-heavy-runs`);
  assert.equal(cpuCapPercent({}), DEFAULT_CPU_CAP_PERCENT);
  assert.equal(cpuCapPercent({ VETAPP_CPU_CAP_PERCENT: '90' }), 90);
  assert.equal(cpuCapPercent({ VETAPP_CPU_CAP_PERCENT: '79.5' }), 79.5);
});

// ── applyWindowsSessionPriority: the hook's BelowNormal step, no job (plan 6991 Task 2.2) ──

test('session priority passes the identity-checked target and calls no job function', () => {
  const calls = [];
  const ok = applyWindowsSessionPriority(TARGET, {
    platform: 'win32',
    env: { VETAPP_CPU_CAP_PERCENT: '50' },
    runPowerShell: (args, options) => {
      calls.push({ args, options });
      return { status: 0, stderr: '', stdout: '1\n' };
    },
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 4), [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
  ]);
  const command = calls[0].args.at(-1);
  assert.match(command, /ApplySessionPriority/);
  assert.doesNotMatch(command, /JoinJob|SharedCap|CpuCap|CpuPolicy/);
  assert.equal(calls[0].options.env.VETAPP_CPU_CAP_TARGET_PID, '4242');
  assert.equal(calls[0].options.env.VETAPP_CPU_CAP_TARGET_IMAGE, 'claude.exe');
  assert.equal(calls[0].options.env.VETAPP_CPU_CAP_TARGET_START_TICKS, TARGET.startTimeUtcTicks);
  assert.equal(calls[0].options.env.VETAPP_HEAVY_CAP_JOB, undefined);
  assert.equal(calls[0].options.env.VETAPP_CPU_CAP_RATE, undefined);
  assert.match(calls[0].options.env.VETAPP_CPU_CAP_INTEROP_PATH, /windows-job-interop\.cs$/);
});

test('session priority: non-Windows and remote paths do not touch Windows symbols', () => {
  const runPowerShell = () => assert.fail('Windows process symbol must not be called');
  assert.equal(
    applyWindowsSessionPriority(TARGET, { platform: 'linux', env: {}, runPowerShell }),
    false,
  );
  assert.equal(
    applyWindowsSessionPriority(TARGET, {
      platform: 'win32',
      env: { CLAUDE_CODE_REMOTE: 'true' },
      runPowerShell,
    }),
    false,
  );
});

test('session priority: results 0, -1, -2 and a PowerShell failure each give their own one warning', () => {
  const seen = [];
  for (const result of [
    { status: 0, stderr: '', stdout: '0\n' },
    { status: 0, stderr: '', stdout: '-1\n' },
    { status: 0, stderr: '', stdout: '-2\n' },
    { status: 1, stderr: 'Add-Type failed', stdout: '' },
  ]) {
    const warnings = [];
    assert.equal(
      applyWindowsSessionPriority(TARGET, {
        platform: 'win32',
        env: {},
        runPowerShell: () => result,
        warn: (message) => warnings.push(message),
      }),
      false,
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /could not demote pid 4242 to BelowNormal/);
    seen.push(warnings[0]);
  }
  assert.equal(new Set(seen).size, 4);
  assert.match(seen[1], /no longer the session/);
  assert.match(seen[3], /Add-Type failed/);
});

test('session priority: an incomplete identity warns once and starts no PowerShell', () => {
  const warnings = [];
  assert.equal(
    applyWindowsSessionPriority(
      { pid: 4242, imageName: 'claude.exe', startTimeUtcTicks: '' },
      {
        platform: 'win32',
        env: {},
        runPowerShell: () => assert.fail('must not run'),
        warn: (message) => warnings.push(message),
      },
    ),
    false,
  );
  assert.equal(warnings.length, 1);
});

// ── joinHeavyCpuCap: a heavy runner joins the shared cap (plan 6991 Task 2.3) ──

const helperLine = (code, { win32 = 0, created = code === 0 ? 1 : 0, rate = 9000, msg } = {}) =>
  `code=${code} win32=${win32} created=${created} cpuFlags=0x5 rate=${rate} limitFlags=0x0` +
  (msg ? ` msg=${msg}` : '');

function joinWith(result, { env = {}, platform = 'win32' } = {}) {
  const calls = [];
  const warnings = [];
  const ok = joinHeavyCpuCap({
    platform,
    env,
    pid: 777,
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    spawnSyncImpl: (file, args, options) => {
      calls.push({ file, args, options });
      return typeof result === 'function' ? result() : result;
    },
    warn: (message) => warnings.push(message),
  });
  return { ok, calls, warnings };
}

test('join: linux, a cloud session and VETAPP_CPU_CAP=0 spawn nothing and return false', () => {
  for (const setup of [
    { platform: 'linux', env: {} },
    { platform: 'win32', env: { CLAUDE_CODE_REMOTE: 'true' } },
    { platform: 'win32', env: { VETAPP_CPU_CAP: '0' } },
  ]) {
    const { ok, calls, warnings } = joinWith({ status: 0, stdout: helperLine(0) }, setup);
    assert.equal(ok, false);
    assert.equal(calls.length, 0);
    assert.equal(warnings.length, 0);
  }
});

test('join: an invalid percent warns once and spawns nothing', () => {
  const { ok, calls, warnings } = joinWith(
    { status: 0, stdout: helperLine(0) },
    { env: { VETAPP_CPU_CAP_PERCENT: '0' } },
  );
  assert.equal(ok, false);
  assert.equal(calls.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /invalid VETAPP_CPU_CAP_PERCENT=0/);
});

test('join: on win32 exactly one detached, hidden spawn of node hands the shim the job name and rate', () => {
  const { ok, calls } = joinWith({ status: 0, stdout: helperLine(0) });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  const [{ file, args, options }] = calls;
  assert.equal(file, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(args[0], '-e');
  assert.equal(args[2], '--');
  assert.match(args.at(-1), /JoinJobFreeProcessToSharedCap/);
  assert.equal(options.detached, true);
  assert.equal(options.windowsHide, true);
  assert.equal(options.timeout, 30000);
  assert.equal(options.env.VETAPP_HEAVY_CAP_JOB, HEAVY_CAP_JOB_NAME);
  assert.equal(options.env.VETAPP_CPU_CAP_RATE, '9000');
  assert.equal(options.env.VETAPP_CPU_CAP_TARGET_PID, '777');
  assert.equal(options.env.VETAPP_CPU_CAP_TARGET_IMAGE, 'node.exe');
  assert.match(options.env.VETAPP_CPU_CAP_INTEROP_PATH, /windows-job-interop\.cs$/);
  // A tiny positive percent clamps to the minimum valid CpuRate.
  const tiny = joinWith(
    { status: 0, stdout: helperLine(0, { rate: 1 }) },
    {
      env: { VETAPP_CPU_CAP_PERCENT: '0.001' },
    },
  );
  assert.equal(tiny.calls[0].options.env.VETAPP_CPU_CAP_RATE, '1');
});

test('join: every helper outcome prints exactly one line, failures carry their Win32 code', () => {
  const timeout = Object.assign(new Error('spawnSync node.exe ETIMEDOUT'), { code: 'ETIMEDOUT' });
  const cases = [
    {
      result: { status: 0, stdout: helperLine(0) },
      ok: true,
      line: /joined the shared 90% CPU cap \(Local\\vetapp-heavy-runs, set up by this run\)$/,
    },
    {
      result: { status: 0, stdout: helperLine(1) },
      ok: true,
      line: /joined the shared 90% CPU cap \(Local\\vetapp-heavy-runs, already set up by another run\)$/,
    },
    {
      result: { status: 0, stdout: helperLine(1, { rate: 5000 }) },
      ok: true,
      line: /joined the shared 50% CPU cap .*asked for 90%, which was not applied/,
    },
    {
      result: { status: 0, stdout: helperLine(2) },
      ok: false,
      line: /already in a Windows job, so it runs without the shared cap/,
    },
    {
      result: { status: 0, stdout: helperLine(3) },
      ok: false,
      line: /pid 777 is not the program .*Win32 error 0/,
    },
    {
      result: { status: 0, stdout: helperLine(4, { win32: 5 }) },
      ok: false,
      line: /could not create or open .*Win32 error 5/,
    },
    {
      result: { status: 0, stdout: helperLine(5, { win32: 87 }) },
      ok: false,
      line: /could not set the CPU rate .*Win32 error 87/,
    },
    {
      result: { status: 0, stdout: helperLine(6, { win32: 5 }) },
      ok: false,
      line: /could not add this run .*Win32 error 5/,
    },
    {
      result: { status: 0, stdout: helperLine(7, { win32: 6 }) },
      ok: true,
      line: /joined .*could not be parked .*Win32 error 6/,
    },
    {
      result: {
        status: 0,
        stdout: helperLine(9, { win32: 0, msg: 'InvalidOperationException: gone' }),
      },
      ok: false,
      line: /helper failed \(InvalidOperationException: gone\) \(Win32 error 0\)/,
    },
    { result: { error: timeout }, ok: false, line: /did not answer within 30 s/ },
    {
      result: { status: 9, stdout: 'spawn-error spawn pwsh ENOENT\n' },
      ok: false,
      line: /could not start PowerShell .*ENOENT/,
    },
    {
      result: { status: 1, stdout: '', stderr: 'Add-Type : boom\r\nmore' },
      ok: false,
      line: /no readable line \(exit 1: Add-Type : boom\)/,
    },
  ];
  for (const { result, ok, line } of cases) {
    const outcome = joinWith(result);
    assert.equal(outcome.ok, ok, JSON.stringify(result));
    assert.equal(outcome.warnings.length, 1, JSON.stringify(result));
    assert.match(outcome.warnings[0], /^win-cpu-cap: /);
    assert.match(outcome.warnings[0], line);
  }
});

test('join: a throwing spawn or a throwing warn never escapes', () => {
  const { ok, warnings } = joinWith(() => {
    throw new Error('EPERM');
  });
  assert.equal(ok, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EPERM/);
  assert.doesNotThrow(() =>
    joinHeavyCpuCap({
      platform: 'win32',
      env: {},
      spawnSyncImpl: () => ({ status: 0, stdout: helperLine(0) }),
      warn: () => {
        throw new Error('broken sink');
      },
    }),
  );
});

test('status: off Windows it prints one line and starts nothing', () => {
  assert.equal(
    describeHeavyCpuCap({ platform: 'linux', spawnSyncImpl: () => assert.fail('no spawn') }),
    'win-cpu-cap: not Windows',
  );
  assert.equal(
    describeHeavyCpuCap({
      platform: 'win32',
      env: {},
      spawnSyncImpl: () => ({ status: 0, stdout: 'exists=0\r\n' }),
    }),
    String.raw`win-cpu-cap: Local\vetapp-heavy-runs exists=0`,
  );
});

// Plan 6991 acceptance 6 + S14 (plan 3544's never-written done-when 6): the real helper on real
// throwaway processes, read back from a real throwaway job. Never the shared names.
test(
  'Windows: two job-free sleepers join a throwaway cap; the second keeps the first rate; no kill flag',
  { skip: process.platform !== 'win32' && 'Windows only' },
  async (t) => {
    const { spawn, spawnSync } = await import('node:child_process');
    const jobName = `Local\\vetapp-cap-test-${process.pid}-${Date.now()}`;
    assert.notEqual(jobName, HEAVY_CAP_JOB_NAME);
    const sleepers = [];
    try {
      for (let i = 0; i < 2; i += 1) {
        sleepers.push(
          spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          }),
        );
      }
      const join = (child, percent) => {
        const results = [];
        const warnings = [];
        const ok = joinHeavyCpuCap({
          platform: 'win32',
          env: { ...process.env, VETAPP_CPU_CAP_PERCENT: String(percent), VETAPP_CPU_CAP: '' },
          pid: child.pid,
          jobName,
          spawnSyncImpl: (...args) => {
            const r = spawnSync(...args);
            results.push(r);
            return r;
          },
          warn: (message) => warnings.push(message),
        });
        return { ok, line: parseJoinLine(results[0]?.stdout), warnings, raw: results[0] };
      };
      const first = join(sleepers[0], 90);
      if (first.line?.code === 2) {
        t.skip('the throwaway sleeper turned out to be in a Windows job on this box');
        return;
      }
      assert.ok(
        first.line,
        `no helper line: ${JSON.stringify(first.raw?.stdout)} ${first.raw?.stderr}`,
      );
      assert.equal(first.line.code, 0, first.warnings.join('\n'));
      assert.equal(first.ok, true);
      assert.equal(first.line.cpuFlags, 0x5);
      assert.equal(first.line.rate, 9000);
      assert.equal(first.line.limitFlags, 0x0);
      const second = join(sleepers[1], 50);
      assert.equal(second.line.code, 1, second.warnings.join('\n'));
      assert.equal(second.line.rate, 9000);
      assert.equal(second.line.cpuFlags, 0x5);
      assert.equal(second.line.limitFlags, 0x0);
      assert.match(second.warnings[0], /asked for 50%, which was not applied/);
    } finally {
      for (const child of sleepers) {
        try {
          process.kill(child.pid);
        } catch {
          // already gone
        }
      }
    }
  },
);

test('SessionStart applies the identity-checked Windows policy and fails open', () => {
  const capCalls = [];
  assert.equal(
    applySessionCpuClass(TARGET, {
      platform: 'win32',
      env: {},
      applyPriority: (target, options) => {
        capCalls.push([target, options.platform]);
        return true;
      },
    }),
    true,
  );
  assert.deepEqual(capCalls, [[TARGET, 'win32']]);

  assert.doesNotThrow(() =>
    applySessionCpuClass(TARGET, {
      platform: 'win32',
      env: {},
      applyPriority: () => false,
    }),
  );
});

test('SessionStart is a clean non-Windows no-op with all platform symbols injected', () => {
  const applyPriority = () => assert.fail('applyPriority must not be called');
  assert.equal(applySessionCpuClass(TARGET, { platform: 'linux', env: {}, applyPriority }), false);
});

test('SessionStart resolves the claude ancestor instead of guessing that the shell parent is claude', () => {
  const processes = [
    { ProcessId: 400, ParentProcessId: 300, Name: 'bash.exe' },
    { ProcessId: 300, ParentProcessId: 200, Name: 'conhost.exe' },
    { ProcessId: 200, ParentProcessId: 100, Name: 'claude.exe' },
    { ProcessId: 100, ParentProcessId: 0, Name: 'pwsh.exe' },
  ];
  assert.deepEqual(
    resolveSessionProcess(400, {
      platform: 'win32',
      getProcess: processLookup(processes),
    }),
    {
      pid: 200,
      parentPid: 100,
      imageName: 'claude.exe',
      startTimeUtcTicks: '638921088000000200',
    },
  );
});

test('SessionStart fails open when no claude ancestor exists', () => {
  const processes = [
    { ProcessId: 400, ParentProcessId: 300, Name: 'bash.exe' },
    { ProcessId: 300, ParentProcessId: 0, Name: 'session-host.exe' },
  ];
  const warnings = [];
  assert.equal(
    resolveSessionProcess(400, {
      platform: 'win32',
      getProcess: processLookup(processes),
      warn: (message) => warnings.push(message),
    }),
    null,
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no claude ancestor found/);
});

test('SessionStart walks past an unreadable intermediate identity', () => {
  const processes = [
    { ProcessId: 400, ParentProcessId: 300, Name: 'bash.exe' },
    { ProcessId: 300, ParentProcessId: 200, Name: '', StartTimeUtcTicks: '' },
    { ProcessId: 200, ParentProcessId: 100, Name: 'claude.exe' },
  ];
  assert.equal(
    resolveSessionProcess(400, {
      platform: 'win32',
      getProcess: processLookup(processes),
    })?.pid,
    200,
  );
});

test('SessionStart ancestor-walk failures warn and fail open', () => {
  const warnings = [];
  assert.equal(
    resolveSessionProcess(400, {
      platform: 'win32',
      getProcess: processLookup([{ ProcessId: 400, ParentProcessId: 300, Name: 'bash.exe' }]),
      warn: (message) => warnings.push(message),
    }),
    null,
  );
  assert.equal(warnings.length, 1);
});

test('a -1 parent lookup sentinel fails open instead of resolving the current process', () => {
  const warnings = [];
  assert.equal(
    resolveSessionProcess(400, {
      platform: 'win32',
      getProcess: processLookup([{ ProcessId: 400, ParentProcessId: -1, Name: 'bash.exe' }]),
      warn: (message) => warnings.push(message),
    }),
    null,
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /parent lookup failed/);
});

test('ancestor cycles are detected while walking one process at a time', () => {
  const calls = [];
  const warnings = [];
  assert.equal(
    resolveSessionProcess(400, {
      platform: 'win32',
      getProcess: (pid) => {
        calls.push(pid);
        return {
          pid,
          parentPid: pid === 400 ? 300 : 400,
          imageName: 'bash.exe',
          startTimeUtcTicks: String(638921088000000000n + BigInt(pid)),
        };
      },
      warn: (message) => warnings.push(message),
    }),
    null,
  );
  assert.deepEqual(calls, [400, 300]);
  assert.match(warnings[0], /cycle at pid 400/);
});

test('production ancestor transport reads exactly one requested process and its identity', () => {
  const calls = [];
  const processIdentity = getWindowsProcess(400, {
    env: {},
    runPowerShell: (args, options) => {
      calls.push({ args, options });
      return {
        status: 0,
        stderr: '',
        stdout: JSON.stringify({
          ProcessId: 400,
          ParentProcessId: 200,
          Name: 'bash.exe',
          StartTimeUtcTicks: '638921088000000400',
        }),
      };
    },
  });
  assert.deepEqual(processIdentity, {
    pid: 400,
    parentPid: 200,
    imageName: 'bash.exe',
    startTimeUtcTicks: '638921088000000400',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.env.VETAPP_CPU_CAP_TARGET_PID, '400');
  const command = calls[0].args.at(-1);
  assert.equal(command.match(/Add-Type/g)?.length, 1);
  assert.match(command, /GetParentPidOf/);
  assert.match(command, /GetProcessById/);
  assert.match(command, /StartTime/);
  assert.doesNotMatch(command, /GetProcesses/);
  assert.doesNotMatch(command, /JoinJobFreeProcessToSharedCap|claude|while/);
});

test('SessionStart production path resolves through the tested JavaScript walk before applying', () => {
  const capCalls = [];
  const rows = [
    { ProcessId: process.ppid, ParentProcessId: 200, Name: 'bash.exe' },
    { ProcessId: 200, ParentProcessId: 100, Name: 'claude.exe' },
  ];
  assert.equal(
    applySessionMain([], {
      platform: 'win32',
      env: {},
      getProcess: processLookup(rows),
      applyPriority: (target) => {
        capCalls.push(target);
        return true;
      },
    }),
    true,
  );
  assert.equal(capCalls[0].pid, 200);
  assert.equal(capCalls[0].imageName, 'claude.exe');
  assert.equal(capCalls[0].startTimeUtcTicks, '638921088000000200');
});

test('an unresolved session target changes neither priority nor job membership', () => {
  const mustNotRun = () => assert.fail('an unresolved process must remain untouched');
  assert.equal(
    applySessionMain([], {
      platform: 'win32',
      env: {},
      getProcess: processLookup([
        { ProcessId: process.ppid, ParentProcessId: 0, Name: 'bash.exe' },
      ]),
      applyPriority: mustNotRun,
      warn: () => {},
    }),
    false,
  );
});

test('remote SessionStart opts out before process discovery', () => {
  assert.equal(
    applySessionMain([], {
      platform: 'win32',
      env: { CLAUDE_CODE_REMOTE: 'true' },
      getProcess: () => assert.fail('remote startup must not inspect processes'),
    }),
    false,
  );
});

test('--resolve-only uses the production resolver and never changes priority', () => {
  const logs = [];
  const rows = [
    { ProcessId: process.ppid, ParentProcessId: 200, Name: 'bash.exe' },
    { ProcessId: 200, ParentProcessId: 100, Name: 'claude.exe' },
  ];
  assert.equal(
    applySessionMain(['--resolve-only'], {
      platform: 'win32',
      env: {},
      getProcess: processLookup(rows),
      applyPriority: () => assert.fail('resolve-only must not change priority'),
      log: (message) => logs.push(message),
    }),
    true,
  );
  assert.deepEqual(logs, ['resolved session pid 200 image claude.exe']);
});

test('an explicit pid overrides ancestor resolution for deterministic tests and recovery', () => {
  const capCalls = [];
  assert.equal(
    applySessionMain(['4242'], {
      platform: 'win32',
      env: {},
      getProcess: (pid) => ({ ...TARGET, pid }),
      applyPriority: (target) => {
        capCalls.push(target);
        return true;
      },
    }),
    true,
  );
  assert.equal(capCalls[0].pid, 4242);
  assert.equal(capCalls[0].startTimeUtcTicks, TARGET.startTimeUtcTicks);
});

test('findScriptsFile: survives this module moving to scripts/coord/ (plan 3962 P1)', () => {
  // windows-job-interop.cs is committed data that is NOT moving with win-cpu-cap.mjs. Simulate
  // this module living one level deeper (its post-move location) and confirm the sibling still
  // resolves to the real scripts/ directory, not scripts/coord/. No coord.config.json anywhere
  // — there is none in the real scripts/test-helpers/isolated-plan-repo.mjs fixture either (see
  // findScriptsFile's doc comment), so this deliberately does not create one.
  const root = mkdtempSync(join(tmpdir(), 'vetapp-scripts-file-'));
  try {
    const scriptsDir = join(root, 'scripts');
    mkdirSync(scriptsDir);
    writeFileSync(join(scriptsDir, 'windows-job-interop.cs'), '// stub');
    const simulatedCoordDir = join(scriptsDir, 'coord');
    mkdirSync(simulatedCoordDir);
    assert.equal(
      findScriptsFile('windows-job-interop.cs', scriptsDir),
      join(scriptsDir, 'windows-job-interop.cs'),
    );
    assert.equal(
      findScriptsFile('windows-job-interop.cs', simulatedCoordDir),
      join(scriptsDir, 'windows-job-interop.cs'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findScriptsFile: post-move resolution does NOT depend on the sibling existing on disk', () => {
  // The regression class an earlier (existsSync-based) version of this walk was still exposed
  // to: if the sibling has not been WRITTEN yet, an existence probe finds nothing at any
  // ancestor and falls back to `join(startDir, name)` — scripts/coord/windows-job-interop.cs,
  // the wrong directory, exactly the class of bug this whole fix exists to close. Anchoring on
  // the `scripts` directory NAME (not on whether the .cs file is present) must still resolve
  // correctly here, with windows-job-interop.cs never created at all.
  const root = mkdtempSync(join(tmpdir(), 'vetapp-scripts-file-nofile-'));
  try {
    const scriptsDir = join(root, 'scripts');
    const simulatedCoordDir = join(scriptsDir, 'coord');
    mkdirSync(simulatedCoordDir, { recursive: true }); // windows-job-interop.cs is never written
    assert.equal(
      findScriptsFile('windows-job-interop.cs', simulatedCoordDir),
      join(scriptsDir, 'windows-job-interop.cs'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findScriptsFile: pre-move (module directly IN scripts/) resolves with zero ancestor walk', () => {
  // The other direction of the same invariant: called from a directory whose own basename is
  // already `scripts` (today's real location, before plan 3962's move), no walk is needed.
  const root = mkdtempSync(join(tmpdir(), 'vetapp-scripts-file-premove-'));
  try {
    const scriptsDir = join(root, 'scripts');
    mkdirSync(scriptsDir);
    assert.equal(
      findScriptsFile('windows-job-interop.cs', scriptsDir),
      join(scriptsDir, 'windows-job-interop.cs'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findScriptsFile: falls back to alongside startDir when no ancestor is named scripts', () => {
  const root = mkdtempSync(join(tmpdir(), 'vetapp-scripts-file-no-anchor-'));
  try {
    assert.equal(
      findScriptsFile('windows-job-interop.cs', root),
      join(root, 'windows-job-interop.cs'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('findScriptsFile: resolves against the REAL isolated-plan-repo.mjs fixture, from a simulated scripts/coord/ location', async () => {
  // The exact mechanism a sister worker's module broke against (a repo-root-marker walk found
  // no marker in this fixture and silently resolved wrong): makeIsolatedRepo copies the WHOLE
  // scripts/ tool tree, nested dirs included, into <tmp>/scripts/ — no coord.config.json, no
  // other repo-root file, ever. scripts/coord/ is part of that copy, so simulating this
  // module's post-move location is just pointing startDir at the fixture's own copied
  // scripts/coord/ — no synthetic tree needed.
  const { makeIsolatedRepo } = await import('../test-helpers/isolated-plan-repo.mjs');
  const repo = makeIsolatedRepo({
    prefix: 'win-cpu-cap-fixture',
    basename: '9999-Test-fixture-only.md',
    body: '# fixture plan\n',
  });
  try {
    const simulatedCoordDir = join(repo.scriptsDir, 'coord');
    assert.ok(existsSync(simulatedCoordDir), 'fixture must have copied scripts/coord/');
    assert.equal(
      findScriptsFile('windows-job-interop.cs', simulatedCoordDir),
      join(repo.scriptsDir, 'windows-job-interop.cs'),
    );
  } finally {
    repo.cleanup();
  }
});

// Plan 6928: the SessionStart hook starts no PowerShell on clear/compact and at most two otherwise.
const chainLine = (pid, parent, name) =>
  JSON.stringify({
    ProcessId: pid,
    ParentProcessId: parent,
    Name: name,
    StartTimeUtcTicks: String(638921088000000000n + BigInt(pid)),
  });
const countingRunner = (calls) => (args, options) => {
  calls.push({ args, options });
  const command = args.at(-1);
  if (/GetParentPidOf/.test(command)) {
    return {
      status: 0,
      stderr: '',
      stdout: [
        chainLine(process.ppid, 301, 'bash.exe'),
        chainLine(301, 302, 'conhost.exe'),
        chainLine(302, 200, 'node.exe'),
        chainLine(200, 100, 'claude.exe'),
        chainLine(100, 0, 'pwsh.exe'),
      ].join('\r\n'),
    };
  }
  return { status: 0, stderr: '', stdout: '1\n' };
};

test('SessionStart clear and compact start no PowerShell at all', () => {
  for (const source of ['clear', 'compact']) {
    assert.equal(
      applySessionMain([], {
        platform: 'win32',
        env: {},
        source,
        runPowerShell: () => assert.fail(`${source} must not start PowerShell`),
      }),
      false,
    );
  }
});

test('SessionStart startup and resume start at most two PowerShell processes for a three-hop chain', () => {
  for (const source of ['startup', 'resume', null]) {
    const calls = [];
    assert.equal(
      applySessionMain([], {
        platform: 'win32',
        env: {},
        source,
        runPowerShell: countingRunner(calls),
      }),
      true,
    );
    assert.equal(calls.length, 2, `source ${source}`);
    assert.equal(calls[1].options.env.VETAPP_CPU_CAP_TARGET_PID, '200');
    assert.equal(calls[1].options.env.VETAPP_CPU_CAP_TARGET_IMAGE, 'claude.exe');
  }
});

test('readHookSource reads the SessionStart source field and fails open on bad stdin', () => {
  assert.equal(
    readHookSource(() => '{"source":"compact"}'),
    'compact',
  );
  assert.equal(
    readHookSource(() => 'not json'),
    null,
  );
  assert.equal(
    readHookSource(() => ''),
    null,
  );
  assert.equal(
    readHookSource(() => {
      throw new Error('no stdin');
    }),
    null,
  );
});
