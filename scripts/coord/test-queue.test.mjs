// scripts/test-queue.test.mjs — unit tests for the machine-global test-run
// queue (plan 1750). Everything correctness-critical lives in the pure
// computeHolders core (FIFO ordering, the concurrency-N cut, stale pruning,
// deterministic tie-break) and is tested without spawning anything; one light
// in-process integration test exercises the acquire/release ticket protocol
// against a temp dir with injected pids and a tiny poll interval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  computeHolders,
  compareWaiting,
  effectiveTier,
  isRunningTicket,
  normalizeTier,
  perSlotWorkerBudget,
  perSlotWorkerBudgetDetail,
  resolveTestQueueConcurrency,
  acquire,
  readTickets,
  LOW_PROMOTE_MS,
  MAX_WAIT_MS,
  makeAdmissionScanner,
  TEST_SLOT_ADMITTED_MARKER,
  SLOT_ADMISSION_GRACE_MS,
  slotAdmissionBackstopMs,
  withTestSlot,
  FAIL_OPEN_CONCURRENCY,
  FAIL_OPEN_ENV,
  clampWorkerValue,
  WHOLE_BOX_ENV,
  isLandingHeadTicket,
  HEAD_MAX_WAIT_MS,
  resolveHeadMaxWaitMs,
  resolveLiveHolderMaxWaitMs,
  makeHolderLivenessProbe,
  slotHoldersProvedLive,
  holderKey,
  computeHolderKeys,
  compareCodeUnits,
  parseCeilingMs,
  resolveOrdinaryMaxWaitMs,
  envInt,
  resolveLedgerPath,
  appendLedgerRow,
  LEDGER_BASENAME,
  LEDGER_MAX_BYTES,
  LEDGER_PATH_ENV,
  WAIT_DEADLINE_ENV,
  resolveWaitDeadlineMs,
} from './test-queue.mjs';
import { OVERFLOW_TEST_CONCURRENCY } from './battery-lock.mjs';

// opts.budget: null disables the memory axis outright (no file read, no freemem() call) — the
// pre-3954 CPU-only behaviour the tests below this point were written to assert.
const CPU_ONLY = { budget: null };

test('plan 4681 T1: reproduce the 4639 head with a four-worker ramping sibling', () => {
  const newBudget = {
    perWorkerAggregateBytes: 1_485_763_926,
    perWorkerPeakBytes: 2_090_049_536,
    controllerPeakBytes: 265_089_024,
  };
  const readings = { freemem: () => 20.72e9, rampingSiblingWorkers: 4 };
  const env = { TEST_QUEUE_WHOLE_BOX: '1', VETAPP_CPU_CAP_PERCENT: '100' };
  const detail = perSlotWorkerBudgetDetail(9, env, { ...readings, budget: newBudget });
  assert.equal(detail.workers, 8);
  assert.ok(detail.workers > 3);
  assert.equal(detail.rampChargeBytes, 4 * newBudget.perWorkerPeakBytes);
  const old = perSlotWorkerBudgetDetail(9, env, {
    ...readings,
    budget: {
      perWorkerAggregateBytes: 2_945_696_655,
      perWorkerPeakBytes: 5_247_303_680,
      controllerPeakBytes: 348_188_672,
    },
  });
  assert.equal(old.workers, 1);
  assert.ok(old.workers <= 3);
  const batteryRamp = perSlotWorkerBudgetDetail(9, env, {
    ...readings,
    budget: newBudget,
    rampingSiblingWorkers: 0,
    rampingBatteryWorkers: 4,
  });
  assert.equal(batteryRamp.rampChargeBytes, 4 * BATTERY_PER_WORKER_BYTES);
  assert.equal(batteryRamp.workers, 9);
});

test('plan 4681 T3/T4: the re-measured charge widens ordinary slots and the head wider still', () => {
  const oldBudget = {
    perWorkerAggregateBytes: 2_945_696_655,
    controllerPeakBytes: 348_188_672,
    perWorkerPeakBytes: 5_247_303_680,
  };
  const newBudget = {
    perWorkerAggregateBytes: 1_485_763_926,
    controllerPeakBytes: 265_089_024,
    perWorkerPeakBytes: 2_090_049_536,
  };
  const readings = {
    freemem: () => 20.72e9,
    busySiblings: 0,
    rampingSiblingWorkers: 0,
    rampingBatteryWorkers: 0,
  };
  // The function takes machine CPUs: 18 / 2 gives an ordinary slot's 9-CPU budget.
  // Inject 9 for the whole-box run to pin its CPU ceiling to the same budget.
  const env = { TEST_QUEUE_CONCURRENCY: '2', VETAPP_CPU_CAP_PERCENT: '100' };
  const oldSlot = perSlotWorkerBudgetDetail(18, env, { ...readings, budget: oldBudget });
  const newSlot = perSlotWorkerBudgetDetail(18, env, { ...readings, budget: newBudget });
  const newHead = perSlotWorkerBudgetDetail(
    9,
    { ...env, TEST_QUEUE_WHOLE_BOX: '1' },
    { ...readings, budget: newBudget },
  );
  assert.equal(oldSlot.cpuBudget, 9);
  assert.equal(newSlot.cpuBudget, 9);
  assert.equal(newHead.cpuBudget, 9);
  assert.equal(oldSlot.workers, 3);
  assert.equal(newSlot.workers, 6);
  assert.equal(newHead.workers, 9);
  assert.ok(newSlot.workers > oldSlot.workers);
  assert.ok(newHead.workers > newSlot.workers);
  assert.equal(newSlot.memoryShareBytes, 20.72e9 / 2);
  assert.equal(newHead.memoryShareBytes, 20.72e9);
  assert.equal(newHead.memoryBudget, 13);
  assert.equal(newHead.binding, 'whole-box-cpu');
});

// The T0 measurement (scripts/pytest-memory-budget.json perWorkerPeakBytes) as a fixture, never
// the live file or the live machine's freemem() — the platform-symbol rule in vetapp CLAUDE.md
// ("fake the memory reader as a parameter, never read the live machine in a test") applies here.
const FIXTURE_PEAK_BYTES = 3_656_278_016;

const T0 = 1_000_000; // arbitrary epoch base — computeHolders only compares numbers
const ticket = (pid, startedWaiting, heartbeat = T0) => ({ pid, startedWaiting, heartbeat });

test('effective concurrency and per-slot CPU budget share one validated policy', () => {
  assert.equal(resolveTestQueueConcurrency({ TEST_QUEUE_CONCURRENCY: '4' }), 4);
  assert.equal(resolveTestQueueConcurrency({ TEST_QUEUE_CONCURRENCY: 'invalid' }), 2);
  assert.equal(perSlotWorkerBudget(20, { TEST_QUEUE_CONCURRENCY: '4' }, CPU_ONLY), 4);
  assert.equal(
    perSlotWorkerBudget(
      40,
      { TEST_QUEUE_CONCURRENCY: '4', VETAPP_CPU_CAP_PERCENT: '90' },
      CPU_ONLY,
    ),
    9,
  );
});

// Plan 3954 T3 — the memory axis: workers = min(cpuBudget, memoryBudget), never an admission
// floor (plan 1750's fixed-concurrency ruling stands; only the worker count inside a slot moves).
// Review fix (plan 3954): the memory axis budgets against its SHARE of free memory — freemem() /
// the queue's slot count — exactly like the CPU axis already divides by
// resolveTestQueueConcurrency(env), because every concurrent slot reads the same live freemem()
// figure; an undivided budget lets N slots each admit up to the full free pool's worth of
// workers and collectively demand N times the machine's free memory.
test('perSlotWorkerBudget: memory axis caps workers below the CPU budget when it binds', () => {
  const cpu = 40;
  const env = { TEST_QUEUE_CONCURRENCY: '4', VETAPP_CPU_CAP_PERCENT: '90' }; // cpuBudget = 9
  // 40 GB free / 4 slots = 10 GB share / 3.66 GB peak -> 2 workers, below the CPU budget of 9.
  assert.equal(
    perSlotWorkerBudget(cpu, env, {
      freemem: () => 40_000_000_000,
      budget: { perWorkerPeakBytes: FIXTURE_PEAK_BYTES },
    }),
    2,
  );
});

test('perSlotWorkerBudget: CPU stays the binding axis with ample free memory', () => {
  const cpu = 40;
  const env = { TEST_QUEUE_CONCURRENCY: '4', VETAPP_CPU_CAP_PERCENT: '90' }; // cpuBudget = 9
  // 200 GB free / 4 slots = 50 GB share / 3.66 GB peak -> 13 workers, well above the CPU budget of 9.
  assert.equal(
    perSlotWorkerBudget(cpu, env, {
      freemem: () => 200_000_000_000,
      budget: { perWorkerPeakBytes: FIXTURE_PEAK_BYTES },
    }),
    9,
  );
});

test('perSlotWorkerBudget: a missing/unreadable budget degrades to the CPU-only budget, never a floor', () => {
  const cpu = 40;
  const env = { TEST_QUEUE_CONCURRENCY: '4', VETAPP_CPU_CAP_PERCENT: '90' };
  // budget: null is the explicit "no measurement" shape a missing/unreadable file loads as
  // (loadPytestMemoryBudget already logs the one line and returns null — see
  // pytest-memory-budget.test.mjs). Even a near-zero free-memory reading, if a budget WERE
  // present, would floor to 1 worker, never 0 — no admission refusal on low memory.
  assert.equal(perSlotWorkerBudget(cpu, env, { freemem: () => 1, budget: null }), 9);
});

test('perSlotWorkerBudgetDetail: reports which axis is binding, for explain-ability', () => {
  const cpu = 40;
  const env = { TEST_QUEUE_CONCURRENCY: '4', VETAPP_CPU_CAP_PERCENT: '90' };
  const budget = { perWorkerPeakBytes: FIXTURE_PEAK_BYTES };

  // 40 GB free / 4 slots = 10 GB share -> memoryBudget 2, below the CPU budget of 9.
  const memoryBound = perSlotWorkerBudgetDetail(cpu, env, {
    freemem: () => 40_000_000_000,
    budget,
  });
  assert.equal(memoryBound.binding, 'memory');
  assert.equal(memoryBound.workers, 2);
  assert.equal(memoryBound.cpuBudget, 9);
  assert.equal(memoryBound.memoryBudget, 2);
  assert.equal(memoryBound.freeBytes, 40_000_000_000);
  assert.equal(memoryBound.memoryShareBytes, 10_000_000_000);

  // 200 GB free / 4 slots = 50 GB share -> memoryBudget 13, above the CPU budget of 9.
  const cpuBound = perSlotWorkerBudgetDetail(cpu, env, { freemem: () => 200_000_000_000, budget });
  assert.equal(cpuBound.binding, 'cpu');
  assert.equal(cpuBound.workers, 9);
  assert.equal(cpuBound.cpuBudget, 9);
  assert.equal(cpuBound.memoryBudget, 13);
  assert.equal(cpuBound.memoryShareBytes, 50_000_000_000);

  const noBudget = perSlotWorkerBudgetDetail(cpu, env, CPU_ONLY);
  assert.equal(noBudget.binding, 'cpu');
  assert.equal(noBudget.memoryBudget, null);
  assert.equal(noBudget.memoryShareBytes, null);
});

// Review fix (plan 3954 round 2): the xdist CONTROLLER's own peak is an ADDITIONAL cost every
// slot pays once, deducted from the share before it is divided among workers — omitting it let a
// slot admit workers as if only N processes existed when the real tree is controller-plus-N.
test('perSlotWorkerBudgetDetail: a controllerPeakBytes term shrinks the memory budget and is carried through in the detail', () => {
  const cpu = 40;
  const env = { TEST_QUEUE_CONCURRENCY: '4', VETAPP_CPU_CAP_PERCENT: '90' };
  const controllerPeakBytes = 500_000_000;
  const budget = { perWorkerPeakBytes: FIXTURE_PEAK_BYTES, controllerPeakBytes };

  // 40 GB free / 4 slots = 10 GB share; with the controller's 500 MB deducted first, the memory
  // budget must be <= the no-controller figure (2, from the test above) computed against the
  // same share.
  const withController = perSlotWorkerBudgetDetail(cpu, env, {
    freemem: () => 40_000_000_000,
    budget,
  });
  assert.equal(withController.controllerPeakBytes, controllerPeakBytes);
  assert.equal(
    withController.memoryBudget,
    Math.max(1, Math.floor((10_000_000_000 - controllerPeakBytes) / FIXTURE_PEAK_BYTES)),
  );

  // A budget object with no controllerPeakBytes at all (an old committed file shape) reports 0,
  // never undefined/NaN — loadPytestMemoryBudget's own normalization is mirrored here for a
  // caller that injects opts.budget directly instead of going through the loader.
  const noControllerField = perSlotWorkerBudgetDetail(cpu, env, {
    freemem: () => 40_000_000_000,
    budget: { perWorkerPeakBytes: FIXTURE_PEAK_BYTES },
  });
  assert.equal(noControllerField.controllerPeakBytes, 0);
});
// Plan 2716 helpers: a ticket with a tier, and a ticket that has already been AWARDED a slot.
const tiered = (pid, startedWaiting, tier, heartbeat = T0) => ({
  ...ticket(pid, startedWaiting, heartbeat),
  tier,
});
const runningTicket = (pid, startedWaiting, tier, startedRunning = startedWaiting) => ({
  ...tiered(pid, startedWaiting, tier),
  startedRunning,
});

test('computeHolders: FIFO — the N oldest waiters hold the slots', () => {
  const tickets = [ticket(30, T0 - 100), ticket(10, T0 - 300), ticket(20, T0 - 200)];
  const holders = computeHolders(tickets, T0, 2, 90_000);
  assert.deepEqual([...holders].sort(), [10, 20]); // oldest two, arrival order — not pid order
});

test('computeHolders: concurrency-N cut — N=1 admits only the head; N ≥ queue admits all', () => {
  const tickets = [ticket(1, T0 - 3), ticket(2, T0 - 2), ticket(3, T0 - 1)];
  assert.deepEqual([...computeHolders(tickets, T0, 1, 90_000)], [1]);
  assert.equal(computeHolders(tickets, T0, 3, 90_000).size, 3);
  assert.equal(computeHolders(tickets, T0, 5, 90_000).size, 3);
});

test('computeHolders: a stale heartbeat is pruned and the next waiter is promoted', () => {
  const stale = { pid: 1, startedWaiting: T0 - 500, heartbeat: T0 - 91_000 }; // crashed holder
  const tickets = [stale, ticket(2, T0 - 400), ticket(3, T0 - 300), ticket(4, T0 - 200)];
  const holders = computeHolders(tickets, T0, 2, 90_000);
  assert.equal(holders.has(1), false); // dead pid never holds
  assert.deepEqual([...holders].sort(), [2, 3]); // its slot went to the next in line
});

test('computeHolders: a heartbeat exactly at the stale boundary is still live', () => {
  const edge = { pid: 1, startedWaiting: T0 - 500, heartbeat: T0 - 90_000 };
  assert.equal(computeHolders([edge], T0, 1, 90_000).has(1), true);
});

test('computeHolders: self-in-holders — my pid among the first N means I hold a slot', () => {
  const me = 4242;
  const tickets = [ticket(me, T0 - 250), ticket(9, T0 - 300), ticket(8, T0 - 100)];
  assert.equal(computeHolders(tickets, T0, 2, 90_000).has(me), true); // 2nd oldest of 3, N=2
  assert.equal(computeHolders(tickets, T0, 1, 90_000).has(me), false); // head-only cut
});

test('computeHolders: same-ms arrivals tie-break by pid, deterministically in every process', () => {
  const tickets = [ticket(200, T0 - 100), ticket(100, T0 - 100), ticket(300, T0 - 100)];
  assert.deepEqual([...computeHolders(tickets, T0, 2, 90_000)].sort(), [100, 200]);
});

test('computeHolders: malformed tickets (no finite heartbeat) never hold or block a slot', () => {
  const tickets = [
    { pid: 1, startedWaiting: T0 - 300, heartbeat: NaN },
    ticket(2, T0 - 200),
    ticket(3, T0 - 100),
  ];
  assert.deepEqual([...computeHolders(tickets, T0, 2, 90_000)].sort(), [2, 3]);
});

test('computeHolders: concurrency 0 or negative admits nobody (defensive floor)', () => {
  const tickets = [ticket(1, T0 - 100)];
  assert.equal(computeHolders(tickets, T0, 0, 90_000).size, 0);
  assert.equal(computeHolders(tickets, T0, -1, 90_000).size, 0);
});

// --- priority tiers (plan 2716) ----------------------------------------------
// Acceptance 1: a `high` ticket enqueued BEHIND waiting `low` ones runs first, and a running job
// is never interrupted. Acceptance 3: an aged `low` ticket is promoted to `medium`.

test('normalizeTier: absent / unknown tiers read as the ruled default, medium', () => {
  assert.equal(normalizeTier('high'), 'high');
  assert.equal(normalizeTier('low'), 'low');
  assert.equal(normalizeTier(undefined), 'medium'); // a pre-2716 ticket
  assert.equal(normalizeTier('normal'), 'medium'); // the vocabulary plan 2520 made illegal
  assert.equal(normalizeTier(''), 'medium');
});

test('normalizeTier: an inherited Object.prototype name is NOT a tier', () => {
  // Regression: the first cut probed `PRIORITY_SORT_WEIGHT[raw] === undefined`, which is FALSE for
  // 'constructor'/'toString' — the value passed through as legal and its "weight" resolved to a
  // function, making every comparison against it NaN. Tickets are files any process can write.
  for (const evil of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
    assert.equal(normalizeTier(evil), 'medium', `${evil} must not be accepted as a tier`);
  }
  const poisoned = [tiered(1, T0 - 100, 'constructor'), tiered(2, T0 - 50, 'high')];
  assert.deepEqual([...computeHolders(poisoned, T0, 1, 90_000)], [2], 'high must still win');
});

test('LOW_PROMOTE_MS must stay below MAX_WAIT_MS or the guard is unreachable', () => {
  // A waiter hits the fail-open ceiling at MAX_WAIT_MS and RELEASES its ticket, so a promotion
  // window at or past that ceiling can never fire for a live ticket — dead code that still reads
  // as a working starvation guard. This pin is the only thing that notices if either moves.
  assert.ok(
    LOW_PROMOTE_MS < MAX_WAIT_MS,
    `LOW_PROMOTE_MS (${LOW_PROMOTE_MS}) must be < MAX_WAIT_MS (${MAX_WAIT_MS})`,
  );
});

test('computeHolders: a high ticket queued LAST is served before waiting low ones', () => {
  const tickets = [
    tiered(1, T0 - 300, 'low'),
    tiered(2, T0 - 200, 'low'),
    tiered(3, T0 - 100, 'high'), // newest arrival, highest tier
  ];
  assert.deepEqual([...computeHolders(tickets, T0, 1, 90_000)], [3]);
  assert.deepEqual([...computeHolders(tickets, T0, 2, 90_000)].sort(), [1, 3]); // then FIFO
});

test('computeHolders: within one tier the order is still plain FIFO', () => {
  const tickets = [
    tiered(3, T0 - 100, 'high'),
    tiered(1, T0 - 300, 'high'),
    tiered(2, T0 - 200, 'high'),
  ];
  assert.deepEqual([...computeHolders(tickets, T0, 2, 90_000)].sort(), [1, 2]);
});

test('computeHolders: a RUNNING low job is never preempted by a high arrival', () => {
  // Two low jobs already hold both slots; a high ticket arrives. It must WAIT — admitting it on
  // top would run 3 heavy jobs at concurrency 2, the exact over-admission the stamp prevents.
  const tickets = [
    runningTicket(1, T0 - 300, 'low'),
    runningTicket(2, T0 - 200, 'low'),
    tiered(3, T0 - 10, 'high'),
  ];
  const holders = computeHolders(tickets, T0, 2, 90_000);
  assert.deepEqual([...holders].sort(), [1, 2]);
  assert.equal(holders.has(3), false);
});

test('computeHolders: a freed slot goes to the waiting high ticket, not to FIFO', () => {
  const tickets = [
    runningTicket(1, T0 - 300, 'low'),
    tiered(2, T0 - 250, 'low'), // waiting longer…
    tiered(3, T0 - 10, 'high'), // …but this one outranks it
  ];
  assert.deepEqual([...computeHolders(tickets, T0, 2, 90_000)].sort(), [1, 3]);
});

test('computeHolders: running holders are never capped away, even past concurrency', () => {
  // A fail-open run or a rollout race can leave more runners than slots. Dropping one from the
  // holder set would not stop it running — it would only invite ANOTHER admission on top.
  const tickets = [runningTicket(1, T0 - 300, 'low'), runningTicket(2, T0 - 200, 'low')];
  assert.deepEqual([...computeHolders(tickets, T0, 1, 90_000)].sort(), [1, 2]);
});

test('computeHolders: a STALE running holder still frees its slot (crash reclaim survives)', () => {
  const dead = { ...runningTicket(1, T0 - 300, 'low'), heartbeat: T0 - 91_000 };
  const tickets = [dead, tiered(2, T0 - 100, 'medium')];
  const holders = computeHolders(tickets, T0, 1, 90_000);
  assert.equal(holders.has(1), false);
  assert.deepEqual([...holders], [2]);
});

test('effectiveTier: an aged low waiter is promoted to medium (starvation guard)', () => {
  const fresh = tiered(1, T0 - 60_000, 'low');
  const aged = tiered(2, T0 - LOW_PROMOTE_MS, 'low');
  assert.equal(effectiveTier(fresh, T0), 'low');
  assert.equal(effectiveTier(aged, T0), 'medium'); // exactly at the boundary already promotes
  assert.equal(effectiveTier(tiered(3, T0 - 10 * LOW_PROMOTE_MS, 'medium'), T0), 'medium'); // never → high
});

test('computeHolders: the promoted low waiter beats a NEWER medium, but never a high', () => {
  const aged = tiered(1, T0 - LOW_PROMOTE_MS, 'low'); // → medium, and the oldest
  const med = tiered(2, T0 - 100, 'medium');
  const hi = tiered(3, T0 - 5, 'high');
  assert.deepEqual([...computeHolders([aged, med], T0, 1, 90_000)], [1]);
  assert.deepEqual([...computeHolders([aged, med, hi], T0, 1, 90_000)], [3]);
  // …and without the promotion it would have lost to the newer medium.
  assert.deepEqual([...computeHolders([tiered(1, T0 - 100, 'low'), med], T0, 1, 90_000)], [2]);
});

test('TEST_QUEUE_LOW_PROMOTE_MS reaches BOTH the assignment core and the display default', () => {
  // Why this is pinned: the display probe and the assignment core each call effectiveTier with
  // their own default. A captured constant would have let the probe report `low` while the queue
  // was already serving that ticket as `medium`.
  const aged = tiered(1, T0 - 5_000, 'low');
  const med = tiered(2, T0 - 100, 'medium');
  process.env.TEST_QUEUE_LOW_PROMOTE_MS = '1000';
  try {
    assert.equal(effectiveTier(aged, T0), 'medium'); // display default
    assert.deepEqual([...computeHolders([aged, med], T0, 1, 90_000)], [1]); // and the core
  } finally {
    delete process.env.TEST_QUEUE_LOW_PROMOTE_MS;
  }
  assert.equal(effectiveTier(aged, T0), 'low'); // back to the 30-min default
});

test('compareWaiting: the exported comparator is the order slots are actually awarded', () => {
  const tickets = [
    tiered(1, T0 - 300, 'low'),
    tiered(2, T0 - 200, 'medium'),
    tiered(3, T0 - 100, 'high'),
  ];
  assert.deepEqual(
    [...tickets].sort((a, b) => compareWaiting(a, b, T0)).map((t) => t.pid),
    [3, 2, 1],
  );
});

test('readTickets: a null/empty startedRunning must NOT read as a running holder', () => {
  // Number(null) and Number('') are both 0 — finite — so the first cut promoted such a ticket to
  // an un-preemptable holder forever. A ticket is a file on a shared tmpdir; the parse is what
  // makes a foreign or half-written one degrade safely.
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-parse-'));
  try {
    const write = (pid, startedRunning) =>
      writeFileSync(
        join(dir, `${T0}-${pid}.json`),
        JSON.stringify({ pid, startedWaiting: T0, heartbeat: T0, tier: 'low', startedRunning }),
      );
    write(1, null);
    write(2, '');
    write(3, 0);
    write(4, '12345');
    write(5, 12345);
    const byPid = Object.fromEntries(readTickets(dir).map((t) => [t.pid, t.startedRunning]));
    for (const pid of [1, 2, 3, 4]) {
      assert.equal(byPid[pid], undefined, `pid ${pid} must not parse as running`);
    }
    assert.equal(byPid[5], 12345, 'a real positive number is the only running stamp');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isRunningTicket: only a finite startedRunning counts as awarded', () => {
  assert.equal(isRunningTicket(runningTicket(1, T0, 'low')), true);
  assert.equal(isRunningTicket(tiered(1, T0, 'low')), false); // pre-2716 / still waiting
  assert.equal(isRunningTicket({ pid: 1, startedRunning: NaN }), false);
  assert.equal(isRunningTicket(null), false);
});

// Integration: the real acquire/release ticket protocol against a temp queue
// dir. Three simulated processes (injected pids — acquire is pid-injectable
// exactly for this), concurrency 2: the first two acquire immediately, the
// third only after a slot is released. Tiny pollMs keeps it fast; generous
// maxWaitMs so a slow machine can't fail-open the assertion away.
test('acquire/release: 3rd contender waits for a released slot (concurrency 2)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-'));
  const opts = { dir, pollMs: 25, maxWaitMs: 10_000, log: () => {} };

  const r1 = await acquire('itest-1', { ...opts, pid: 111 });
  const r2 = await acquire('itest-2', { ...opts, pid: 222 });
  assert.equal(readdirSync(dir).length, 2); // both hold, both tickets live

  let thirdHolds = false;
  const p3 = acquire('itest-3', { ...opts, pid: 333 }).then((r) => {
    thirdHolds = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 150)); // several poll cycles
  assert.equal(thirdHolds, false); // queue full — 333 must still be waiting

  r1(); // release a slot → 333 is now among the first 2 in FIFO order
  const r3 = await p3;
  assert.equal(thirdHolds, true);

  r2();
  r3();
  r3(); // idempotent — a double release must not throw
  assert.equal(readdirSync(dir).filter((n) => n.endsWith('.json')).length, 0); // all tickets freed
});

// End-to-end tier behaviour through the REAL ticket protocol (plan 2716 acceptance 1): the
// on-disk ticket carries the tier and the never-preempt stamp, and when a slot frees, the waiting
// `high` contender is admitted ahead of a `low` one that queued first.
test('acquire: the ticket records its tier and stamps startedRunning on award', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-'));
  try {
    const release = await acquire('tier-pin', {
      dir,
      pollMs: 25,
      log: () => {},
      pid: 77,
      tier: 'low',
    });
    const [name] = readdirSync(dir).filter((n) => /^\d+-77\.json$/.test(n));
    assert.ok(name, 'expected a ticket file for pid 77');
    const t = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    assert.equal(t.tier, 'low');
    assert.equal(Number.isFinite(t.startedRunning), true, 'an awarded ticket must be stamped');
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acquire: a high contender jumps a low one that queued first (concurrency 1)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-'));
  const opts = { dir, pollMs: 25, concurrency: 1, maxWaitMs: 20_000, log: () => {} };
  try {
    const holder = await acquire('holder', { ...opts, pid: 111, tier: 'medium' });
    // The low contender queues FIRST; the high one arrives after it is already waiting.
    let lowWon = false;
    let highWon = false;
    const pLow = acquire('bulk', { ...opts, pid: 222, tier: 'low' }).then((r) => {
      lowWon = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 100)); // let 222 enter the poll loop, older by wall-clock
    const pHigh = acquire('operator', { ...opts, pid: 333, tier: 'high' }).then((r) => {
      highWon = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(lowWon, false, 'the single slot is held — neither contender may run yet');
    assert.equal(highWon, false);

    holder(); // free the slot: the newer HIGH ticket must take it, not the older LOW one
    const rHigh = await pHigh;
    assert.equal(highWon, true);
    assert.equal(lowWon, false, 'the low contender must still be waiting behind the high one');

    rHigh();
    (await pLow)();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Fail-open must RELEASE the ticket (review finding 3): a failed-open process
// that kept its FIFO-oldest ticket would later be awarded a slot it no longer
// needs, starving a genuine waiter behind it.
test('acquire: fail-open after maxWaitMs releases the ticket (no FIFO starvation)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-'));
  const opts = { dir, pollMs: 25, log: () => {} };
  const r1 = await acquire('fo-1', { ...opts, pid: 11 });
  const r2 = await acquire('fo-2', { ...opts, pid: 22 });
  // The holders' pids are fake, so their liveness is injected: on a box where pid 11/22 are real
  // processes (Linux kernel threads in a cloud sandbox) the default probe reads them LIVE and the
  // waiter keeps waiting toward the live-holder ceiling instead of failing open.
  const r3 = await acquire('fo-3', {
    ...opts,
    pid: 33,
    maxWaitMs: 100, // both slots busy → fail-open
    holderLiveness: () => 'DEAD',
  });
  const left = readdirSync(dir).filter((n) => n.endsWith('.json'));
  assert.equal(left.length, 2, 'the failed-open ticket must be gone, only the 2 holders remain');
  assert.equal(
    left.some((n) => n.endsWith('-33.json')),
    false,
  );
  r3(); // the returned no-op release must still be safe to call
  r1();
  r2();
});

// Round-3 review finding: readTickets must PROPAGATE a readdir failure so the
// consecutive-error counter fails open in seconds — a swallowed error would
// instead starve the waiter invisibly for the whole max-wait.
test('acquire: a persistently broken queue dir fails open fast, not at max-wait', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-'));
  const opts = { dir, pollMs: 25, log: () => {} };
  const r1 = await acquire('pb-1', { ...opts, pid: 11 });
  const r2 = await acquire('pb-2', { ...opts, pid: 22 });
  const p3 = acquire('pb-3', { ...opts, pid: 33, maxWaitMs: 30_000 }); // both slots busy → waits
  await new Promise((r) => setTimeout(r, 100)); // let 33 enter its poll loop
  rmSync(dir, { recursive: true, force: true });
  writeFileSync(dir, 'not a directory'); // readdirSync(dir) now throws ENOTDIR, persistently
  const broke = Date.now();
  const r3 = await p3; // must resolve via the consecutive-error fail-open…
  assert.ok(
    Date.now() - broke < 5_000,
    'fail-open must trigger after ~10 failed polls (<1s here), not the 30s max-wait',
  );
  r3();
  r1();
  r2();
  rmSync(dir, { force: true });
});

test('acquire: TEST_QUEUE_DISABLE=1 bypasses the queue entirely', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-'));
  process.env.TEST_QUEUE_DISABLE = '1';
  try {
    const release = await acquire('bypass', { dir, log: () => {} });
    assert.equal(readdirSync(dir).length, 0); // no ticket written
    release();
  } finally {
    delete process.env.TEST_QUEUE_DISABLE;
  }
});

// ── makeAdmissionScanner (plan 4006: extracted from done-worktree.mjs's runViaTestQueue so a
// second call site — nightly-windows-suite.mjs's spawnQueuedCommand — reuses the SAME scan rather
// than a second hand-typed copy beside the marker it recognizes) ───────────────────────────────
//
// Pure, parameterized, no timers/spawns — the whole point of extracting it here.

test('makeAdmissionScanner: recognizes the marker delivered in one whole chunk', () => {
  const scan = makeAdmissionScanner();
  assert.equal(scan('some preceding output\n'), false);
  assert.equal(scan(`${TEST_SLOT_ADMITTED_MARKER}\n`), true);
});

test('makeAdmissionScanner: recognizes the marker SPLIT across two chunks', () => {
  const scan = makeAdmissionScanner();
  const mid = Math.floor(TEST_SLOT_ADMITTED_MARKER.length / 2);
  const first = TEST_SLOT_ADMITTED_MARKER.slice(0, mid);
  const second = TEST_SLOT_ADMITTED_MARKER.slice(mid);
  assert.equal(scan(first), false, 'half the marker alone is not a match');
  assert.equal(scan(second), true, 'the second half completes it across the chunk boundary');
});

test('makeAdmissionScanner: only fires ONCE — a second call after a match returns false again', () => {
  const scan = makeAdmissionScanner();
  assert.equal(scan(TEST_SLOT_ADMITTED_MARKER), true);
  assert.equal(scan('more ordinary output after admission\n'), false);
});

// plan 4006 review round 1 (findings 92c7b3/3cc5b6, CONFIRMED): the header above promises "once it
// has fired, every subsequent call returns false again" — the doc's own contract, not merely the
// no-more-ordinary-output case the pre-existing test above pins. The implementation only cleared
// `buf` on a match, so a SECOND chunk that ALSO happens to contain the marker text fires a second
// time. Both current callers (runViaTestQueue, spawnQueuedCommand) happen to guard this externally
// with their own `admittedAtMs !== null` check, so nothing is broken TODAY — but this is a newly
// SHARED helper and the doc/behaviour mismatch is precisely the drift the extraction exists to
// prevent: an unguarded future caller would re-record admission on every later marker sighting.
test('plan 4006 review round 1 (92c7b3/3cc5b6): a SECOND chunk containing the marker after the first match also returns false — the one-shot contract holds even without a caller-side guard', () => {
  const scan = makeAdmissionScanner();
  assert.equal(scan(TEST_SLOT_ADMITTED_MARKER), true, 'first match fires');
  assert.equal(
    scan(TEST_SLOT_ADMITTED_MARKER),
    false,
    'a later chunk that ALSO contains the marker must not fire a second time',
  );
});

test('makeAdmissionScanner: carries at most one marker-length of trailing bytes (O(1) memory), never re-matching stale prefix fragments', () => {
  const scan = makeAdmissionScanner();
  // A long run of chatty, non-matching output must never let the internal buffer grow unbounded,
  // nor must an unrelated trailing fragment that happens to share a few characters with the
  // marker's OWN prefix ever falsely fire on its own.
  const chatty = 'x'.repeat(10_000) + TEST_SLOT_ADMITTED_MARKER.slice(0, 3);
  assert.equal(scan(chatty), false);
  // Completing the marker in a later chunk still works — the carried tail was preserved.
  assert.equal(scan(TEST_SLOT_ADMITTED_MARKER.slice(3)), true);
});

test('makeAdmissionScanner: two independent scanners never interleave (one per stream, gpt-review r1 finding 6e5e23)', () => {
  const scanOut = makeAdmissionScanner();
  const scanErr = makeAdmissionScanner();
  // stderr delivers the marker's first half; an UNRELATED stdout chunk lands "between" (a
  // different scanner entirely, so there is nothing for it to interleave with); stderr then
  // completes its own half. Each scanner only ever sees its OWN stream's bytes.
  const mid = Math.floor(TEST_SLOT_ADMITTED_MARKER.length / 2);
  assert.equal(scanErr(TEST_SLOT_ADMITTED_MARKER.slice(0, mid)), false);
  assert.equal(scanOut('unrelated stdout output\n'), false);
  assert.equal(scanErr(TEST_SLOT_ADMITTED_MARKER.slice(mid)), true);
});

test('makeAdmissionScanner: accepts a custom marker (parameterized, never hardcoded to the production token)', () => {
  const scan = makeAdmissionScanner('##CUSTOM-MARKER##');
  assert.equal(
    scan(TEST_SLOT_ADMITTED_MARKER),
    false,
    'the real production marker is NOT this one',
  );
  assert.equal(scan('##CUSTOM-MARKER##'), true);
});

// ── slotAdmissionBackstopMs (plan 4003 T1, exercised here beside its sibling makeAdmissionScanner)

// plan 4249 T2: an ordinary ticket may now wait up to the live-holder ceiling, so its backstop is
// that ceiling + the grace (it used to be MAX_WAIT_MS + the grace).
test('slotAdmissionBackstopMs: the live-holder ceiling + the fixed grace, both read as PARAMETERS (never the ambient env)', () => {
  assert.equal(
    slotAdmissionBackstopMs({}),
    resolveLiveHolderMaxWaitMs({}) + SLOT_ADMISSION_GRACE_MS,
  );
  assert.equal(slotAdmissionBackstopMs({}), HEAD_MAX_WAIT_MS + SLOT_ADMISSION_GRACE_MS);
  // an ordinary override far BELOW the live ceiling no longer shrinks the backstop under it
  assert.equal(
    slotAdmissionBackstopMs({ TEST_QUEUE_MAX_WAIT_MS: '5000' }),
    HEAD_MAX_WAIT_MS + SLOT_ADMISSION_GRACE_MS,
  );
  // …and one ABOVE the head default raises it (the live ceiling never sits below MAX_WAIT_MS)
  assert.equal(
    slotAdmissionBackstopMs({ TEST_QUEUE_MAX_WAIT_MS: String(90 * 60_000) }),
    90 * 60_000 + SLOT_ADMISSION_GRACE_MS,
  );
  // the backstop always covers the ordinary fail-open ceiling too
  assert.ok(slotAdmissionBackstopMs({}) > MAX_WAIT_MS + SLOT_ADMISSION_GRACE_MS);
});

// ── plan 4236 T2 (H2): the fail-open stays, but it hands the caller `admitted: false` ──────────
test('plan 4236 T2: a wait past maxWaitMs reaches the callback as admitted:false; a real slot as true', async () => {
  delete process.env.TEST_QUEUE_DISABLE; // a parameter here, never ambient
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-'));
  try {
    const opts = { dir, pollMs: 25, log: () => {} };
    const seen = [];
    await withTestSlot(
      'adm-1',
      async (a) => {
        seen.push(a);
        await withTestSlot(
          'adm-2',
          async (b) => {
            seen.push(b);
            await withTestSlot('adm-3', async (c) => seen.push(c), {
              ...opts,
              pid: 33,
              maxWaitMs: 100, // both slots busy → fail-open
              holderLiveness: () => 'DEAD', // fake holder pids: never probe real processes
            });
          },
          { ...opts, pid: 22 },
        );
      },
      { ...opts, pid: 11 },
    );
    // plan 4248: the callback also carries `landingHead` (false for these ordinary tickets).
    // plan 4627: …and `occupancy`/`setWorkers`, pinned by their own cases below.
    assert.deepEqual(
      seen.map(({ admitted, landingHead }) => ({ admitted, landingHead })),
      [
        { admitted: true, landingHead: false },
        { admitted: true, landingHead: false },
        { admitted: false, landingHead: false },
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4236 T2: under TEST_QUEUE_FAIL_OPEN=1 the per-slot budget answers the clamp on both axes', () => {
  assert.equal(FAIL_OPEN_ENV, 'TEST_QUEUE_FAIL_OPEN');
  assert.equal(FAIL_OPEN_CONCURRENCY, 2);
  assert.equal(
    FAIL_OPEN_CONCURRENCY,
    OVERFLOW_TEST_CONCURRENCY,
    'the fail-open clamp is the plan-1795 overflow clamp — one number, pinned together',
  );
  const env = { TEST_QUEUE_CONCURRENCY: '2', VETAPP_CPU_CAP_PERCENT: '90', [FAIL_OPEN_ENV]: '1' };
  const d = perSlotWorkerBudgetDetail(20, env, { freemem: () => 200_000_000_000, budget: null });
  assert.equal(d.cpuBudget, 2);
  assert.equal(d.workers, 2);
  assert.equal(perSlotWorkerBudget(20, env, { budget: null }), 2);
  // without the flag, unchanged
  const { [FAIL_OPEN_ENV]: _omit, ...plain } = env;
  assert.equal(perSlotWorkerBudgetDetail(20, plain, { budget: null }).cpuBudget, 9);
});

test('plan 4236 T2 (r2): clampWorkerValue keeps 1..2, replaces everything else with 2', () => {
  assert.equal(clampWorkerValue('1'), '1');
  assert.equal(clampWorkerValue('2'), '2');
  for (const v of ['0', '3', '19', 'auto', '', undefined, '-1', '1.5'])
    assert.equal(clampWorkerValue(v), '2', String(v));
});

// ── plan 4248: the landing-queue head takes the whole heavy-test box ────────────────────────────
// Pure-core cases with injected tickets and `now` values; one acquire() case driven by an
// injected clock so "past maxWait" is a count of polls, never a real-clock ceiling.
const headWaiting = (pid, startedWaiting, tier = 'high') => ({
  ...tiered(pid, startedWaiting, tier),
  landingHead: true,
});
const headRunning = (pid, startedWaiting, tier = 'high') => ({
  ...runningTicket(pid, startedWaiting, tier),
  landingHead: true,
});

test('plan 4248: isLandingHeadTicket is strict — only a literal true marks the head', () => {
  assert.equal(isLandingHeadTicket(headWaiting(1, T0)), true);
  for (const v of [undefined, false, 'true', 1, null]) {
    assert.equal(
      isLandingHeadTicket({ ...tiered(1, T0, 'high'), landingHead: v }),
      false,
      String(v),
    );
  }
  assert.equal(isLandingHeadTicket(null), false);
});

test('plan 4248: a RUNNING head holds both slots — no waiter is admitted beside it', () => {
  const tickets = [headRunning(1, T0 - 300), tiered(2, T0 - 200, 'high'), tiered(3, T0 - 100)];
  assert.deepEqual([...computeHolders(tickets, T0, 2, 90_000)], [1]);
  // the same shape WITHOUT the head flag admits the best waiter into the second slot (control)
  const plain = [
    runningTicket(1, T0 - 300, 'high'),
    tiered(2, T0 - 200, 'high'),
    tiered(3, T0 - 100),
  ];
  assert.deepEqual([...computeHolders(plain, T0, 2, 90_000)].sort(), [1, 2]);
});

test('plan 4248: a waiting head is awarded on the FIRST free slot, beside a running non-head job', () => {
  // S5: one free slot is enough — the head never waits for the box to empty (the still-running
  // sibling is already at the idle CPU class, plan 3226). An older medium waiter does not beat it.
  const tickets = [
    runningTicket(1, T0 - 900, 'low'),
    tiered(2, T0 - 800, 'medium'),
    headWaiting(3, T0 - 10),
  ];
  assert.deepEqual([...computeHolders(tickets, T0, 2, 90_000)].sort(), [1, 3]);
});

test('plan 4248: with two free slots a waiting head is admitted ALONE (it takes both)', () => {
  const tickets = [
    tiered(2, T0 - 800, 'high'),
    tiered(4, T0 - 700, 'medium'),
    headWaiting(3, T0 - 10),
  ];
  assert.deepEqual([...computeHolders(tickets, T0, 2, 90_000)], [3]);
});

test('plan 4248: a waiting head sorts first whatever its tier (pinned in compareWaiting)', () => {
  // A future tier change must not demote the head: even stamped `low`, it beats an older `high`.
  const tickets = [tiered(1, T0 - 900, 'high'), headWaiting(2, T0 - 10, 'low')];
  assert.deepEqual([...computeHolders(tickets, T0, 1, 90_000)], [2]);
  assert.deepEqual(
    [...tickets].sort((a, b) => compareWaiting(a, b, T0)).map((t) => t.pid),
    [2, 1],
  );
});

test('plan 4248: compareWaiting is byte-identical for non-head tickets', () => {
  const pairs = [
    [tiered(1, T0 - 300, 'low'), tiered(2, T0 - 200, 'medium')],
    [tiered(1, T0 - 300, 'high'), tiered(2, T0 - 200, 'high')],
    [tiered(1, T0 - 100, 'medium'), tiered(2, T0 - 100, 'medium')],
    [tiered(1, T0 - LOW_PROMOTE_MS, 'low'), tiered(2, T0 - 100, 'medium')],
  ];
  const legacy = (a, b) =>
    ({ high: 0, medium: 1, low: 2 })[effectiveTier(a, T0)] -
      { high: 0, medium: 1, low: 2 }[effectiveTier(b, T0)] ||
    a.startedWaiting - b.startedWaiting ||
    a.pid - b.pid;
  for (const [a, b] of pairs) {
    assert.equal(Math.sign(compareWaiting(a, b, T0)), Math.sign(legacy(a, b)));
    assert.equal(Math.sign(compareWaiting(b, a, T0)), Math.sign(legacy(b, a)));
  }
});

test('plan 4248: two tickets claiming the head — the normal order picks one, admitted alone', () => {
  const tickets = [headWaiting(7, T0 - 50), headWaiting(5, T0 - 60), tiered(9, T0 - 900, 'high')];
  assert.deepEqual([...computeHolders(tickets, T0, 2, 90_000)], [5]); // older of the two, alone
});

test("plan 4248: replay of plan 4188's queue shape — the head takes the first freed slot and nothing is admitted after it", () => {
  // Both slots held by non-head heavy runs; a medium waiter queued BEFORE the head arrives.
  const sibA = runningTicket(1, T0 - 5_000, 'medium');
  const sibB = runningTicket(2, T0 - 4_000, 'low');
  const olderWaiter = tiered(4, T0 - 3_000, 'medium');
  const head = headWaiting(5, T0 - 1_000);
  // t0: both slots busy — nobody new is admitted (never preempt).
  assert.deepEqual(
    [...computeHolders([sibA, sibB, olderWaiter, head], T0, 2, 90_000)].sort(),
    [1, 2],
  );
  // t1: sibling A finishes — the HEAD gets the freed slot, not the older waiter.
  const t1 = T0 + 60_000;
  const beat = (t, at) => ({ ...t, heartbeat: at });
  assert.deepEqual(
    [
      ...computeHolders([beat(sibB, t1), beat(olderWaiter, t1), beat(head, t1)], t1, 2, 90_000),
    ].sort(),
    [2, 5],
  );
  // t2: the head is now running (stamped) beside the still-running sibling B — the older waiter is
  // still NOT admitted, although the naive count says one slot is "free" once B finishes.
  const t2 = T0 + 120_000;
  const headRun = { ...beat(head, t2), startedRunning: t1 };
  assert.deepEqual(
    [...computeHolders([beat(sibB, t2), beat(olderWaiter, t2), headRun], t2, 2, 90_000)].sort(),
    [2, 5],
  );
  // t3: sibling B finishes too — the head alone holds the box; the waiter keeps waiting.
  const t3 = T0 + 180_000;
  assert.deepEqual(
    [...computeHolders([beat(olderWaiter, t3), { ...headRun, heartbeat: t3 }], t3, 2, 90_000)],
    [5],
  );
  // t4: the head releases — only now is the waiter admitted.
  assert.deepEqual([...computeHolders([beat(olderWaiter, t3)], t3, 2, 90_000)], [4]);
});

test('plan 4248: readTickets parses landingHead strictly (only a literal true)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-head-parse-'));
  try {
    const write = (pid, landingHead) =>
      writeFileSync(
        join(dir, `${T0}-${pid}.json`),
        JSON.stringify({ pid, startedWaiting: T0, heartbeat: T0, tier: 'high', landingHead }),
      );
    write(1, true);
    write(2, 'true');
    write(3, 1);
    write(4, false);
    const byPid = Object.fromEntries(readTickets(dir).map((t) => [t.pid, t.landingHead]));
    assert.equal(byPid[1], true);
    for (const pid of [2, 3, 4]) assert.equal(byPid[pid], undefined, `pid ${pid}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Seed a RUNNING ticket file for a simulated sibling process (fresh heartbeat against `at`).
function seedRunning(dir, pid, at) {
  const file = join(dir, `${at}-${pid}.json`);
  writeFileSync(
    file,
    JSON.stringify({ pid, startedWaiting: at, heartbeat: at, tier: 'medium', startedRunning: at }),
  );
  return file;
}

async function pollUntil(pred, { everyMs = 5, maxIterations = 4_000 } = {}) {
  for (let i = 0; i < maxIterations; i++) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return pred();
}

test('plan 4248: acquire — a head never bails on maxWait; it waits for a real slot and holds both', async () => {
  delete process.env.TEST_QUEUE_DISABLE; // a parameter here, never ambient
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-head-'));
  try {
    // An injected clock: every read advances one minute, so the poll count IS the elapsed time.
    const base = 5_000_000;
    let reads = 0;
    const now = () => base + reads++ * 60_000;
    const sibA = seedRunning(dir, 901, base - 1);
    seedRunning(dir, 902, base - 1);
    const logs = [];
    let settled = null;
    const p = acquire('land head', {
      dir,
      pid: 903,
      tier: 'high',
      landingHead: true,
      pollMs: 2,
      maxWaitMs: 5 * 60_000, // passed after ~5 polls
      headMaxWaitMs: 60 * 60_000, // the head ceiling is far off; a parameter, never ambient env
      staleMs: Number.MAX_SAFE_INTEGER, // the seeded siblings never go stale on the fake clock
      heartbeatMs: 3_600_000, // no real-timer spin; a fake-clock beat is harmless
      now,
      log: (m) => logs.push(m),
    }).then((r) => {
      settled = r;
      return r;
    });
    // Wait until the fake clock has run WELL past maxWait (20 simulated minutes).
    assert.equal(await pollUntil(() => reads > 20), true, 'the wait loop never polled');
    assert.equal(settled, null, 'the head must still be waiting past maxWaitMs — never fail-open');
    assert.ok(
      logs.some((m) => /NOT failing open/.test(m)),
      logs.join('\n'),
    );
    const [mine] = readdirSync(dir).filter((n) => /-903\.json$/.test(n));
    assert.ok(mine, 'the head ticket must still be queued');
    assert.equal(JSON.parse(readFileSync(join(dir, mine), 'utf8')).landingHead, true);
    // One sibling finishes: ONE free slot is enough for the head.
    rmSync(sibA);
    const release = await p;
    assert.equal(release.admitted, true);
    assert.equal(release.landingHead, true);
    assert.ok(
      logs.some((m) => /landing-queue head "land head" \(pid 903\) awarded .*BOTH/.test(m)),
      logs.join('\n'),
    );
    // Its stamped ticket now counts as both slots: a fresh waiter is not admitted beside it and
    // the still-running sibling.
    const tickets = readTickets(dir);
    const later = base + reads * 60_000;
    const withWaiter = [
      ...tickets,
      { pid: 904, startedWaiting: later, heartbeat: later, tier: 'high' },
    ];
    const holders = computeHolders(withWaiter, later, 2, Number.MAX_SAFE_INTEGER);
    assert.equal(holders.has(903), true);
    assert.equal(holders.has(904), false);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4248: acquire — the broken-queue-dir bail still fires for a head (and says it is the head)', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const root = mkdtempSync(join(tmpdir(), 'test-queue-head-broken-'));
  try {
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, '');
    const release = await acquire('broken head', {
      dir: join(blocker, 'queue'), // mkdir fails: the setup bail
      landingHead: true,
      log: () => {},
    });
    assert.equal(release.admitted, false);
    assert.equal(release.landingHead, true);
    release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4248: withTestSlot hands the callback landingHead alongside admitted', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-head-slot-'));
  try {
    const seen = [];
    await withTestSlot('head-slot', async (s) => seen.push(s), {
      dir,
      pollMs: 5,
      landingHead: true,
      log: () => {},
    });
    await withTestSlot('plain-slot', async (s) => seen.push(s), { dir, pollMs: 5, log: () => {} });
    assert.deepEqual(
      seen.map(({ admitted, landingHead }) => ({ admitted, landingHead })),
      [
        { admitted: true, landingHead: true },
        { admitted: true, landingHead: false },
      ],
    );
    // an ordinary ticket's on-disk shape is unchanged: no landingHead key is written for it
    const d2 = mkdtempSync(join(tmpdir(), 'test-queue-head-shape-'));
    try {
      const r = await acquire('plain', { dir: d2, pollMs: 5, pid: 55, log: () => {} });
      const [name] = readdirSync(d2).filter((n) => /-55\.json$/.test(n));
      assert.equal('landingHead' in JSON.parse(readFileSync(join(d2, name), 'utf8')), false);
      r();
    } finally {
      rmSync(d2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── plan 4248 T3: the whole-box budget ──────────────────────────────────────────────────────────
const BOX = { TEST_QUEUE_CONCURRENCY: '2', VETAPP_CPU_CAP_PERCENT: '90' }; // 20 cpu -> 9 per slot

test('plan 4248 T3: under TEST_QUEUE_WHOLE_BOX=1 both axes divide by 1', () => {
  assert.equal(WHOLE_BOX_ENV, 'TEST_QUEUE_WHOLE_BOX');
  const head = { ...BOX, [WHOLE_BOX_ENV]: '1' };
  const budget = { perWorkerPeakBytes: FIXTURE_PEAK_BYTES, controllerPeakBytes: 0 };
  // memory binds: the whole 25.17 GB pool / 3.66 GB -> 6, below the whole-box CPU budget of 18
  const mem = perSlotWorkerBudgetDetail(20, head, { freemem: () => 25_170_000_000, budget });
  assert.equal(mem.cpuBudget, 18);
  assert.equal(mem.memoryShareBytes, 25_170_000_000);
  assert.equal(mem.memoryBudget, 6);
  assert.equal(mem.workers, 6);
  assert.equal(mem.binding, 'whole-box-memory');
  assert.equal(mem.divisorSource, 'max-single');
  // CPU binds: an ample pool
  const cpu = perSlotWorkerBudgetDetail(20, head, { freemem: () => 200_000_000_000, budget });
  assert.equal(cpu.workers, 18);
  assert.equal(cpu.binding, 'whole-box-cpu');
  // memory axis off: still whole-box on CPU
  const off = perSlotWorkerBudgetDetail(20, head, CPU_ONLY);
  assert.equal(off.workers, 18);
  assert.equal(off.binding, 'whole-box-cpu');
  assert.equal(off.divisorSource, null);
  // the budget never returns 0 (no admission floor, plan 1750)
  assert.equal(perSlotWorkerBudget(20, head, { freemem: () => 1, budget }), 1);
});

test('plan 4248 T3: whole-box is checked BEFORE fail-open — a head that fail-opened is not clamped', () => {
  const both = { ...BOX, [WHOLE_BOX_ENV]: '1', [FAIL_OPEN_ENV]: '1' };
  const d = perSlotWorkerBudgetDetail(20, both, { freemem: () => 200_000_000_000, budget: null });
  assert.equal(d.workers, 18);
  assert.equal(d.binding, 'whole-box-cpu');
  // a non-head fail-open run is still clamped (plan 4236 unchanged)
  const clamped = perSlotWorkerBudgetDetail(20, { ...BOX, [FAIL_OPEN_ENV]: '1' }, CPU_ONLY);
  assert.equal(clamped.workers, FAIL_OPEN_CONCURRENCY);
  assert.equal(clamped.binding, 'fail-open');
  // only the literal '1' turns it on
  assert.equal(perSlotWorkerBudget(20, { ...BOX, [WHOLE_BOX_ENV]: 'true' }, CPU_ONLY), 9);
});

test("plan 4248 T3: a non-head run's budget is unchanged for the same inputs (regression pin)", () => {
  const budget = { perWorkerPeakBytes: FIXTURE_PEAK_BYTES, controllerPeakBytes: 0 };
  // The 4188 numbers: 25.17 GB free -> share 12.585 GB / 3.66 GB -> 3; 13 GB -> 1; CPU 9.
  const at25 = perSlotWorkerBudgetDetail(20, BOX, { freemem: () => 25_170_000_000, budget });
  assert.deepEqual(
    {
      workers: at25.workers,
      cpuBudget: at25.cpuBudget,
      memoryBudget: at25.memoryBudget,
      binding: at25.binding,
      perWorkerPeakBytes: at25.perWorkerPeakBytes,
      controllerPeakBytes: at25.controllerPeakBytes,
      freeBytes: at25.freeBytes,
      memoryShareBytes: at25.memoryShareBytes,
    },
    {
      workers: 3,
      cpuBudget: 9,
      memoryBudget: 3,
      binding: 'memory',
      perWorkerPeakBytes: FIXTURE_PEAK_BYTES,
      controllerPeakBytes: 0,
      freeBytes: 25_170_000_000,
      memoryShareBytes: 12_585_000_000,
    },
  );
  assert.equal(perSlotWorkerBudget(20, BOX, { freemem: () => 13_000_000_000, budget }), 1);
  // with a controller term, exactly the plan-3954 formula
  const withCtl = { perWorkerPeakBytes: FIXTURE_PEAK_BYTES, controllerPeakBytes: 500_000_000 };
  const d = perSlotWorkerBudgetDetail(20, BOX, { freemem: () => 25_170_000_000, budget: withCtl });
  assert.equal(d.controllerPeakBytes, 500_000_000);
  assert.equal(
    d.memoryBudget,
    Math.max(1, Math.floor((12_585_000_000 - 500_000_000) / FIXTURE_PEAK_BYTES)),
  );
});

// Review fix (plan 4248): `perWorkerAggregateBytes` is WORKER-ONLY, so the controller's own peak
// is charged as an ADDITIONAL fixed term on the aggregate branch too — never folded in, never 0.
test('plan 4248 T4: the memory axis charges the aggregate figure when the budget carries one, plus the controller term', () => {
  const aggregate = {
    perWorkerPeakBytes: FIXTURE_PEAK_BYTES,
    controllerPeakBytes: 500_000_000,
    perWorkerAggregateBytes: 1_500_000_000,
  };
  const d = perSlotWorkerBudgetDetail(20, BOX, {
    freemem: () => 25_170_000_000,
    budget: aggregate,
  });
  assert.equal(d.divisorSource, 'aggregate');
  assert.equal(d.perWorkerPeakBytes, 1_500_000_000); // the per-worker CHARGE actually used
  assert.equal(d.controllerPeakBytes, 500_000_000); // an ADDITIONAL fixed term, not folded in
  assert.equal(
    d.memoryBudget,
    Math.floor((12_585_000_000 - 500_000_000) / 1_500_000_000), // 8
  );
  assert.equal(d.workers, 8);
});

// ── plan 4248 (orchestrator decision S11): the head's OWN wait ceiling ──────────────────────────
test('plan 4248 (S11): HEAD_MAX_WAIT_MS is 65 min, above MAX_WAIT_MS, env-overridable', () => {
  assert.equal(HEAD_MAX_WAIT_MS, 65 * 60_000);
  assert.ok(
    HEAD_MAX_WAIT_MS > MAX_WAIT_MS,
    'the head must never fail open sooner than an ordinary waiter',
  );
  assert.equal(resolveHeadMaxWaitMs({}), HEAD_MAX_WAIT_MS);
  assert.equal(resolveHeadMaxWaitMs({ TEST_QUEUE_HEAD_MAX_WAIT_MS: 'junk' }), HEAD_MAX_WAIT_MS);
  // A head override ABOVE the (default) ordinary ceiling resolves to itself, unaffected.
  assert.equal(
    resolveHeadMaxWaitMs({ TEST_QUEUE_HEAD_MAX_WAIT_MS: String(90 * 60_000) }),
    90 * 60_000,
  );
});

// Review fix (plan 4248): a head override BELOW the ordinary ceiling actually in force must be
// forced UP to that ceiling, never returned as-is — the exact inversion HEAD_MAX_WAIT_MS >
// MAX_WAIT_MS exists to prevent. Before this fix `resolveHeadMaxWaitMs({ TEST_QUEUE_HEAD_MAX_WAIT_MS:
// '90000' })` returned exactly 90_000 even though the ordinary ceiling (unset here, so the 20-min
// default) is far higher — a head could then fail open sooner than an ordinary waiter would.
test('plan 4248 review fix: resolveHeadMaxWaitMs never resolves below the ordinary ceiling in force', () => {
  // Head override (90s) far below the default ordinary ceiling (20 min) -> forced up to MAX_WAIT_MS.
  assert.equal(resolveHeadMaxWaitMs({ TEST_QUEUE_HEAD_MAX_WAIT_MS: '90000' }), MAX_WAIT_MS);
  // Both overridden, head still below the ordinary ceiling actually in force -> forced up to it.
  assert.equal(
    resolveHeadMaxWaitMs({
      TEST_QUEUE_MAX_WAIT_MS: '5000000',
      TEST_QUEUE_HEAD_MAX_WAIT_MS: '90000',
    }),
    5_000_000,
  );
  // Both overridden, head already above the ordinary ceiling -> unaffected (byte-identical to the
  // pre-fix behaviour in the non-inverted case; this exact pair is also asserted against
  // slotAdmissionBackstopMs below).
  assert.equal(
    resolveHeadMaxWaitMs({
      TEST_QUEUE_MAX_WAIT_MS: '5000',
      TEST_QUEUE_HEAD_MAX_WAIT_MS: '90000',
    }),
    90_000,
  );
});

test('plan 4248 (S11): a head that reaches its own ceiling fails open — released, admitted:false, still the head', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-head-ceiling-'));
  try {
    const base = 7_000_000;
    let reads = 0;
    const now = () => base + reads++ * 60_000; // one simulated minute per clock read
    seedRunning(dir, 911, base - 1);
    seedRunning(dir, 912, base - 1);
    const logs = [];
    const release = await acquire('wedged-sibling head', {
      dir,
      pid: 913,
      landingHead: true,
      pollMs: 2,
      maxWaitMs: 2 * 60_000,
      headMaxWaitMs: 10 * 60_000,
      staleMs: Number.MAX_SAFE_INTEGER, // the "wedged" siblings keep looking alive
      heartbeatMs: 3_600_000,
      now,
      log: (m) => logs.push(m),
    });
    assert.equal(release.admitted, false, 'past the head ceiling the head fails open');
    assert.equal(release.landingHead, true, 'the runner still sees the head — so it never clamps');
    assert.ok(
      logs.some((m) => /NOT failing open/.test(m)),
      'it first waited past maxWaitMs',
    );
    assert.ok(
      logs.some((m) => /10 min \(the head ceiling\)/.test(m)),
      logs.join(' | '),
    );
    assert.equal(
      readdirSync(dir).some((n) => /-913\.json$/.test(n)),
      false,
      'the failed-open head ticket is released, like every bail',
    );
    // it bailed at the head ceiling, not the ordinary one: > 10 simulated minutes elapsed
    assert.ok(reads > 10, `bailed after ${reads} simulated minutes`);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review fix (plan 4248): acquire() itself must not trust an inverted opts pair — a caller (a
// fixture, or a future call site) that passes `headMaxWaitMs` BELOW `maxWaitMs` must still get the
// effective ceiling forced up to `maxWaitMs`, mirroring resolveHeadMaxWaitMs's own env-path guard.
test('plan 4248 review fix: acquire forces the effective head ceiling up when an opts pair would invert it', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-head-inverted-opts-'));
  try {
    const base = 9_000_000;
    let reads = 0;
    const now = () => base + reads++ * 60_000; // one simulated minute per clock read
    seedRunning(dir, 931, base - 1);
    seedRunning(dir, 932, base - 1);
    const logs = [];
    let settled = null;
    const p = acquire('inverted-opts head', {
      dir,
      pid: 933,
      landingHead: true,
      pollMs: 2,
      maxWaitMs: 5 * 60_000,
      headMaxWaitMs: 2 * 60_000, // inverted: BELOW maxWaitMs — must be forced up to 5 min, not
      // trusted as the real ceiling.
      staleMs: Number.MAX_SAFE_INTEGER, // the seeded siblings never go stale on the fake clock
      heartbeatMs: 3_600_000,
      now,
      log: (m) => logs.push(m),
    }).then((r) => {
      settled = r;
      return r;
    });
    // Past the inverted 2-min value but still short of the forced-up 5-min ceiling: must still be
    // waiting, never bailed.
    assert.equal(await pollUntil(() => reads > 3), true, 'the wait loop never polled');
    assert.equal(settled, null, 'must still be waiting past the inverted headMaxWaitMs value');
    // Past the forced-up 5-min ceiling: now it bails, citing the head ceiling — never the ordinary
    // 2-min value the inverted opts pair tried to supply.
    const release = await p;
    assert.equal(release.admitted, false, 'eventually fails open once past the forced-up ceiling');
    assert.equal(release.landingHead, true);
    assert.ok(reads > 5, `bailed after ${reads} simulated minutes, not ~2`);
    assert.ok(
      logs.some((m) => /5 min \(the head ceiling\)/.test(m)),
      logs.join(' | '),
    );
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4248 (S11): slotAdmissionBackstopMs — head gets the head ceiling + grace, others unchanged', () => {
  // non-head: the live-holder ceiling + grace since plan 4249 T2 (with and without the options bag)
  const ordinary = resolveLiveHolderMaxWaitMs({}) + SLOT_ADMISSION_GRACE_MS;
  assert.equal(slotAdmissionBackstopMs({}), ordinary);
  assert.equal(slotAdmissionBackstopMs({}, { landingHead: false }), ordinary);
  assert.equal(slotAdmissionBackstopMs({ TEST_QUEUE_MAX_WAIT_MS: '5000' }, {}), ordinary);
  // head: the head ceiling, not the ordinary one
  assert.equal(
    slotAdmissionBackstopMs({}, { landingHead: true }),
    HEAD_MAX_WAIT_MS + SLOT_ADMISSION_GRACE_MS,
  );
  assert.equal(
    slotAdmissionBackstopMs(
      { TEST_QUEUE_MAX_WAIT_MS: '5000', TEST_QUEUE_HEAD_MAX_WAIT_MS: '90000' },
      { landingHead: true },
    ),
    90_000 + SLOT_ADMISSION_GRACE_MS,
  );
  // a non-literal-true flag takes the ordinary branch; since plan 4249 T2 the ordinary ceiling IS
  // the head ceiling, so the two branches deliberately yield the same value (pinned, so a future
  // split of the two ceilings has to decide this again rather than drift).
  assert.equal(slotAdmissionBackstopMs({}, { landingHead: 'true' }), ordinary);
  assert.equal(slotAdmissionBackstopMs({}, { landingHead: true }), ordinary);
});

// ── plan 4249 T2 (decision S6): the live-holder wait ────────────────────────────────────────────
// Every test below injects the clock (one simulated minute per read) and the liveness probe's two
// seams (`_pidAlive`, `_startToken`) — no real process is probed, no real timer bounds an
// assertion (the ambient-load rule). The real timers here only yield the event loop between polls.

// A RUNNING sibling ticket on THIS host carrying a start-time token, the shape a post-4249 holder
// writes after its stamp. `extra` overrides any field (host, startToken) for the negative cases.
function seedLiveRunning(dir, pid, at, extra = {}) {
  const file = join(dir, `${at}-${pid}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      pid,
      host: hostname(),
      startedWaiting: at,
      heartbeat: at,
      tier: 'medium',
      startedRunning: at,
      startToken: `tok-${pid}`,
      ...extra,
    }),
  );
  return file;
}

// A probe over fake seams: `alive` maps pid → pidAlive answer, `tokens` pid → CURRENT OS token.
// Counts identity reads so the cache and the probe-only-past-maxWait rule are observable.
// `now` / `staleMs` are the token-less heartbeat window; the defaults never read a heartbeat as
// stale (like liveWaitOpts' staleMs), so a test that exercises staleness passes both explicitly.
function fakeProbe({
  alive = {},
  tokens = {},
  now = () => T0,
  staleMs = Number.MAX_SAFE_INTEGER,
} = {}) {
  const calls = { alive: 0, token: 0 };
  const probe = makeHolderLivenessProbe({
    now,
    staleMs,
    _pidAlive: (pid) => {
      calls.alive++;
      return pid in alive ? alive[pid] : true;
    },
    _startToken: (pid) => {
      calls.token++;
      return pid in tokens ? tokens[pid] : `tok-${pid}`;
    },
  });
  return { probe, calls };
}

// Shared acquire options: an injected per-read-minute clock, heartbeats that never go stale on it.
function liveWaitOpts(dir, base, extra = {}) {
  const state = { reads: 0 };
  const logs = [];
  const opts = {
    dir,
    pollMs: 2,
    maxWaitMs: 5 * 60_000,
    headMaxWaitMs: 600 * 60_000, // the live ceiling defaults to this; far off unless a test lowers it
    staleMs: Number.MAX_SAFE_INTEGER,
    heartbeatMs: 3_600_000,
    now: () => base + state.reads++ * 60_000,
    log: (m) => logs.push(m),
    ...extra,
  };
  return { opts, state, logs };
}

test('plan 4249 T2: the live-holder ceiling is the head ceiling — above MAX_WAIT_MS, never above the head', () => {
  assert.equal(resolveLiveHolderMaxWaitMs({}), resolveHeadMaxWaitMs({}));
  assert.equal(resolveLiveHolderMaxWaitMs({}), HEAD_MAX_WAIT_MS);
  assert.ok(resolveLiveHolderMaxWaitMs({}) > MAX_WAIT_MS);
  assert.ok(
    LOW_PROMOTE_MS < MAX_WAIT_MS,
    'the starvation guard still sits below the ordinary ceiling',
  );
  for (const env of [
    { TEST_QUEUE_MAX_WAIT_MS: String(90 * 60_000) },
    { TEST_QUEUE_HEAD_MAX_WAIT_MS: '90000' },
    { TEST_QUEUE_HEAD_MAX_WAIT_MS: String(80 * 60_000) },
  ]) {
    const live = resolveLiveHolderMaxWaitMs(env);
    assert.ok(live >= resolveOrdinaryMaxWaitMs(env), JSON.stringify(env));
    assert.ok(live <= resolveHeadMaxWaitMs(env), JSON.stringify(env));
  }
});

// Review fix (plan 4249 r2, D-A): the two CEILING env vars take the strict grammar the pre-push
// hook's shell parser uses (the cross-language lockstep itself is pinned in
// scripts/pre-push-orphan-bound-coverage.test.mjs); envInt, for every other var, is unchanged.
test('plan 4249 r2: parseCeilingMs — digits only, leading zeros stripped, 1-12 digits, > 0, else the default', () => {
  const D = 123;
  for (const [raw, want] of [
    ['7200000', 7_200_000],
    ['0007200000', 7_200_000],
    ['999999999999', 999_999_999_999],
    ['0000000000000001', 1],
    ['7200000x', D],
    ['7200000ms', D],
    [' 7200000', D],
    ['7200000 ', D],
    ['+7200000', D],
    ['7.2e6', D],
    ['-5', D],
    ['0', D],
    ['000', D],
    ['1000000000000', D], // 13 digits
    ['', D],
    [undefined, D],
  ]) {
    assert.equal(parseCeilingMs(raw, D), want, JSON.stringify(raw));
  }
  // both ceilings go through it; envInt's looser parseInt no longer reaches them
  assert.equal(resolveOrdinaryMaxWaitMs({ TEST_QUEUE_MAX_WAIT_MS: '5400000ms' }), MAX_WAIT_MS);
  assert.equal(resolveHeadMaxWaitMs({ TEST_QUEUE_HEAD_MAX_WAIT_MS: '7200000x' }), HEAD_MAX_WAIT_MS);
  assert.equal(resolveHeadMaxWaitMs({ TEST_QUEUE_HEAD_MAX_WAIT_MS: '7200000' }), 7_200_000);
  assert.equal(envInt('TEST_QUEUE_CONCURRENCY', 2, { TEST_QUEUE_CONCURRENCY: '3x' }), 3);
});

test('plan 4249 T2: makeHolderLivenessProbe — LIVE / DEAD / RECYCLED / UNPROVEN', () => {
  const t = (pid, startToken) => ({ pid, startToken });
  const { probe } = fakeProbe({
    alive: { 2: false, 5: null },
    tokens: { 3: 'someone-else', 4: null },
  });
  assert.equal(probe(t(1, 'tok-1')), 'LIVE');
  assert.equal(probe(t(2, 'tok-2')), 'DEAD', 'pid gone (ESRCH)');
  assert.equal(probe(t(3, 'tok-3')), 'RECYCLED', 'alive, but a stranger inherited the pid');
  assert.equal(probe(t(4, 'tok-4')), 'UNPROVEN', 'the current token is unreadable');
  assert.equal(probe(t(5, 'tok-5')), 'UNPROVEN', 'pidAlive itself could not prove anything');
});

// Review fix (plan 4249 r1, a37b56): holders started from a worktree cut before plan 4249 run the
// OLD test-queue.mjs and write no token; a token-less holder is live on pid alive + fresh heartbeat.
test('plan 4249 r1 a37b56: a token-less holder is LIVE on pid alive + fresh heartbeat; the token stays the stronger proof', () => {
  const staleMs = 90_000;
  const now = T0 + 1_000_000;
  const fresh = now - staleMs; // exactly at the boundary is still live (isLiveTicket)
  const stale = now - staleMs - 1;
  const { probe, calls } = fakeProbe({
    alive: { 2: false, 5: null, 3: true },
    tokens: { 3: 'someone-else' },
    now: () => now,
    staleMs,
  });
  const t = (pid, startToken, heartbeat) => ({ pid, startToken, heartbeat });
  assert.equal(probe(t(1, undefined, fresh)), 'LIVE', 'legacy holder: alive + fresh heartbeat');
  assert.equal(probe(t(1, '', fresh)), 'LIVE', 'an empty token is no token');
  assert.equal(probe(t(1, undefined, stale)), 'UNPROVEN', 'alive, but its heartbeat is stale');
  assert.equal(probe(t(1, undefined, undefined)), 'UNPROVEN', 'no heartbeat at all');
  assert.equal(probe(t(2, undefined, fresh)), 'DEAD', 'missing token + dead pid is dead');
  assert.equal(probe(t(5, undefined, fresh)), 'UNPROVEN', 'a failed pid probe stays unproven');
  assert.equal(calls.token, 0, 'a token-less ticket never pays the identity read');
  // a ticket that HAS a token is judged by it — a mismatch is a recycled pid, fresh heartbeat or not
  assert.equal(probe(t(3, 'tok-3', fresh)), 'RECYCLED');
});

test('plan 4249 T2: the identity verdict is cached per (host, pid, token); pidAlive is re-checked every call', () => {
  const alive = { 7: true };
  const { probe, calls } = fakeProbe({ alive });
  for (let i = 0; i < 5; i++) assert.equal(probe({ pid: 7, startToken: 'tok-7' }), 'LIVE');
  assert.equal(calls.token, 1, 'one identity read (on win32: one PowerShell spawn), then cached');
  assert.equal(calls.alive, 5, 'the cheap no-signal kill runs every poll');
  alive[7] = false; // the holder dies: caught on the very next poll despite the cached SAME
  assert.equal(probe({ pid: 7, startToken: 'tok-7' }), 'DEAD');
  // a different recorded token is a different key — never served from the other entry's cache
  assert.equal(probe({ pid: 8, startToken: 'tok-8' }), 'LIVE');
  assert.equal(calls.token, 2);
  // an UNPROVEN identity is NOT cached (it may be a transient probe failure)
  const tokens = { 9: null };
  const p2 = fakeProbe({ tokens });
  assert.equal(p2.probe({ pid: 9, startToken: 'tok-9' }), 'UNPROVEN');
  tokens[9] = 'tok-9';
  assert.equal(p2.probe({ pid: 9, startToken: 'tok-9' }), 'LIVE');
});

test('plan 4249 T2: slotHoldersProvedLive — cross-host by heartbeat, unstamped awardee live, legacy on pid + heartbeat', () => {
  const host = 'this-box';
  const run = (pid, extra = {}) => ({
    pid,
    host,
    startedWaiting: T0,
    heartbeat: T0,
    startedRunning: T0,
    startToken: `tok-${pid}`,
    ...extra,
  });
  const probeAll = (verdict) => () => verdict;
  // holder sets are computeHolderKeys-shaped: (host, pid) keys, never bare pids (plan 4249 r2)
  const keys = (...pids) => new Set(pids.map((pid) => holderKey({ host, pid })));
  // two live same-host holders
  const both = [run(1), run(2), { pid: 3, host, startedWaiting: T0 + 1, heartbeat: T0 }];
  assert.deepEqual(
    slotHoldersProvedLive(both, keys(1, 2), { selfPid: 3, host, probe: probeAll('LIVE') }),
    { live: true, pids: [1, 2] },
  );
  // one dead → names it
  const { probe } = fakeProbe({ alive: { 2: false } });
  assert.deepEqual(slotHoldersProvedLive(both, keys(1, 2), { selfPid: 3, host, probe }), {
    live: false,
    pid: 2,
    verdict: 'DEAD',
  });
  // a cross-host holder is live on its (already fresh) heartbeat — its pid is never probed
  let probed = 0;
  const counting = () => {
    probed++;
    return 'DEAD';
  };
  const foreign = [run(1, { host: 'other-box' })];
  assert.equal(
    slotHoldersProvedLive(foreign, new Set(foreign.map(holderKey)), {
      selfPid: 3,
      host,
      probe: counting,
    }).live,
    true,
  );
  assert.equal(probed, 0);
  // an awarded-but-unstamped waiter is live for this poll; the waiter itself is never judged
  const unstamped = [{ pid: 4, host, startedWaiting: T0, heartbeat: T0 }];
  assert.equal(
    slotHoldersProvedLive(unstamped, keys(4, 3), { selfPid: 3, host, probe: counting }).live,
    true,
  );
  assert.equal(probed, 0);
  // a legacy ticket with no host and no token is judged as same-host: live on pid alive + its
  // (holder-fresh) heartbeat (review fix a37b56), dead when its pid is gone
  const legacy = [{ pid: 5, startedWaiting: T0, heartbeat: T0, startedRunning: T0 }];
  assert.deepEqual(
    slotHoldersProvedLive(legacy, new Set(legacy.map(holderKey)), {
      selfPid: 3,
      host,
      probe: fakeProbe().probe,
    }),
    { live: true, pids: [5] },
  );
  assert.deepEqual(
    slotHoldersProvedLive(legacy, new Set(legacy.map(holderKey)), {
      selfPid: 3,
      host,
      probe: fakeProbe({ alive: { 5: false } }).probe,
    }),
    { live: false, pid: 5, verdict: 'DEAD' },
  );
});

// ── review fix, plan 4249 r2 (f9146e): holder identity is (host, pid), never the pid alone ──────
// TEST_QUEUE_DIR can be a path several hosts share, and a pid is unique on ONE host only.
test('plan 4249 r2 f9146e: computeHolderKeys — a same-pid waiter on another host is NOT the running holder', () => {
  const running = (pid, host) => ({
    pid,
    host,
    startedWaiting: T0,
    heartbeat: T0,
    startedRunning: T0,
  });
  const tickets = [
    running(42, 'box-a'),
    running(7, 'box-a'),
    { pid: 42, host: 'box-b', startedWaiting: T0 + 1, heartbeat: T0 },
  ];
  // the pid view (status display only) cannot tell them apart — that is exactly why admission
  // never reads it
  assert.ok(computeHolders(tickets, T0, 2, 90_000).has(42));
  const held = computeHolderKeys(tickets, T0, 2, 90_000);
  assert.ok(held.has(holderKey({ host: 'box-a', pid: 42 })), 'the running holder holds');
  assert.equal(held.has(holderKey({ host: 'box-b', pid: 42 })), false, 'the waiter does not');
  assert.equal(held.size, 2);
  // a legacy host-less ticket is its own identity, never a host-stamped one's
  assert.notEqual(holderKey({ pid: 42 }), holderKey({ host: 'box-a', pid: 42 }));
  // and no hostname content can forge another (host, pid) pair
  assert.notEqual(holderKey({ host: 'a:1', pid: 2 }), holderKey({ host: 'a', pid: 12 }));
});

// plan 4249 r3: the host tie-break is plain code-unit order. 'a' vs 'B' is a pair where locale
// collation (a < B) and code units ('B' = 66 < 'a' = 97) disagree, so under localeCompare the
// winner depended on the process's ICU locale; every process must now pick box 'B'.
test('plan 4249 r3: the host tie-break is locale-independent code-unit order', () => {
  assert.equal(compareCodeUnits('B', 'a'), -1);
  assert.equal(compareCodeUnits('a', 'B'), 1);
  assert.equal(compareCodeUnits('box', 'box'), 0);
  const tied = (host) => ({ pid: 42, host, startedWaiting: T0 - 100, heartbeat: T0 });
  const a = tied('a');
  const b = tied('B');
  assert.ok(compareWaiting(b, a, T0) < 0, 'B sorts before a');
  assert.ok(compareWaiting(a, b, T0) > 0, 'and the comparison is antisymmetric');
  const held = computeHolderKeys([a, b], T0, 1, 90_000);
  assert.deepEqual([...held], [holderKey(b)], 'one free slot goes to host B in every process');
});

test('plan 4249 r2 f9146e: slotHoldersProvedLive — a same-pid holder on another host (or host-less) is judged, never skipped as self', () => {
  const host = 'this-box';
  const run = (extra) => ({
    pid: 3,
    startedWaiting: T0,
    heartbeat: T0,
    startedRunning: T0,
    ...extra,
  });
  // a RUNNING holder on another host with the waiter's own pid: live on its heartbeat, and named
  const foreign = [run({ host: 'other-box' })];
  assert.deepEqual(
    slotHoldersProvedLive(foreign, new Set(foreign.map(holderKey)), {
      selfPid: 3,
      host,
      probe: () => {
        throw new Error('a cross-host holder is never probed locally');
      },
    }),
    { live: true, pids: [3] },
  );
  // a host-less (legacy) holder with the waiter's pid is judged as same-host — probed, and a dead
  // one fails the proof instead of being skipped as the waiter itself
  const legacy = [run({})];
  assert.deepEqual(
    slotHoldersProvedLive(legacy, new Set(legacy.map(holderKey)), {
      selfPid: 3,
      host,
      probe: () => 'DEAD',
    }),
    { live: false, pid: 3, verdict: 'DEAD' },
  );
});

test('plan 4249 r2 f9146e: the identity verdict cache is keyed by (host, pid, token) — never shared across hosts', () => {
  const { probe, calls } = fakeProbe();
  assert.equal(probe({ host: 'box-a', pid: 7, startToken: 'tok-7' }), 'LIVE');
  assert.equal(probe({ host: 'box-a', pid: 7, startToken: 'tok-7' }), 'LIVE');
  assert.equal(calls.token, 1, 'same (host, pid, token): cached');
  assert.equal(probe({ host: 'box-b', pid: 7, startToken: 'tok-7' }), 'LIVE');
  assert.equal(calls.token, 2, 'another host with the same pid + token is its own cache entry');
});

test("plan 4249 r2 f9146e: acquire — a RUNNING holder on another host with this waiter's pid never admits it", async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-cross-host-pid-'));
  try {
    const base = 17_000_000;
    // both slots held: one by a same-host holder, one by a holder on ANOTHER host that happens to
    // share this waiter's pid. Before the fix `holders.has(pid)` admitted the waiter at once, a
    // third heavy run beside two live ones.
    seedLiveRunning(dir, 994, base - 1, { host: 'other-box' });
    seedLiveRunning(dir, 995, base - 1);
    const { probe } = fakeProbe();
    const { opts, state, logs } = liveWaitOpts(dir, base, {
      pid: 994,
      concurrency: 2,
      holderLiveness: probe,
      maxWaitMs: 2 * 60_000,
      headMaxWaitMs: 5 * 60_000,
    });
    const release = await acquire('same pid, other host', opts);
    assert.equal(release.admitted, false, "never awarded the other host's slot");
    assert.ok(state.reads > 5, `it waited to the live-holder ceiling: ${state.reads}`);
    assert.ok(
      logs.some((m) => /the live-holder ceiling/.test(m)),
      logs.join('\n'),
    );
    assert.equal(
      logs.some((m) => /slot acquired/.test(m)),
      false,
      'no slot was ever acquired',
    );
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 T2: readTickets parses startToken strictly (only a non-empty string)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-token-parse-'));
  try {
    const write = (pid, startToken) =>
      writeFileSync(
        join(dir, `${T0}-${pid}.json`),
        JSON.stringify({ pid, startedWaiting: T0, heartbeat: T0, startedRunning: T0, startToken }),
      );
    write(1, '133700000000000000');
    write(2, '');
    write(3, 12345);
    write(4, null);
    const byPid = Object.fromEntries(readTickets(dir).map((t) => [t.pid, t.startToken]));
    assert.equal(byPid[1], '133700000000000000');
    for (const pid of [2, 3, 4]) assert.equal(byPid[pid], undefined, `pid ${pid}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 T2: an awarded ticket records its start token after the stamp; an injected pid records none', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-token-write-'));
  try {
    const r1 = await acquire('with-token', {
      dir,
      pid: 61,
      startToken: 'tok-61',
      pollMs: 2,
      log: () => {},
    });
    const r2 = await acquire('no-token', { dir, pid: 62, pollMs: 2, log: () => {} });
    const byPid = Object.fromEntries(readTickets(dir).map((t) => [t.pid, t]));
    assert.equal(byPid[61].startToken, 'tok-61');
    assert.equal(Number.isFinite(byPid[61].startedRunning), true);
    assert.equal(byPid[62].startToken, undefined, 'an injected pid is not this process — no token');
    r1();
    r2();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 T2 (a): two live, heartbeating holders — a third waiter past maxWait keeps waiting, then takes the freed slot', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-wait-'));
  try {
    const base = 11_000_000;
    const sibA = seedLiveRunning(dir, 941, base - 1);
    seedLiveRunning(dir, 942, base - 1);
    const { probe, calls } = fakeProbe();
    const { opts, state, logs } = liveWaitOpts(dir, base, { pid: 943, holderLiveness: probe });
    let settled = null;
    const p = acquire('third battery', opts).then((r) => {
      settled = r;
      return r;
    });
    assert.equal(await pollUntil(() => state.reads > 20), true, 'the wait loop never polled');
    assert.equal(settled, null, 'behind two provably-live holders the waiter must NOT fail open');
    assert.ok(
      logs.some((m) =>
        /every slot holder is provably live \(pid 941, 942\) — NOT failing open/.test(m),
      ),
      logs.join('\n'),
    );
    assert.equal(logs.filter((m) => /FAIL-OPEN/.test(m)).length, 0, logs.join('\n'));
    assert.equal(calls.token, 2, 'one identity read per holder, cached across every later poll');
    rmSync(sibA); // one battery finishes → a real slot
    const release = await p;
    assert.equal(release.admitted, true, 'it ran in a REAL slot, not fail-open');
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 T2: the probe is never paid before maxWait', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-noprobe-'));
  try {
    const base = 12_000_000;
    const sibA = seedLiveRunning(dir, 951, base - 1);
    seedLiveRunning(dir, 952, base - 1);
    const { probe, calls } = fakeProbe();
    const { opts, state } = liveWaitOpts(dir, base, {
      pid: 953,
      holderLiveness: probe,
      maxWaitMs: 1_000 * 60_000, // far beyond anything this test simulates
    });
    const p = acquire('patient', opts);
    assert.equal(await pollUntil(() => state.reads > 10), true);
    assert.equal(calls.alive + calls.token, 0, 'no liveness probe on the ordinary wait path');
    rmSync(sibA);
    (await p)();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 T2 (b): one holder DEAD (pid gone) — the fail-open fires at maxWait exactly as before', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-dead-'));
  try {
    const base = 13_000_000;
    seedLiveRunning(dir, 961, base - 1);
    seedLiveRunning(dir, 962, base - 1);
    const { probe } = fakeProbe({ alive: { 962: false } });
    const { opts, state, logs } = liveWaitOpts(dir, base, { pid: 963, holderLiveness: probe });
    const release = await acquire('behind a dead holder', opts);
    assert.equal(release.admitted, false, 'fail-open, as before');
    assert.ok(
      state.reads <= 8,
      `bailed at the ordinary ceiling (~5 simulated min), not later: ${state.reads}`,
    );
    assert.ok(
      logs.some((m) => /waited 5 min .*FAIL-OPEN.*pid 962 is not provably live \(DEAD\)/.test(m)),
      logs.join('\n'),
    );
    assert.equal(
      readdirSync(dir).some((n) => /-963\.json$/.test(n)),
      false,
      'the failed-open ticket is released',
    );
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 T2 (c): a RECYCLED pid (alive, token mismatch) counts as dead — fail-open at maxWait', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-recycled-'));
  try {
    const base = 14_000_000;
    seedLiveRunning(dir, 971, base - 1);
    seedLiveRunning(dir, 972, base - 1);
    const { probe } = fakeProbe({ tokens: { 971: 'a-later-process' } }); // 971 probes ALIVE
    const { opts, state, logs } = liveWaitOpts(dir, base, { pid: 973, holderLiveness: probe });
    const release = await acquire('behind a recycled pid', opts);
    assert.equal(release.admitted, false);
    assert.ok(state.reads <= 8, `bailed at the ordinary ceiling: ${state.reads}`);
    assert.ok(
      logs.some((m) => /pid 971 is not provably live \(RECYCLED\)/.test(m)),
      logs.join('\n'),
    );
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 r1 a37b56: a token-less holder (pre-4249 worktree) that is alive and heartbeating keeps the waiter waiting', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-legacy-'));
  try {
    const base = 15_000_000;
    seedLiveRunning(dir, 981, base - 1);
    const legacy = seedLiveRunning(dir, 982, base - 1, { startToken: undefined });
    const { probe } = fakeProbe();
    const { opts, state, logs } = liveWaitOpts(dir, base, { pid: 983, holderLiveness: probe });
    let settled = null;
    const p = acquire('behind a legacy holder', opts).then((r) => {
      settled = r;
      return r;
    });
    assert.equal(await pollUntil(() => state.reads > 20), true, 'the wait loop never polled');
    assert.equal(settled, null, 'a live token-less holder must NOT fail the waiter open');
    assert.ok(
      logs.some((m) => /every slot holder is provably live \(pid 981, 982\)/.test(m)),
      logs.join('\n'),
    );
    rmSync(legacy); // the legacy battery finishes → a real slot
    const release = await p;
    assert.equal(release.admitted, true, 'it ran in a REAL slot, not fail-open');
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 r1 a37b56: a token-less holder whose pid is gone is DEAD — fail-open at maxWait as before', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-legacy-dead-'));
  try {
    const base = 15_500_000;
    seedLiveRunning(dir, 984, base - 1);
    seedLiveRunning(dir, 985, base - 1, { startToken: undefined });
    const { probe } = fakeProbe({ alive: { 985: false } });
    const { opts, state, logs } = liveWaitOpts(dir, base, { pid: 986, holderLiveness: probe });
    const release = await acquire('behind a dead legacy holder', opts);
    assert.equal(release.admitted, false);
    assert.ok(state.reads <= 8, `bailed at the ordinary ceiling: ${state.reads}`);
    assert.ok(
      logs.some((m) => /pid 985 is not provably live \(DEAD\)/.test(m)),
      logs.join('\n'),
    );
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 r1 a37b56: the DEFAULT probe (no injection) reads a live token-less holder as LIVE', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-legacy-default-'));
  try {
    const base = 15_800_000;
    // The holder is THIS test process: the real no-signal pidAlive answers true for it,
    // deterministically — no foreign process is probed or spawned. The heartbeat window is the
    // acquire's own (injected clock, staleMs), which the default probe must be wired to.
    const self = seedLiveRunning(dir, process.pid, base - 1, { startToken: undefined });
    const { opts, state, logs } = liveWaitOpts(dir, base, { pid: 987, concurrency: 1 });
    let settled = null;
    const p = acquire('behind this process as a legacy holder', opts).then((r) => {
      settled = r;
      return r;
    });
    assert.equal(await pollUntil(() => state.reads > 20), true, 'the wait loop never polled');
    assert.equal(settled, null, 'the default probe read the live token-less holder as LIVE');
    assert.ok(
      logs.some((m) => m.includes(`every slot holder is provably live (pid ${process.pid})`)),
      logs.join('\n'),
    );
    rmSync(self);
    const release = await p;
    assert.equal(release.admitted, true);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 T2 (d): the hard live-holder ceiling fails open even while every holder stays live', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-ceiling-'));
  try {
    const base = 16_000_000;
    seedLiveRunning(dir, 991, base - 1);
    seedLiveRunning(dir, 992, base - 1);
    const { probe } = fakeProbe();
    const { opts, state, logs } = liveWaitOpts(dir, base, {
      pid: 993,
      holderLiveness: probe,
      maxWaitMs: 2 * 60_000,
      headMaxWaitMs: 10 * 60_000, // the live ceiling defaults to the head ceiling in force
    });
    const release = await acquire('behind wedged-but-live holders', opts);
    assert.equal(release.admitted, false, 'past the hard ceiling it fails open');
    assert.ok(state.reads > 10, `bailed at the 10-min ceiling, not the 2-min one: ${state.reads}`);
    assert.ok(
      logs.some((m) => /NOT failing open/.test(m)),
      'it first kept waiting past maxWait',
    );
    assert.ok(
      logs.some((m) => /10 min \(the live-holder ceiling\)/.test(m)),
      logs.join('\n'),
    );
    assert.equal(
      readdirSync(dir).some((n) => /-993\.json$/.test(n)),
      false,
      'ticket released',
    );
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 T2: an opts live ceiling above the head ceiling is clamped DOWN to it (never out-waits the head)', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-clamp-'));
  try {
    const base = 17_000_000;
    seedLiveRunning(dir, 1001, base - 1);
    seedLiveRunning(dir, 1002, base - 1);
    const { probe } = fakeProbe();
    const { opts, state, logs } = liveWaitOpts(dir, base, {
      pid: 1003,
      holderLiveness: probe,
      maxWaitMs: 2 * 60_000,
      headMaxWaitMs: 6 * 60_000,
      liveHolderMaxWaitMs: 500 * 60_000,
    });
    const release = await acquire('clamped', opts);
    assert.equal(release.admitted, false);
    assert.ok(
      state.reads > 6 && state.reads < 20,
      `bailed at the 6-min head ceiling: ${state.reads}`,
    );
    assert.ok(
      logs.some((m) => /6 min \(the live-holder ceiling\)/.test(m)),
      logs.join('\n'),
    );
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 T2 (e): the landing head is unchanged — it never consults the liveness probe', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-live-head-'));
  try {
    const base = 18_000_000;
    const sibA = seedLiveRunning(dir, 1011, base - 1);
    seedLiveRunning(dir, 1012, base - 1);
    // a probe that would call every holder DEAD: an ordinary waiter would fail open on it
    const { probe, calls } = fakeProbe({ alive: { 1011: false, 1012: false } });
    const { opts, state, logs } = liveWaitOpts(dir, base, {
      pid: 1013,
      tier: 'high',
      landingHead: true,
      holderLiveness: probe,
      headMaxWaitMs: 600 * 60_000,
    });
    let settled = null;
    const p = acquire('land head', opts).then((r) => {
      settled = r;
      return r;
    });
    assert.equal(await pollUntil(() => state.reads > 20), true);
    assert.equal(settled, null, 'the head still never fails open at maxWait');
    assert.equal(calls.alive + calls.token, 0, 'the head path never probes');
    assert.ok(
      logs.some((m) => /landing-queue head .*NOT failing open/.test(m)),
      logs.join('\n'),
    );
    rmSync(sibA);
    const release = await p;
    assert.equal(release.admitted, true);
    assert.equal(release.landingHead, true);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── plan 4249 S7: the admission ledger ─────────────────────────────────────────────────────────
// Every path is an injected temp path (opts.ledgerPath) — never the real git common dir.

function readLedger(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test('plan 4249 S7: resolveLedgerPath — explicit path wins, off disables, a scratch queue gets none', () => {
  assert.equal(
    resolveLedgerPath({ ledgerPath: 'explicit-ledger.jsonl', dirOverridden: true, env: {} }),
    'explicit-ledger.jsonl',
  );
  assert.equal(resolveLedgerPath({ ledgerPath: null, env: {} }), null);
  assert.equal(resolveLedgerPath({ ledgerPath: 'off', env: {} }), null);
  assert.equal(
    resolveLedgerPath({ dirOverridden: true, env: { [LEDGER_PATH_ENV]: 'env-ledger.jsonl' } }),
    'env-ledger.jsonl',
  );
  assert.equal(resolveLedgerPath({ env: { [LEDGER_PATH_ENV]: 'off' } }), null);
  // a scratch queue (opts.dir / TEST_QUEUE_DIR) is not this machine's history: no implicit ledger
  assert.equal(resolveLedgerPath({ dirOverridden: true, env: {} }), null);
  assert.equal(LEDGER_BASENAME, 'test-queue-ledger.jsonl');
});

test('plan 4249 S7: appendLedgerRow never throws — an unwritable path just returns false', () => {
  const root = mkdtempSync(join(tmpdir(), 'test-queue-ledger-bad-'));
  try {
    const blocker = join(root, 'a-file');
    writeFileSync(blocker, '');
    assert.equal(appendLedgerRow(join(blocker, 'ledger.jsonl'), { outcome: 'slot' }), false);
    assert.equal(appendLedgerRow(root, { outcome: 'slot' }), false, 'a directory is not a ledger');
    assert.equal(appendLedgerRow(null, { outcome: 'slot' }), false);
    assert.equal(appendLedgerRow('', { outcome: 'slot' }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4249 S7: the ledger rotates one generation at the size bound, newest rows in the live file', () => {
  const root = mkdtempSync(join(tmpdir(), 'test-queue-ledger-rot-'));
  try {
    const path = join(root, 'ledger.jsonl');
    for (let i = 0; i < 5; i++) assert.equal(appendLedgerRow(path, { i }, { maxBytes: 20 }), true);
    const live = readLedger(path);
    const older = readLedger(`${path}.1`);
    assert.deepEqual(live.at(-1), { i: 4 }, 'the newest row is always in the live file');
    assert.ok(live.length < 5, 'the live file was rotated');
    assert.ok(older.length >= 1, 'one older generation is kept');
    assert.equal(readdirSync(root).length, 2, 'never more than two generations on disk');
    assert.ok(LEDGER_MAX_BYTES >= 1024 * 1024, 'the production bound holds months of rows');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4249 S7: one ledger row per outcome — slot, fail-open (unproven holder), ceiling (live holders)', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const root = mkdtempSync(join(tmpdir(), 'test-queue-ledger-rows-'));
  try {
    const ledgerPath = join(root, 'ledger.jsonl');
    // slot: an empty queue admits at once
    const dirA = join(root, 'qa');
    const r = await acquire('free', {
      dir: dirA,
      pid: 71,
      tier: 'low',
      pollMs: 2,
      ledgerPath,
      log: () => {},
    });
    r();
    // fail-open: a DEAD holder lets the waiter fail open at maxWait
    const dirB = join(root, 'qb');
    mkdirSync(dirB);
    seedLiveRunning(dirB, 72, 20_000_000 - 1);
    seedLiveRunning(dirB, 73, 20_000_000 - 1);
    const dead = fakeProbe({ alive: { 73: false } });
    const b = liveWaitOpts(dirB, 20_000_000, { pid: 74, holderLiveness: dead.probe, ledgerPath });
    (await acquire('behind dead', b.opts))();
    // ceiling: live holders past the live-holder ceiling
    const dirC = join(root, 'qc');
    mkdirSync(dirC);
    seedLiveRunning(dirC, 75, 21_000_000 - 1);
    seedLiveRunning(dirC, 76, 21_000_000 - 1);
    const live = fakeProbe();
    const c = liveWaitOpts(dirC, 21_000_000, {
      pid: 77,
      holderLiveness: live.probe,
      maxWaitMs: 2 * 60_000,
      headMaxWaitMs: 4 * 60_000,
      ledgerPath,
    });
    (await acquire('behind live', c.opts))();

    const rows = readLedger(ledgerPath);
    assert.equal(rows.length, 3, JSON.stringify(rows));
    const [slot, failOpen, ceiling] = rows;
    assert.equal(slot.outcome, 'slot');
    assert.equal(slot.pid, 71);
    assert.equal(slot.tier, 'low');
    assert.equal(slot.head, false);
    assert.equal(slot.host, hostname());
    assert.equal(typeof slot.waitMs, 'number');
    assert.ok(!Number.isNaN(Date.parse(slot.ts)));
    assert.deepEqual(
      [failOpen.outcome, failOpen.reason, failOpen.holdersLiveAtBail, failOpen.holderVerdict],
      ['fail-open', 'max-wait', false, 'DEAD'],
    );
    assert.ok(failOpen.waitMs > 5 * 60_000, `waitMs is the simulated wait: ${failOpen.waitMs}`);
    assert.deepEqual(
      [ceiling.outcome, ceiling.reason, ceiling.holdersLiveAtBail],
      ['ceiling', 'live-ceiling', true],
    );
    assert.ok(ceiling.waitMs > 4 * 60_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4249 S7: head-ceiling and setup-error bails each write their row; the bypass writes none', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const root = mkdtempSync(join(tmpdir(), 'test-queue-ledger-more-'));
  try {
    const ledgerPath = join(root, 'ledger.jsonl');
    const dirH = join(root, 'qh');
    mkdirSync(dirH);
    seedLiveRunning(dirH, 81, 22_000_000 - 1);
    seedLiveRunning(dirH, 82, 22_000_000 - 1);
    const h = liveWaitOpts(dirH, 22_000_000, {
      pid: 83,
      landingHead: true,
      maxWaitMs: 2 * 60_000,
      headMaxWaitMs: 4 * 60_000,
      ledgerPath,
    });
    (await acquire('head', h.opts))();
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, '');
    (await acquire('setup', { dir: join(blocker, 'q'), pid: 84, ledgerPath, log: () => {} }))();
    process.env.TEST_QUEUE_DISABLE = '1';
    try {
      (await acquire('bypass', { dir: join(root, 'qz'), pid: 85, ledgerPath, log: () => {} }))();
    } finally {
      delete process.env.TEST_QUEUE_DISABLE;
    }
    const rows = readLedger(ledgerPath);
    assert.deepEqual(
      rows.map((x) => [x.pid, x.outcome, x.reason, x.head]),
      [
        [83, 'ceiling', 'head-ceiling', true],
        [84, 'fail-open', 'setup-error', false],
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4249 S7: an unwritable ledger never fails or blocks the run it records', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const root = mkdtempSync(join(tmpdir(), 'test-queue-ledger-unwritable-'));
  try {
    const blocker = join(root, 'a-file');
    writeFileSync(blocker, '');
    const release = await acquire('still runs', {
      dir: join(root, 'q'),
      pid: 91,
      pollMs: 2,
      ledgerPath: join(blocker, 'ledger.jsonl'), // ENOTDIR on every append
      log: () => {},
    });
    assert.equal(release.admitted, true);
    release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── plan 4249 S8: the push-wide queue deadline ──────────────────────────────────────────────────
// The deadline is passed as opts.waitDeadlineMs against the injected clock (never the ambient env,
// never the real clock); one test pins the env path and its scratch-queue exemption.

test('plan 4249 S8: resolveWaitDeadlineMs — only a string of digits is a deadline', () => {
  assert.equal(WAIT_DEADLINE_ENV, 'TEST_QUEUE_WAIT_DEADLINE_MS');
  assert.equal(resolveWaitDeadlineMs({ [WAIT_DEADLINE_ENV]: '1790000000000' }), 1_790_000_000_000);
  assert.equal(resolveWaitDeadlineMs({ [WAIT_DEADLINE_ENV]: ' 42 ' }), 42);
  for (const bad of [undefined, '', 'soon', '-5', '1.5', '0', '1e12', '99999999999999999999'])
    assert.equal(resolveWaitDeadlineMs({ [WAIT_DEADLINE_ENV]: bad }), null, String(bad));
  assert.equal(resolveWaitDeadlineMs({}), null);
});

test('plan 4249 S8: before the deadline the live-holder rule holds; at the deadline the waiter fails open as a ceiling', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const root = mkdtempSync(join(tmpdir(), 'test-queue-deadline-'));
  try {
    const base = 23_000_000;
    const dir = join(root, 'q');
    mkdirSync(dir);
    seedLiveRunning(dir, 1101, base - 1);
    seedLiveRunning(dir, 1102, base - 1);
    const ledgerPath = join(root, 'ledger.jsonl');
    const { probe } = fakeProbe();
    const { opts, state, logs } = liveWaitOpts(dir, base, {
      pid: 1103,
      holderLiveness: probe,
      maxWaitMs: 5 * 60_000,
      waitDeadlineMs: base + 30 * 60_000, // far below the 600-min live ceiling
      ledgerPath,
    });
    let settled = null;
    const p = acquire('late in the push', opts).then((r) => {
      settled = r;
      return r;
    });
    assert.equal(await pollUntil(() => state.reads > 20), true);
    assert.equal(
      settled,
      null,
      'before the deadline, live holders still keep it waiting past maxWait',
    );
    assert.ok(
      logs.some((m) => /NOT failing open/.test(m)),
      logs.join('\n'),
    );
    const release = await p;
    assert.equal(release.admitted, false, 'the deadline fails it open');
    assert.ok(state.reads > 30, `bailed at the 30-min deadline, not before: ${state.reads}`);
    assert.ok(
      logs.some((m) => /push-wide queue deadline/.test(m)),
      logs.join('\n'),
    );
    assert.equal(
      readdirSync(dir).some((n) => /-1103\.json$/.test(n)),
      false,
      'ticket released',
    );
    const rows = readLedger(ledgerPath);
    assert.deepEqual(
      rows.map((r) => [r.outcome, r.reason, r.head]),
      [['ceiling', 'push-deadline', false]],
    );
    release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4249 S8: a passed deadline fails a waiter open at once — even before maxWait — but never denies a FREE slot', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const root = mkdtempSync(join(tmpdir(), 'test-queue-deadline-past-'));
  try {
    const base = 24_000_000;
    const busy = join(root, 'busy');
    mkdirSync(busy);
    seedLiveRunning(busy, 1111, base - 1);
    seedLiveRunning(busy, 1112, base - 1);
    const b = liveWaitOpts(busy, base, {
      pid: 1113,
      holderLiveness: fakeProbe().probe,
      maxWaitMs: 20 * 60_000,
      waitDeadlineMs: base - 1, // already passed when the wait starts
    });
    const r1 = await acquire('deadline already spent', b.opts);
    assert.equal(r1.admitted, false);
    assert.ok(b.state.reads <= 4, `failed open on the first poll: ${b.state.reads}`);
    r1();
    const free = liveWaitOpts(join(root, 'free'), base, { pid: 1114, waitDeadlineMs: base - 1 });
    const r2 = await acquire('free slot after the deadline', free.opts);
    assert.equal(r2.admitted, true, 'the award check runs before the deadline check');
    r2();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Review fix (plan 4249 r1, 5aa9e8/03a832): the head's own ceiling is per GATE, so a head push
// waiting at several queued gates could outlive the fixed push cap — the head honours the deadline.
test('plan 4249 r1: before the push-wide deadline the landing head behaves exactly as before (waits past maxWait for a real slot)', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-deadline-head-'));
  try {
    const base = 25_000_000;
    const sibA = seedLiveRunning(dir, 1121, base - 1);
    seedLiveRunning(dir, 1122, base - 1);
    const { opts, state, logs } = liveWaitOpts(dir, base, {
      pid: 1123,
      tier: 'high',
      landingHead: true,
      waitDeadlineMs: base + 500 * 60_000, // far off
    });
    let settled = null;
    const p = acquire('land head', opts).then((r) => {
      settled = r;
      return r;
    });
    assert.equal(await pollUntil(() => state.reads > 10), true);
    assert.equal(settled, null, 'the head keeps waiting for a real slot');
    assert.ok(
      logs.some((m) => /landing-queue head .*NOT failing open/.test(m)),
      logs.join('\n'),
    );
    assert.equal(
      logs.some((m) => /push-wide queue deadline/.test(m)),
      false,
    );
    rmSync(sibA);
    const release = await p;
    assert.equal(release.admitted, true);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4249 r1: past the push-wide deadline the landing head fails open like at its own ceiling — unclamped, ledger ceiling/push-deadline', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const root = mkdtempSync(join(tmpdir(), 'test-queue-deadline-head-past-'));
  try {
    const base = 25_500_000;
    const dir = join(root, 'q');
    mkdirSync(dir);
    seedLiveRunning(dir, 1124, base - 1);
    seedLiveRunning(dir, 1125, base - 1);
    const ledgerPath = join(root, 'ledger.jsonl');
    const { opts, state, logs } = liveWaitOpts(dir, base, {
      pid: 1126,
      tier: 'high',
      landingHead: true,
      maxWaitMs: 5 * 60_000,
      headMaxWaitMs: 600 * 60_000, // its own ceiling is far off: only the deadline can end it
      waitDeadlineMs: base + 30 * 60_000,
      ledgerPath,
    });
    const release = await acquire('land head, late in the push', opts);
    assert.equal(release.admitted, false, 'the deadline fails the head open');
    assert.equal(release.landingHead, true, 'still the head — so the runners never clamp it');
    assert.ok(
      state.reads > 30 && state.reads < 40,
      `bailed at the 30-min deadline, not before and not at the head ceiling: ${state.reads}`,
    );
    assert.ok(
      logs.some((m) =>
        /landing-queue head "land head, late in the push" reached the push-wide queue deadline.*at full width/.test(
          m,
        ),
      ),
      logs.join('\n'),
    );
    assert.equal(
      readdirSync(dir).some((n) => /-1126\.json$/.test(n)),
      false,
      'ticket released',
    );
    assert.deepEqual(
      readLedger(ledgerPath).map((r) => [r.outcome, r.reason, r.head]),
      [['ceiling', 'push-deadline', true]],
    );
    release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4249 S8: the ENV deadline binds the machine-global queue only — a scratch queue ignores an inherited one', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-deadline-env-'));
  const prev = process.env[WAIT_DEADLINE_ENV];
  process.env[WAIT_DEADLINE_ENV] = '1'; // long passed on any clock
  try {
    const base = 26_000_000;
    const sibA = seedLiveRunning(dir, 1131, base - 1);
    seedLiveRunning(dir, 1132, base - 1);
    const { opts, state } = liveWaitOpts(dir, base, {
      pid: 1133,
      holderLiveness: fakeProbe().probe,
      maxWaitMs: 60 * 60_000,
    });
    let settled = null;
    const p = acquire('fixture queue', opts).then((r) => {
      settled = r;
      return r;
    });
    assert.equal(await pollUntil(() => state.reads > 5), true);
    assert.equal(settled, null, 'an inherited push deadline must not fail a fixture queue open');
    rmSync(sibA);
    const release = await p;
    assert.equal(release.admitted, true);
    release();
  } finally {
    if (prev === undefined) delete process.env[WAIT_DEADLINE_ENV];
    else process.env[WAIT_DEADLINE_ENV] = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── plan 4627: the occupancy-aware memory share, the ramp charge, the admitted-width line ──────
// Every free-memory reading and every ticket set is INJECTED (ambient-load rule): nothing here
// reads the real box's memory, the real clock, or a real process's liveness.
import {
  awardOccupancy,
  BUSY_SIBLINGS_ENV,
  RAMPING_WORKERS_ENV,
  RAMPING_BATTERY_WORKERS_ENV,
  RAMP_MS,
  hasOccupancy,
  occupancyEnv,
  formatAdmittedWidthLine,
  parseAdmittedWidthLine,
  TEST_SLOT_WIDTH_MARKER,
  STALE_MS,
} from './test-queue.mjs';
import { BATTERY_PER_WORKER_BYTES } from './pytest-memory-budget.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const OCC_BUDGET = { perWorkerPeakBytes: FIXTURE_PEAK_BYTES, controllerPeakBytes: 0 };

test('plan 4627 T3: a busy sibling slot → the memory share is the WHOLE live reading (divisor 1)', () => {
  // 25.17 GB free: split 2 ways -> 12.585 GB / 3.66 GB -> 3 (the 4248 regression pin's number);
  // with the other slot busy its memory is already gone from the reading -> 25.17 / 3.66 -> 6.
  const empty = perSlotWorkerBudgetDetail(20, BOX, {
    freemem: () => 25_170_000_000,
    budget: OCC_BUDGET,
  });
  assert.equal(empty.memoryDivisorSlots, 2);
  assert.equal(empty.memoryShareBytes, 12_585_000_000);
  assert.equal(empty.workers, 3);
  const busy = perSlotWorkerBudgetDetail(20, BOX, {
    freemem: () => 25_170_000_000,
    budget: OCC_BUDGET,
    busySiblings: 1,
  });
  assert.equal(busy.memoryDivisorSlots, 1);
  assert.equal(busy.memoryShareBytes, 25_170_000_000);
  assert.equal(busy.memoryBudget, 6);
  assert.equal(busy.workers, 6);
  // the CPU axis is untouched by occupancy: still 9 per slot
  assert.equal(busy.cpuBudget, 9);
  // the same answer through the env the queued-run child receives
  const viaEnv = perSlotWorkerBudgetDetail(
    20,
    { ...BOX, [BUSY_SIBLINGS_ENV]: '1' },
    {
      freemem: () => 25_170_000_000,
      budget: OCC_BUDGET,
    },
  );
  assert.equal(viaEnv.workers, 6);
  // over-reporting busy slots never divides by less than 1
  const over = perSlotWorkerBudgetDetail(20, BOX, {
    freemem: () => 25_170_000_000,
    budget: OCC_BUDGET,
    busySiblings: 5,
  });
  assert.equal(over.memoryDivisorSlots, 1);
  // a malformed env value reads as 0 (the pre-4627 split), never as a wider run
  const junk = perSlotWorkerBudgetDetail(
    20,
    { ...BOX, [BUSY_SIBLINGS_ENV]: 'x1' },
    {
      freemem: () => 25_170_000_000,
      budget: OCC_BUDGET,
    },
  );
  assert.equal(junk.memoryDivisorSlots, 2);
});

test('plan 4627 T4: a ramping sibling is charged its workers × the per-worker figure before the split', () => {
  // busy sibling, 3 ramping workers: 25.17 GB - 3 × 3.66 GB = 14.19 GB, divisor 1 -> 3 workers
  const d = perSlotWorkerBudgetDetail(20, BOX, {
    freemem: () => 25_170_000_000,
    budget: OCC_BUDGET,
    busySiblings: 1,
    rampingSiblingWorkers: 3,
  });
  assert.equal(d.rampChargeBytes, 3 * FIXTURE_PEAK_BYTES);
  assert.equal(d.memoryShareBytes, 25_170_000_000 - 3 * FIXTURE_PEAK_BYTES);
  assert.equal(d.workers, 3);
  // a charge larger than the reading floors the share at 0 and the budget at 1, never negative
  const floor = perSlotWorkerBudgetDetail(
    20,
    { ...BOX, [RAMPING_WORKERS_ENV]: '50' },
    {
      freemem: () => 25_170_000_000,
      budget: OCC_BUDGET,
      busySiblings: 1,
    },
  );
  assert.equal(floor.memoryShareBytes, 0);
  assert.equal(floor.workers, 1);
  // The head uses the whole pool while reserving a sibling ramp.
  const head = perSlotWorkerBudgetDetail(
    20,
    { ...BOX, [WHOLE_BOX_ENV]: '1' },
    {
      freemem: () => 25_170_000_000,
      budget: OCC_BUDGET,
      rampingSiblingWorkers: 3,
    },
  );
  assert.equal(head.memoryDivisorSlots, 1);
  assert.equal(head.workers, 3);
  assert.equal(head.rampChargeBytes, 3 * FIXTURE_PEAK_BYTES);
  // review r1: a ramping node --test sibling is charged the battery's own per-worker figure
  const batt = perSlotWorkerBudgetDetail(
    20,
    { ...BOX, [RAMPING_BATTERY_WORKERS_ENV]: '4' },
    {
      freemem: () => 25_170_000_000,
      budget: OCC_BUDGET,
      busySiblings: 1,
    },
  );
  assert.equal(batt.rampChargeBytes, 4 * BATTERY_PER_WORKER_BYTES);
  // no memory axis → no charge (and no freemem read)
  const off = perSlotWorkerBudgetDetail(20, BOX, { budget: null, rampingSiblingWorkers: 3 });
  assert.equal(off.rampChargeBytes, 0);
});

test('plan 4627 T3/T4: awardOccupancy counts only live RUNNING same-host siblings, charging the young ones', () => {
  const host = 'box';
  const now = 10_000_000;
  const live = () => 'LIVE';
  const self = { pid: 1, host, startedWaiting: 1, heartbeat: now, startedRunning: now };
  const busyOld = {
    pid: 2,
    host,
    startedWaiting: 1,
    heartbeat: now,
    startedRunning: now - RAMP_MS - 1,
    workers: 4,
  };
  const busyYoung = {
    pid: 3,
    host,
    startedWaiting: 1,
    heartbeat: now,
    startedRunning: now - 1_000,
    workers: 3,
  };
  const youngNoWidth = {
    pid: 4,
    host,
    startedWaiting: 1,
    heartbeat: now,
    startedRunning: now - 1_000,
  };
  const waiter = { pid: 5, host, startedWaiting: 1, heartbeat: now };
  const stale = {
    pid: 6,
    host,
    startedWaiting: 1,
    heartbeat: now - STALE_MS - 1,
    startedRunning: 1,
    workers: 9,
  };
  const foreign = {
    pid: 7,
    host: 'elsewhere',
    startedWaiting: 1,
    heartbeat: now,
    startedRunning: now,
    workers: 9,
  };
  const at = (tickets, probe = live) =>
    awardOccupancy(tickets, { selfPid: 1, host, now, staleMs: STALE_MS, probe });
  // an empty sibling slot (only self, a waiter, a stale ticket, a foreign host) → nothing busy
  assert.deepEqual(at([self, waiter, stale, foreign]), {
    busySiblings: 0,
    rampingSiblingWorkers: 0,
    rampingBatteryWorkers: 0,
  });
  // a busy old sibling → busy, uncharged; a young one → busy AND charged its recorded width
  const z = { rampingSiblingWorkers: 0, rampingBatteryWorkers: 0 };
  assert.deepEqual(at([self, busyOld]), { ...z, busySiblings: 1 });
  assert.deepEqual(at([self, busyYoung]), { ...z, busySiblings: 1, rampingSiblingWorkers: 3 });
  // review r1 (dffeda): a young sibling that never reported a width cannot be charged, so it is NOT
  // counted busy either — its slot keeps the pre-4627 split rather than a whole-reading share
  // its unreported ramp would eat
  assert.deepEqual(at([self, youngNoWidth]), {
    busySiblings: 0,
    rampingSiblingWorkers: 0,
    rampingBatteryWorkers: 0,
  });
  // review r1 (9fa522/dffeda/7c9052): a young node --test sibling is charged on its own axis
  const youngBattery = { ...busyYoung, pid: 8, workers: 5, workerKind: 'node-test' };
  assert.deepEqual(at([self, youngBattery]), {
    busySiblings: 1,
    rampingSiblingWorkers: 0,
    rampingBatteryWorkers: 5,
  });
  // a dead pid behind a still-fresh heartbeat is an EMPTY slot (the liveness probe decides)
  assert.deepEqual(
    at([self, busyYoung], () => 'DEAD'),
    { ...z, busySiblings: 0 },
  );
  // empty readings carry no env (byte-identical child); a non-empty one carries both keys
  assert.equal(hasOccupancy({ busySiblings: 0, rampingSiblingWorkers: 0 }), false);
  assert.equal(hasOccupancy(null), false);
  assert.deepEqual(occupancyEnv({ busySiblings: 0, rampingSiblingWorkers: 0 }), {});
  assert.deepEqual(occupancyEnv({ busySiblings: 1, rampingSiblingWorkers: 3 }), {
    [BUSY_SIBLINGS_ENV]: '1',
    [RAMPING_WORKERS_ENV]: '3',
    [RAMPING_BATTERY_WORKERS_ENV]: '0',
  });
});

test('plan 4627 T4: acquire reports award occupancy and setWorkers writes the width onto the ticket', async () => {
  delete process.env.TEST_QUEUE_DISABLE;
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-occupancy-'));
  try {
    const now = Date.now(); // ambient-load-ok: only the ticket file's freshness window reads it
    // a live running sibling already holding one slot
    writeFileSync(
      join(dir, `${now - 5_000}-777.json`),
      JSON.stringify({
        pid: 777,
        host: hostname(),
        label: 'sib',
        tier: 'normal',
        startedWaiting: now - 5_000,
        heartbeat: now,
        startedRunning: now - 4_000,
        workers: 2,
      }),
    );
    const seen = [];
    await withTestSlot(
      'occ',
      async (s) => {
        seen.push(s.occupancy);
        s.setWorkers(5);
        const mine = readTickets(dir).find((t) => t.pid === 4242);
        seen.push(mine.workers);
      },
      { dir, pollMs: 5, pid: 4242, log: () => {}, holderLiveness: () => 'LIVE', startToken: null },
    );
    assert.deepEqual(seen, [
      { busySiblings: 1, rampingSiblingWorkers: 2, rampingBatteryWorkers: 0 },
      5,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4627: readTickets parses `workers` strictly (positive integer, else undefined)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'test-queue-workers-'));
  try {
    const base = { pid: 1, startedWaiting: 1, heartbeat: 1 };
    writeFileSync(join(dir, '1-1.json'), JSON.stringify({ ...base, workers: 4 }));
    writeFileSync(join(dir, '2-2.json'), JSON.stringify({ ...base, pid: 2, workers: '4' }));
    writeFileSync(join(dir, '3-3.json'), JSON.stringify({ ...base, pid: 3, workers: 0 }));
    writeFileSync(
      join(dir, '4-4.json'),
      JSON.stringify({ ...base, pid: 4, workers: 2, workerKind: 'node-test' }),
    );
    const byPid = Object.fromEntries(
      readTickets(dir).map((t) => [t.pid, [t.workers, t.workerKind]]),
    );
    // a width with no (or an unknown) kind is pytest's — the kind every pre-review ticket carried
    assert.deepEqual(byPid, {
      1: [4, 'pytest'],
      2: [undefined, undefined],
      3: [undefined, undefined],
      4: [2, 'node-test'],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan 4627 T1: the admitted-width line round-trips, tolerates a prefix, and rejects junk', () => {
  const line = formatAdmittedWidthLine({ flag: '-n', from: 4, to: 10, head: true });
  assert.equal(line, `${TEST_SLOT_WIDTH_MARKER} -n 4 10 head`);
  assert.deepEqual(parseAdmittedWidthLine(line), { flag: '-n', from: 4, to: 10, head: true });
  assert.deepEqual(
    parseAdmittedWidthLine(
      `noise ${formatAdmittedWidthLine({ flag: '--test-concurrency', from: 9, to: 9, head: false })}\r`,
    ),
    {
      flag: '--test-concurrency',
      from: 9,
      to: 9,
      head: false,
    },
  );
  for (const bad of [
    '',
    'queued-run: widened -n 4 -> 10',
    `${TEST_SLOT_WIDTH_MARKER} -n 4`,
    `${TEST_SLOT_WIDTH_MARKER} -n 0 3 head`,
    `${TEST_SLOT_WIDTH_MARKER} -n 4 x slot`,
  ]) {
    assert.equal(parseAdmittedWidthLine(bad), null, bad);
  }
});
