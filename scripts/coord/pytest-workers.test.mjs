// New test-file justification: name-paired tests for the new pytest-workers.mjs module.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CPU_CAP_PERCENT } from './cpu-budget.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { BATTERY_PER_WORKER_BYTES } from './pytest-memory-budget.mjs';
import {
  PYTEST_XDIST_MIN_FILES,
  batteryWorkerCount,
  detectedCpuCount,
  pytestWorkerCount,
  pytestXdistArgs,
  pytestXdistArgsForTargets,
  vitestWorkerCount,
  withVitestSlotWorkers,
} from './pytest-workers.mjs';
import { VITEST_SLOT_WORKERS_ENV, vitestMaxWorkers } from './vitest-workers-contract.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = repoRootFrom(SCRIPTS_DIR);
const MODULE_PATH = join(SCRIPTS_DIR, 'pytest-workers.mjs');

// Plan 3954 T3 added a memory axis to the shared per-slot budget, read by default from the
// committed scripts/pytest-memory-budget.json and the live machine's free memory. Every test
// below this point that pins an EXACT worker-count literal predates that axis and is testing the
// CPU formula specifically, so it disables the memory axis explicitly (never omits opts and
// hopes the live machine stays out of the way) — the platform-symbol rule in vetapp CLAUDE.md
// applies here too: fake/disable the environment-dependent input, never let a test's result
// silently depend on this machine's free memory at the moment it runs.
const CPU_ONLY = { budget: null };

// The arithmetic cases below PIN the percentage they divide rather than inheriting the shipped
// default, so retuning DEFAULT_CPU_CAP_PERCENT (an operator dial — it moved 80 → 90 on
// 2026-08-30) cannot red a suite that is testing the division, not the dial. The dial itself is
// pinned in exactly one place: the test directly below.
const AT_80 = { VETAPP_CPU_CAP_PERCENT: '80' };

test('the shipped default cap is the operator-set value, pinned in one place', () => {
  // Operator ruling 2026-08-30 (plan 3544): offered 80 with 90 as a one-env-var change, the
  // operator answered "start there", so 90 ships. Change this test and cpu-budget.mjs together.
  assert.equal(DEFAULT_CPU_CAP_PERCENT, 90);
  // …and the default must actually reach the worker budget, not just sit in the module.
  assert.equal(pytestWorkerCount(20, {}, CPU_ONLY), 9);
});

function pythonFilesUnder(root) {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...pythonFilesUnder(path));
    else if (entry.isFile() && entry.name.endsWith('.py')) files.push(path);
  }
  return files;
}

test('PYTEST_WORKERS positive-integer override wins only within the per-slot ceiling', () => {
  assert.equal(pytestWorkerCount(20, { PYTEST_WORKERS: '7' }, CPU_ONLY), 7);
  assert.equal(
    pytestWorkerCount(20, { PYTEST_WORKERS: '3', CLAUDE_CODE_REMOTE: 'true' }, CPU_ONLY),
    3,
  );
  assert.equal(pytestWorkerCount(20, { PYTEST_WORKERS: '002' }, CPU_ONLY), 2);
});

test('PYTEST_WORKERS is clamped to the per-slot budget with a visible warning', () => {
  const originalError = console.error;
  const warnings = [];
  console.error = (message) => warnings.push(message);
  try {
    assert.equal(pytestWorkerCount(12, { PYTEST_WORKERS: '100000', ...AT_80 }, CPU_ONLY), 4);
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(warnings, [
    'pytest-workers: PYTEST_WORKERS=100000 exceeds the per-slot worker budget 4; clamping to 4.',
  ]);
});

test('invalid PYTEST_WORKERS values fall through to the derived worker count', () => {
  for (const override of ['0', '-2', '1.5', 'workers', '', 'NaN']) {
    assert.equal(
      pytestWorkerCount(20, { PYTEST_WORKERS: override, ...AT_80 }, CPU_ONLY),
      8,
      override,
    );
  }
});

test('remote worker count is min(4, cpu) when the memory axis does not bind', () => {
  // plan 4398: the remote ceiling now reads live free memory too, so these CPU-shape pins disable
  // the memory axis rather than depend on this machine's free memory at the moment they run.
  assert.equal(pytestWorkerCount(20, { CLAUDE_CODE_REMOTE: 'true' }, CPU_ONLY), 4);
  const codex = { VETAPP_CODEX_CLOUD: 'vetapp-v2' };
  assert.equal(pytestWorkerCount(20, codex, CPU_ONLY), 4);
  assert.equal(vitestMaxWorkers(20, codex), 4);
  assert.equal(pytestWorkerCount(2, { CLAUDE_CODE_REMOTE: 'true' }, CPU_ONLY), 2);
});

// Plan 4088 — `frontend/vitest.config.ts`'s root `maxWorkers` reads vitestWorkerCount(). The
// point of the shared body is that the two runners CANNOT drift: whatever the pytest gate
// concludes about how many workers one test-queue slot gets on this box, the frontend vitest
// gate concludes the same, so they never collectively oversubscribe the machine the queue is
// there to protect. Pin the agreement itself, not a second copy of the arithmetic.
test('vitestWorkerCount is the same per-slot policy as pytestWorkerCount', () => {
  for (const [cpu, env] of [
    [20, {}],
    [20, AT_80],
    [12, AT_80],
    [2, {}],
    [20, { CLAUDE_CODE_REMOTE: 'true' }],
    [2, { CLAUDE_CODE_REMOTE: 'true' }],
  ]) {
    assert.equal(
      vitestWorkerCount(cpu, env, CPU_ONLY),
      pytestWorkerCount(cpu, env, CPU_ONLY),
      `cpu=${cpu} env=${JSON.stringify(env)}`,
    );
  }
});

// Plan 5310 S3 — the configs no longer import this policy: the launcher computes it on the child's
// final env and hands it down in VITEST_SLOT_WORKERS, which the config reads back verbatim.
test('withVitestSlotWorkers hands the per-slot vitest width to the child env', () => {
  for (const env of [{}, AT_80, { CLAUDE_CODE_REMOTE: 'true' }, { VITEST_WORKERS: '2' }]) {
    const child = withVitestSlotWorkers(env, 20, CPU_ONLY);
    assert.equal(child[VITEST_SLOT_WORKERS_ENV], String(vitestWorkerCount(20, env, CPU_ONLY)));
    assert.equal(vitestMaxWorkers(20, child), vitestWorkerCount(20, env, CPU_ONLY));
    assert.equal(env[VITEST_SLOT_WORKERS_ENV], undefined, 'the caller env is not mutated');
  }
  // Recomputed, never inherited: a stale outer value does not describe this child.
  const child = withVitestSlotWorkers({ [VITEST_SLOT_WORKERS_ENV]: '17' }, 20, CPU_ONLY);
  assert.equal(child[VITEST_SLOT_WORKERS_ENV], String(vitestWorkerCount(20, {}, CPU_ONLY)));
});

test('the two runners read their OWN override variable, never each other’s', () => {
  // A shared body with a shared override key would let `PYTEST_WORKERS=1`, set to calm a pytest
  // sweep, silently serialize an unrelated frontend vitest gate in the same shell.
  assert.equal(vitestWorkerCount(20, { VITEST_WORKERS: '3' }, CPU_ONLY), 3);
  assert.equal(vitestWorkerCount(20, { PYTEST_WORKERS: '3', ...AT_80 }, CPU_ONLY), 8);
  assert.equal(pytestWorkerCount(20, { VITEST_WORKERS: '3', ...AT_80 }, CPU_ONLY), 8);
});

test('VITEST_WORKERS is clamped to the per-slot budget in its own vocabulary', () => {
  const originalError = console.error;
  const warnings = [];
  console.error = (message) => warnings.push(message);
  try {
    assert.equal(vitestWorkerCount(12, { VITEST_WORKERS: '100000', ...AT_80 }, CPU_ONLY), 4);
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(warnings, [
    'vitest-workers: VITEST_WORKERS=100000 exceeds the per-slot worker budget 4; clamping to 4.',
  ]);
});

test("CLAUDE_CODE_REMOTE uses the repo's exact tri-state string convention", () => {
  assert.equal(pytestWorkerCount(20, { CLAUDE_CODE_REMOTE: 'false', ...AT_80 }, CPU_ONLY), 8);
  assert.equal(pytestWorkerCount(20, { CLAUDE_CODE_REMOTE: 'true' }, CPU_ONLY), 4);
});

test('local workers divide the machine budget across two queue slots', () => {
  assert.equal(pytestWorkerCount(20, { ...AT_80 }, CPU_ONLY), 8);
  assert.equal(pytestWorkerCount(10, { ...AT_80 }, CPU_ONLY), 4);
  assert.equal(pytestWorkerCount(2, {}, CPU_ONLY), 1);
});

test('local workers use the effective TEST_QUEUE_CONCURRENCY override', () => {
  assert.equal(pytestWorkerCount(20, { TEST_QUEUE_CONCURRENCY: '4', ...AT_80 }, CPU_ONLY), 4);
  assert.equal(pytestWorkerCount(20, { TEST_QUEUE_CONCURRENCY: 'invalid', ...AT_80 }, CPU_ONLY), 8);
});

// Plan 3954 T3 — the memory axis, exercised through pytestWorkerCount/pytestXdistArgs so the
// explain-ability print (console.error naming the memory cap next to the CPU cap) is covered at
// the same call site a real runner uses, not just at perSlotWorkerBudgetDetail directly
// (test-queue.test.mjs covers the pure arithmetic).
const CPU_BUDGET_9 = { TEST_QUEUE_CONCURRENCY: '4', VETAPP_CPU_CAP_PERCENT: '90' }; // cpu 40 -> 9
const FIXTURE_PEAK_BYTES = 3_656_278_016; // scripts/pytest-memory-budget.json perWorkerPeakBytes

// Review fix (plan 3954): the memory axis budgets against its SHARE of free memory (freemem() /
// the queue's slot count, 4 under CPU_BUDGET_9), not the raw free figure — see test-queue.test.mjs
// for the same values exercised at the pure perSlotWorkerBudgetDetail level.
test('pytestWorkerCount: memory axis caps workers below the CPU budget and explains why', () => {
  const originalError = console.error;
  const messages = [];
  console.error = (message) => messages.push(message);
  let result;
  try {
    result = pytestWorkerCount(40, CPU_BUDGET_9, {
      freemem: () => 40_000_000_000,
      budget: { perWorkerPeakBytes: FIXTURE_PEAK_BYTES },
    });
  } finally {
    console.error = originalError;
  }
  assert.equal(result, 2); // floor((40e9 / 4) / 3.656e9) = 2, below the CPU budget of 9
  assert.equal(messages.length, 1);
  assert.match(messages[0], /memory budget caps workers at 2/);
  assert.match(messages[0], /share 10\.00 GB of 40\.00 GB free/);
  assert.match(messages[0], /below the CPU budget of 9/);
});

test('pytestWorkerCount: stays silent when the CPU budget is the binding one', () => {
  const originalError = console.error;
  const messages = [];
  console.error = (message) => messages.push(message);
  let result;
  try {
    result = pytestWorkerCount(40, CPU_BUDGET_9, {
      freemem: () => 200_000_000_000,
      budget: { perWorkerPeakBytes: FIXTURE_PEAK_BYTES },
    });
  } finally {
    console.error = originalError;
  }
  assert.equal(result, 9);
  assert.deepEqual(messages, []);
});

// plan 4398 B2 (reverses the pre-4398 "a remote count never consults the memory axis" pin): the
// remote ceiling min(4, cpu) is now ALSO bounded by the box's live free memory over the per-worker
// charge — the WHOLE reading, not the per-slot share that collapses a 16 GB sandbox to 1 — floor 1.
// Every reading below is injected (plan 4005 ambient-load rule); none touches os.freemem().
const GB = 1_000_000_000;
const REMOTE = { CLAUDE_CODE_REMOTE: 'true', TEST_QUEUE_CONCURRENCY: '2' };
const CLOUD_BUDGET = { perWorkerPeakBytes: 3 * GB, controllerPeakBytes: 0 };

test('plan 4398: a remote count is capped by live free memory / per-worker charge, and says so', () => {
  const { result, messages } = captureStderr(() =>
    pytestWorkerCount(4, REMOTE, { freemem: () => 7 * GB, budget: CLOUD_BUDGET }),
  );
  assert.equal(result, 2, 'floor(7 GB / 3 GB) = 2, below min(4, cpu) = 4');
  assert.deepEqual(messages, [
    'pytest-workers: cloud sandbox — memory caps workers at 2 (7.00 GB free / 3.00 GB per ' +
      'worker), below the remote ceiling of 4 (min(4, cpu)).',
  ]);
});

test('plan 4398: the remote memory cap uses the WHOLE free reading, never the per-slot share', () => {
  // 13 GB / 2 slots = 6.5 GB share would give 2; the whole reading gives 4 (= the CPU ceiling).
  const { result, messages } = captureStderr(() =>
    pytestWorkerCount(4, REMOTE, { freemem: () => 13 * GB, budget: CLOUD_BUDGET }),
  );
  assert.equal(result, 4);
  assert.deepEqual(messages, [], 'silent when the CPU ceiling is the binding one');
});

test('plan 4398: a starved remote box floors at 1 worker, never 0', () => {
  const { result } = captureStderr(() =>
    pytestWorkerCount(20, REMOTE, { freemem: () => 1, budget: CLOUD_BUDGET }),
  );
  assert.equal(result, 1);
});

test('plan 4398: the controller term is charged once before any remote worker', () => {
  const budget = { perWorkerPeakBytes: 3 * GB, controllerPeakBytes: 2 * GB };
  const { result } = captureStderr(() =>
    pytestWorkerCount(4, REMOTE, { freemem: () => 9 * GB, budget }),
  );
  assert.equal(result, 2, 'floor((9 - 2) GB / 3 GB) = 2');
});

test('plan 4398: the remote memory cap also clamps a PYTEST_WORKERS override', () => {
  const { result } = captureStderr(() =>
    pytestWorkerCount(
      4,
      { ...REMOTE, PYTEST_WORKERS: '4' },
      { freemem: () => 4 * GB, budget: CLOUD_BUDGET },
    ),
  );
  assert.equal(result, 1);
});

// ── plan 4248 T3: the landing-queue head budgets against the whole box ─────────────────────────
// The 4188 shape: a 20-thread box at the 90% cap, the committed max-single per-worker figure, and
// 25.17 GB / 13 GB free. A head run (TEST_QUEUE_WHOLE_BOX=1) divides both axes by 1; the same
// inputs without the flag keep today's numbers (3 and 1 workers — the regression pin).
const BOX_4188 = { TEST_QUEUE_CONCURRENCY: '2', VETAPP_CPU_CAP_PERCENT: '90' };
const HEAD_4188 = { ...BOX_4188, TEST_QUEUE_WHOLE_BOX: '1' };
const PEAK_4188 = { perWorkerPeakBytes: FIXTURE_PEAK_BYTES };

function captureStderr(fn) {
  const originalError = console.error;
  const messages = [];
  console.error = (message) => messages.push(message);
  try {
    return { result: fn(), messages };
  } finally {
    console.error = originalError;
  }
}

test('plan 4248 T3: a head run names the whole-box budget when memory binds', () => {
  const { result, messages } = captureStderr(() =>
    pytestWorkerCount(20, HEAD_4188, { freemem: () => 25_170_000_000, budget: PEAK_4188 }),
  );
  assert.equal(result, 6); // floor(25.17e9 / 3.656e9) = 6, below the whole-box CPU budget of 18
  assert.equal(messages.length, 1);
  assert.match(messages[0], /whole-box budget \(landing-queue head\)/);
  assert.match(messages[0], /memory caps workers at 6/);
  assert.match(messages[0], /25\.17 GB free \/ 3\.66 GB per worker, max-single figure/);
  assert.match(messages[0], /below the whole-box CPU budget of 18/);
});

test('plan 4248 T3: a head run names the whole-box budget when the CPU binds too', () => {
  const { result, messages } = captureStderr(() =>
    pytestWorkerCount(20, HEAD_4188, { freemem: () => 200_000_000_000, budget: PEAK_4188 }),
  );
  assert.equal(result, 18);
  assert.equal(messages.length, 1);
  assert.match(
    messages[0],
    /whole-box budget \(landing-queue head\): the CPU budget sets workers at 18/,
  );
  assert.match(messages[0], /memory would allow 54/);
  // with the memory axis disabled the line still names the whole box, without a memory note
  const cpuOnly = captureStderr(() => pytestWorkerCount(20, HEAD_4188, CPU_ONLY));
  assert.equal(cpuOnly.result, 18);
  assert.deepEqual(cpuOnly.messages, [
    'pytest-workers: whole-box budget (landing-queue head): the CPU budget sets workers at 18.',
  ]);
});

test("plan 4248 T3: a non-head run keeps today's numbers for the same inputs (regression pin)", () => {
  const at25 = captureStderr(() =>
    pytestWorkerCount(20, BOX_4188, { freemem: () => 25_170_000_000, budget: PEAK_4188 }),
  );
  assert.equal(at25.result, 3); // the 4188 log line: share 12.58 GB / 3.66 GB -> 3, CPU 9
  assert.match(at25.messages[0], /memory budget caps workers at 3/);
  assert.match(at25.messages[0], /share 12\.59 GB of 25\.17 GB free/);
  assert.match(at25.messages[0], /below the CPU budget of 9/);
  const at13 = captureStderr(() =>
    pytestWorkerCount(20, BOX_4188, { freemem: () => 13_000_000_000, budget: PEAK_4188 }),
  );
  assert.equal(at13.result, 1); // the --prep run: 6.5 GB share / 3.66 GB -> 1
  // and the head at 13 GB gets 3 (whole pool / the same max-single figure)
  assert.equal(
    captureStderr(() =>
      pytestWorkerCount(20, HEAD_4188, { freemem: () => 13_000_000_000, budget: PEAK_4188 }),
    ).result,
    3,
  );
});

test('plan 4248 T3: the remote-sandbox ceiling still applies to a head run (memory not binding)', () => {
  const remoteHead = { ...HEAD_4188, CLAUDE_CODE_REMOTE: 'true' };
  const { result, messages } = captureStderr(() =>
    pytestWorkerCount(20, remoteHead, { freemem: () => 200_000_000_000, budget: PEAK_4188 }),
  );
  assert.equal(result, 4); // min(4, cpu), exactly as for any remote run
  assert.deepEqual(messages, []);
  assert.equal(vitestWorkerCount(20, remoteHead, CPU_ONLY), 4);
  assert.equal(pytestWorkerCount(2, remoteHead, CPU_ONLY), 2);
});

test('xdist argv fragment has the exact loadfile shape', () => {
  assert.deepEqual(pytestXdistArgs(10, {}, CPU_ONLY), ['-n', '4', '--dist', 'loadfile']);
});

test('target policy always parallelizes directory targets', () => {
  assert.deepEqual(pytestXdistArgsForTargets(['backend/scripts'], 10, {}, CPU_ONLY), [
    '-n',
    '4',
    '--dist',
    'loadfile',
  ]);
});

test('target policy keeps short Python-file selections serial', () => {
  const targets = Array.from(
    { length: PYTEST_XDIST_MIN_FILES - 1 },
    (_, index) => `backend/scripts/test_${index}.py`,
  );
  assert.deepEqual(pytestXdistArgsForTargets(targets, 10, {}, CPU_ONLY), []);
});

test('target policy parallelizes Python-file selections at and above the threshold', () => {
  for (const count of [PYTEST_XDIST_MIN_FILES, PYTEST_XDIST_MIN_FILES + 1]) {
    const targets = Array.from({ length: count }, (_, index) => `backend/scripts/test_${index}.py`);
    assert.deepEqual(
      pytestXdistArgsForTargets(targets, 10, {}, CPU_ONLY),
      ['-n', '4', '--dist', 'loadfile'],
      `${count} targets`,
    );
  }
});

// PYTEST_MEMORY_BUDGET=off (plan 3954 review round 2) pins the memory axis off for BOTH sides of
// this comparison — the in-process CLI_WORKER_COUNT computed here and the real CLI subprocess
// runCli() spawns below. Without it, each side reads the live os.freemem() independently, at a
// different instant; under the concurrent load a land preflight's full battery runs under (the
// exact shape scripts/coord/test-queue.mjs exists to serialize), those two live reads can straddle an
// integer-floor boundary and disagree — the flake this override exists to remove.
const CLI_ENV = {
  ...process.env,
  PYTEST_WORKERS: '7',
  CLAUDE_CODE_REMOTE: '',
  PYTEST_MEMORY_BUDGET: 'off',
};
// The CLI clamps its worker count to the host CPU count, so a literal would assert the test host rather than CLI behavior.
const CLI_WORKER_COUNT = pytestWorkerCount(undefined, CLI_ENV);
const CLI_WORKER_PATTERN = String(CLI_WORKER_COUNT).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CLI_XDIST_OUTPUT = new RegExp(`^-n ${CLI_WORKER_PATTERN} --dist loadfile\\r?\\n$`);

function runCli(...args) {
  return execFileSync(process.execPath, [MODULE_PATH, ...args], {
    encoding: 'utf8',
    env: CLI_ENV,
  });
}

test('CLI prints only the space-joined full-suite xdist argv fragment', () => {
  assert.match(runCli(), CLI_XDIST_OUTPUT);
});

test('CLI applies the file-count threshold below, at, and above the boundary', () => {
  assert.equal(runCli('--files', String(PYTEST_XDIST_MIN_FILES - 1)), '');
  assert.match(runCli('--files', String(PYTEST_XDIST_MIN_FILES)), CLI_XDIST_OUTPUT);
  assert.match(runCli('--files', String(PYTEST_XDIST_MIN_FILES + 1)), CLI_XDIST_OUTPUT);
});

test('CLI assumes a large selection when --files is missing or non-numeric', () => {
  assert.match(runCli('--files'), CLI_XDIST_OUTPUT);
  assert.match(runCli('--files', 'unknown'), CLI_XDIST_OUTPUT);
});

// Proves the env override machinery itself, through the real CLI subprocess (not just an
// in-process call): PYTEST_MEMORY_BUDGET pointed at a fixture file + PYTEST_MEMORY_FREE_BYTES
// pinned together deterministically reproduce a chosen worker count with NO live os.freemem()
// read anywhere in the comparison — the expectation is computed in-process with the identical
// env the subprocess receives, so both sides consult only the fixed inputs, never the live
// machine's free memory at the moment either one happens to run.
test('CLI: PYTEST_MEMORY_BUDGET (fixture path) + PYTEST_MEMORY_FREE_BYTES pin the memory axis deterministically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pytest-workers-cli-memory-test-'));
  try {
    const fixturePath = join(dir, 'budget.json');
    writeFileSync(fixturePath, JSON.stringify({ perWorkerPeakBytes: 2_000_000_000 }));
    const memoryEnv = { ...CLI_ENV };
    delete memoryEnv.PYTEST_WORKERS; // let the memory axis actually decide the count
    memoryEnv.PYTEST_MEMORY_BUDGET = fixturePath;
    memoryEnv.PYTEST_MEMORY_FREE_BYTES = String(8_000_000_000);

    const expectedWorkers = pytestWorkerCount(undefined, memoryEnv);
    const output = execFileSync(process.execPath, [MODULE_PATH], {
      encoding: 'utf8',
      env: memoryEnv,
    });
    assert.match(output, new RegExp(`^-n ${expectedWorkers} --dist loadfile\\r?\\n$`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serial marker usage cannot appear before runners gain the two-pass shape', () => {
  const backendScripts = join(REPO_ROOT, 'backend', 'scripts');
  const users = pythonFilesUnder(backendScripts).filter((path) =>
    readFileSync(path, 'utf8').includes('pytest.mark.serial'),
  );

  assert.deepEqual(
    users,
    [],
    'pytest.mark.serial is in use but the marker is inert: add the two-pass to pytest.pass/buildArgs in scripts/nightly-windows-suite.mjs and to the pre-push arms',
  );
});

test('plan 4398: CLI --count prints the bare worker count (the battery reads it on cloud)', () => {
  const out = execFileSync(process.execPath, [MODULE_PATH, '--count'], {
    encoding: 'utf8',
    env: { ...CLI_ENV, PYTEST_WORKERS: '1' },
  });
  assert.equal(out, '1\n');
});

// ── plan 4421: the scripts battery's OWN width ─────────────────────────────────────────────────
// Plan 4398 B2 sized the cloud battery with the pytest count above, charging every `node --test`
// file pytest's per-worker figure; on a 16 GB sandbox that is 1-2 files at a time. The battery now
// runs the SAME policy with one input changed — its own per-file memory charge — under node's own
// cores-1 width. Every free-memory reading below is injected (plan 4005 ambient-load rule).
const LOCAL_80 = { ...AT_80, TEST_QUEUE_CONCURRENCY: '2', CLAUDE_CODE_REMOTE: '' };

test('plan 4421: a 16 GB box with 9 GB free runs the battery at least 3 wide; the pytest count is unchanged', () => {
  const freemem = () => 9 * GB;
  const { result: battery } = captureStderr(() => batteryWorkerCount(8, REMOTE, { freemem }));
  assert.ok(battery >= 3, `expected at least 3 battery workers, got ${battery}`);
  // min(4, cpu) remote ceiling = 4; memory floor(9 GB / the battery charge) is wider; cores-1 = 7.
  assert.equal(battery, Math.min(4, Math.floor((9 * GB) / BATTERY_PER_WORKER_BYTES), 8 - 1));
  // The pytest budget on the same reading keeps its own charge: floor(9 GB / 3 GB) = 3.
  const { result } = captureStderr(() =>
    pytestWorkerCount(8, REMOTE, { freemem, budget: CLOUD_BUDGET }),
  );
  assert.equal(result, 3);
});

test('plan 4421: the battery keeps every CPU-side limit the pytest policy applies — only the memory charge differs', () => {
  const freemem = () => 64 * GB;
  // Local: the per-slot CPU budget at the CPU-cap percentage binds — floor(20 x 80% / 2 slots) = 8,
  // not node's own cores-1 = 19.
  const local = captureStderr(() => batteryWorkerCount(20, LOCAL_80, { freemem })).result;
  assert.equal(local, 8);
  assert.equal(local, pytestWorkerCount(20, LOCAL_80, CPU_ONLY), 'the same CPU number pytest gets');
  // Remote: the min(4, cpu) ceiling binds too.
  assert.equal(captureStderr(() => batteryWorkerCount(16, REMOTE, { freemem })).result, 4);
});

test("plan 4421: node's own cores-1 width stays an outer ceiling", () => {
  const freemem = () => 64 * GB;
  assert.equal(captureStderr(() => batteryWorkerCount(2, REMOTE, { freemem })).result, 1);
  assert.equal(captureStderr(() => batteryWorkerCount(1, REMOTE, { freemem })).result, 1);
});

test('plan 4421: the battery charge is its OWN — a caller budget cannot swap pytest’s back in — and a starved box floors at 1', () => {
  const { result, messages } = captureStderr(() =>
    batteryWorkerCount(8, REMOTE, { freemem: () => 3 * GB, budget: CLOUD_BUDGET }),
  );
  assert.equal(result, Math.floor((3 * GB) / BATTERY_PER_WORKER_BYTES));
  assert.ok(messages.some((m) => m.startsWith('battery-workers: cloud sandbox — memory caps')));
  assert.equal(captureStderr(() => batteryWorkerCount(16, REMOTE, { freemem: () => 1 })).result, 1);
});

test('plan 4421: CLI --battery-count prints the bare battery count (PYTEST_MEMORY_FREE_BYTES pins the reading)', () => {
  const memoryEnv = { ...CLI_ENV, PYTEST_MEMORY_FREE_BYTES: String(9 * GB) };
  const expected = captureStderr(() => batteryWorkerCount(undefined, memoryEnv)).result;
  const out = execFileSync(process.execPath, [MODULE_PATH, '--battery-count'], {
    encoding: 'utf8',
    env: memoryEnv,
  });
  assert.equal(out.trim(), String(expected));
  assert.ok(expected >= 1 && expected <= Math.max(1, detectedCpuCount() - 1));
});

test('plan 4421 (review r2): PYTEST_MEMORY_BUDGET=off (or opts.budget: null) switches the battery memory cap off too — CPU-only count', () => {
  const starved = { freemem: () => 1 }; // would floor the memory axis at 1 if it were still on
  const offRemote = { ...REMOTE, PYTEST_MEMORY_BUDGET: 'off' };
  const cpuOnlyRemote = pytestWorkerCount(8, REMOTE, CPU_ONLY);
  assert.equal(
    captureStderr(() => batteryWorkerCount(8, offRemote, starved)).result,
    cpuOnlyRemote,
  );
  const offLocal = { ...LOCAL_80, PYTEST_MEMORY_BUDGET: 'off' };
  assert.equal(
    captureStderr(() => batteryWorkerCount(20, offLocal, starved)).result,
    pytestWorkerCount(20, LOCAL_80, CPU_ONLY),
  );
  assert.equal(
    captureStderr(() => batteryWorkerCount(8, REMOTE, { ...starved, budget: null })).result,
    cpuOnlyRemote,
  );
  // …and with the switch NOT set, the same starved reading does bind (the control).
  assert.equal(captureStderr(() => batteryWorkerCount(8, REMOTE, starved)).result, 1);
});

// plan 4627 T3/T4: beside a busy sibling slot the budget is the whole live reading (its memory is
// already gone from it), less any ramp charge — and the explain line says so. Every reading here is
// injected through the env keys the queued-run child receives.
test('plan 4627: a busy sibling slot widens the memory budget and the explain line names the split', () => {
  const busy = captureStderr(() =>
    pytestWorkerCount(
      20,
      { ...BOX_4188, TEST_QUEUE_BUSY_SIBLINGS: '1' },
      {
        freemem: () => 25_170_000_000,
        budget: PEAK_4188,
      },
    ),
  );
  assert.equal(busy.result, 6); // 25.17 GB / 3.66 GB -> 6, the slot's CPU budget is 9
  assert.match(busy.messages[0], /memory budget caps workers at 6/);
  assert.match(busy.messages[0], /split 1 way\(s\): 1 sibling slot\(s\) busy/);
  const ramping = captureStderr(() =>
    pytestWorkerCount(
      20,
      { ...BOX_4188, TEST_QUEUE_BUSY_SIBLINGS: '1', TEST_QUEUE_RAMPING_SIBLING_WORKERS: '3' },
      { freemem: () => 25_170_000_000, budget: PEAK_4188 },
    ),
  );
  assert.equal(ramping.result, 3); // (25.17 - 3 × 3.66) GB / 3.66 GB -> 3
  assert.match(ramping.messages[0], /charged to ramping sibling\(s\)/);
  // the plain split (no occupancy known) is byte-identical to before
  const plain = captureStderr(() =>
    pytestWorkerCount(20, BOX_4188, { freemem: () => 25_170_000_000, budget: PEAK_4188 }),
  );
  assert.doesNotMatch(plain.messages[0], /sibling/);
});
