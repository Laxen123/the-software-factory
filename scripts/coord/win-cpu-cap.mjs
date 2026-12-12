// scripts/coord/win-cpu-cap.mjs — the Windows CPU policy of local sessions and heavy runs.
//
// Two halves since plan 6991:
//   - applyWindowsSessionPriority: the SessionStart hook lowers its claude.exe to BelowNormal. It
//     touches no job. (Plan 3544 also put every session in one shared 90% job, but a session
//     already sits in Claude's own job, and a process in a job can join only a job that is empty
//     or inside its own job tree, so that cap held for at most one session at a time.)
//   - joinHeavyCpuCap: the test queue runner and the push test runner join ONE shared job,
//     `Local\vetapp-heavy-runs`, with a hard CPU rate cap (90% by default), while they are still
//     in no job. One combined ceiling for the heavy test runs of all sessions; no process's
//     lifetime changes (the job is never kill-on-close). The rules live beside the C# in
//     scripts/windows-job-interop.cs (JoinJobFreeProcessToSharedCap).
import { spawnSync } from 'node:child_process';
import { dirname, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_CPU_CAP_PERCENT } from './cpu-budget.mjs';
import { pwshExe, pwshCandidates } from './pwsh-exec.mjs';
import { scriptsFileFrom } from './scripts-anchor.mjs';
import { isCloudSession } from './session-env.mjs';

// A new name (plan 6991 S2): work copies cut before plan 6991 still run the old hook, which can put
// a claude.exe into an empty `Local\vetapp-heavy`, inside that session's kill-on-close job. A heavy
// run joining that old name would die with that session; no old code ever touches this one.
export const HEAVY_CAP_JOB_NAME = String.raw`Local\vetapp-heavy-runs`;
export { DEFAULT_CPU_CAP_PERCENT };

const HERE = dirname(fileURLToPath(import.meta.url));

// `findScriptsFile` is now ONE implementation, `scripts/coord/scripts-anchor.mjs` — see that module for
// why the anchor is the `scripts/` directory NAME and not a repo-root marker or an existsSync
// probe. It used to be copied into each module because Rule 3 forbids a coord-core-destined
// module importing a NON-coord sibling; the shared version lives under `scripts/coord/`, so
// that objection is gone and the copies are retired (plan 3962 Phase 2).
// Kept as a named export (and as this module's default-`HERE` spelling) because the tests and
// importers already name it.
export const findScriptsFile = (name, startDir = HERE) => scriptsFileFrom(name, startDir);

const INTEROP_PATH = findScriptsFile('windows-job-interop.cs');
const COMPILE_INTEROP = [
  '$source = Get-Content -Raw -LiteralPath $env:VETAPP_CPU_CAP_INTEROP_PATH',
  'Add-Type -TypeDefinition $source -Language CSharp | Out-Null',
];
const PRIORITY_COMMAND = [
  ...COMPILE_INTEROP,
  '[VetappWindowsJobs.JobInterop]::ApplySessionPriority([int]$env:VETAPP_CPU_CAP_TARGET_PID, $env:VETAPP_CPU_CAP_TARGET_IMAGE, [long]$env:VETAPP_CPU_CAP_TARGET_START_TICKS)',
].join('; ');
const JOIN_COMMAND = [
  ...COMPILE_INTEROP,
  '[VetappWindowsJobs.JobInterop]::JoinJobFreeProcessToSharedCap([int]$env:VETAPP_CPU_CAP_TARGET_PID, $env:VETAPP_CPU_CAP_TARGET_IMAGE, $env:VETAPP_HEAVY_CAP_JOB, [uint32]$env:VETAPP_CPU_CAP_RATE)',
].join('; ');
const STATUS_COMMAND = [
  ...COMPILE_INTEROP,
  '[VetappWindowsJobs.JobInterop]::DescribeSharedCap($env:VETAPP_HEAVY_CAP_JOB)',
].join('; ');
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];

// The helper is a DETACHED node shim that starts a hidden PowerShell (plan 6991 S3, the plan 2513
// shape). Why both halves:
//   - node joins a kill-on-close job of its own at its FIRST non-detached spawn, and a process in a
//     job is refused by the shared cap (code 2). So the runner itself may make no non-detached spawn
//     before it joins — not even pwshExe()'s probe — and the helper is one detached spawn.
//   - a detached PowerShell has no console and does nothing (measured: exit 0, no output). The
//     detached node shim starts PowerShell with windowsHide and pipes, which works.
// The shim tries the Windows PowerShell order pwsh-exec.mjs owns (pwshCandidates); it relays PowerShell's output and exit code, or prints
// `spawn-error <message>` and exits 9 when neither starts.
const JOIN_SHIM_SRC = [
  "const { spawn } = require('node:child_process');",
  'const psArgs = process.argv.slice(1);',
  'const tryRun = (exes) => {',
  '  const exe = exes.shift();',
  '  let failed = false;',
  '  let out = "";',
  '  let err = "";',
  "  const c = spawn(exe, psArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });",
  "  c.stdout.on('data', (d) => { out += d; });",
  "  c.stderr.on('data', (d) => { err += d; });",
  "  c.on('error', (e) => {",
  '    failed = true;',
  '    if (exes.length) return tryRun(exes);',
  "    process.stdout.write('spawn-error ' + ((e && e.message) || e) + '\\n');",
  '    process.exitCode = 9;',
  '  });',
  "  c.on('close', (code) => {",
  '    if (failed) return;',
  '    process.stdout.write(out);',
  '    process.stderr.write(err);',
  '    process.exitCode = code === null ? 9 : code;',
  '  });',
  '};',
  `tryRun(${JSON.stringify(pwshCandidates('win32'))});`,
].join('\n');

// Plan 6991 S13: the hook's slowest logged run with two PowerShell starts and their compiles was
// 16,535 ms (output/reports/2026-11-23-hook-cut-offs-plan-6581.md § 4); the join is one start, so
// 30 s is about twice that worst case.
const HELPER_TIMEOUT_MS = 30000;

export function cpuCapPercent(env = process.env) {
  const raw = env.VETAPP_CPU_CAP_PERCENT;
  if (raw === undefined || raw === '') return DEFAULT_CPU_CAP_PERCENT;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 100 ? parsed : null;
}

const PRIORITY_REASONS = {
  0: 'Windows refused the priority change',
  [-1]: 'the process at that pid is no longer the session that started, or has exited',
  [-2]: 'the helper hit an unexpected error',
};

export function applyWindowsSessionPriority(
  target,
  {
    platform = process.platform,
    env = process.env,
    // Candidate ORDER supplied by this caller, not imported by the resolver (plan 4061 T3).
    // `platform` (destructured just above) rather than `process.platform`, so a test that injects
    // a platform gets that platform's candidate list too — the repo's half-injection rule.
    runPowerShell = (args, options) =>
      spawnSync(pwshExe({ candidates: pwshCandidates(platform) }), args, options),
    warn = (message) => console.error(message),
  } = {},
) {
  if (platform !== 'win32' || isCloudSession(env)) {
    return false;
  }
  const pid = Number(target?.pid);
  const imageName = String(target?.imageName || '');
  const startTimeUtcTicks = String(target?.startTimeUtcTicks || '');
  if (!Number.isInteger(pid) || pid <= 0 || !imageName || !/^\d+$/.test(startTimeUtcTicks)) {
    warn('apply-session-cpu-class: target identity is incomplete; the session proceeds unchanged');
    return false;
  }

  let reason;
  try {
    const result = runPowerShell([...POWERSHELL_ARGS, PRIORITY_COMMAND], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...env,
        VETAPP_CPU_CAP_INTEROP_PATH: INTEROP_PATH,
        VETAPP_CPU_CAP_TARGET_PID: String(pid),
        VETAPP_CPU_CAP_TARGET_IMAGE: imageName,
        VETAPP_CPU_CAP_TARGET_START_TICKS: startTimeUtcTicks,
      },
    });
    if (result?.error || result?.status !== 0) {
      const detail =
        result?.error?.message || String(result?.stderr || '').trim() || `exit ${result?.status}`;
      reason = `PowerShell failed: ${detail}`;
    } else {
      const code = Number.parseInt(String(result.stdout || '').trim(), 10);
      if (code === 1) return true;
      reason =
        PRIORITY_REASONS[code] ?? `unreadable helper answer ${JSON.stringify(result.stdout)}`;
    }
  } catch (error) {
    reason = `PowerShell failed: ${error?.message ?? error}`;
  }
  warn(`apply-session-cpu-class: could not demote pid ${pid} to BelowNormal (${reason})`);
  return false;
}

// Runs one PowerShell command through the detached shim. Never throws.
function runThroughShim(command, extraEnv, { env, execPath, spawnSyncImpl }) {
  try {
    return spawnSyncImpl(execPath, ['-e', JOIN_SHIM_SRC, '--', ...POWERSHELL_ARGS, command], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: HELPER_TIMEOUT_MS,
      env: { ...env, VETAPP_CPU_CAP_INTEROP_PATH: INTEROP_PATH, ...extraEnv },
    });
  } catch (error) {
    return { error };
  }
}

const JOIN_LINE =
  /code=(\d+) win32=(\d+) created=([01]) cpuFlags=0x([0-9a-f]+) rate=(\d+) limitFlags=0x([0-9a-f]+)(?: msg=(.*))?/i;

export function parseJoinLine(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = JOIN_LINE.exec(lines[i]);
    if (m) {
      return {
        code: Number(m[1]),
        win32: Number(m[2]),
        created: m[3] === '1',
        cpuFlags: Number.parseInt(m[4], 16),
        rate: Number(m[5]),
        limitFlags: Number.parseInt(m[6], 16),
        msg: m[7] ?? null,
      };
    }
  }
  return null;
}

const asPercent = (rate) => `${Number((rate / 100).toFixed(2))}%`;
const UNCAPPED = 'this run goes on without the cap';

// Turns one helper result into its one stderr line and the return value (plan 6991 Task 2.3).
export function describeJoinResult(result, { percent, rate, pid, jobName = HEAVY_CAP_JOB_NAME }) {
  const name = jobName;
  if (result?.error) {
    if (result.error.code === 'ETIMEDOUT') {
      return {
        ok: false,
        line: `win-cpu-cap: the shared CPU cap helper did not answer within ${HELPER_TIMEOUT_MS / 1000} s; ${UNCAPPED}`,
      };
    }
    return {
      ok: false,
      line: `win-cpu-cap: could not start the shared CPU cap helper (${result.error.message ?? result.error}); ${UNCAPPED}`,
    };
  }
  const stdout = String(result?.stdout || '');
  const spawnError = /^spawn-error (.*)$/m.exec(stdout);
  if (spawnError) {
    return {
      ok: false,
      line: `win-cpu-cap: could not start PowerShell for the shared CPU cap (${spawnError[1].trim()}); ${UNCAPPED}`,
    };
  }
  const parsed = parseJoinLine(stdout);
  if (!parsed) {
    const detail =
      String(result?.stderr || '')
        .trim()
        .split(/\r?\n/)[0]
        ?.slice(0, 300) || 'no output';
    return {
      ok: false,
      line: `win-cpu-cap: the shared CPU cap helper printed no readable line (exit ${result?.status}: ${detail}); ${UNCAPPED}`,
    };
  }
  const w = `Win32 error ${parsed.win32}`;
  switch (parsed.code) {
    case 0:
      return {
        ok: true,
        line: `win-cpu-cap: this run joined the shared ${asPercent(parsed.rate || rate)} CPU cap (${name}, set up by this run)`,
      };
    case 1: {
      const differs = parsed.rate !== rate;
      return {
        ok: true,
        line:
          `win-cpu-cap: this run joined the shared ${asPercent(parsed.rate)} CPU cap (${name}, already set up by another run)` +
          (differs
            ? `; this run asked for ${percent}%, which was not applied (the job keeps the rate its first run set)`
            : ''),
      };
    }
    case 2:
      return {
        ok: false,
        line: 'win-cpu-cap: this run is already in a Windows job, so it runs without the shared cap',
      };
    case 3:
      return {
        ok: false,
        line: `win-cpu-cap: could not join the shared CPU cap: pid ${pid} is not the program this run expected (${w}); ${UNCAPPED}`,
      };
    case 4:
      return {
        ok: false,
        line: `win-cpu-cap: could not create or open the shared job ${name} (${w}); ${UNCAPPED}`,
      };
    case 5:
      return {
        ok: false,
        line: `win-cpu-cap: could not set the CPU rate on the new shared job ${name} (${w}); ${UNCAPPED}`,
      };
    case 6:
      return {
        ok: false,
        line: `win-cpu-cap: could not add this run to the shared job ${name} (${w}); ${UNCAPPED}`,
      };
    case 7:
      return {
        ok: true,
        line:
          `win-cpu-cap: this run joined the shared ${asPercent(parsed.rate || rate)} CPU cap (${name}), ` +
          `but its job handle could not be parked in this run (${w}), so the job name may not outlive the helper`,
      };
    case 9:
      return {
        ok: false,
        line: `win-cpu-cap: the shared CPU cap helper failed (${parsed.msg ?? 'no message'}) (${w}); ${UNCAPPED}`,
      };
    default:
      return {
        ok: false,
        line: `win-cpu-cap: the shared CPU cap helper gave an unknown code ${parsed.code} (${w}); ${UNCAPPED}`,
      };
  }
}

// Plan 6991 Task 2.3: called by a heavy runner as its FIRST act, before any non-detached spawn.
// Returns true when this run is in the shared cap (codes 0, 1, 7). Prints exactly one line on every
// Windows path that tries, never throws, and never changes what the run does next: a refused or
// failed join only means the run goes on uncapped.
export function joinHeavyCpuCap({
  platform = process.platform,
  env = process.env,
  pid = process.pid,
  execPath = process.execPath,
  spawnSyncImpl = spawnSync,
  warn = (message) => console.error(message),
  // A test seam only: the Windows-only test joins throwaway sleepers to a throwaway name.
  jobName = HEAVY_CAP_JOB_NAME,
} = {}) {
  try {
    if (platform !== 'win32' || isCloudSession(env) || env.VETAPP_CPU_CAP === '0') return false;
    const percent = cpuCapPercent(env);
    if (percent === null) {
      warn(
        `win-cpu-cap: invalid VETAPP_CPU_CAP_PERCENT=${env.VETAPP_CPU_CAP_PERCENT}; ${UNCAPPED}`,
      );
      return false;
    }
    const rate = Math.max(1, Math.round(percent * 100));
    const result = runThroughShim(
      JOIN_COMMAND,
      {
        VETAPP_CPU_CAP_TARGET_PID: String(pid),
        VETAPP_CPU_CAP_TARGET_IMAGE: win32.basename(execPath),
        VETAPP_HEAVY_CAP_JOB: jobName,
        VETAPP_CPU_CAP_RATE: String(rate),
      },
      { env, execPath, spawnSyncImpl },
    );
    const { ok, line } = describeJoinResult(result, { percent, rate, pid, jobName });
    warn(line);
    return ok;
  } catch (error) {
    try {
      warn(`win-cpu-cap: the shared CPU cap join failed (${error?.message ?? error}); ${UNCAPPED}`);
    } catch {
      // a broken warn sink must not stop the run either
    }
    return false;
  }
}

// Plan 6991 S10: a read-only look at who is in the shared cap. Opens the job for query only.
export function describeHeavyCpuCap({
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  spawnSyncImpl = spawnSync,
} = {}) {
  if (platform !== 'win32') return 'win-cpu-cap: not Windows';
  const result = runThroughShim(
    STATUS_COMMAND,
    { VETAPP_HEAVY_CAP_JOB: HEAVY_CAP_JOB_NAME },
    { env, execPath, spawnSyncImpl },
  );
  const line = String(result?.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith('exists='));
  if (line) return `win-cpu-cap: ${HEAVY_CAP_JOB_NAME} ${line}`;
  const detail =
    result?.error?.message ||
    String(result?.stdout || '').trim() ||
    String(result?.stderr || '')
      .trim()
      .split(/\r?\n/)[0] ||
    `exit ${result?.status}`;
  return `win-cpu-cap: could not read ${HEAVY_CAP_JOB_NAME} (${detail})`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.includes('--status')) {
    console.log(describeHeavyCpuCap());
  } else {
    console.log('usage: node scripts/coord/win-cpu-cap.mjs --status');
  }
  process.exitCode = 0;
}
