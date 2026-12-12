#!/usr/bin/env node
// scripts/queued-run.mjs — run ANY heavy command under a machine-global
// test-queue slot (plan 1785).
//
// THE GAP THIS CLOSES: plan 1750's test-run queue was consumed only by
// run-land-tests.mjs (the pre-push / done-worktree gates). A session
// hand-running the full suite to DEBUG a red gate — `pnpm --filter
// @vetapp/backend test`, bare `vitest run`, a whole-dir pytest sweep — took no
// ticket, so the debugging session became the very herd the queue exists to
// prevent, degrading exactly the gate runs it was diagnosing (observed
// 2026-07-13). This wrapper is the generic fix: it acquires a slot via
// withTestSlot and forwards ANY command with its args and exit code — one
// wrapper, no per-runner queue logic (`backend` `test:queued` and pytest
// whole-dir sweeps both ride it).
//
// Usage:
//   node scripts/queued-run.mjs [--label <name>] [--] <cmd> [args...]
//   pnpm --filter @vetapp/backend test:queued        # the vitest full-suite form
//   node scripts/queued-run.mjs python -m pytest backend/scripts/data-pipeline/
//
// Single-file runs stay ticket-free ON PURPOSE (not herd-shaped) — this is for
// full-suite / whole-dir loads. The child is spawned via spawnWithTreeKill
// (kill-tree.mjs): async (the queue's heartbeat keeps beating — HOLDER
// CONTRACT), cross-platform-safe for arbitrary args (a quoted
// `--testNamePattern "slow test"` survives Windows .cmd shims — the plan-1785
// F1 bug), and its whole descendant tree dies if this process exits mid-run,
// BEFORE the slot releases (F2 — the ordering lives in ONE place now).

import { existsSync, statSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  withTestSlot,
  TEST_SLOT_ADMITTED_MARKER,
  FAIL_OPEN_CONCURRENCY,
  FAIL_OPEN_ENV,
  failOpenEnv,
  clampWorkerValue,
  WHOLE_BOX_ENV,
  perSlotWorkerBudgetDetail,
  TEST_SLOT_HEAD_WAIT_MARKER,
  formatAdmittedWidthLine,
  hasOccupancy,
  occupancyEnv,
} from './test-queue.mjs';
import { detectedCpuCount } from './cpu-budget.mjs';
import { spawnWithTreeKill, waitForExit } from './kill-tree.mjs';
import {
  resolveSchedulingClass,
  applyCpuClass,
  refreshOriginMasterThrottled,
} from './session-priority.mjs';
// plan 4096 S10: the pytest worker POLICY (scripts/pytest-workers.mjs) is pytest-shaped project
// tooling, while this wrapper is the generic queue/ticket path every heavy run goes through. So it
// is no longer a static import: the CLI entry point below loads it through the SAME guarded
// optional-import seam the land spine loads its project plugin through
// (scripts/coord/optional-import.mjs). Present → injection exactly as before; absent (a checkout
// with no pytest tooling) → no injection, the wrapper still queues the command unchanged; present
// but broken → the load error fails the wrapper, never a silent serial run.
import { importOptional } from './optional-import.mjs';
import { isCloudSession } from './session-env.mjs';
import { joinHeavyCpuCap } from './win-cpu-cap.mjs';

const USAGE = 'usage: node scripts/queued-run.mjs [--label <name>] [--] <cmd> [args...]';

// ── plan 3969: inject the parallel-sweep flags a session would otherwise have
// to type by hand ─────────────────────────────────────────────────────────
//
// scripts/pytest-workers.mjs is the ONE place the worker count and the
// "is this even a sweep" rule live (pre-push.sh, nightly-windows-suite.mjs and
// measure-pytest-memory.mjs all read it and pass explicit flags to THIS
// wrapper already). Nothing here re-derives either — pytestXdistArgsForTargets
// is loaded (plan 4096 S10: optionally, see the import above), never
// re-implemented, and an empty result from it — or no policy module at all —
// means no injection.
//
// Basename-matched (not path.basename) so both `/` and `\` separated forms
// are recognised regardless of which platform this process is running on —
// the same convention scripts/hooks/hand-rolled-step-guard.mjs uses for `rm`
// and `git`.
const PYTEST_BASENAME_RE = /(?:^|[\\/])pytest(?:\.exe)?$/i;
const PYTHON_LAUNCHER_BASENAME_RE = /(?:^|[\\/])(?:python3?(?:\.\d+)?|py)(?:\.exe)?$/i;

// The index into `args` right AFTER the `pytest` token — where the injected
// flags belong. `-1` means this command is not a pytest invocation at all.
// A bare `pytest`/`pytest.exe` cmd has no `pytest` token in `args` (the cmd
// IS the token), so the insertion point is the front of `args`. A python
// launcher's `pytest` token is the value of `-m` — interpreter flags
// (`-X utf8`) may sit before it, so this scans rather than assuming position
// 0, and only the FIRST `-m pytest` counts (`python -m coverage pytest` runs
// coverage and hands it the word pytest, not a pytest run — same read as the
// hand-rolled-step-guard's `-m` handling).
function pytestArgsInsertIndex(cmd, args) {
  if (PYTEST_BASENAME_RE.test(String(cmd))) return 0;
  if (PYTHON_LAUNCHER_BASENAME_RE.test(String(cmd))) {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-m' && args[i + 1] === 'pytest') return i + 2;
    }
  }
  return -1;
}

// Any arg already naming a worker count, a dist mode, or `-p no:xdist` — a
// session that typed its own parallelism (or deliberately opted into serial,
// the named escape the parallel-by-default ruling requires) is left alone,
// verbatim, with no log line.
function hasExplicitXdistArg(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-n(\d+)?$/.test(a)) return true;
    if (/^--numprocesses(=.*)?$/.test(a)) return true;
    if (/^--dist(=.*)?$/.test(a)) return true;
    if (a === '-p' && args[i + 1] === 'no:xdist') return true;
    if (a.startsWith('-p') && a.slice(2) === 'no:xdist') return true;
  }
  return false;
}

// The pytest TARGETS in the tail of `args` (everything from the pytest
// token on), resolved against `cwd`. A token starting with `-` is a flag and
// is skipped outright — pytest's value-taking flags are deliberately not
// enumerated (execution notes: "the filesystem check is the rule"), so a
// `-k expr` value or an unrecognised word is ignored for the same reason a
// real directory/file is recognised: it is tested against the filesystem, not
// matched by name. An existing directory is a non-file target; an existing
// file ending `.py` (a `::selector` is stripped first) is a file target;
// anything else is ignored.
function pytestTargetsIn(tailArgs, cwd) {
  const targets = [];
  for (const tok of tailArgs) {
    if (typeof tok !== 'string' || tok.startsWith('-')) continue;
    const stripped = tok.replace(/::.*/, '');
    if (!stripped) continue;
    let full;
    try {
      full = resolvePath(cwd, stripped);
    } catch {
      continue;
    }
    if (!existsSync(full)) continue;
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      targets.push(full);
    } else if (st.isFile() && stripped.endsWith('.py')) {
      targets.push(full);
    }
  }
  return targets;
}

// Pure, exported for tests. `{ cmd, args }` in, `{ cmd, args }` out — never
// mutates its input, and a non-pytest command (or a pytest command with no
// sweep-shaped target list) is returned untouched. `xdistArgsForTargets`
// defaults to the real policy module; tests inject a stub so the machine's
// CPU count never enters the assertion. `log` defaults to `console.error` (the
// one stderr line the execution notes require); tests inject a seam instead of
// spying on the global.
export function injectPytestParallelism(
  { cmd, args },
  { cwd = process.cwd(), xdistArgsForTargets = null, log = console.error } = {},
) {
  // plan 4096 S10: no policy supplied (the CLI found no scripts/pytest-workers.mjs) ⇒ no injection.
  if (typeof xdistArgsForTargets !== 'function') return { cmd, args };
  const insertAt = pytestArgsInsertIndex(cmd, args);
  if (insertAt < 0) return { cmd, args };
  if (hasExplicitXdistArg(args)) return { cmd, args };
  const targets = pytestTargetsIn(args.slice(insertAt), cwd);
  // plan 3969 fix round 1, F1 (findings dcd233 + f507e9): a TARGETLESS pytest
  // run — a bare `pytest`, or one whose only non-flag word is a `-k`
  // expression or other unrecognised token that resolves to nothing on the
  // filesystem — names no target at all, so pytest discovers from the CWD:
  // the BIGGEST sweep there is. `pytestTargetsIn` correctly yields `[]` for
  // that shape (nothing on disk to point at), but handing an empty list
  // straight to the policy function reads as "0 files, below the floor" and
  // left it serial — while worktree-guard.sh's deny already calls this exact
  // shape sweep-shaped and sends the session here. So an EMPTY target list is
  // handed the same shape the policy function would see for an explicit `.`
  // directory target (a single non-`.py`-ending path): a non-file target
  // always meets the sweep floor, matching how an explicit directory does.
  const implicitCwdSweep = targets.length === 0;
  const targetsForPolicy = implicitCwdSweep ? [resolvePath(cwd, '.')] : targets;
  const flags = xdistArgsForTargets(targetsForPolicy);
  if (!flags || flags.length === 0) return { cmd, args };
  const newArgs = [...args.slice(0, insertAt), ...flags, ...args.slice(insertAt)];
  log(
    `queued-run: injecting pytest parallelism ${flags.join(' ')} ` +
      `(from scripts/pytest-workers.mjs; ` +
      `${implicitCwdSweep ? 'implicit CWD (no target named)' : `${targets.length} target(s)`} swept) — ` +
      `pass -n/--dist/-p no:xdist yourself to opt out`,
  );
  return { cmd, args: newArgs };
}

// ── plan 4236 T2 (H2): clamp a run the queue never admitted ─────────────────────────────────
// A fail-opened wait (max-wait expiry, a broken queue dir) still runs — it just runs NARROW. Two
// halves: the env flag (FAIL_OPEN_ENV) reaches every runner that sizes itself from the per-slot
// budget at load time inside the child, and this argv rewrite covers the two command shapes whose
// width is already baked into argv before the wait even starts: `node --test` (the scripts
// battery; node's own default is availableParallelism()-1) and a pytest sweep whose `-n` this very
// wrapper injected from the pre-wait budget (injectPytestParallelism). Pure: `{ cmd, args }` in, a
// fresh `{ cmd, args }` out; any other command is returned untouched.
const NODE_BASENAME_RE = /(?:^|[\\/])node(?:\.exe)?$/i;
const TEST_CONCURRENCY_RE = /^--test-concurrency(=|$)/;
// Is this a `node --test` run? EXACT, not heuristic: `--test` must be the FIRST argument, which is
// the shape every committed caller emits (the BATTERIES 'battery' entry, the pre-push hint, the
// wiki-commit battery). gpt-review rounds 1-3 showed why nothing looser holds: node's option
// grammar cannot be read without its option table — a value-flag list is always incomplete, and an
// extension heuristic mis-reads `--import ./loader.mjs` one way and an extensionless script the
// other. Any other shape is left untouched, i.e. it keeps exactly the pre-4236 behaviour; the one
// thing this must never do is splice a flag into a real script's own arguments.
function nodeTestFlagIndex(cmd, args) {
  return NODE_BASENAME_RE.test(String(cmd)) && args[0] === '--test' ? 0 : -1;
}

// One clamp for every fail-open rewrite — test-queue.mjs's clampWorkerValue (gpt-review r2 ff21dd).
const clampedWorkerValue = clampWorkerValue;

export function clampFailOpenCommand({ cmd, args }) {
  const testAt = nodeTestFlagIndex(cmd, args);
  if (testAt >= 0) {
    const kept = [];
    let requested = null; // the last explicit concurrency (node's own last-wins reading)
    for (let i = 0; i < args.length; i++) {
      const a = String(args[i]);
      if (TEST_CONCURRENCY_RE.test(a)) {
        if (a === '--test-concurrency') {
          // gpt-review r3 302d84: a separate-form flag with NO value is a malformed command node
          // itself rejects — leave it exactly as typed rather than silently repairing it.
          if (i + 1 >= args.length) return { cmd, args: [...args] };
          requested = args[i + 1];
          i++; // drop its separate value token too
        } else {
          requested = a.slice('--test-concurrency='.length);
        }
        continue;
      }
      kept.push(args[i]);
    }
    const at = kept.indexOf('--test');
    return {
      cmd,
      args: [
        ...kept.slice(0, at + 1),
        // never WIDEN an explicit narrower request (gpt-review r1 172e56)
        `--test-concurrency=${clampedWorkerValue(requested)}`,
        ...kept.slice(at + 1),
      ],
    };
  }
  const pyAt = pytestArgsInsertIndex(cmd, args);
  if (pyAt >= 0) {
    const out = [...args];
    for (let i = pyAt; i < out.length; i++) {
      const a = String(out[i]);
      if ((a === '-n' || a === '--numprocesses') && i + 1 < out.length) {
        out[i + 1] = clampedWorkerValue(out[i + 1]);
        i++;
      } else if (/^-n.+$/.test(a)) {
        out[i] = `-n${clampedWorkerValue(a.slice(2))}`;
      } else if (a.startsWith('--numprocesses=')) {
        out[i] = `--numprocesses=${clampedWorkerValue(a.slice('--numprocesses='.length))}`;
      }
    }
    return { cmd, args: out };
  }
  return { cmd, args: [...args] };
}

// ── plan 4248 T3: a landing-queue head run is WIDENED to the whole-box budget at award ──────────
// The mirror of clampFailOpenCommand, for the one run that should be full width. TEST_QUEUE_WHOLE_BOX
// in the child env reaches every runner that sizes itself at load time INSIDE the child (both
// vitest configs, a pytest run with no -n of its own). It cannot reach a width already baked into
// argv BEFORE the wait: the land spine builds its full-suite `python -m pytest … -n N` and its
// battery's `node --test --test-concurrency=N` from the ordinary per-slot budget in its own process
// (land-gate-pytest.mjs's fullPytestArgs, gates-runner.mjs's batteryConcurrencyArgs), and this
// wrapper's own injectPytestParallelism runs before the wait too. So for a head run this rewrites
// those two widths to the whole-box figure computed NOW, at award (live free memory, after any
// sibling's resident set). WIDEN-ONLY: a value already at or above the whole-box figure is kept,
// so a head run is never narrower than it would have been before plan 4248; a non-numeric value
// (`-n auto`) and a command with no width in argv are left exactly as typed. `widths` are LAZY
// getters so the budget (and pytest-workers.mjs's explain line) is only computed for the width the
// command actually carries. Pure: returns a fresh `{ cmd, args, widened }`, where `widened` lists
// `{ flag, from, to }` for the log line.
function widenNumeric(value, getTarget) {
  const s = value == null ? '' : String(value);
  if (!/^[0-9]+$/.test(s)) return null;
  // plan 4627: `-n 0` is pytest's explicit "no xdist" — a serial run, never a width to widen.
  if (Number(s) < 1) return null;
  const target = getTarget();
  if (!Number.isSafeInteger(target) || target < 1) return null;
  return Number(s) < target ? String(target) : null;
}

export function widenHeadCommand({ cmd, args }, widths = {}) {
  const widened = [];
  const testAt = nodeTestFlagIndex(cmd, args);
  if (testAt >= 0 && typeof widths.testConcurrency === 'function') {
    // node's own last-wins reading: only the LAST --test-concurrency decides, so only it is widened.
    let last = -1;
    for (let i = 0; i < args.length; i++) {
      if (TEST_CONCURRENCY_RE.test(String(args[i]))) last = i;
    }
    if (last < 0) return { cmd, args: [...args], widened };
    const out = [...args];
    const a = String(out[last]);
    if (a === '--test-concurrency') {
      if (last + 1 >= out.length) return { cmd, args: out, widened }; // malformed: node rejects it
      const to = widenNumeric(out[last + 1], widths.testConcurrency);
      if (to !== null) {
        widened.push({ flag: '--test-concurrency', from: out[last + 1], to });
        out[last + 1] = to;
      }
    } else {
      const from = a.slice('--test-concurrency='.length);
      const to = widenNumeric(from, widths.testConcurrency);
      if (to !== null) {
        widened.push({ flag: '--test-concurrency', from, to });
        out[last] = `--test-concurrency=${to}`;
      }
    }
    return { cmd, args: out, widened };
  }
  const pyAt = pytestArgsInsertIndex(cmd, args);
  if (pyAt >= 0 && typeof widths.pytestWorkers === 'function') {
    const out = [...args];
    for (let i = pyAt; i < out.length; i++) {
      const a = String(out[i]);
      if ((a === '-n' || a === '--numprocesses') && i + 1 < out.length) {
        const to = widenNumeric(out[i + 1], widths.pytestWorkers);
        if (to !== null) {
          widened.push({ flag: a, from: out[i + 1], to });
          out[i + 1] = to;
        }
        i++;
      } else if (/^-n.+$/.test(a)) {
        const to = widenNumeric(a.slice(2), widths.pytestWorkers);
        if (to !== null) {
          widened.push({ flag: '-n', from: a.slice(2), to });
          out[i] = `-n${to}`;
        }
      } else if (a.startsWith('--numprocesses=')) {
        const from = a.slice('--numprocesses='.length);
        const to = widenNumeric(from, widths.pytestWorkers);
        if (to !== null) {
          widened.push({ flag: '--numprocesses', from, to });
          out[i] = `--numprocesses=${to}`;
        }
      }
    }
    return { cmd, args: out, widened };
  }
  return { cmd, args: [...args], widened };
}

// The production whole-box widths for a head run: the battery's CPU-axis width (the same axis
// gates-runner.mjs's batteryConcurrencyArgs reads, `budget: null` — the memory axis is pytest's
// measured figure and says nothing about `node --test`), and the pytest policy's own worker count
// (memory axis, PYTEST_WORKERS tune-down and the remote ceiling included). `pytestWorkerCount` is
// the optionally-loaded scripts/pytest-workers.mjs function; absent → no pytest widening.
function defaultHeadWidths(env, pytestWorkerCount, opts = {}) {
  const cpu = opts.cpu ?? detectedCpuCount();
  return {
    testConcurrency: () => perSlotWorkerBudgetDetail(cpu, env, { budget: null }).cpuBudget,
    pytestWorkers:
      typeof pytestWorkerCount === 'function'
        ? () => pytestWorkerCount(cpu, env, { ...opts.workerBudgetOpts })
        : undefined,
  };
}

// plan 4627 T3: the non-head award-time widths. Only the pytest MEMORY axis is re-sized: the
// occupancy env (BUSY_SIBLINGS_ENV / RAMPING_WORKERS_ENV) changes the memory divisor and nothing
// else, so the battery's CPU-axis `--test-concurrency` would come out identical and is left alone.
function defaultSlotWidths(env, pytestWorkerCount) {
  const cpu = detectedCpuCount();
  return {
    pytestWorkers:
      typeof pytestWorkerCount === 'function' ? () => pytestWorkerCount(cpu, env) : undefined,
  };
}

// plan 4627 T1: the width a command carries — the LAST numeric `--test-concurrency` of a
// `node --test` run, or the last numeric `-n`/`--numprocesses` of a pytest run (the positions
// widenHeadCommand reads). `{ flag, value }` or null (no numeric width: `-n auto`, none at all).
export function commandWidth({ cmd, args }) {
  let found = null;
  if (nodeTestFlagIndex(cmd, args) >= 0) {
    for (let i = 0; i < args.length; i++) {
      const a = String(args[i]);
      if (a === '--test-concurrency' && i + 1 < args.length) {
        found = { flag: '--test-concurrency', raw: String(args[i + 1]) };
      } else if (a.startsWith('--test-concurrency=')) {
        found = { flag: '--test-concurrency', raw: a.slice('--test-concurrency='.length) };
      }
    }
  } else {
    const pyAt = pytestArgsInsertIndex(cmd, args);
    if (pyAt < 0) return null;
    for (let i = pyAt; i < args.length; i++) {
      const a = String(args[i]);
      if ((a === '-n' || a === '--numprocesses') && i + 1 < args.length) {
        found = { flag: '-n', raw: String(args[i + 1]) };
        i++;
      } else if (/^-n.+$/.test(a)) {
        found = { flag: '-n', raw: a.slice(2) };
      } else if (a.startsWith('--numprocesses=')) {
        found = { flag: '-n', raw: a.slice('--numprocesses='.length) };
      }
    }
  }
  if (!found || !/^[0-9]+$/.test(found.raw) || Number(found.raw) < 1) return null;
  return { flag: found.flag, value: Number(found.raw) };
}

// Only flags BEFORE the command belong to queued-run; everything from the first
// non-flag token on is the wrapped command, passed through VERBATIM (its own
// --label / -- / anything must never be consumed here).
export function parseArgs(argv) {
  let label;
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === '--') {
      i++;
      break;
    }
    if (a === '--label') {
      if (i + 1 >= argv.length) throw new Error(`queued-run: --label needs a value\n${USAGE}`);
      label = argv[i + 1];
      i += 2;
      continue;
    }
    break;
  }
  const cmd = argv[i];
  if (!cmd) throw new Error(USAGE);
  return { label: label ?? `manual:${cmd}`, cmd, args: argv.slice(i + 1) };
}

// Hold a slot for the whole child run; resolve to the exit code to forward.
// opts: { spawnOpts, queueOpts, tier, yieldToHead, announceAdmitted, spawn } — test seams; production
// callers pass nothing. `tier` keeps its pre-3226 override semantics: passing it skips the landing-queue read
// entirely (a test seam, not a production path), and `yieldToHead` is an independent override in
// that same mode (default false, matching pre-3226 behavior when omitted).
//
// The session's scheduling class (plan 2716 + 3226) does two things here: it rides the queue
// TICKET (so a high-priority session's run is served ahead of waiting background work — the
// landing-queue head resolves `high` here too, plan 3226) and it sets the child's CPU class (so a
// low-priority session's heavy tree yields cores to everyone else, AND so ANY tier's heavy tree
// yields while a local land is in flight at the head and this session is not it). Resolved ONCE
// per run, before the wait, via the one queue read `resolveSchedulingClass` makes — an operator
// bumping the plan's `priority:` mid-queue affects the NEXT run, not this one, which keeps the
// ticket's tier stable for the whole wait.
//
// plan 4248: the same read also says whether THIS session is the landing-queue head
// (`landingHead`). A head's ticket takes both slots and never fails open on the wait ceiling
// (test-queue.mjs), and its child runs with TEST_QUEUE_WHOLE_BOX=1, its baked-in width widened to
// the whole-box budget at award (widenHeadCommand), and — even when the queue fail-opened on a
// broken dir — never the plan-4236 clamp. In the `opts.tier` test-seam mode `opts.landingHead` is
// the matching override (default false). `opts.headWidths` is a test seam for the whole-box widths
// (see widenHeadCommand); `opts.pytestWorkerCount` is the optionally-loaded pytest policy the CLI
// hands in for the production widths.
//
// plan 6991: `opts.joinCap` joins this run to the shared Windows CPU cap. It is the FIRST statement,
// above resolveSchedulingClass() (which can start git): only a process that has made no
// non-detached spawn is in no job, and only such a process may join the shared cap. main() wires
// the real join; in-process callers and tests get the no-op default.
export async function runQueued({ label, cmd, args }, opts = {}) {
  (opts.joinCap ?? (() => false))();
  const scheduling =
    opts.tier !== undefined
      ? {
          tier: opts.tier,
          yieldToHead: opts.yieldToHead ?? false,
          landingHead: opts.landingHead === true,
        }
      : resolveSchedulingClass();
  const { tier, yieldToHead } = scheduling;
  const landingHead = scheduling.landingHead === true;
  // plan 4003 T1: on STDERR, not stdout. This wrapper's stdout belongs to the WRAPPED COMMAND —
  // it is inherited verbatim by the child and real consumers parse it as the command's own data
  // (`queued-run.test.mjs`'s argv round-trip does `JSON.parse(stdout)`, and a marker there breaks
  // it outright). stderr is already this wrapper's own diagnostic channel — the pytest-parallelism
  // notice goes there — and `runViaTestQueue` pipes BOTH streams into one capture, so the reader
  // sees the marker either way. The plan's execution note said stdout for the reason "the parent
  // already reads the child's stdout"; that reason holds for stderr too, and stdout does not
  // survive the ownership test.
  const announceAdmitted =
    opts.announceAdmitted ?? (() => process.stderr.write(`${TEST_SLOT_ADMITTED_MARKER}\n`));
  // plan 4248 (orchestrator decision S13): THIS process is the one authority on head identity (it
  // resolved `landingHead` itself — by the LANDING_QUEUE_HEAD env or by its own worktree branch),
  // and a head ticket waits past the ordinary fail-open ceiling. So a head says so ONCE, on stderr
  // (the same channel and reasoning as the admission marker above), BEFORE withTestSlot starts the
  // wait — which lets a parent that armed the ordinary pre-admission backstop (runViaTestQueue)
  // re-arm to the head backstop in time. A non-head run writes nothing new. `announceHeadWait` is a
  // test seam of the same shape as `announceAdmitted`.
  if (landingHead) {
    (opts.announceHeadWait ?? (() => process.stderr.write(`${TEST_SLOT_HEAD_WAIT_MARKER}\n`)))();
  }
  return (opts.withTestSlot ?? withTestSlot)(
    label,
    async ({ admitted, occupancy = null, setWorkers = () => {} } = { admitted: true }) => {
      // plan 4003 T1 / plan 4006 review round 2 (finding 0cb34c residual): the marker means the
      // wrapped command is starting NOW — whether `withTestSlot` awarded a genuine queue slot or
      // fail-opened (`TEST_QUEUE_DISABLE=1`, a queue I/O error, or max-wait expiry: the callback
      // still runs on every one of those paths). Everything before this line was queue wait (or no
      // wait at all, on a fail-open); everything after it is the wrapped command's own run. A
      // fail-open is deliberately NOT starvation: the command really is starting immediately, which
      // is exactly the moment a caller's own run-timeout cap must begin bounding it — see
      // `runViaTestQueue`'s matching header comment in done-worktree.mjs (the reader side of this
      // same contract) for why. Announced BEFORE the spawn so the marker can never interleave into
      // the middle of a line the child writes (the child inherits this process's streams). One
      // line, one fixed token, no prose: see TEST_SLOT_ADMITTED_MARKER for why the existing
      // human-readable "slot acquired" line is not a wire contract, and `announceAdmitted` above
      // for why it goes to stderr.
      //
      // `announceAdmitted` is a test seam of the same shape as `log` in injectPytestParallelism —
      // a unit test injects it instead of capturing the real process stdout; production callers
      // pass nothing.
      //
      // plan 4627 T1: called BELOW, after the width is decided (still before the spawn), so the
      // admitted-width line precedes the admission marker — see TEST_SLOT_WIDTH_MARKER.
      // plan 4236 T2: a run the queue never admitted (fail-open) runs clamped — see
      // clampFailOpenCommand. A genuinely admitted run is spawned exactly as before.
      let runCmd = cmd;
      let runArgs = args;
      let spawnOpts = { stdio: 'inherit', ...opts.spawnOpts };
      if (landingHead) {
        // plan 4248: the head is the one run that should be full width — whole-box env always,
        // never the fail-open clamp (see the header note above runQueued). plan 4627 T4: plus the
        // award-time occupancy. Whole-box sizing still reserves sibling ramp charges.
        const headEnv = {
          ...(spawnOpts.env ?? process.env),
          ...occupancyEnv(occupancy),
          [WHOLE_BOX_ENV]: '1',
        };
        spawnOpts = { ...spawnOpts, env: headEnv };
        if (admitted === false) {
          console.error(
            `queued-run: "${label}" is the landing-queue head and the test queue fail-opened — ` +
              `running it UNCLAMPED at the whole-box budget (${WHOLE_BOX_ENV}=1), not at ` +
              `${FAIL_OPEN_CONCURRENCY} worker(s): the head is the one run that should be full ` +
              'width (plan 4248)',
          );
        }
        // Not on a remote sandbox: its min(4, cpu) ceiling stays (pytest-workers.mjs), and the
        // battery's CPU axis there is not the dev box this budget describes.
        if (!isCloudSession(headEnv)) {
          const widths =
            opts.headWidths ?? defaultHeadWidths(headEnv, opts.pytestWorkerCount, opts);
          const w = widenHeadCommand({ cmd, args }, widths);
          ({ cmd: runCmd, args: runArgs } = w);
        }
        // One human-readable summary, including unchanged widths and a missing policy.
        // The separate TEST_SLOT_WIDTH marker below remains the land's wire contract.
        const beforeWidth = commandWidth({ cmd, args });
        const afterWidth = commandWidth({ cmd: runCmd, args: runArgs });
        const missingPolicy =
          pytestArgsInsertIndex(cmd, args) >= 0 &&
          typeof opts.pytestWorkerCount !== 'function' &&
          !opts.headWidths?.pytestWorkers;
        const reason = missingPolicy
          ? 'missing policy scripts/pytest-workers.mjs; kept the supplied width'
          : isCloudSession(headEnv)
            ? 'kept the supplied width; widening is skipped on a remote sandbox'
            : beforeWidth && afterWidth && afterWidth.value > beforeWidth.value
              ? `widened from ${beforeWidth.value} to ${afterWidth.value} by the whole-box budget read at award`
              : 'kept the supplied width because the whole-box target was not larger or the width is not numeric';
        if (beforeWidth || afterWidth || missingPolicy) {
          (opts.log ?? console.error)(
            `queued-run: landing-queue head "${label}" - running ${afterWidth?.value ?? 'the supplied/default'} worker(s): ${reason}`,
          );
        }
      } else if (admitted === false) {
        ({ cmd: runCmd, args: runArgs } = clampFailOpenCommand({ cmd, args }));
        spawnOpts = { ...spawnOpts, env: failOpenEnv(spawnOpts.env ?? process.env) };
        console.error(
          `queued-run: "${label}" was NOT admitted by the test queue (fail-open) — running it ` +
            `CLAMPED to ${FAIL_OPEN_CONCURRENCY} worker(s) (${FAIL_OPEN_ENV}=1) so an unserialized ` +
            'run cannot add a third full-box job (plan 4236)',
        );
      } else if (hasOccupancy(occupancy)) {
        // plan 4627 T3: an ordinary admitted run re-sizes at award too. The land (and this
        // wrapper's own injectPytestParallelism) sized `-n` BEFORE the wait, from a split that
        // assumed the other slot was empty; at award the queue knows whether it is. Only when the
        // reading is non-empty (a busy or ramping sibling): an all-empty one IS the pre-wait split,
        // so such a run keeps its argv and env untouched (the plan-4236 negative control). The child
        // gets the occupancy env (so anything sizing itself inside it reads the same answer) and a
        // baked-in pytest `-n` is widened to the award-time budget — widen-only, exactly the head's
        // contract, so a run is never narrower than it was before plan 4627.
        const slotEnv = { ...(spawnOpts.env ?? process.env), ...occupancyEnv(occupancy) };
        spawnOpts = { ...spawnOpts, env: slotEnv };
        if (!isCloudSession(slotEnv)) {
          const widths = opts.slotWidths ?? defaultSlotWidths(slotEnv, opts.pytestWorkerCount);
          const w = widenHeadCommand({ cmd, args }, widths);
          ({ cmd: runCmd, args: runArgs } = w);
          for (const { flag, from, to } of w.widened) {
            console.error(
              `queued-run: "${label}" — widened ${flag} ${from} -> ${to}, re-sized at award ` +
                `against ${occupancy.busySiblings} busy sibling slot(s) (plan 4627)`,
            );
          }
        }
      }
      // plan 4627 T1/T2: say what width this run actually spawns with — one machine-readable line
      // the land reads to size its cap and telemetry (TEST_SLOT_WIDTH_MARKER) — and record it on
      // the ticket so a later arrival can charge this run while it ramps (T4).
      const before = commandWidth({ cmd, args });
      const after = commandWidth({ cmd: runCmd, args: runArgs });
      if (before && after) {
        (opts.announceWidth ?? ((line) => process.stderr.write(`${line}\n`)))(
          formatAdmittedWidthLine({
            flag: after.flag,
            from: before.value,
            to: after.value,
            head: landingHead,
          }),
        );
        // review r1 (9fa522): a `node --test` run records its width too, under its own kind, so a
        // later arrival charges a ramping battery at the battery's per-worker figure.
        setWorkers(after.value, after.flag === '-n' ? 'pytest' : 'node-test');
      }
      // plan 5310 S3: hand a vitest child its slot-aware width — the configs no longer import the
      // queue. Computed on the FINAL env above, so a head, fail-open or occupancy run gets its own.
      if (typeof opts.withVitestSlotWorkers === 'function') {
        spawnOpts = {
          ...spawnOpts,
          env: opts.withVitestSlotWorkers(spawnOpts.env ?? process.env),
        };
      }
      announceAdmitted();
      // `opts.spawn` is a test seam (records the argv/env, then delegates); production passes none.
      const child = (opts.spawn ?? spawnWithTreeKill)(runCmd, runArgs, spawnOpts);
      // Synchronously, on the pid we just got: the demotion is inherited by everything the child
      // forks afterwards (pnpm → vitest workers, python → pytest-xdist), so the whole tree comes
      // up below-normal. Never throws, never elevates — see session-priority.mjs.
      applyCpuClass(child.pid, tier, { yieldToHead });
      const { code, error } = await waitForExit(child);
      if (error) {
        console.error(`queued-run: failed to spawn ${cmd} — ${error?.message ?? error}`);
        return 1;
      }
      return code ?? 1;
    },
    {
      tier,
      landingHead,
      // plan 4395 F8: re-resolve the plan-stamp tier on each waiting heartbeat so an operator
      // raise mid-queue lifts this ticket (never lowers it — test-queue's higherTier). Only in the
      // production path: an injected `opts.tier` is a test seam that pins the tier for the wait.
      ...(opts.tier === undefined
        ? {
            resolveTier: () => {
              refreshOriginMasterThrottled(); // plan 4395 review F: a separate clone sees the raise
              return resolveSchedulingClass().tier;
            },
          }
        : {}),
      ...opts.queueOpts,
    },
  );
}

export function loadPytestPolicy(load) {
  return importOptional(
    new URL('./pytest-workers.mjs', import.meta.url),
    load ?? (() => import('./pytest-workers.mjs')),
  );
}

// The CLI entry. Owns the exit contract, INCLUDING the explicit process.exit: the wrapped child
// tree must not keep this process alive, so a run through the root path-compat shim has to end the
// process here exactly as a direct run does.
export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  try {
    const policy = await loadPytestPolicy();
    parsed = {
      ...parsed,
      ...injectPytestParallelism(parsed, {
        cwd: process.cwd(),
        xdistArgsForTargets: policy?.pytestXdistArgsForTargets ?? null,
      }),
    };
    const code = await runQueued(parsed, {
      joinCap: () => joinHeavyCpuCap(),
      pytestWorkerCount: policy?.pytestWorkerCount ?? null,
      withVitestSlotWorkers: policy?.withVitestSlotWorkers ?? null,
    });
    process.exit(code);
  } catch (e) {
    console.error(`queued-run: unexpected error — ${e?.stack ?? e}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
