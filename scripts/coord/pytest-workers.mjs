/**
 * One worker-count policy for every backend/scripts pytest runner.
 *
 * `--dist loadfile` keeps each file's tests together on one worker; it does not
 * serialize different files. A source survey found no cross-file fixed-path
 * sharing: users either use tmp_path/TemporaryDirectory, are covered by the
 * tree-wide `_isolate_committed_stores` fixture, or own their path alone
 * (`test_gate_ledger.py` uses an unshared mkdtemp-per-fixture root). Three full
 * green runs found no xdist-only failures, so safety is empirical plus surveyed,
 * not guaranteed by loadfile. The registered `serial` marker is currently INERT:
 * no runner has a two-pass marker split; the tripwire test makes adding a marker
 * safe by failing until runners enforce it. `loadfile` also preserves module-level
 * fixtures and the `slow` marker's per-FILE meaning (backend/scripts/pytest.ini,
 * plan 3318). Switching to `--dist load` is out of scope for plan 3499.
 */

import { pathToFileURL } from 'node:url';

import { perSlotWorkerBudgetDetail } from './test-queue.mjs';
import { isCloudSession } from './session-env.mjs';
import { BATTERY_PER_WORKER_BYTES, memoryWorkerBudget } from './pytest-memory-budget.mjs';

// EXPORTED since plan 4034 (gpt-review r2, two finders): `done-worktree.mjs` needs a CPU count to
// hand `perSlotWorkerBudget`, which declares no default for it. A second copy of this probe there
// would let the two drift — and they feed the SAME question (how many workers does this box give a
// slot), so a divergence sizes the battery land cap against a worker count the runner never used.
// plan 4096 T1: the probe itself now lives in scripts/coord/cpu-budget.mjs (the spine is core and
// may not import this pytest-shaped module); re-exported here so this file's runners and every
// existing importer read the SAME function.
import { detectedCpuCount } from './cpu-budget.mjs';
import { VITEST_SLOT_WORKERS_ENV } from './vitest-workers-contract.mjs';
export { detectedCpuCount };

function formatGB(bytes) {
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

// plan 4627: what the free reading was divided by and charged — empty for the plain pre-wait split
// (no occupancy known), so that line is byte-identical to before.
function occupancyNote(detail) {
  const parts = [];
  if (detail.rampChargeBytes > 0) {
    parts.push(`less ${formatGB(detail.rampChargeBytes)} charged to ramping sibling(s)`);
  }
  if (detail.busySiblings > 0) {
    parts.push(
      `split ${detail.memoryDivisorSlots} way(s): ${detail.busySiblings} sibling slot(s) busy`,
    );
  }
  return parts.length ? `, ${parts.join(', ')}` : '';
}

// The ONE worker-count policy, shared by the pytest and vitest entry points below (plan 4088).
// `label`/`overrideVar` are the only things that differ between them (plus, for the battery since
// plan 4421, the per-worker memory charge it injects through `opts.budget`), so each explains itself
// in its own vocabulary while the derivation — the remote ceiling, the per-slot CPU/memory
// budget, and the override clamp — stays a single body that cannot drift between runners.
function workerBudget(cpu, env, opts, { label, overrideVar }) {
  const log = opts.log ?? console.error;
  const normalizedCpu = Math.max(1, Math.floor(cpu));
  const override = overrideVar ? env[overrideVar] : undefined;
  const detail = perSlotWorkerBudgetDetail(normalizedCpu, env, opts);
  const localBudget = detail.workers;
  // On the 20-thread dev host this remains 8 (the old min(8, cpu-4)); Layer 3's local win is
  // chiefly vitest dropping from 19 to 8, while this formula now agrees with the shared hard cap.
  const remote = isCloudSession(env);
  // plan 4398 B2: the remote ceiling was min(4, cpu) and blind to memory — the escape from the
  // per-SLOT memory budget, which divides the committed 68 GB-host figures by the queue's slot count
  // and collapses a 16 GB sandbox to 1 worker. Blind was the other failure: -n 4 OOM-killed pytest
  // on that box (infra-debt 2026-09-14). The remote ceiling is now also bounded by the box's LIVE
  // free memory (the injected `opts.freemem` reading, `os.freemem()` by default — never the
  // budget file's host total) divided by the same per-worker charge and controller term the local
  // budget uses (`memoryWorkerBudget`, one formula, no second budget). The whole reading, not a
  // slot share: a cloud sandbox runs one session. `memoryWorkerBudget` floors at 1.
  const remoteMemoryCap =
    remote && detail.freeBytes != null && detail.perWorkerPeakBytes != null
      ? memoryWorkerBudget(detail.freeBytes, detail.perWorkerPeakBytes, detail.controllerPeakBytes)
      : null;
  const remoteCpuCeiling = Math.min(4, normalizedCpu);
  const workerCeiling = remote
    ? Math.max(1, Math.min(remoteCpuCeiling, remoteMemoryCap ?? remoteCpuCeiling))
    : localBudget;
  if (remote && remoteMemoryCap != null && remoteMemoryCap < remoteCpuCeiling) {
    log(
      `${label}: cloud sandbox — memory caps workers at ${workerCeiling} ` +
        `(${formatGB(detail.freeBytes)} free / ${formatGB(detail.perWorkerPeakBytes)} per worker), ` +
        `below the remote ceiling of ${remoteCpuCeiling} (min(4, cpu)).`,
    );
  }

  // Explain-ability (plan 3954 T3): the CPU budget is silent by design (it always applied), but
  // a session that got fewer workers because of the MEMORY axis should be able to see why —
  // named next to the CPU cap it displaced, the same way the PYTEST_WORKERS clamp below names
  // both sides of its own ceiling. Prints this slot's SHARE of free memory, not the raw free
  // figure — the share is what the budget was actually computed against (perSlotWorkerBudgetDetail
  // divides free memory by the queue's slot count before dividing by the per-worker peak), and
  // printing the undivided free figure here would mislead about why the cap landed where it did.
  if (!isCloudSession(env) && detail.binding === 'memory') {
    log(
      `${label}: memory budget caps workers at ${detail.memoryBudget} ` +
        `(share ${formatGB(detail.memoryShareBytes)} of ${formatGB(detail.freeBytes)} free` +
        `${occupancyNote(detail)} / ${formatGB(detail.perWorkerPeakBytes)} per worker), ` +
        `below the CPU budget of ${detail.cpuBudget}.`,
    );
  }
  // plan 4248 T3: a landing-queue head run (TEST_QUEUE_WHOLE_BOX=1) ALWAYS says so, whichever axis
  // binds — the head is the one run whose width everyone else is waiting on, so its log must show
  // that it got the whole box and which axis set the number. Silent on a remote sandbox, where the
  // min(4, cpu) ceiling above replaces the budget anyway.
  if (!isCloudSession(env) && detail.binding === 'whole-box-memory') {
    log(
      `${label}: whole-box budget (landing-queue head): memory caps workers at ${detail.memoryBudget} ` +
        `(${formatGB(detail.freeBytes)} free${occupancyNote(detail)} / ` +
        `${formatGB(detail.perWorkerPeakBytes)} per worker, ` +
        `${detail.divisorSource} figure), below the whole-box CPU budget of ${detail.cpuBudget}.`,
    );
  }
  if (!isCloudSession(env) && detail.binding === 'whole-box-cpu') {
    const memoryNote =
      detail.memoryBudget != null
        ? ` (memory would allow ${detail.memoryBudget}: ${formatGB(detail.freeBytes)} free / ` +
          `${formatGB(detail.perWorkerPeakBytes)} per worker, ${detail.divisorSource} figure)`
        : '';
    log(
      `${label}: whole-box budget (landing-queue head): the CPU budget sets workers at ` +
        `${detail.cpuBudget}${memoryNote}.`,
    );
  }

  // Mirrors done-worktree.mjs's private parsePrepushPositiveInt syntax; importing it would
  // execute that command module, and exporting it would require an out-of-scope file change.
  if (/^[0-9]+$/.test(override ?? '')) {
    const parsed = Number(override);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      // The per-slot budget is the hard ceiling: an override may tune down, never oversubscribe up.
      if (parsed > workerCeiling) {
        log(
          `${label}: ${overrideVar}=${override} exceeds the per-slot worker budget ${workerCeiling}; clamping to ${workerCeiling}.`,
        );
        return workerCeiling;
      }
      return parsed;
    }
  }

  return workerCeiling;
}

export function pytestWorkerCount(cpu = detectedCpuCount(), env = process.env, opts = {}) {
  return workerBudget(cpu, env, opts, { label: 'pytest-workers', overrideVar: 'PYTEST_WORKERS' });
}

// The vitest half of the same policy (plan 4088), consumed by `frontend/vitest.config.ts`'s
// root-level `maxWorkers`. It lives BESIDE pytestWorkerCount rather than as a second copy because
// the two answer the same question — how many workers does one test-queue slot get on this box —
// and a divergence would let one runner oversubscribe the machine the other is yielding to.
//
// The `CLAUDE_CODE_REMOTE` ceiling above is load-bearing here, not incidental. The committed
// `pytest-memory-budget.json` was measured on the 68 GB dev host, so in a 16 GB cloud sandbox the
// memory axis divides by a per-worker peak that box never exhibits and collapses the budget to 1
// — which would turn a 252 s frontend suite into a serial run on exactly the environment (the
// cloud drain land) that runs this gate in full on every land. min(4, cpu) is the same escape
// pytest already takes for the same reason.
export function vitestWorkerCount(cpu = detectedCpuCount(), env = process.env, opts = {}) {
  return workerBudget(cpu, env, opts, { label: 'vitest-workers', overrideVar: 'VITEST_WORKERS' });
}

// plan 5310 S3: the launcher half of the vitest worker contract (vitest-workers-contract.mjs). A
// launcher that holds a test-queue slot calls this on the child's FINAL env (whole-box, fail-open
// and occupancy vars already applied) and spawns with the result; the vitest configs read the
// number back instead of importing this policy. Always recomputed, never inherited: the env this
// launcher hands down is the one the number must describe.
export function withVitestSlotWorkers(env = process.env, cpu = detectedCpuCount(), opts = {}) {
  return {
    ...env,
    [VITEST_SLOT_WORKERS_ENV]: String(vitestWorkerCount(cpu, env, { log: () => {}, ...opts })),
  };
}

// plan 4421 — the scripts battery's width. The SAME policy as pytestWorkerCount (workerBudget above:
// the per-slot CPU budget and CPU-cap percentage locally, the min(4, cpu) remote ceiling, the
// fail-open and whole-box rules), with exactly ONE input changed: each worker is charged the
// BATTERY's own per-file memory (BATTERY_PER_WORKER_BYTES, no controller term) instead of pytest's
// committed figure. Plan 4398 B2 sized the battery with pytestWorkerCount itself, whose ~2.95 GB
// per-worker pytest charge left a 16 GB sandbox at 1-2 files, and with that few slots one or two
// slow files froze whole chunk rounds. Also kept: `node --test`'s own default width (cores-1, floor
// 1) as an outer ceiling, so the battery never runs wider than node would on its own. The charge
// rides workerBudget's existing `opts.budget` injection, so a caller's own budget object is ignored
// here — EXCEPT the memory axis's off switch, honoured in both spellings the pytest policy accepts
// (`PYTEST_MEMORY_BUDGET=off`, or an explicit `opts.budget: null`): off means the CPU-only count,
// exactly as it does for pytest. `opts.freemem` (or the PYTEST_MEMORY_FREE_BYTES env pin) is the
// memory reading — the plan 4005 ambient-load rule: tests pass it, never read the box. No override
// variable.
export const BATTERY_MEMORY_BUDGET = Object.freeze({
  perWorkerPeakBytes: BATTERY_PER_WORKER_BYTES,
  controllerPeakBytes: 0,
});

function batteryMemoryAxisOff(env, opts) {
  return opts?.budget === null || env?.PYTEST_MEMORY_BUDGET === 'off';
}

export function batteryWorkerCount(cpu = detectedCpuCount(), env = process.env, opts = {}) {
  const nodeDefaultWidth = Math.max(1, Math.floor(cpu) - 1);
  const budget = workerBudget(
    cpu,
    env,
    { ...opts, budget: batteryMemoryAxisOff(env, opts) ? null : BATTERY_MEMORY_BUDGET },
    { label: 'battery-workers', overrideVar: null },
  );
  return Math.max(1, Math.min(nodeDefaultWidth, budget));
}

export function pytestXdistArgs(cpu = detectedCpuCount(), env = process.env, opts = {}) {
  const workers = pytestWorkerCount(cpu, env, opts);
  return ['-n', String(workers), '--dist', 'loadfile'];
}

// Measured startup overhead is ~7.4 s (6 files / 153 tests: 3.81 s serial vs 11.23 s
// xdist). The suite averages 2.26 s/file (2289.65 s / 1014 files), so at 16 files
// a serial run is ~36 s against ~9 s of parallel work plus ~7.4 s of startup: a
// clear win. Below that the two shapes are within a few seconds and serial is simpler and
// never slower. Re-derive from a fresh probe if the suite's per-file average moves.
export const PYTEST_XDIST_MIN_FILES = 16;

export function pytestXdistArgsForTargets(
  targets,
  cpu = detectedCpuCount(),
  env = process.env,
  opts = {},
) {
  const list = Array.from(targets ?? []);
  const includesNonFileTarget = list.some((target) => !String(target).endsWith('.py'));
  if (includesNonFileTarget || list.length >= PYTEST_XDIST_MIN_FILES) {
    return pytestXdistArgs(cpu, env, opts);
  }
  return [];
}

// The CLI body, extracted as the module's exported entry point (plan 4061): coord-core step 4
// moves the library half under `scripts/coord/` behind a shim at this path, and a shim can only
// re-enter through an exported function — re-declaring the guard does not re-fire it, because
// `argv[1]` is then the shim. `argv` is a parameter (defaulting to the real one) so the extracted
// entry is testable without spawning a process.
export function main(argv = process.argv) {
  // plan 4398 B2: the bare worker COUNT, for a runner that is not pytest — the pre-push hook's
  // scripts battery reads it for `node --test --test-concurrency=<n>` on a cloud sandbox, so both
  // heavy gates are sized by this one budget instead of the battery running at cores-1.
  if (argv.includes('--count')) {
    console.log(String(pytestWorkerCount()));
    return 0;
  }
  // plan 4421: the battery's OWN width (batteryWorkerCount) — what the hook reads now, instead of
  // the pytest `--count` above, which keeps its meaning for any other caller.
  if (argv.includes('--battery-count')) {
    console.log(String(batteryWorkerCount()));
    return 0;
  }
  const filesFlag = argv.indexOf('--files');
  if (filesFlag === -1) {
    console.log(pytestXdistArgs().join(' '));
    return 0;
  }
  const rawCount = argv[filesFlag + 1];
  const count = Number(rawCount);
  const knownCount = /^\d+$/.test(rawCount ?? '') && Number.isSafeInteger(count);
  const args = !knownCount || count >= PYTEST_XDIST_MIN_FILES ? pytestXdistArgs() : [];
  if (args.length > 0) console.log(args.join(' '));
  return 0;
}

// `main()` without `process.exit()`, as before — the output is a single `console.log` and an
// immediate exit can truncate it when stdout is a pipe (this command is always read by `$(…)`).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
