#!/usr/bin/env node
// scripts/coord/test-queue.mjs — machine-global test-run slot queue (plan 1750).
//
// THE PROBLEM: every session's `.husky/pre-push` runs the full backend vitest
// suite (via run-land-tests.mjs) whenever backend/ changed. Each run spins a
// vitest worker pool (~1 proc/core). With ~5–7 parallel sessions pushing around
// the same time, dozens of test processes contend for the same cores →
// sustained overload → the 600s bound trips or every file times out. Plan 978's
// isolation-retry TOLERATES the resulting flake after the fact; this queue
// PREVENTS the herd by capping how many heavy test runs execute concurrently,
// machine-wide. The two compose: the queue caps concurrency, 978 heals whatever
// flake still slips through.
//
// CONSUMERS: run-land-tests.mjs (the pre-push / done-worktree gates) and — since
// plan 1785 — queued-run.mjs, the MANUAL wrapper (`pnpm --filter @vetapp/backend
// test:queued`, or `node scripts/queued-run.mjs <cmd…>` for any heavy command,
// pytest whole-dir sweeps included), so hand-launched full-suite debug runs take
// a ticket too instead of becoming the herd beside live gate runs.
//
// WHY os.tmpdir(), not the repo: the contended resource is the MACHINE's CPU
// across all repos (vetapp + siblings share one dev box), so the queue dir is
// machine+user-global — `path.join(os.tmpdir(), 'claude-test-queue')` — shared
// by every session in every repo. Once a sibling adopts this script + the
// run-land-tests.mjs wiring (coord sync), it joins the SAME queue automatically.
//
// TICKET PROTOCOL (multi-holder FIFO semaphore — deliberately NOT excl-lock.mjs,
// which is a single-holder O_EXCL primitive; here N holders coexist by design,
// and unlike the retired seed lock's single-registry-behind-a-meta-mutex,
// tickets are per-process FILES so no writer ever contends with another):
//   acquire(label) writes `<startedWaiting-ms>-<pid>.json` =
//   { pid, host, label, tier, landingHead?, startedWaiting, heartbeat, startedRunning? }, then
//   polls (~1.5s):
//   refresh own heartbeat (throttled to the ~10s HEARTBEAT_MS cadence — the
//   poll READS every 1.5s for responsiveness but only WRITES every ~10s, so
//   5-7 queued sessions don't hammer the shared tmpdir), prune tickets whose
//   heartbeat is older than STALE_MS (holder crashed — pid reuse is also
//   covered: a reused pid can't refresh a dead session's ticket), order live
//   WAITING tickets by priority tier then FIFO, and if my ticket is among the
//   first N (TEST_QUEUE_CONCURRENCY, default 2) → hold a slot: heartbeat timer (~10s)
//   + signal-wired release() returned to caller. Ticket writes go through the
//   SHARED atomic-write helper (fsync+tmp-then-rename — the plan-1733
//   lock lesson, extracted to atomic-write.mjs in plan 1761) so a
//   concurrent reader never sees a torn write as anything worse than a
//   skippable parse failure and a failed write can't leave a live-looking tmp
//   file. The write shape is ALL this queue shared with the retired seed lock: the
//   heartbeat/staleness/FIFO core here stays deliberately separate (see the
//   TICKET PROTOCOL note above — plan 1761 evaluated a shared holder module
//   and declined it).
//
// HOLDER CONTRACT — do not block the event loop while holding a slot. The
// holding process's heartbeat is a setInterval; a caller that sits in
// spawnSync/execSync for minutes starves it, the ticket goes stale, and rival
// waiters legitimately prune a LIVE holder and over-admit past N — silently
// re-creating the herd this queue exists to prevent. run-land-tests.mjs runs
// vitest via ASYNC spawn for exactly this reason (plan 1750 review finding 0).
//
// FAIL-OPEN INVARIANT (the landing-queue lesson: queue machinery must never
// WEDGE every push):
//   - MAX_WAIT_MS (~20 min) ceiling → RELEASE the ticket, then proceed
//     unserialized with a logged warning — UNLESS every slot holder is provably
//     live (plan 4249 T2, see LIVE-HOLDER WAIT below), in which case the waiter
//     keeps waiting up to the hard live-holder ceiling (resolveLiveHolderMaxWaitMs,
//     = the landing-head ceiling, 65 min) and fails open there. The ticket must
//     not stay queued on any fail-open: a failed-open process that kept its
//     FIFO-oldest ticket would later be awarded a slot it no longer needs,
//     starving a genuine waiter behind it.
//   - A PUSH-WIDE deadline (TEST_QUEUE_WAIT_DEADLINE_MS, stamped once per push by
//     the pre-push hook, plan 4249 S8) passing → the same fail-open, for any
//     waiter (the landing-queue head included, still unclamped), at any point in
//     its wait; it bounds the SUM of one push's queue waits so the push stays
//     inside its fixed cap.
//   - A transient fs error INSIDE the wait loop (AV/sync-scan EBUSY/EACCES —
//     the class the plan-1703 retry exists for) retries on the next
//     poll; a PERSISTENT one (≥10 consecutive failed polls ≈ 15s — queue dir
//     quarantined, permissions revoked, disk full) fails open immediately, as
//     does a failure to even create the queue dir/ticket.
//   - TEST_QUEUE_DISABLE=1 → bypass entirely (emergency hatch).
//   - TEST_QUEUE_DIR=<path> → redirect the queue dir (test isolation that
//     keeps the real acquire path, unlike the bypass).
//   - release() is best-effort and idempotent. Kill paths: SIGINT/SIGTERM and
//     process.exit free the slot via the wired handlers; an uncatchable kill
//     (SIGKILL, Windows Job-Object termination — what run_bounded escalates
//     to) CANNOT run them, by OS design — that ticket is reclaimed by rivals'
//     stale-pruning within ~STALE_MS (90s). Accepted: a bounded 90s slot leak
//     on hard kills, in exchange for zero daemons/helpers.
//
// PRIORITY TIERS (plan 2716) — a ticket carries the acquiring session's
// scheduling class (`session-priority.mjs` resolves it from the session's
// claimed plan's `priority:` frontmatter; callers PASS it in as `opts.tier`, so
// this module stays git-free and its battery stays repo-free). WAITING tickets
// are served highest tier first, FIFO within a tier.
//
//   NEVER PREEMPT. A ticket that has been AWARDED a slot stamps `startedRunning`
//   and is thereafter counted as a holder unconditionally — a `high` arrival can
//   never displace a running `low` job. That stamp is not bookkeeping garnish:
//   without it, a rival's recomputation would rank the arriving `high` above the
//   already-running `low`, admit it, and run N+1 jobs at once — silently
//   re-creating the very herd this queue exists to cap. (The already-running
//   process never re-checks, so "eviction" cannot actually stop it.)
//
//   STARVATION GUARD. A waiting `low` ticket older than TEST_QUEUE_LOW_PROMOTE_MS
//   (default 10 min — it MUST stay under the 20-min MAX_WAIT_MS fail-open
//   ceiling, or no live waiter ever reaches it) is ordered AS `medium`, so a steady drip of medium work
//   cannot hold a background run out forever. Deliberately capped at `medium`
//   and deliberately one-directional: `medium` never ages into `high`. `high` is
//   the operator-in-the-loop tier and is rare by construction, so the residual
//   "medium behind an unbroken stream of highs" case is accepted, not guarded.
//
//   ROLLOUT / MIXED VERSIONS. A ticket written by a pre-2716 process (a stale
//   long-running holder, an unsynced sibling repo) has no `tier` (→ `medium`,
//   the ruled default) and no `startedRunning` (→ ranked as a waiter). Since it
//   is also the OLDEST waiter, plain FIFO still awards it its slot — the only
//   divergence is a `high` arrival jumping ahead of it, which can over-admit by
//   one until that legacy run finishes. Bounded, transient, and only while two
//   versions coexist.
//
// LANDING-QUEUE HEAD (plan 4248, operator ruling 2026-09-26: the head owns the whole heavy-test
// box until it lands). The session at the head of the LANDING queue is the one job every other
// land waits on, so its ticket carries `landingHead: true` (callers PASS it in as
// `opts.landingHead`, resolved by session-priority.mjs's `resolveSchedulingClass` exactly like
// `tier` — this module still owns no git/plan knowledge). Four rules, all in the pure core below
// or in acquire():
//   - A RUNNING head ticket counts as `concurrency` running jobs, so nothing new is admitted beside
//     it until it releases. The slot COUNT is untouched (plan 1750's fixed-2 ruling): the head
//     takes BOTH slots rather than adding a third.
//   - A WAITING head ticket sorts first among waiters regardless of tier (pinned in compareWaiting,
//     so a future tier change cannot demote it) and is awarded as soon as ONE slot is free — it
//     never waits for an empty box. In that pass it is admitted ALONE, since it takes both slots.
//   - NEVER PREEMPT still holds: a sibling already running when the head arrives finishes on its
//     own (at the idle CPU class, plan 3226's yield); the head waits for it to free a slot.
//   - The head never fails open on MAX_WAIT_MS. It waits for a real slot up to its OWN ceiling,
//     HEAD_MAX_WAIT_MS (65 min, `TEST_QUEUE_HEAD_MAX_WAIT_MS`; orchestrator decision S11): just above
//     the 3803 s pytest cap that bounded the plan-4188 sibling, so an ordinary sibling run always
//     frees a slot first, while a live-but-wedged sibling that keeps heartbeating cannot hold the
//     head forever. Past that ceiling the head fails open (the plan-3226 accepted cost: the sibling
//     runs at the idle class beside it). The broken-queue-dir and setup-failure bails still fire
//     for it as for anyone. On EVERY fail-open the runners skip the plan-4236 clamp for a head: it
//     is the one job that should run full width.
// Its runners also set WHOLE_BOX_ENV in the child env, so the per-slot budget divides by 1, not by
// the slot count (perSlotWorkerBudgetDetail). Two tickets claiming the head at once should never
// happen; if it does, compareWaiting's normal order picks the first and only that one is treated as
// the head for admission. MIXED VERSIONS: a pre-4248 process ignores the flag, counts a running
// head as ONE job, and may admit one waiter into the second slot — bounded and transient, like the
// plan-2716 rollout note above.
//
// LIVE-HOLDER WAIT (plan 4249 T2, decision S6). Before this, the MAX_WAIT_MS bail was a pure
// wall-clock check: under sustained load two healthy batteries each take 40-60 min, so the 20-min
// fail-open fired as the NORMAL path and admitted a third full job beside them (the loop plan 4249
// exists to break). Now, once a non-head waiter passes MAX_WAIT_MS, it asks whether every RUNNING
// slot holder is provably live, and keeps waiting while they are:
//   - a SAME-HOST holder is live only when its pid probes alive AND the OS start-time token it
//     wrote (`startToken`, a second write right after the startedRunning stamp) still matches — the
//     probe battery-lock.mjs's holderProvedLive trusts (plan 4236 T3), built from the same
//     worktree-lock.mjs primitives (pidAlive / processStartToken / holderIdentity). Imported from
//     worktree-lock.mjs, NOT battery-lock.mjs: battery-lock pulls coord-git.mjs in, and this module
//     is loaded by the vitest configs and pytest-workers.mjs, which must stay off that graph. A
//     recycled pid (alive, token differs) is DEAD. A ticket with NO token (a holder running a
//     pre-4249 copy of this module from an older worktree, or an injected pid) is live on the
//     weaker proof: pid alive AND heartbeat fresh (review fix a37b56 — without it every legacy
//     holder read unproven for days). An unreadable probe is UNPROVEN — and unproven fails open
//     exactly as before, so the change can only ever make a waiter wait LONGER behind holders it
//     can prove, never wedge it behind ones it cannot (the hard ceiling below bounds even that).
//   - a CROSS-HOST holder (defensive only: the queue dir is per-machine, TEST_QUEUE_DIR is a
//     test-isolation override, and cross-host sharing is unsupported) is live on its fresh
//     heartbeat alone; the pid means nothing here.
//   - a holder already STALE (heartbeat > STALE_MS) was never counted as a holder — its slot is
//     free and the waiter is simply admitted, as always.
//   - an awarded-but-not-yet-stamped waiter counts as live for that poll (its heartbeat is fresh and
//     it stamps within one poll; if it died instead, it goes stale within STALE_MS).
// The probe runs ONLY past MAX_WAIT_MS, and each (host, pid, token) identity verdict is cached per acquire
// (on win32 it is one blocking PowerShell spawn); pidAlive, which is a no-signal kill, is re-checked
// every poll. A cached SAME whose holder then dies and whose pid is recycled inside the STALE_MS
// window reads live for at most that window, after which the stale heartbeat frees the slot anyway.
// HARD CEILING: resolveLiveHolderMaxWaitMs() = resolveHeadMaxWaitMs() (65 min). Chosen, not
// invented: HEAD_MAX_WAIT_MS is already the measured "an ordinary sibling run always frees a slot
// first" bound (just above the 3803 s pytest cap), and using the SAME value keeps the invariant
// that an ordinary waiter never out-waits the landing head (which has priority anyway). Plan 4236's
// 360-min HARD_STALE_MIN was rejected: that is a single-holder REAP ceiling, not a bound on how long
// a push may hang. Every outer bound that wraps a queued non-head run (slotAdmissionBackstopMs, the
// pre-push run_bounded caps via TEST_QUEUE_WAIT_BUDGET_S) is sized from this ceiling. The head path
// is untouched: it already never fails open on MAX_WAIT_MS.
//
// PURE CORE: computeHolders(tickets, now, concurrency, staleMs) → Set<pid> (and its admission
// twin computeHolderKeys → Set<holderKey>, keyed by (host, pid) since plan 4249 r2) is a
// pure function so tier+FIFO ordering, the never-preempt rule, the concurrency-N
// cut, and stale pruning are unit-tested (test-queue.test.mjs, the node --test
// battery) without spawning.

import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  statSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
// plan 4249 S7: the repo's one GIT_*-scrubbing common-dir resolver (already in this module's graph
// via worktree-lock.mjs) — never coord-git.mjs, which the vitest configs must not load.
import { resolveCommonDirPath } from './lock-path.mjs';
import { join } from 'node:path';
import { tmpdir, hostname, freemem as osFreemem } from 'node:os';
import { atomicWriteJsonSync } from './atomic-write.mjs';
// plan 4249 T2: the same-host liveness + identity primitives battery-lock.mjs's holderProvedLive is
// built from (see LIVE-HOLDER WAIT in the header for why not battery-lock.mjs itself).
import { pidAlive, processStartToken, holderIdentity, selfStartToken } from './worktree-lock.mjs';
import { cpuCapPercent } from './win-cpu-cap.mjs';
import {
  PRIORITY_DEFAULT,
  PRIORITY_SORT_WEIGHT,
  normalizePriorityTier,
} from './build-index-lib.mjs';
// The memory axis (plan 3954 T3) lives in its own module — see that module's header for why it
// is not inlined here (the scripts/**-module-layout import-boundary rule, and a genuinely new
// module gets its own name-paired test file instead of growing this one's).
import {
  loadPytestMemoryBudget,
  memoryDivisor,
  memoryWorkerBudget,
  BATTERY_PER_WORKER_BYTES,
} from './pytest-memory-budget.mjs';
// plan 4295: the warn-only "crowded box" check (S2: called once per acquire, at admission), plus
// `safeSessionId` — the SAME never-throws wrapper heavy-work.mjs uses internally, reused here
// rather than a second hand-typed try/catch around coordinationSessionId() so the two modules
// agree on what "no id" means. A one-directional import — heavy-work.mjs never imports this module
// back (see its own header for why), so this is not a require-cycle.
import { warnIfCrowded, safeSessionId } from './heavy-work.mjs';

// TEST_QUEUE_DIR redirects the queue to a scratch dir — for tests that must
// exercise the REAL acquire path (signal wiring, ticket lifecycle) without
// contending on the machine-global queue. TEST_QUEUE_DISABLE=1 can't serve
// those: it bypasses acquire entirely, wiring nothing (plan 1813).
export const DEFAULT_QUEUE_DIR = process.env.TEST_QUEUE_DIR || join(tmpdir(), 'claude-test-queue');
export const DEFAULT_CONCURRENCY = 2; // operator pick, plan 1750
export const POLL_MS = 1500;
export const HEARTBEAT_MS = 10_000;
export const STALE_MS = 90_000;
export const MAX_WAIT_MS = 20 * 60_000;
// Starvation guard (plan 2716). MUST stay BELOW MAX_WAIT_MS: a ticket that reaches the 20-minute
// fail-open ceiling RELEASES and proceeds unserialized, so a promotion window at or past that
// ceiling can never be reached by a live waiter — the guard would be dead code that still reads
// as a working one. The plan's sketch said "default 30 min" without noticing the interaction;
// 10 min preserves the intent (a low ticket held out for a long stretch stops being low) with
// room for the promoted ticket to actually be SERVED before the ceiling. The invariant is pinned
// in test-queue.test.mjs — change one constant and that test tells you about the other.
export const LOW_PROMOTE_MS = 10 * 60_000;
// plan 4248 (orchestrator decision S11): the landing-queue head's own wait ceiling — see
// LANDING-QUEUE HEAD in the header. Must stay ABOVE MAX_WAIT_MS (pinned in test-queue.test.mjs),
// or the head would fail open sooner than an ordinary waiter.
export const HEAD_MAX_WAIT_MS = 65 * 60_000;

// Review fix (plan 4248): the head ceiling must never resolve BELOW the ordinary fail-open
// ceiling, or a head could fail open sooner than an ordinary waiter — the exact inversion
// HEAD_MAX_WAIT_MS > MAX_WAIT_MS exists to prevent. `TEST_QUEUE_HEAD_MAX_WAIT_MS` and
// `TEST_QUEUE_MAX_WAIT_MS` are independent env vars a caller (or a stale ops runbook) can set to
// any values, so a low head override alongside a raised ordinary ceiling — or simply the default
// head constant alongside a raised ordinary one — must still come out no lower than the ordinary
// value actually in force. Resolved with the SAME strict ceiling rule `acquire`'s own `maxWaitMs`
// uses (resolveOrdinaryMaxWaitMs), so the two stay comparable.
export function resolveHeadMaxWaitMs(env = process.env) {
  const ordinaryMaxWaitMs = resolveOrdinaryMaxWaitMs(env);
  const headMaxWaitMs = parseCeilingMs(env.TEST_QUEUE_HEAD_MAX_WAIT_MS, HEAD_MAX_WAIT_MS);
  return Math.max(headMaxWaitMs, ordinaryMaxWaitMs);
}

// Review fix (plan 4249 r2): the ONE grammar for the two wait-CEILING env vars
// (TEST_QUEUE_MAX_WAIT_MS, TEST_QUEUE_HEAD_MAX_WAIT_MS): ASCII digits only, leading zeros
// stripped (decimal, never octal), then 1-12 digits (CEILING_MS_MAX_DIGITS) and > 0.
// Anything else is the default. envInt and the other variables it reads remain unchanged.
export const CEILING_MS_MAX_DIGITS = 12;
export function parseCeilingMs(raw, fallback) {
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) return fallback;
  const digits = raw.replace(/^0+/, '');
  if (digits === '' || digits.length > CEILING_MS_MAX_DIGITS) return fallback;
  return Number(digits);
}

// The ordinary fail-open ceiling in force (acquire's default `maxWaitMs`), via parseCeilingMs.
export function resolveOrdinaryMaxWaitMs(env = process.env) {
  return parseCeilingMs(env.TEST_QUEUE_MAX_WAIT_MS, MAX_WAIT_MS);
}

// plan 4249 T2 (decision S6): the hard ceiling for an ORDINARY waiter behind provably-live holders —
// see LIVE-HOLDER WAIT in the header for why it is exactly the head ceiling. A function of the env,
// like its two siblings, so a TEST_QUEUE_HEAD_MAX_WAIT_MS / TEST_QUEUE_MAX_WAIT_MS override moves
// the waiter and every outer bound sized from it (slotAdmissionBackstopMs) together. Invariant
// (pinned in test-queue.test.mjs): MAX_WAIT_MS <= this <= the head ceiling in force.
export function resolveLiveHolderMaxWaitMs(env = process.env) {
  return resolveHeadMaxWaitMs(env);
}

// plan 4249 S8: an optional absolute queue deadline, in epoch milliseconds.
// A waiter past it fails open with ledger reason 'push-deadline'; before it the live-holder
// and head rules apply. Absent, empty or malformed values mean no deadline. Push tests now
// use their own single wall rather than exporting this legacy queue-wait deadline.
export const WAIT_DEADLINE_ENV = 'TEST_QUEUE_WAIT_DEADLINE_MS';

export function resolveWaitDeadlineMs(env = process.env) {
  const raw = env?.[WAIT_DEADLINE_ENV];
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const v = Number(raw.trim());
  return Number.isSafeInteger(v) && v > 0 ? v : null;
}

// ── plan 4003 T1: the slot-admission marker ──────────────────────────────────
//
// A heavy gate spawned through `queued-run.mjs` spends two completely different kinds of time in
// one child process: WAITING for one of this module's slots, then RUNNING the wrapped command.
// `done-worktree.mjs`'s runViaTestQueue used to arm its kill timer around BOTH, so a battery that
// waited 15 minutes for a slot was tree-killed 15 minutes into its own run — five such kills on
// 2026-09-13 cost 267 minutes with no failing test in any of them.
//
// The marker is how the child tells its parent "the wait is over, my run starts NOW" so the parent
// can arm the run's cap against the RUN. It is a fixed, deliberately unmistakable token rather
// than prose: `acquire`'s own human-readable "slot acquired … after Ns in queue" line is (a) only
// printed when the run actually announced a wait first, and (b) narration that may legitimately be
// reworded — neither is a wire contract. This is.
//
// Defined HERE, beside the queue constants, and imported by both ends (the writer,
// `queued-run.mjs`; the reader, `done-worktree.mjs`'s runViaTestQueue) so the token has exactly
// ONE spelling — a second hand-typed copy on either side is a silent protocol break that degrades
// to today's whole-invocation cap with nothing saying so.
//
// It travels on the WRAPPER's STDERR: `queued-run.mjs`'s stdout is the wrapped command's own, byte
// for byte, and at least one consumer parses it as data. The reader pipes both streams into one
// capture, so the choice of stream is the writer's to make safely.
export const TEST_SLOT_ADMITTED_MARKER = '##TEST-QUEUE-SLOT-ADMITTED##';

// plan 4248 (orchestrator decision S13): the HEAD-WAIT marker. The queued-run CHILD is the one
// authority on whether it is the landing-queue head (it resolves `landingHead` itself, by env OR
// by its own worktree branch), and a head ticket waits past the ordinary fail-open ceiling. So the
// child says so, once, on its STDERR, BEFORE it starts waiting — and a parent that armed the
// ordinary pre-admission backstop (done-worktree's runViaTestQueue) re-arms to the head backstop
// (`slotAdmissionBackstopMs(env, { landingHead: true })`) on sight. The parent's own env signal is
// not reliable on every path (the land-prep child is spawned with a git-only env), which is why the
// child, not the parent, decides. Same one-spelling rule as the admission marker above: defined
// HERE, imported by the writer (queued-run.mjs) and the reader (gates-runner.mjs via its
// `testQueue` container group), never hand-typed twice. A non-head run never writes it.
export const TEST_SLOT_HEAD_WAIT_MARKER = '##TEST-QUEUE-HEAD-WAIT##';

// plan 4627 T1/T2: the ADMITTED-WIDTH marker. The width a queued run actually spawns with is
// decided at award, in the queued-run CHILD (a head widens to the whole box, and since plan 4627 a
// non-head run re-sizes pytest's `-n` against the live occupancy), so the land process that built
// the argv before the wait cannot know it — its run cap and `workers=` telemetry were sized for a
// width the run never had. The child therefore writes ONE line on its STDERR, after the award and
// BEFORE the admission marker (so a reader re-arming its cap on admission already holds the
// width): `<marker> <flag> <from> <to> <head|slot>`. Same one-spelling rule as the markers above:
// written by queued-run.mjs (formatAdmittedWidthLine), read by gates-runner.mjs
// (parseAdmittedWidthLine via its `testQueue` group). Only a command carrying a NUMERIC width
// writes it; `from === to` is a valid line (the width was checked and kept).
export const TEST_SLOT_WIDTH_MARKER = '##TEST-QUEUE-ADMITTED-WIDTH##';

export function formatAdmittedWidthLine({ flag, from, to, head }) {
  return `${TEST_SLOT_WIDTH_MARKER} ${flag} ${from} ${to} ${head ? 'head' : 'slot'}`;
}

// Returns `{ flag, from, to, head }` (from/to as positive integers) for a marker line, else null.
// Leading text before the marker is tolerated (a stream may prefix it); anything malformed is null.
export function parseAdmittedWidthLine(line) {
  const s = String(line ?? '');
  const at = s.indexOf(TEST_SLOT_WIDTH_MARKER);
  if (at < 0) return null;
  const m = /^\s+(\S+)\s+([0-9]+)\s+([0-9]+)\s+(head|slot)\s*$/.exec(
    s.slice(at + TEST_SLOT_WIDTH_MARKER.length),
  );
  if (!m) return null;
  const from = Number(m[2]);
  const to = Number(m[3]);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < 1) return null;
  return { flag: m[1], from, to, head: m[4] === 'head' };
}

// plan 4627 T3/T4: the award-time OCCUPANCY a queued child is sized against, carried in its env by
// the same mechanism as WHOLE_BOX_ENV (set by queued-run.mjs at award, read by
// perSlotWorkerBudgetDetail in whichever process sizes itself). BUSY_SIBLINGS_ENV is how many OTHER
// slots a live run already holds on this host; RAMPING_WORKERS_ENV / RAMPING_BATTERY_WORKERS_ENV
// are the summed pytest / `node --test` worker counts of those siblings that started running less
// than RAMP_MS ago (task 4's ramp-up guard) — two keys because the two runners are charged two
// different per-worker figures. Absent → 0 for all, i.e. exactly the pre-4627 split.
export const BUSY_SIBLINGS_ENV = 'TEST_QUEUE_BUSY_SIBLINGS';
export const RAMPING_WORKERS_ENV = 'TEST_QUEUE_RAMPING_SIBLING_WORKERS';
export const RAMPING_BATTERY_WORKERS_ENV = 'TEST_QUEUE_RAMPING_SIBLING_BATTERY_WORKERS';
// The two worker kinds a ticket's `workers` can count (`workerKind`). Absent ⇒ 'pytest'.
export const WORKER_KIND_PYTEST = 'pytest';
export const WORKER_KIND_NODE_TEST = 'node-test';
// A sibling younger than this may not have reached its memory peak yet (xdist workers spawn and
// import over the first minute or two), so the live free reading overstates what is really free.
export const RAMP_MS = 180_000;

function envNonNegInt(env, name) {
  const s = env?.[name];
  if (typeof s !== 'string' || !/^[0-9]+$/.test(s)) return 0;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : 0;
}

// awardOccupancy — PURE: from the tickets read at award, how many OTHER slots are held by a live
// running run on THIS host (memory is per box, so a foreign-host ticket holds none of ours), and the
// summed `workers` of those that are still ramping, per worker kind. A sibling counts only when it
// is RUNNING (`startedRunning`), its heartbeat is fresh (isLiveTicket) and the liveness probe says
// 'LIVE' — a dead or recycled pid, or a stale ticket, is an EMPTY slot. A RAMPING sibling with no
// recorded `workers` (a runner that never reports its width — run-land-tests' vitest, say) cannot be
// charged, so it is not counted busy either: its slot keeps the pre-4627 split rather than handing
// this run a whole-reading share its unreported ramp is about to eat (review r1, dffeda).
export function awardOccupancy(tickets, { selfPid, host, now, staleMs, probe, rampMs = RAMP_MS }) {
  const selfKey = holderKey({ host, pid: selfPid });
  let busySiblings = 0;
  let rampingSiblingWorkers = 0;
  let rampingBatteryWorkers = 0;
  for (const t of Array.isArray(tickets) ? tickets : []) {
    if (holderKey(t) === selfKey) continue;
    if (typeof t.host === 'string' && t.host !== host) continue;
    if (!isRunningTicket(t) || !isLiveTicket(t, now, staleMs)) continue;
    if (typeof probe === 'function' && probe(t) !== 'LIVE') continue;
    if (now - t.startedRunning < rampMs) {
      if (!Number.isSafeInteger(t.workers) || t.workers < 1) continue;
      if (t.workerKind === WORKER_KIND_NODE_TEST) rampingBatteryWorkers += t.workers;
      else rampingSiblingWorkers += t.workers;
    }
    busySiblings++;
  }
  return { busySiblings, rampingSiblingWorkers, rampingBatteryWorkers };
}

// The env layer that carries an occupancy reading into a child (see BUSY_SIBLINGS_ENV). EMPTY for
// an unknown or all-zero reading: nothing busy and nothing ramping is exactly the pre-4627 split,
// so such a child keeps its env (and its argv) byte-for-byte.
export function hasOccupancy(occupancy) {
  return (
    Boolean(occupancy) &&
    (occupancy.busySiblings > 0 ||
      occupancy.rampingSiblingWorkers > 0 ||
      occupancy.rampingBatteryWorkers > 0)
  );
}
export function occupancyEnv(occupancy) {
  if (!hasOccupancy(occupancy)) return {};
  return {
    [BUSY_SIBLINGS_ENV]: String(Math.max(0, occupancy.busySiblings | 0)),
    [RAMPING_WORKERS_ENV]: String(Math.max(0, occupancy.rampingSiblingWorkers | 0)),
    [RAMPING_BATTERY_WORKERS_ENV]: String(Math.max(0, occupancy.rampingBatteryWorkers | 0)),
  };
}

// The pre-admission backstop: how long a parent may wait for that marker before treating the child
// as wedged. Derived from THIS module's own fail-open ceiling rather than invented, because that
// ceiling is what actually bounds a slot wait — `acquire` bails and proceeds UNSERIALIZED once a
// ticket has waited `maxWaitMs`, so a marker that has not arrived by then is not "a long queue",
// it is a child that is not running the code this contract assumes. The grace covers everything
// `queued-run.mjs` does before it reaches `withTestSlot` (process start, the scheduling-class read
// and its git subprocesses) plus the running-marker stamp retries after the award.
// plan 4248: a landing-queue head ticket does not bail at `maxWaitMs`; it bails at its own
// HEAD_MAX_WAIT_MS ceiling. So a parent arming this backstop around a HEAD's queued run passes
// `{ landingHead: true }` and gets that ceiling plus the same grace; every other caller gets the
// ordinary value, byte-identical to before.
// plan 4249 T2: an ORDINARY ticket no longer bails at `maxWaitMs` either while every slot holder is
// provably live — it waits up to resolveLiveHolderMaxWaitMs() — so its backstop is sized from THAT
// ceiling, not from MAX_WAIT_MS; otherwise the parent would tree-kill a healthy waiter at 22 min as
// "wedged". Since the live-holder ceiling IS the head ceiling, the two backstops are now equal; the
// `landingHead` option is kept so each caller still states which ceiling it means.
export const SLOT_ADMISSION_GRACE_MS = 120_000;

export function slotAdmissionBackstopMs(env = process.env, { landingHead = false } = {}) {
  if (landingHead === true) return resolveHeadMaxWaitMs(env) + SLOT_ADMISSION_GRACE_MS;
  return resolveLiveHolderMaxWaitMs(env) + SLOT_ADMISSION_GRACE_MS;
}

// makeAdmissionScanner — plan 4003 T1 (originally inlined in done-worktree.mjs's runViaTestQueue;
// extracted here in plan 4006 so a SECOND call site — nightly-windows-suite.mjs's
// spawnQueuedCommand — reuses the exact same scan rather than hand-typing a second copy beside the
// marker it recognizes). Returns a scanner function that carries at most one marker's worth of
// trailing bytes between calls (O(1) memory, independent of how much output the run produces) and
// returns `true` the first time `marker` is seen in the accumulated stream, `false` otherwise —
// once it has fired, every subsequent call returns `false` again (a `fired` latch, set alongside
// clearing the buffer on match — plan 4006 review round 1, findings 92c7b3/3cc5b6: clearing the
// buffer alone does not stop a WHOLLY NEW later chunk that also contains the marker from firing a
// second time), which is exactly right for a caller that stops caring the moment admission is
// first recorded.
//
// ONE SCANNER PER STREAM (gpt-review r1, plan 4003, finding 6e5e23): a caller piping BOTH stdout
// and stderr into one shared scanner can have the marker's bytes split across an interleaved chunk
// from the OTHER stream, so it is never recognized — the run then stays bound by the pre-admission
// backstop instead of its own cap, silently reintroducing the exact false-kill this mechanism
// exists to remove. Construct one scanner per stream (`makeAdmissionScanner()` twice) and treat
// either one firing as proof of admission; the two cannot interleave with each other.
export function makeAdmissionScanner(marker = TEST_SLOT_ADMITTED_MARKER) {
  let buf = '';
  // plan 4006 review round 1 (findings 92c7b3/3cc5b6): a LATCH, distinct from clearing `buf` on a
  // match. Clearing `buf` alone only stops a match that spans the match chunk and a later one from
  // being seen twice — it does nothing to stop a WHOLLY NEW later chunk that also happens to
  // contain the marker text from firing again, which is exactly the header's own "every subsequent
  // call returns false" promise. Both current callers (runViaTestQueue, spawnQueuedCommand) happen
  // to guard this externally with their own `admittedAtMs !== null` check, so nothing was broken in
  // practice — but this is a newly SHARED helper and the doc/behaviour mismatch is precisely the
  // drift the extraction exists to prevent.
  let fired = false;
  return (chunk) => {
    if (fired) return false;
    buf += chunk;
    if (buf.includes(marker)) {
      fired = true;
      buf = '';
      return true;
    }
    // Carry at most one marker's worth of trailing bytes, so a marker split across two chunks of
    // THIS stream is still seen while the scan stays O(1) in memory.
    if (buf.length > marker.length) {
      buf = buf.slice(-marker.length);
    }
    return false;
  };
}

// isLiveTicket — THE staleness boundary, defined exactly once. computeHolders
// (who may hold) and pruneStale (whose file gets deleted) must agree at the
// boundary or a pruner could delete a ticket the assignment still counts (or
// vice versa) — so both call this, never a re-rolled comparison.
export function isLiveTicket(t, now, staleMs) {
  return Boolean(t) && Number.isFinite(t.heartbeat) && now - t.heartbeat <= staleMs;
}

// isRunningTicket — THE "already awarded a slot" boundary, defined exactly once, for the same
// reason isLiveTicket is: the never-preempt rule is only sound if every process agrees on which
// tickets are running. A ticket stamps `startedRunning` the moment acquire() breaks out of its
// wait loop; anything without a finite stamp is still a waiter.
export function isRunningTicket(t) {
  return Boolean(t) && Number.isFinite(t.startedRunning);
}

// isLandingHeadTicket — THE "this ticket belongs to the landing-queue head" predicate (plan 4248),
// defined once for the same reason as the two above: the comparator, the assignment core and the
// status probe must agree on it. STRICT `=== true`: a ticket is a file any process can write, and
// a truthy string or number must never promote a ticket into holding the whole box.
export function isLandingHeadTicket(t) {
  return Boolean(t) && t.landingHead === true;
}

// effectiveTier — a WAITING ticket's ordering tier, after the starvation guard. An unknown or
// absent tier reads as the ruled default (`medium`) exactly as an unstamped plan does; the tier
// vocabulary and its sort weights come from build-index-lib.mjs (plan 2520's canonical
// {high, medium, low}), never re-inlined here.
// Delegates to build-index-lib's normalizePriorityTier — the SAME read-time normalization every
// other priority consumer uses — rather than probing PRIORITY_SORT_WEIGHT for undefined. That
// probe was both a re-implementation and prototype-unsafe: a ticket whose `tier` read
// `"constructor"` or `"toString"` hit an INHERITED Object.prototype member, so the lookup was not
// undefined, the value sailed through as a legal tier, and the sort weight later resolved to a
// function — making every comparison against it NaN and the ordering arbitrary. A ticket is a
// file on a machine-global tmpdir that any process can write, so "no writer emits that today" is
// not a guarantee. Silent (`warn: () => {}`): an odd ticket must not spray a warning on every
// poll of every rival process — the write-time gate is where a bad tier gets reported.
export function normalizeTier(raw) {
  return normalizePriorityTier(raw, { warn: () => {} });
}

// higherTier — plan 4395 F8: the tier a waiting ticket carries after a heartbeat re-resolve. It only
// ever RISES: a mid-wait `priority:` raise lifts the ticket, but a re-read that comes back lower (a
// transient fallback to a stale copy, an unreadable plan → medium) must never demote a ticket that
// is already queued — the same one-directional contract the CPU-class demote keeps. Both inputs go
// through normalizeTier, so an unknown value reads as the ruled default.
export function higherTier(current, next) {
  const a = normalizeTier(current);
  const b = normalizeTier(next);
  return PRIORITY_SORT_WEIGHT[b] < PRIORITY_SORT_WEIGHT[a] ? b : a;
}

// The starvation window every tier-aware call defaults to. A FUNCTION, not a captured constant, so
// the env override reaches the display probe and the assignment core alike — a status line
// claiming a `low` waiter is still `low` while the queue is serving it as `medium` is exactly the
// drift the shared comparator exists to prevent.
export function defaultLowPromoteMs() {
  return envInt('TEST_QUEUE_LOW_PROMOTE_MS', LOW_PROMOTE_MS);
}

export function effectiveTier(ticket, now, lowPromoteMs = defaultLowPromoteMs()) {
  const tier = normalizeTier(ticket?.tier);
  if (
    tier === 'low' &&
    Number.isFinite(ticket?.startedWaiting) &&
    now - ticket.startedWaiting >= lowPromoteMs
  ) {
    return PRIORITY_DEFAULT;
  }
  return tier;
}

// compareWaiting — the ONE waiting-ticket order: effective tier first, then FIFO by
// startedWaiting, then pid as a deterministic tie-break so two same-ms arrivals resolve
// identically in every process. Exported so push-queue-status.mjs displays the queue in the order
// it will actually be served instead of a second, drifting sort.
// plan 4248: a landing-queue head ticket sorts ahead of every other waiter, whatever its tier — the
// head already resolves `high`, but that is a property of today's tier derivation, and this pin is
// what keeps a future tier change from demoting it. For two non-head tickets the first term is 0,
// so their order is byte-identical to before; two head tickets (which should never coexist) fall
// through to the normal order, which is how computeHolders picks the one it treats as the head.
export function compareWaiting(a, b, now, lowPromoteMs = defaultLowPromoteMs()) {
  return (
    Number(isLandingHeadTicket(b)) - Number(isLandingHeadTicket(a)) ||
    PRIORITY_SORT_WEIGHT[effectiveTier(a, now, lowPromoteMs)] -
      PRIORITY_SORT_WEIGHT[effectiveTier(b, now, lowPromoteMs)] ||
    a.startedWaiting - b.startedWaiting ||
    a.pid - b.pid ||
    // plan 4249 r2/r4: the queue dir is per-machine (TEST_QUEUE_DIR is a test-isolation override;
    // cross-host sharing is unsupported), so this host term is defensive only: two tickets that tie
    // on everything above still resolve identically in every process. plan 4249 r3: plain UTF-16
    // code-unit order, never localeCompare, whose collation follows each process's ICU locale.
    compareCodeUnits(ticketHostOf(a), ticketHostOf(b))
  );
}

// ── holder identity (review fix, plan 4249 r2 f9146e) ───────────────────────────────────────────
// A ticket's identity is (host, pid), never the pid alone: a pid is unique on ONE host. The queue
// dir is per-machine (os.tmpdir(); TEST_QUEUE_DIR is a test-isolation override) and cross-host
// sharing is unsupported, so the host in the key is DEFENSIVE only: should a ticket from another
// host ever appear, a waiter whose pid equals that holder's still never reads as "already
// awarded". A ticket with no host recorded
// (a legacy writer) has host '' — its own identity, never equal to a host-stamped ticket's.
// JSON-encoded so no hostname content can forge a collision with another (host, pid) pair.
export function ticketHostOf(t) {
  return typeof t?.host === 'string' ? t.host : '';
}
export function holderKey(t) {
  return JSON.stringify([ticketHostOf(t), t?.pid]);
}

// compareCodeUnits — a locale-INDEPENDENT string order (plan 4249 r3): the same answer in every
// process whatever its LANG / ICU data, which an ordering every process must agree on requires.
export function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// computeHolders — the pure slot-assignment core.
// tickets: [{ pid, startedWaiting, heartbeat, tier?, landingHead?, startedRunning? }] (parsed).
// Live = isLiveTicket. Holders = every live RUNNING ticket (never preempted, never capped away —
// they are already burning cores; "evicting" one only mis-counts the load) PLUS the best waiting
// tickets, in compareWaiting order, up to whatever is left of `concurrency`.
// plan 4248 (see LANDING-QUEUE HEAD in the header): a running head counts as `concurrency` running
// jobs, and a waiting head — first in compareWaiting order — is admitted ALONE the moment one slot
// is free.
// plan 4249 r2: the core returns the holder TICKETS; computeHolderKeys (the admission view, keyed by
// holderKey = (host, pid)) and computeHolders (the pid view the ordering tests read) are thin
// projections of it, so the assignment is computed exactly once either way.
function selectHolders(tickets, now, concurrency, staleMs, opts = {}) {
  const lowPromoteMs = opts.lowPromoteMs ?? defaultLowPromoteMs();
  const slots = Math.max(0, concurrency);
  // ONE pass over the tickets, partitioning as we go — this runs on every poll of every waiting
  // process, so three separate traversals of the same array were pure waste.
  const holders = [];
  const waiting = [];
  let runningCount = 0;
  for (const t of tickets) {
    if (!isLiveTicket(t, now, staleMs)) continue;
    if (isRunningTicket(t)) {
      holders.push(t);
      // plan 4248: a running head holds EVERY slot, so no waiter is admitted beside it.
      runningCount += isLandingHeadTicket(t) ? slots : 1;
    } else {
      waiting.push(t);
    }
  }
  const free = slots - runningCount;
  if (free <= 0) return holders;
  waiting.sort((a, b) => compareWaiting(a, b, now, lowPromoteMs));
  // plan 4248: compareWaiting puts a waiting head first. One free slot is enough for it (it never
  // waits for an empty box), and it is admitted ALONE: it takes both slots, so admitting the next
  // waiter into the other free one in the same pass would run beside it.
  if (waiting.length > 0 && isLandingHeadTicket(waiting[0])) {
    holders.push(waiting[0]);
    return holders;
  }
  for (const t of waiting.slice(0, free)) holders.push(t);
  return holders;
}

// computeHolderKeys → Set<holderKey>: THE admission view. acquire() asks `has(holderKey(ticket))`
// and slotHoldersProvedLive walks it, so no admission or liveness decision compares a pid alone.
export function computeHolderKeys(tickets, now, concurrency, staleMs, opts = {}) {
  return new Set(selectHolders(tickets, now, concurrency, staleMs, opts).map(holderKey));
}

// computeHolders → Set<pid>: the pid-only view, kept for the ordering unit tests. NEVER an
// admission or display input (push-queue-status splits by computeHolderKeys since plan 4249 r3):
// identity is (host, pid), defensively, even though the queue dir is per-machine.
export function computeHolders(tickets, now, concurrency, staleMs, opts = {}) {
  return new Set(selectHolders(tickets, now, concurrency, staleMs, opts).map((t) => t.pid));
}

// ── plan 4249 T2: the live-holder wait (see LIVE-HOLDER WAIT in the header) ─────────────────────
//
// makeHolderLivenessProbe — the same-host liveness + identity probe, as a closure owning one
// per-acquire identity cache keyed by (host, pid, recorded token) — never the pid alone (plan 4249
// r2). Returns, for one ticket:
//   'LIVE'     — pid alive AND its OS start-time token still matches the ticket's `startToken`;
//                OR (review fix, plan 4249 r1 a37b56) the ticket records NO token, its pid is
//                alive AND its heartbeat is fresh (within `staleMs` of `now()` — the very
//                isLiveTicket window computeHolders enforces). Every worktree runs its OWN copy
//                of this module, so holders started from worktrees cut before plan 4249 write no
//                token for days; demanding one read them all UNPROVEN and defeated the wait. A
//                token-less holder whose pid was recycled reads live for at most one stale window,
//                after which its dead heartbeat frees the slot anyway. The token stays the
//                stronger proof: a ticket that HAS one is judged by it, so a mismatch is RECYCLED.
//   'DEAD'     — the pid provably does not exist (ESRCH).
//   'RECYCLED' — the pid exists but started at a different time: a stranger inherited the number.
//   'UNPROVEN' — an unprovable pid, an unreadable current token, or a token-less ticket whose
//                heartbeat is not fresh.
// Only 'LIVE' keeps a waiter waiting. A definitive identity verdict (SAME / RECYCLED) is cached — a
// process's start time cannot change, and on win32 each reading is a blocking PowerShell spawn — while
// an UNPROVEN one is not (it may be a transient probe failure, and it fails the waiter open anyway,
// so it is never re-paid in a loop). pidAlive is re-checked every call: it is a no-signal kill.
// `_pidAlive` / `_startToken` are the test seams, so no real process is spawned or killed;
// `now` / `staleMs` are the heartbeat window (acquire passes its own clock and staleMs).
export function makeHolderLivenessProbe({
  _pidAlive = pidAlive,
  _startToken = processStartToken,
  now = Date.now,
  staleMs = STALE_MS,
} = {}) {
  const identityCache = new Map();
  return (t) => {
    const alive = _pidAlive(t?.pid);
    if (alive === false) return 'DEAD';
    if (alive !== true) return 'UNPROVEN';
    if (typeof t.startToken !== 'string' || t.startToken === '') {
      return isLiveTicket(t, now(), staleMs) ? 'LIVE' : 'UNPROVEN';
    }
    const key = JSON.stringify([ticketHostOf(t), t.pid, t.startToken]);
    let identity = identityCache.get(key);
    if (identity === undefined) {
      identity = holderIdentity({ pid: t.pid, startToken: t.startToken }, { _startToken });
      if (identity !== 'UNPROVEN') identityCache.set(key, identity);
    }
    return identity === 'SAME' ? 'LIVE' : identity;
  };
}

// slotHoldersProvedLive — PURE decision: may a waiter that has passed MAX_WAIT_MS keep waiting?
// `holders` is computeHolderKeys' result for the same `tickets` (so every holder already has a
// fresh heartbeat — a stale one was never a holder and its slot is already free). Judged per holder,
// skipping the waiter itself — identified by (host, pid), so a same-pid holder on another host is
// judged, never skipped as "self" (plan 4249 r2):
//   - RUNNING, same host (or no host recorded — a legacy ticket): `probe(ticket)` must be 'LIVE'
//     (a token match, or — for a token-less ticket — pid alive + fresh heartbeat).
//   - RUNNING, another host: live on its fresh heartbeat alone (a foreign pid proves nothing here).
//   - awarded but not yet stamped: live for this poll (it stamps within one poll or goes stale).
// Returns { live: true, pids } when every running same-host holder proved live, else
// { live: false, pid, verdict } naming the first holder that did not.
export function slotHoldersProvedLive(tickets, holders, { selfPid, host, probe }) {
  const byKey = new Map(tickets.map((t) => [holderKey(t), t]));
  const selfKey = holderKey({ host, pid: selfPid });
  const pids = [];
  for (const key of holders) {
    if (key === selfKey) continue;
    const t = byKey.get(key);
    if (!t || !isRunningTicket(t)) continue;
    if (typeof t.host === 'string' && t.host !== host) {
      pids.push(t.pid);
      continue;
    }
    const verdict = probe(t);
    if (verdict !== 'LIVE') return { live: false, pid: t.pid, verdict };
    pids.push(t.pid);
  }
  return { live: true, pids };
}

// Exported (plan 1795) so push-queue-status.mjs resolves TEST_QUEUE_CONCURRENCY through the
// SAME validation this queue uses — a re-rolled copy could silently drift on the >0 rule.
export function envInt(name, fallback, env = process.env) {
  const v = Number.parseInt(env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export function resolveTestQueueConcurrency(env = process.env) {
  return envInt('TEST_QUEUE_CONCURRENCY', DEFAULT_CONCURRENCY, env);
}

// PYTEST_MEMORY_BUDGET / PYTEST_MEMORY_FREE_BYTES (plan 3954 review round 2) — env-level pins for
// the memory axis, alongside TEST_QUEUE_CONCURRENCY above: `PYTEST_MEMORY_BUDGET=off` disables
// the axis (CPU-only, same as opts.budget: null); any other value is a budget-file PATH to load
// instead of the default scripts/pytest-memory-budget.json. `PYTEST_MEMORY_FREE_BYTES=<int>`
// substitutes for a live os.freemem() read. Both exist so a real CLI subprocess spawned from a
// test (pytest-workers.test.mjs's `runCli()`) can be made fully deterministic — the alternative,
// injecting opts.freemem/opts.budget, only reaches an in-process call. `opts` still wins over
// env on both axes (an explicit in-process injection is never overridden by an inherited var).
function envPytestMemoryBudget(env) {
  if (env.PYTEST_MEMORY_BUDGET === undefined) return undefined; // no override — caller's default
  if (env.PYTEST_MEMORY_BUDGET === 'off') return null; // disables the memory axis outright
  return loadPytestMemoryBudget(env.PYTEST_MEMORY_BUDGET); // a fixture budget file path
}

function envPytestMemoryFreeBytes(env) {
  if (env.PYTEST_MEMORY_FREE_BYTES === undefined) return undefined;
  const v = Number.parseInt(env.PYTEST_MEMORY_FREE_BYTES, 10);
  return Number.isFinite(v) ? v : undefined;
}

// perSlotWorkerBudgetDetail — workers = min(cpuBudget, memoryBudget), bounding only the WORKER
// count inside a slot; DEFAULT_CONCURRENCY (the SLOT count) is untouched and there is no
// admission floor that refuses a slot on low memory (plan 1750's fixed-concurrency ruling — see
// plan 3954 § Rulings applied). The memory axis budgets against its SHARE of free memory, not
// the whole pool — exactly like the CPU axis already divides by resolveTestQueueConcurrency(env)
// — because every concurrent slot reads the same live freemem() figure: an undivided memory
// budget lets N slots each admit up to the full free pool's worth of workers, so N slots can
// collectively demand N times the machine's free memory and reproduce the Windows spawn-starvation
// failure this axis exists to prevent (review finding, plan 3954). `opts.freemem`/`opts.budget`
// are the injection points: a caller (or a test) supplies its own free-memory reader and/or a
// fixture budget object instead of the live machine and the committed
// scripts/pytest-memory-budget.json, per the vetapp CLAUDE.md "the environment must be a
// parameter" rule. `opts.budget: null` disables the memory axis outright (CPU-only, matching this
// function's pre-3954 behaviour) without touching the filesystem or the clock. A missing/
// unreadable/unmeasured budget degrades the same way — loadPytestMemoryBudget() already logs the
// one line and returns null. `env.PYTEST_MEMORY_BUDGET`/`env.PYTEST_MEMORY_FREE_BYTES` are the
// same two injection points reachable through the environment instead of `opts`, for a real CLI
// subprocess a test cannot pass `opts` into directly — see envPytestMemoryBudget above; `opts`
// always wins when both are supplied.
// ── plan 4236 T2 (H2): a FAIL-OPENED run is CLAMPED, never full-width ─────────────────────────
// Past MAX_WAIT_MS (and on the other bail() exits) acquire() lets the waiter run UNSERIALIZED so a
// queue bug can never wedge every push. Before this plan that run was also UNCLAMPED: under
// sustained load a correctly-full queue (two live full-box holders) pushed the next waiter over 20
// min and it started a THIRD full-box job — the box got slower, so the next waiter timed out too
// (the 2026-09-26 incident, 4228's battery). The fail-open stays; its width does not. The caller
// that spawns the run (queued-run.mjs, run-land-tests.mjs) sets TEST_QUEUE_FAIL_OPEN=1 in the
// child's env, and THIS is the one place the clamp value lives for every runner that sizes itself
// from the per-slot budget at load time (pytest-workers.mjs, both vitest configs): under the flag
// both axes answer FAIL_OPEN_CONCURRENCY. It equals battery-lock.mjs's OVERFLOW_TEST_CONCURRENCY
// (plan 1795, the clamp an unserialized battery already runs at) — a test pins the two together;
// it is not imported from there because the vitest configs load this module and must not pull the
// lock module's git-facing import graph in with it.
export const FAIL_OPEN_CONCURRENCY = 2;
export const FAIL_OPEN_ENV = 'TEST_QUEUE_FAIL_OPEN';

// The child env for a fail-opened run: the flag above, PLUS the two runner-policy override vars
// (`PYTEST_WORKERS` / `VITEST_WORKERS`, read by scripts/pytest-workers.mjs) clamped to the same
// value — gpt-review r1 (8fd10a/87bf88): that policy replaces the per-slot budget with a
// `min(4, cpu)` ceiling on a remote sandbox, so the flag alone did not reach a cloud vitest run,
// while an override is honoured on every host (it can tune down, never up). An explicit override
// already at or below the clamp is kept — a fail-open never WIDENS a run. Pure: returns a new env.
// The ONE worker-value clamp every fail-open rewrite uses (gpt-review r2 ff21dd — queued-run's
// argv rewrite and failOpenEnv below share it so they cannot drift): a positive integer at or below
// FAIL_OPEN_CONCURRENCY is kept (a fail-open never widens); anything else — larger, zero, negative,
// `auto`, junk, absent — becomes FAIL_OPEN_CONCURRENCY. Returns a string (argv/env shaped).
export function clampWorkerValue(v) {
  const s = v == null ? '' : String(v);
  return /^[0-9]+$/.test(s) && Number(s) >= 1 && Number(s) <= FAIL_OPEN_CONCURRENCY
    ? s
    : String(FAIL_OPEN_CONCURRENCY);
}

export function failOpenEnv(env = process.env) {
  const clamp = clampWorkerValue;
  return {
    ...env,
    [FAIL_OPEN_ENV]: '1',
    PYTEST_WORKERS: clamp(env.PYTEST_WORKERS),
    VITEST_WORKERS: clamp(env.VITEST_WORKERS),
  };
}

// ── plan 4248 T3: the landing-queue head budgets against the WHOLE box ─────────────────────────
// A head run holds both slots (see LANDING-QUEUE HEAD in the header), so dividing its CPU and
// memory by the slot count would leave half the box idle for the one job everyone waits on. The
// runners (queued-run.mjs, run-land-tests.mjs) set WHOLE_BOX_ENV=1 in a head child's env — the
// mirror of FAIL_OPEN_ENV above, and like it the value lives HERE so every runner that sizes itself
// at load time reads the one spelling. Under it both axes divide by 1: the CPU budget is the whole
// capped CPU count, and the memory share is the whole live free reading (which already excludes
// whatever a still-running sibling holds). It is checked BEFORE the fail-open flag: a head that
// fail-opened on a broken queue dir is still the head, and must not be clamped. It does NOT lift
// the remote-sandbox ceiling — pytest-workers.mjs applies min(4, cpu) on top of this result.
export const WHOLE_BOX_ENV = 'TEST_QUEUE_WHOLE_BOX';

export function perSlotWorkerBudgetDetail(cpu, env = process.env, opts = {}) {
  const wholeBox = env?.[WHOLE_BOX_ENV] === '1';
  if (!wholeBox && env?.[FAIL_OPEN_ENV] === '1') {
    return {
      workers: FAIL_OPEN_CONCURRENCY,
      cpuBudget: FAIL_OPEN_CONCURRENCY,
      memoryBudget: null,
      binding: 'fail-open',
      perWorkerPeakBytes: null,
      controllerPeakBytes: 0,
      divisorSource: null,
      freeBytes: null,
      memoryShareBytes: null,
    };
  }
  const envFreeBytes = envPytestMemoryFreeBytes(env);
  const freemem = opts.freemem ?? (envFreeBytes !== undefined ? () => envFreeBytes : osFreemem);
  let budget;
  if (opts.budget !== undefined) {
    budget = opts.budget; // explicit in-process injection — never overridden by env
  } else if (env.PYTEST_MEMORY_BUDGET !== undefined) {
    budget = envPytestMemoryBudget(env); // 'off' -> null, else the fixture path's own result
  } else {
    budget = loadPytestMemoryBudget(); // the live default: the committed budget file
  }
  const normalizedCpu = Math.max(1, Math.floor(cpu));
  const effectiveCapPercent = cpuCapPercent(env) ?? 100;
  const concurrency = resolveTestQueueConcurrency(env);
  // plan 4248 T3: the CPU divisor — the slot count for an ordinary slot, 1 for the landing-queue
  // head (which holds every slot). Since plan 4627 the memory axis has its own occupancy-aware
  // divisor (memoryDivisorSlots below); for the head both are 1.
  const slotDivisor = wholeBox ? 1 : concurrency;
  const cpuBudget = Math.max(
    1,
    Math.floor((normalizedCpu * effectiveCapPercent) / 100 / slotDivisor),
  );
  // plan 4248 T4: what each worker is charged comes from memoryDivisor (pytest-memory-budget.mjs),
  // the ONE place that chooses between the aggregate figure and the max-single figure. For a budget
  // without `perWorkerAggregateBytes` it returns exactly the pre-4248 pair (perWorkerPeakBytes plus
  // the controllerPeakBytes term), so the numbers are identical to before. The detail fields keep
  // their names for existing readers: `perWorkerPeakBytes` is the per-worker CHARGE actually used,
  // `controllerPeakBytes` the fixed term actually used, and `divisorSource` says which figure that
  // was ('aggregate' | 'max-single' | null).
  const divisor = memoryDivisor(budget);
  const perWorkerPeakBytes = divisor ? divisor.perWorkerBytes : null;
  // controllerPeakBytes (plan 3954 review round 2): the xdist CONTROLLER's own peak, an
  // additional fixed cost every slot pays once before any worker starts. loadPytestMemoryBudget
  // already normalizes a missing/invalid value to 0, so this is never NaN even from an old
  // committed file or an opts.budget fixture that omits the field entirely. With no usable divisor
  // the raw field is still reported, as it was before plan 4248.
  const controllerPeakBytes = divisor
    ? divisor.controllerBytes
    : Number.isFinite(budget?.controllerPeakBytes)
      ? Math.max(0, budget.controllerPeakBytes)
      : 0;
  // Only read free memory at all when there is a usable divisor — a disabled/absent budget must
  // cost nothing beyond the (already-logged) file read, never an extra live syscall.
  const freeBytes = perWorkerPeakBytes != null ? freemem() : null;
  // plan 4627 T3: the MEMORY divisor counts only the slots no live run holds (this run counted as
  // its own). A running sibling's resident set is already absent from the live reading, so halving
  // the remainder charged it twice; an EMPTY slot is still held back for a newcomer. With nothing
  // known about occupancy (no env, no opts — every pre-wait caller) busySiblings is 0 and this is
  // exactly the old split. The CPU divisor above is deliberately untouched: a busy sibling's cores
  // are NOT absent from the CPU count. The head (whole box) stays 1.
  const busySiblings = Math.max(
    0,
    Math.floor(opts.busySiblings ?? envNonNegInt(env, BUSY_SIBLINGS_ENV)),
  );
  const memoryDivisorSlots = wholeBox ? 1 : Math.max(1, concurrency - busySiblings);
  // plan 4627 T4 (session decision S3): a sibling that started running under RAMP_MS ago may not
  // have reached its peak, so the live reading overstates what is free. Each of its workers is
  // charged the measured peak per worker (falling back to the sizing charge for older budgets).
  // It over-charges what that sibling ALREADY uses — unknowable
  // without a per-process RSS read — which errs narrow, the safe direction.
  const rampingSiblingWorkers = Math.max(
    0,
    Math.floor(opts.rampingSiblingWorkers ?? envNonNegInt(env, RAMPING_WORKERS_ENV)),
  );
  // review r1 (9fa522): a ramping `node --test` sibling is charged the battery's OWN per-worker
  // figure (plan 4421's BATTERY_PER_WORKER_BYTES), never pytest's.
  const rampingBatteryWorkers = Math.max(
    0,
    Math.floor(opts.rampingBatteryWorkers ?? envNonNegInt(env, RAMPING_BATTERY_WORKERS_ENV)),
  );
  // The head owns the whole free pool but still reserves a sibling's not-yet-peaked memory.
  const rampChargeBytes =
    perWorkerPeakBytes != null
      ? rampingSiblingWorkers * (budget?.perWorkerPeakBytes ?? perWorkerPeakBytes) +
        rampingBatteryWorkers * BATTERY_PER_WORKER_BYTES
      : 0;
  // This slot's SHARE of the free pool — the live reading less any ramp charge, divided by the
  // slots still open (this one included). The head's share is the whole pool (plan 4248 T3).
  const memoryShareBytes =
    freeBytes != null ? Math.max(0, freeBytes - rampChargeBytes) / memoryDivisorSlots : null;
  const memoryBudget =
    perWorkerPeakBytes != null
      ? memoryWorkerBudget(memoryShareBytes, perWorkerPeakBytes, controllerPeakBytes)
      : null;
  const workers = memoryBudget != null ? Math.min(cpuBudget, memoryBudget) : cpuBudget;
  const memoryBinds = memoryBudget != null && memoryBudget < cpuBudget;
  const binding = wholeBox
    ? memoryBinds
      ? 'whole-box-memory'
      : 'whole-box-cpu'
    : memoryBinds
      ? 'memory'
      : 'cpu';
  return {
    workers,
    cpuBudget,
    memoryBudget,
    binding,
    perWorkerPeakBytes,
    controllerPeakBytes,
    divisorSource: divisor ? divisor.source : null,
    freeBytes,
    memoryShareBytes,
    // plan 4627: what the share was divided by and charged, so an explain line can say why.
    memoryDivisorSlots,
    busySiblings,
    rampChargeBytes,
  };
}

export function perSlotWorkerBudget(cpu, env = process.env, opts = {}) {
  return perSlotWorkerBudgetDetail(cpu, env, opts).workers;
}

// readTickets — parse every ticket in the queue dir into computeHolders input.
// A half-written / unparseable ticket degrades gracefully instead of poisoning
// the queue: pid + startedWaiting are recovered from the `<ms>-<pid>.json`
// filename and the file's mtime stands in for its heartbeat (so an abandoned
// corrupt file still goes stale and gets pruned). Files that fit neither shape
// are ignored entirely. Exported since plan 1795 for the read-only
// push-queue-status.mjs probe; label/host ride along (when parseable) purely
// for that probe's display — computeHolders/pruneStale never read them.
export function readTickets(dir) {
  // A readdir failure THROWS (it is not "no tickets"): the wait loop's
  // consecutive-error counter is the fail-open path for a persistently broken
  // queue dir, and swallowing the error here would instead starve the caller
  // invisibly for the whole max-wait (round-3 review finding).
  const names = readdirSync(dir);
  const tickets = [];
  for (const name of names) {
    const m = /^(\d+)-(\d+)\.json$/.exec(name);
    if (!m) continue;
    const file = join(dir, name);
    let t;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      t = {
        pid: Number(parsed.pid),
        startedWaiting: Number(parsed.startedWaiting),
        heartbeat: Number(parsed.heartbeat),
        label: typeof parsed.label === 'string' ? parsed.label : undefined,
        host: typeof parsed.host === 'string' ? parsed.host : undefined,
        // Plan 2716 — ORDERING inputs, unlike label/host: effectiveTier and isRunningTicket read
        // these, so a ticket parsed here must carry them or every rival would rank it as an
        // unstamped waiter. `startedRunning` stays undefined (not NaN) when absent so
        // Number.isFinite cleanly says "still waiting" for a pre-2716 ticket.
        tier: typeof parsed.tier === 'string' ? parsed.tier : undefined,
        // Plan 4248 — an ORDERING input too (compareWaiting / computeHolders read it). STRICT: only
        // a literal `true` marks the landing-queue head; anything else (absent, "true", 1) reads as
        // an ordinary ticket, for the same degrade-safely reason as startedRunning below.
        landingHead: parsed.landingHead === true ? true : undefined,
        // STRICT: a real number, above zero. `Number(x)` was wrong here — `Number(null)` and
        // `Number('')` are both 0, which IS finite, so a ticket carrying `"startedRunning": null`
        // (or an empty string) would have been classified as a RUNNING holder that no rival may
        // preempt, permanently, until it went stale. No writer emits that shape today, which is
        // exactly why the parse must not accept it: this reader's whole job is to make a foreign
        // or half-written ticket degrade safely, and "silently promoted to un-preemptable" is the
        // least safe possible degradation.
        startedRunning:
          typeof parsed.startedRunning === 'number' &&
          Number.isFinite(parsed.startedRunning) &&
          parsed.startedRunning > 0
            ? parsed.startedRunning
            : undefined,
        // Plan 4249 T2 — a LIVENESS input (the live-holder wait reads it). STRICT: only a non-empty
        // string is a token; anything else is undefined, which the probe judges on the weaker
        // token-less proof (pid alive + fresh heartbeat) — never on a half-written token.
        startToken:
          typeof parsed.startToken === 'string' && parsed.startToken.trim() !== ''
            ? parsed.startToken
            : undefined,
        // Plan 4295 — an IDENTITY input for heavy-work.mjs's crowded-box check only; computeHolders/
        // holderKey/compareWaiting never read it, so a half-written value degrading to "no id" (the
        // (host, pid) fallback in sessionKeyOf) has no admission consequence, unlike the fields
        // above. STRICT for the same reason anyway: a non-string or empty value is not an identity.
        sessionId:
          typeof parsed.sessionId === 'string' && parsed.sessionId !== ''
            ? parsed.sessionId
            : undefined,
        // Plan 4627 T4 — a SIZING input only (awardOccupancy's ramp charge); admission never reads
        // it. STRICT positive integer, else undefined (uncharged), so a half-written value can only
        // make a newcomer wider, never wedge it.
        workers:
          Number.isSafeInteger(parsed.workers) && parsed.workers > 0 ? parsed.workers : undefined,
        // Which per-worker figure charges `workers` (review r1). Only a literal 'node-test' is the
        // battery; anything else alongside a width is pytest's (every pre-review ticket's kind).
        workerKind:
          Number.isSafeInteger(parsed.workers) && parsed.workers > 0
            ? parsed.workerKind === WORKER_KIND_NODE_TEST
              ? WORKER_KIND_NODE_TEST
              : WORKER_KIND_PYTEST
            : undefined,
      };
    } catch {
      t = { pid: Number(m[2]), startedWaiting: Number(m[1]), heartbeat: NaN };
    }
    if (!Number.isFinite(t.heartbeat)) {
      try {
        t.heartbeat = statSync(file).mtimeMs;
      } catch {
        continue; // vanished mid-scan (a rival prune / a release) — not a ticket anymore
      }
    }
    if (!Number.isFinite(t.pid) || !Number.isFinite(t.startedWaiting)) continue;
    tickets.push({ ...t, file });
  }
  return tickets;
}

// pruneStale — best-effort unlink of tickets whose heartbeat is stale. Unlike
// excl-lock's rename-then-unlink reap, a plain unlink is race-safe HERE because
// ticket filenames are per-(startedWaiting,pid) unique and never recreated —
// two racing pruners just means one wins and one gets ENOENT.
function pruneStale(tickets, now, staleMs) {
  for (const t of tickets) {
    if (!isLiveTicket(t, now, staleMs)) {
      try {
        unlinkSync(t.file);
      } catch {
        /* already pruned/released by someone else */
      }
    }
  }
}

// ── plan 4249 S7: the admission LEDGER — the queue's only durable history ──────────────────────
// Tickets live in os.tmpdir() and are deleted on release, and a fail-open was only ever a console
// line, so "how often does the queue fail open per day" had no source at all. Every acquire that
// reaches an outcome appends ONE JSONL row:
//   { ts, host, pid, label, tier, head, waitMs, outcome: 'slot' | 'fail-open' | 'ceiling',
//     reason?, holdersLiveAtBail? }
// `outcome` is 'slot' for a real slot, 'ceiling' when a wait ceiling (the live-holder one, or the
// head's) forced the fail-open, and 'fail-open' for every other bail; `reason` names which
// ('max-wait' | 'queue-dir-error' | 'setup-error' | 'live-ceiling' | 'head-ceiling' |
// 'push-deadline').
// `holdersLiveAtBail` rides on the two waits past MAX_WAIT_MS that consulted liveness: false (+
// `holderVerdict`) when an unproven holder let a waiter fail open at MAX_WAIT_MS, true when the
// live-holder ceiling passed behind holders that stayed provably live. The TEST_QUEUE_DISABLE=1
// bypass writes nothing (it never queued).
// WHERE: `<git common dir>/test-queue-ledger.jsonl`, beside coord-op-journal.jsonl, resolved with
// lock-path.mjs's GIT_*-scrubbed `git rev-parse --git-common-dir` from the cwd (one short spawn per
// process, cached, 10 s timeout). Only for the MACHINE-GLOBAL queue: a scratch queue (opts.dir or
// TEST_QUEUE_DIR) is not this machine's history, so it gets no ledger unless a path is passed
// explicitly (opts.ledgerPath, or TEST_QUEUE_LEDGER_PATH; `off` disables either way).
// NEVER BLOCKS A RUN: resolution failure (not in a repo, git missing, timeout) skips silently, and
// every write is a best-effort append wrapped in try/catch.
// SIZE BOUND — ROTATE, one generation: before an append, a ledger at or over LEDGER_MAX_BYTES
// (4 MiB ≈ 20k rows, months of history at today's rate) is renamed to `<path>.1`, replacing any
// older `.1`. At most ~8 MiB on disk, the newest rows always in the live file. Two processes racing
// the rotation lose at most a handful of rows to the older generation — acceptable for a count.
export const LEDGER_BASENAME = 'test-queue-ledger.jsonl';
export const LEDGER_MAX_BYTES = 4 * 1024 * 1024;
export const LEDGER_PATH_ENV = 'TEST_QUEUE_LEDGER_PATH';

let _commonDirLedgerPath;
function commonDirLedgerPath() {
  if (_commonDirLedgerPath === undefined) {
    try {
      const dir = resolveCommonDirPath({
        anchor: process.cwd(),
        _exec: (cmd, args, o) =>
          execFileSync(cmd, args, {
            ...o,
            timeout: 10_000,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
          }),
      });
      _commonDirLedgerPath = dir ? join(dir, LEDGER_BASENAME) : null;
    } catch {
      _commonDirLedgerPath = null; // not a repo / git unavailable: no ledger, never an error
    }
  }
  return _commonDirLedgerPath;
}

// The ledger path one acquire writes to, or null for none. PURE apart from the lazy common-dir
// read, which only happens for the machine-global queue with no explicit path.
export function resolveLedgerPath({ ledgerPath, dirOverridden, env = process.env } = {}) {
  const explicit = ledgerPath !== undefined ? ledgerPath : env[LEDGER_PATH_ENV];
  if (explicit === null || explicit === 'off' || explicit === '') return null;
  if (typeof explicit === 'string') return explicit;
  if (dirOverridden) return null;
  return commonDirLedgerPath();
}

// Append one row. Never throws — returns true when the row was written, false otherwise.
export function appendLedgerRow(path, row, { maxBytes = LEDGER_MAX_BYTES } = {}) {
  if (!path) return false;
  try {
    try {
      if (statSync(path).size >= maxBytes) renameSync(path, `${path}.1`);
    } catch {
      /* absent (first row) or a racing rotation — append below either way */
    }
    appendFileSync(path, `${JSON.stringify(row)}\n`);
    return true;
  } catch {
    return false;
  }
}

// writeTicket — the shared atomic-write helper (fsync + tmp-then-rename; the
// plan-1733 writeRegistry lesson, extracted in plan 1761: an un-fsynced write
// can survive the rename as a truncated file under a real I/O error) so readers
// never parse a torn write as a (wrong) live ticket. The helper's rename
// replaces an existing target on all platforms Node supports, which is exactly
// the heartbeat-refresh path; a failed write cleans up its own tmp file (orphan
// tmps would otherwise accumulate in the machine-global dir — and are inert to
// readTickets' `^\d+-\d+\.json$` filter either way) and rethrows — the caller
// decides retry vs fail-open.
function writeTicket(file, ticket) {
  atomicWriteJsonSync(file, ticket);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// acquire — wait for a slot (or a fail-open condition), return an idempotent
// release() fn. Never throws and never waits past maxWaitMs: a queue bug or a
// full queue degrades to "run unserialized, loudly", never a wedged push. The ONE exception is a
// landing-queue head ticket (plan 4248), which waits past maxWaitMs for a real slot, up to its own
// headMaxWaitMs ceiling; a broken queue dir still fails it open in seconds. Since plan 4249 T2 an
// ordinary ticket may also wait past maxWaitMs, but ONLY while every running slot holder is provably
// live, and never past liveHolderMaxWaitMs (see LIVE-HOLDER WAIT in the header).
// plan 4236 T2: the returned fn carries `admitted` — true for a genuine slot (and for the
// deliberate TEST_QUEUE_DISABLE=1 bypass, which is an opt-out, not a failure), false for every
// bail() fail-open — so the caller can clamp a run the queue never admitted. Every existing
// caller that only calls the fn is unaffected.
// plan 4248: the returned fn also carries `landingHead` (the boolean the caller passed in, on every
// return path) so a runner reading the result sees the same answer the ticket was written with.
// opts (tests / callers with special needs — production callers pass only `tier` and
// `landingHead`):
//   dir, concurrency, staleMs, pollMs, maxWaitMs, heartbeatMs, lowPromoteMs, pid, tier,
//   landingHead, headMaxWaitMs, log, now,
//   liveHolderMaxWaitMs, holderLiveness, startToken   (plan 4249 T2)
//   waitDeadlineMs (plan 4249 S8: epoch ms, or null for none; default TEST_QUEUE_WAIT_DEADLINE_MS)
//   ledgerPath (plan 4249 S7)
// `liveHolderMaxWaitMs` defaults to the head ceiling in force and is clamped into
// [maxWaitMs, headMaxWaitMs]; `holderLiveness` is the per-ticket probe (default
// makeHolderLivenessProbe() on this acquire's clock and staleMs); `startToken` is the token this
// ticket records once it runs (default: this process's own OS start-time token when `pid` is this
// process, else none — rivals then judge the token-less holder on pid-alive + fresh heartbeat).
//
// `tier` is PASSED IN rather than derived here (plan 2716): resolving it means asking git which
// plan this session claimed, and this module deliberately owns no git/plan knowledge — that lives
// in session-priority.mjs, which the two production callers (queued-run.mjs, run-land-tests.mjs)
// import. An omitted tier is the ruled default, `medium`. `landingHead` (plan 4248) is passed in
// the same way, from the same resolveSchedulingClass read; omitted means an ordinary ticket.
// `now` is a clock seam (default Date.now) so a test can drive the wait past maxWaitMs without a
// real-clock ceiling.
export async function acquire(label, opts = {}) {
  const log = opts.log ?? ((m) => console.error(m));
  const landingHead = opts.landingHead === true;
  const clock = opts.now ?? Date.now;
  if (process.env.TEST_QUEUE_DISABLE === '1') {
    log(`test-queue: TEST_QUEUE_DISABLE=1 — bypassing the queue for "${label}"`);
    return Object.assign(() => {}, { admitted: true, landingHead });
  }
  if (process.env.TEST_QUEUE_DIR) {
    // The override must never be ambient/invisible: a TEST_QUEUE_DIR leaked
    // into a REAL gate run (exported in a shell profile, inherited from a
    // debugging session) would queue against an empty scratch dir and silently
    // defeat the machine-global herd cap (plan 1750).
    log(
      `test-queue: TEST_QUEUE_DIR override active — queue dir is ${process.env.TEST_QUEUE_DIR}, NOT the machine-global default`,
    );
  }
  const dir = opts.dir ?? DEFAULT_QUEUE_DIR;
  const concurrency = opts.concurrency ?? resolveTestQueueConcurrency();
  const staleMs = opts.staleMs ?? STALE_MS;
  const pollMs = opts.pollMs ?? POLL_MS;
  const maxWaitMs = opts.maxWaitMs ?? resolveOrdinaryMaxWaitMs();
  // Review fix (plan 4248): forced to be no lower than `maxWaitMs`, even when both are supplied
  // directly as opts (a test fixture, or a future caller) rather than resolved from env — the same
  // inversion resolveHeadMaxWaitMs guards against on the env path, guarded again here so an
  // injected opts pair can never invert it either.
  const headMaxWaitMs = Math.max(opts.headMaxWaitMs ?? resolveHeadMaxWaitMs(), maxWaitMs);
  // plan 4249 T2: never below the ordinary ceiling, never above the head's (an ordinary waiter must
  // not out-wait the landing head).
  const liveHolderMaxWaitMs = Math.max(
    maxWaitMs,
    Math.min(opts.liveHolderMaxWaitMs ?? headMaxWaitMs, headMaxWaitMs),
  );
  const holderLiveness = opts.holderLiveness ?? makeHolderLivenessProbe({ now: clock, staleMs });
  // plan 4249 S8: an explicit opts value (a number, or null for none) wins over the env; the head
  // honours it like any waiter (review fix, plan 4249 r1). The ENV deadline applies to the machine-global queue only — the ledger's
  // rule: a scratch queue (opts.dir / TEST_QUEUE_DIR) is a test's, and a test process spawned by a
  // push's battery inherits that push's deadline, which must not fail its fixture queue open.
  const queueDirOverridden = opts.dir !== undefined || Boolean(process.env.TEST_QUEUE_DIR);
  const waitDeadlineMs =
    opts.waitDeadlineMs !== undefined
      ? Number.isFinite(opts.waitDeadlineMs)
        ? opts.waitDeadlineMs
        : null
      : queueDirOverridden
        ? null
        : resolveWaitDeadlineMs();
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const lowPromoteMs = opts.lowPromoteMs ?? defaultLowPromoteMs();
  const pid = opts.pid ?? process.pid;

  // plan 4295 (S2, revised): the coordination session id, when resolvable — the identity
  // heavy-work.mjs's crowded-box check dedupes by, so a land and the test-queue child it spawns
  // (which inherits the same CLAUDE_CODE_SESSION_ID/CODEX_*/GROK_SESSION_ID via spawnEnv's default
  // env inheritance) read as ONE session, not two. `opts.sessionId` is a test seam (an explicit
  // `null` forces the (host, pid) fallback, exactly like `opts.startToken`); production callers
  // pass nothing and get the real ambient id or `null`. Never affects admission/holderKey/ordering
  // — purely an extra, ignored-by-everything-else field, mirroring `tier`/`landingHead` below.
  const sessionId = opts.sessionId !== undefined ? opts.sessionId : safeSessionId();

  let ticketFile;
  let heartbeatTimer;
  let released = false;
  const ticket = {
    pid,
    host: hostname(),
    label,
    // Plan 2716. Written even when it is the default so a ticket is self-describing on disk (the
    // push-queue-status probe and any post-mortem read it straight from the file).
    tier: normalizeTier(opts.tier),
    // Plan 4248. Written ONLY for the head (an ordinary ticket's on-disk shape is unchanged).
    ...(landingHead ? { landingHead: true } : {}),
    // Plan 4295. Written ONLY when resolvable (an ordinary ticket with no id is unchanged on disk).
    ...(typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
    startedWaiting: clock(),
    heartbeat: clock(),
  };

  const release = () => {
    if (released) return;
    released = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    process.removeListener('exit', release);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (ticketFile) {
      try {
        unlinkSync(ticketFile);
      } catch {
        /* already gone (pruned as stale, or dir vanished) — releasing is best-effort */
      }
    }
  };
  // A killed / run_bounded-timed-out process must free its slot immediately,
  // not after the 90s stale window. On SIGINT/SIGTERM we call ONLY
  // process.exit and let the 'exit' listeners run in order: the caller's
  // PREPENDED child-tree kill first (run-land-tests), THEN this module's
  // release. Releasing directly here would free the slot while the vitest
  // tree is still alive, admitting a rival on top of it (round-3 finding).
  const onSignal = (sig) => {
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };

  // plan 4249 S7: one ledger row per outcome (see the admission LEDGER note above appendLedgerRow).
  const ledgerPath = resolveLedgerPath({
    ledgerPath: opts.ledgerPath,
    dirOverridden: queueDirOverridden,
  });
  const recordOutcome = (outcome, extra = {}) => {
    if (!ledgerPath) return; // no ledger: not even a clock read
    const at = clock();
    appendLedgerRow(ledgerPath, {
      ts: new Date(at).toISOString(),
      host: ticket.host,
      pid,
      label,
      tier: ticket.tier,
      head: landingHead,
      waitMs: Math.max(0, at - ticket.startedWaiting),
      outcome,
      ...extra,
    });
  };

  // bail — the ONE fail-open exit: log why, free the ticket, hand the caller a
  // no-op release. Every unserialized-proceed path goes through here.
  // `ledger` (plan 4249 S7) is the row's outcome + reason fields; appended after the release, and
  // never able to throw (appendLedgerRow swallows everything).
  const bail = (msg, ledger = { outcome: 'fail-open' }) => {
    log(msg);
    release();
    recordOutcome(ledger.outcome, ledger.fields);
    return Object.assign(() => {}, { admitted: false, landingHead });
  };

  try {
    mkdirSync(dir, { recursive: true });
    ticketFile = join(dir, `${ticket.startedWaiting}-${pid}.json`);
    writeTicket(ticketFile, ticket);
    process.on('exit', release);
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    let announced = false;
    let warnedTransient = false;
    let warnedHeadPastMaxWait = false;
    // plan 4249 T2: the verdict from the LAST successful poll past maxWaitMs (null = none yet, which
    // fails open as before). A poll whose queue read blipped keeps the previous verdict rather than
    // inventing one; a persistently broken dir still fails open via the error counter below.
    let liveVerdict = null;
    let warnedLiveWait = false;
    let consecutiveErrs = 0;
    // A TRANSIENT fs blip retries; a PERSISTENT one (queue dir quarantined,
    // permissions revoked, disk full) must fail open in seconds, not silently
    // burn the whole 20-min max-wait (delta-review finding 2). Ten consecutive
    // failed polls ≈ 15s of unbroken failure — far past any AV-scan blip.
    const ERR_FAIL_OPEN_AFTER = 10;
    let lastBeat = ticket.startedWaiting; // the pre-loop writeTicket above was the first beat
    // plan 4627 T3: the ticket set the awarding poll read — the occupancy reading below is taken
    // from it, so it describes the queue at the award, never a pre-wait snapshot.
    let awardTickets = null;
    for (;;) {
      const now = clock();
      // The whole iteration body is transient-error-tolerant (the plan-1703
      // lock lesson: AV/sync-scan EBUSY/EACCES blips strike lock files
      // mid-wait): a failed beat/read retries on the next poll — our ticket
      // self-heals because writeTicket's rename is create-or-replace, so even
      // a wrongful prune of our file is undone by the next successful beat
      // (startedWaiting is preserved in memory → FIFO position retained).
      try {
        if (now - lastBeat >= heartbeatMs) {
          ticket.heartbeat = now; // waiting processes heartbeat too, or they'd be pruned while queued
          // plan 4395 F8: re-resolve the tier on every waiting heartbeat (the caller passes the
          // resolver; this module still owns no git/plan knowledge). A raise the operator made
          // after this ticket was written lifts it on the very next beat; it never lowers.
          if (typeof opts.resolveTier === 'function') {
            try {
              const risen = higherTier(ticket.tier, opts.resolveTier());
              if (risen !== ticket.tier) {
                log(
                  `test-queue: "${label}" tier raised ${ticket.tier} -> ${risen} mid-wait ` +
                    `(plan 4395) — re-ordered on its next poll`,
                );
                ticket.tier = risen;
              }
            } catch {
              /* a failed re-resolve keeps the ticket's current tier — never a wait failure */
            }
          }
          writeTicket(ticketFile, ticket);
          lastBeat = now;
        }
        const tickets = readTickets(dir);
        pruneStale(tickets, now, staleMs);
        // plan 4249 r2: admission is by (host, pid) — defensive only (the queue dir is per-machine;
        // cross-host sharing is unsupported): a same-pid ticket from another host is never ours.
        const holders = computeHolderKeys(tickets, now, concurrency, staleMs, { lowPromoteMs });
        if (holders.has(holderKey(ticket))) {
          if (announced) {
            log(
              `test-queue: slot acquired for "${label}" after ` +
                `${Math.round((now - ticket.startedWaiting) / 1000)}s in queue`,
            );
          }
          if (landingHead) {
            // plan 4248: always said, waited or not — the one line that tells a reader of the land
            // log (or a sibling's) why no other heavy run is admitted until this one releases.
            log(
              `test-queue: landing-queue head "${label}" (pid ${pid}) awarded — it holds BOTH ` +
                `slots (all ${concurrency}) until it releases; no other heavy run is admitted ` +
                'beside it (plan 4248)',
            );
          }
          // plan 4295 (S1/S2): the warn-only "crowded box" check, once per acquire, right as this
          // ticket starts its heavy run — reuses the `tickets` this same poll already read, so no
          // extra queue-dir scan. Never blocks, waits, or throws (warnIfCrowded swallows its own
          // errors); see heavy-work.mjs's own header.
          warnIfCrowded({ tickets, dir, host: ticket.host, pid, sessionId, now, staleMs, log });
          awardTickets = tickets;
          break;
        }
        // plan 4249 T2: judge the holders only once past the ordinary ceiling (and only while the
        // live-holder ceiling has not passed) — the probe is never paid on the ordinary wait path.
        const waitedMs = now - ticket.startedWaiting;
        if (!landingHead && waitedMs > maxWaitMs && waitedMs <= liveHolderMaxWaitMs) {
          liveVerdict = slotHoldersProvedLive(tickets, holders, {
            selfPid: pid,
            host: ticket.host,
            probe: holderLiveness,
          });
        }
        if (!announced) {
          announced = true;
          const selfKey = holderKey(ticket);
          const ahead = tickets.filter((t) => holderKey(t) !== selfKey).length;
          log(
            `test-queue: waiting for a test slot ("${label}", tier ${ticket.tier}` +
              `${landingHead ? ', landing-queue head' : ''}) — ` +
              `~${ahead} other run(s) queued, concurrency ${concurrency}, ` +
              `machine-global dir ${dir}`,
          );
        }
        consecutiveErrs = 0;
      } catch (e) {
        consecutiveErrs++;
        if (!warnedTransient) {
          warnedTransient = true;
          log(
            `test-queue: transient queue-dir error while waiting (${e?.message ?? e}) — ` +
              `retrying each poll; ${ERR_FAIL_OPEN_AFTER} consecutive failures fail-open.`,
          );
        }
        if (consecutiveErrs >= ERR_FAIL_OPEN_AFTER) {
          return bail(
            `test-queue: ${consecutiveErrs} consecutive queue-dir errors — the queue dir looks ` +
              `persistently broken, not a transient blip. FAIL-OPEN: proceeding UNSERIALIZED. ` +
              `Repair ${dir} (permissions/disk) to restore serialization.`,
            { outcome: 'fail-open', fields: { reason: 'queue-dir-error' } },
          );
        }
      }
      if (waitDeadlineMs !== null && now > waitDeadlineMs) {
        // plan 4249 S8: the push-wide deadline passed — this push has spent its whole queue-wait
        // budget across its gates, so this waiter fails open NOW, whatever its own wait so far
        // and however live the holders are: the same bail as a ceiling (ticket released).
        // Review fix (plan 4249 r1, 5aa9e8/03a832): the landing-queue head honours it too — its
        // own 65-min ceiling is per GATE, so a head push waiting at several queued gates could
        // otherwise outlive the fixed push cap. It fails open exactly as at that head ceiling:
        // bail() hands back landingHead, so the runners still never clamp it (full width).
        return bail(
          `test-queue: WARNING — ${landingHead ? 'landing-queue head ' : ''}"${label}" reached ` +
            `the push-wide queue deadline (${new Date(waitDeadlineMs).toISOString()}, ` +
            `${WAIT_DEADLINE_ENV}) without a slot. FAIL-OPEN: proceeding UNSERIALIZED` +
            `${landingHead ? ' at full width' : ''} (plan 4249 S8) so the push finishes inside ` +
            'its cap.',
          { outcome: 'ceiling', fields: { reason: 'push-deadline' } },
        );
      }
      if (landingHead && now - ticket.startedWaiting > headMaxWaitMs) {
        // plan 4248 (S11): the head's OWN ceiling. A sibling that has held a slot this long is
        // past any ordinary run's cap — live-but-wedged, still heartbeating — so waiting longer
        // would hold the land forever. Same bail as everyone (the ticket is released first); the
        // runner then runs the head UNCLAMPED, at full width, beside the idle-class sibling.
        return bail(
          `test-queue: WARNING — landing-queue head "${label}" waited ` +
            `${Math.round(headMaxWaitMs / 60_000)} min (the head ceiling) without a free slot. ` +
            'FAIL-OPEN: proceeding UNSERIALIZED at full width (plan 4248). A slot holder has run ' +
            `longer than any ordinary cap; inspect ${dir}.`,
          { outcome: 'ceiling', fields: { reason: 'head-ceiling' } },
        );
      }
      if (landingHead && now - ticket.startedWaiting > maxWaitMs) {
        // plan 4248: the head never fails open on the ORDINARY wait ceiling. It waits for a REAL
        // slot, bounded by the running jobs' own caps (never-preempt) and at worst by its own
        // head ceiling above; a fail-open here would run it beside two live holders — the exact
        // third full-box job plan 4236 exists to stop. The queue-dir-error bail still fires for it.
        if (!warnedHeadPastMaxWait) {
          warnedHeadPastMaxWait = true;
          log(
            `test-queue: landing-queue head "${label}" has waited past the ` +
              `${Math.round(maxWaitMs / 60_000)}-min fail-open ceiling — NOT failing open; it ` +
              'keeps waiting for the next free slot, up to the ' +
              `${Math.round(headMaxWaitMs / 60_000)}-min head ceiling (plan 4248)`,
          );
        }
      } else if (now - ticket.startedWaiting > maxWaitMs) {
        // bail releases the ticket BEFORE proceeding: a failed-open run that
        // kept its FIFO-oldest ticket would later be awarded a slot it no
        // longer needs, starving a genuine waiter (review finding 3). The
        // unserialized run is invisible to the queue's load accounting —
        // accepted and logged.
        // plan 4249 T2: first the hard live-holder ceiling, then the liveness verdict — only a
        // waiter behind holders it PROVED live keeps waiting; anything else fails open as before.
        if (now - ticket.startedWaiting > liveHolderMaxWaitMs) {
          return bail(
            `test-queue: WARNING — "${label}" waited ${Math.round(liveHolderMaxWaitMs / 60_000)} ` +
              'min (the live-holder ceiling) behind slot holders that stayed provably live. ' +
              'FAIL-OPEN: proceeding UNSERIALIZED (plan 4249) — a holder has run longer than any ' +
              `ordinary cap; inspect ${dir}.`,
            { outcome: 'ceiling', fields: { reason: 'live-ceiling', holdersLiveAtBail: true } },
          );
        }
        if (liveVerdict?.live !== true) {
          const why = liveVerdict
            ? `slot holder pid ${liveVerdict.pid} is not provably live (${liveVerdict.verdict})`
            : 'no readable holder verdict';
          return bail(
            `test-queue: WARNING — waited ${Math.round(maxWaitMs / 60_000)} min for a slot ` +
              `("${label}") without acquiring one. FAIL-OPEN: proceeding UNSERIALIZED so a ` +
              `queue bug can never wedge every push (${why}). If this recurs, inspect ${dir}.`,
            {
              outcome: 'fail-open',
              fields: {
                reason: 'max-wait',
                holdersLiveAtBail: false,
                ...(liveVerdict ? { holderVerdict: liveVerdict.verdict } : {}),
              },
            },
          );
        }
        if (!warnedLiveWait) {
          warnedLiveWait = true;
          log(
            `test-queue: "${label}" has waited past the ${Math.round(maxWaitMs / 60_000)}-min ` +
              `fail-open ceiling, but every slot holder is provably live ` +
              `(pid ${liveVerdict.pids.join(', ') || 'none running'}) — NOT failing open; it keeps ` +
              'waiting for a free slot, up to the ' +
              `${Math.round(liveHolderMaxWaitMs / 60_000)}-min live-holder ceiling (plan 4249)`,
          );
        }
      }
      await sleep(pollMs);
    }

    // NEVER-PREEMPT STAMP (plan 2716). From here on this ticket is a HOLDER, not a waiter, in
    // every rival's computeHolders — so a later high-tier arrival is admitted only into a FREE
    // slot, never on top of this run. Written immediately (not left to the ~10s heartbeat): the
    // gap between breaking out of the loop and the first beat is exactly the window in which a
    // rival could out-rank us and over-admit.
    //
    // NOT ATOMIC with the award, and cannot be: the award is a pure computation each process does
    // over the same shared files, so there is no write to fuse it with. The exposure is precisely
    // the interval in which our ticket is on disk WITHOUT the stamp — during it we rank as a
    // waiter, and a higher-tier arrival can be admitted alongside us, running N+1 heavy jobs.
    // Retried a few times because a single tmpdir blip must not stretch that interval to the full
    // ~10s heartbeat gap, and logged loudly if every attempt fails, because the alternative is an
    // over-admission with nothing anywhere saying why.
    //
    // Note what does NOT save us: being the FIFO-oldest waiter. That only holds within a tier —
    // the whole point of this plan is that a `high` arrival outranks an older `low`, which is
    // exactly the case where the missing stamp bites. (An earlier draft of this comment claimed
    // FIFO covered it; it does not.)
    ticket.startedRunning = clock();
    ticket.heartbeat = ticket.startedRunning;
    let stamped = false;
    for (let attempt = 0; attempt < 3 && !stamped; attempt++) {
      try {
        writeTicket(ticketFile, ticket);
        stamped = true;
      } catch {
        /* retry; the heartbeat below is the last-resort re-lander */
      }
    }
    if (!stamped) {
      log(
        `test-queue: WARNING — could not stamp the running marker for "${label}" (pid ${pid}). ` +
          `Until the next heartbeat lands (~${Math.round(heartbeatMs / 1000)}s) a higher-tier ` +
          `arrival may be admitted alongside this run, briefly exceeding concurrency ${concurrency}.`,
      );
    }

    // plan 4249 T2: the identity half of the live-holder proof, in a SECOND write right after the
    // stamp — never folded into it, because on win32 reading the token is a blocking PowerShell
    // spawn and the stamp's exposure window above must not grow by it. Best-effort: a failed write
    // is re-landed by the next heartbeat (the token rides on `ticket`), and a missing token only
    // drops rivals to the weaker token-less proof (pid alive + fresh heartbeat, review fix a37b56).
    const startToken =
      opts.startToken !== undefined
        ? opts.startToken
        : pid === process.pid
          ? selfStartToken()
          : null;
    if (typeof startToken === 'string' && startToken !== '') {
      ticket.startToken = startToken;
      try {
        writeTicket(ticketFile, ticket);
      } catch {
        /* the heartbeat below re-lands it */
      }
    }

    heartbeatTimer = setInterval(() => {
      ticket.heartbeat = clock();
      try {
        writeTicket(ticketFile, ticket);
      } catch {
        /* tmpdir hiccup — stale-reclaim may reap us; the run itself must not die for it */
      }
    }, heartbeatMs);
    heartbeatTimer.unref();
    // plan 4249 S7: recorded AFTER the stamp and token writes, so the ledger append can never widen
    // the never-preempt exposure window above. waitMs is measured from the award (startedRunning).
    appendLedgerRow(ledgerPath, {
      ts: new Date(ticket.startedRunning).toISOString(),
      host: ticket.host,
      pid,
      label,
      tier: ticket.tier,
      head: landingHead,
      waitMs: Math.max(0, ticket.startedRunning - ticket.startedWaiting),
      outcome: 'slot',
    });
    // plan 4627 T3/T4: the occupancy this run sizes against, read from the awarding poll's tickets
    // through the queue's own liveness rules (awardOccupancy). Best-effort: a failed reading is
    // `null`, which every consumer treats as "unknown" — the pre-4627 split, never a wider run.
    let occupancy = null;
    try {
      occupancy = awardOccupancy(awardTickets, {
        selfPid: pid,
        host: ticket.host,
        now: ticket.startedRunning,
        staleMs,
        probe: holderLiveness,
      });
    } catch {
      occupancy = null;
    }
    // plan 4627 T4: the runner reports the width it actually spawned with, so a later arrival can
    // charge this run while it ramps. Rides the next writes (this one and every heartbeat).
    const setWorkers = (n, kind = WORKER_KIND_PYTEST) => {
      if (!Number.isSafeInteger(n) || n < 1 || released) return;
      ticket.workers = n;
      ticket.workerKind =
        kind === WORKER_KIND_NODE_TEST ? WORKER_KIND_NODE_TEST : WORKER_KIND_PYTEST;
      try {
        writeTicket(ticketFile, ticket);
      } catch {
        /* the next heartbeat re-lands it */
      }
    };
    return Object.assign(release, { admitted: true, landingHead, occupancy, setWorkers });
  } catch (e) {
    // FAIL-OPEN: an I/O failure during setup (mkdir / first ticket write)
    // degrades to an unserialized run immediately.
    return bail(
      `test-queue: WARNING — queue unavailable (${e?.message ?? e}); proceeding UNSERIALIZED.`,
      { outcome: 'fail-open', fields: { reason: 'setup-error' } },
    );
  }
}

// withTestSlot — the one-call wrapper run-land-tests.mjs uses: hold a slot for
// the duration of fn(), releasing in a finally (signals/exit are wired inside
// acquire for the paths finally can't reach).
// plan 4236 T2: fn receives `{ admitted }` (see acquire) so a fail-opened run can be clamped.
// plan 4248: …and `landingHead`, so a head run is never clamped and budgets against the whole box.
// plan 4627: …and `occupancy` (awardOccupancy's reading, null when unknown) plus `setWorkers(n)`,
// which records the width the run actually spawned with on its ticket (the ramp-up charge).
export async function withTestSlot(label, fn, opts = {}) {
  const release = await acquire(label, opts);
  try {
    return await fn({
      admitted: release.admitted !== false,
      landingHead: release.landingHead === true,
      // plan 4627: null on every fail-open / bypass path (occupancy unknown).
      occupancy: release.occupancy ?? null,
      setWorkers: typeof release.setWorkers === 'function' ? release.setWorkers : () => {},
    });
  } finally {
    release();
  }
}
