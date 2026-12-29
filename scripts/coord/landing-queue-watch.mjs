#!/usr/bin/env node
// scripts/landing-queue-watch.mjs (plan 968)
// Sleep-until-head watcher for a session waiting on a FIFO landing-queue slot.
//
// THE PROBLEM. A landing session enqueues (done-worktree.mjs `queueEnqueueAndGate`)
// and may not be head. The non-`--wait` default already does the right thing: it
// emits a QUEUE_WAIT seam and EXITS, retaining the slot, expecting the session to
// RE-INVOKE `done-worktree <slug>` later (the idempotent enqueue keeps its position).
// The two ways to learn WHEN to re-invoke are both poor: `done-worktree … --wait`
// blocks the session polling in-process at ~260s (and CLAUDE.md forbids running it
// detached — plan 665 G4), and a self-poll (plans-workflow.md "Self-manage mechanical
// waits", ~280s) burns LLM output tokens on every wake for the whole wait.
//
// THIS TOOL is the cheap primitive between those: a DETACHED process that polls the
// canonical `landing-queue.mjs status` at ZERO LLM-token cost and simply EXITS the
// moment the slug reaches head. Launched from a waiting session via Bash
// `run_in_background: true`, its exit RE-INVOKES that session automatically — so the
// session goes fully idle until it is genuinely its turn, then wakes ONCE and re-runs
// `done-worktree <slug>`. Pair it with a long (~1200s) ScheduleWakeup dead-man fallback
// in case the watcher dies (machine sleep / Claude Code restart). Pattern + rationale:
// docs/coord/landing-queue.md § "Chunked, resumable waiting".
//
// Usage:
//   node scripts/landing-queue-watch.mjs <slug> [--interval <sec>] [--timeout <sec>]
//        [--heartbeat-every <sec>] [--json]
//
// plan 5282: THE WATCHER ONLY WAITS. Through plan 5282 a waiting watcher also ran "keep-hot" by
// default (plan 972, default-on since plan 2551): on every origin/master advance it spawned a
// supervised `done-worktree <slug> --prep` that rebased the branch and re-ran the land's gates, and
// it advertised itself in a per-slug pidfile so the spine's auto-spawn skipped a duplicate. A land
// is a merge now (no rebase, no tests at the land), so there is nothing to keep hot: the prep, its
// exit classification, its abort/cleanup, and the pidfile are gone, and the plan-968 pure poll is
// the only mode. `--keep-hot` and `--pure-poll` stay ACCEPTED as no-ops so every existing recipe
// still parses.
//
// Exit codes (informational — the background re-invoke fires on ANY exit; the woken
// session reads the final line to branch):
//   0  HEAD    — slug is head of the queue, your turn to land → run `done-worktree <slug>`
//   3  GONE    — slug no longer in the queue (landed already, or the head slot was stolen)
//   4  TIMEOUT — still not head after --timeout → relaunch the watcher, or escalate
//   5  ERROR   — bad args, or repeated status failures (e.g. the queue doc is corrupt)
//
// Heartbeats are ON at every position by default (DEFAULT_HEARTBEAT_SEC, a third of the demote
// threshold). Only the HEAD's heartbeat is ever judged, but a waiter can move from deep in the
// line to the head between two polls, so it must already be fresh when it arrives. A plain
// heartbeat is a small ref of its own per slug (queue-heartbeat-ref.mjs), not a write to the
// shared queue doc. The in-process waits (`done-worktree --wait` / `--wait-chunk`) do the same.
//
// Near the head (position <= NEAR_POSITION_THRESHOLD) the first poll that sees it stamps at once,
// a slower --heartbeat-every is tightened to SELF_ARM_HEARTBEAT_SEC, and head-exit refreshes once
// more. --heartbeat-every overrides the default cadence.
// A ping that takes longer than HEARTBEAT_WAKE_BOUND_MS stops holding the watcher up but keeps
// running, one at a time, until it is sent (plan 9304).
//
// plan 1682: the watcher is ALSO the demote sentinel. When the SAME head has been
// observed continuously for ≥ the demote threshold while we wait behind it, fire one
// `landing-queue.mjs demote <slug>` attempt (throttled to one per DEMOTE_RETRY_MS) —
// the CLI holds every gate itself (heartbeat age, 🟢 LANDING board row, starvation cap)
// and refuses with exit 2 when the head is legitimately mid-land. The local
// same-head-observation clock exists only to keep the attempts (and their extra fetch)
// rare; eligibility is always re-judged fresh by the CLI. A taken demote re-polls
// immediately — we may be head now.
//
// plan 1807 lever 2: two-tier poll cadence — NOT a distance-scaled/adaptive formula
// (the plan explicitly pins "hardcoded two-tier ... no derived/adaptive formula in
// v1"). This watcher — launched detached per docs/coord/landing-queue.md
// § "Chunked, resumable waiting" — is the LIVE head-detection path in normal
// operation (done-worktree.mjs's own in-process --wait loop is CLAUDE.md-forbidden to
// run detached and is dormant in the real ripple flow; plan 1807 confirmed this
// before touching either poll loop — see the plan body for the trace). Because
// watchVerdict() returns done:true for position 1 and 0 BEFORE the sleep is ever
// reached, NEAR_POSITION_THRESHOLD=2 means, in practice, only a waiter at EXACTLY
// position 2 ever gets the faster nearSec cadence — every deeper position
// intentionally keeps today's (slower) intervalSec, by design, not as an
// unaddressed gap: a waiter 3+ slots from head is still far enough out that the
// git-fetch-load tradeoff below (the 120s-vs-60s reasoning, extended to nearSec's
// 30s) dominates over shaving its wait time. The demote
// sentinel's own attempt throttle (nextDemoteMs, DEMOTE_RETRY_MS) is independent of
// poll cadence already, so speeding up the poll near head does not amplify
// demote-attempt frequency.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_DEMOTE_STALE_MIN,
  DEFAULT_STEAL_STALE_MIN,
  DEFAULT_REAP_STALE_MIN,
  stealLocallyEligible,
  IN_LAND_STATE,
  deadLandVerdict,
  firstHostLabel,
} from './landing-queue-lib.mjs';
import { parseFlags, resolveMain } from './coord-git.mjs';
import { mergeTreeConflictProbe } from './done-worktree-lib.mjs';
import { pidAlive } from './worktree-lock.mjs';
import { attributeConflict, formatConflictCulprits } from './land-lib.mjs';
import { scriptsFileFrom } from './scripts-anchor.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { killProcessTree, spawnWithTreeKill, waitForExit } from './kill-tree.mjs';
// plan 3422 D5 (gpt-review 7d8839 / 7fa184): the repo's ONE best-effort desktop toast-notification
// helper is reused rather than re-typed. plan 4096 T1 (S3): it is FLEET-side (wake-stalls.mjs,
// whose graph reaches the account registry and the cloud-routine specs), and this watcher is core
// — the land spine binds it — so the static import is gone. The toast is now an injected
// dependency with a no-op default. plan 4096 T2: this module now lives under scripts/coord/, which
// may import only coord siblings and node: builtins (Rule 3) — so the project wiring (the guarded
// optional-import load of scripts/project/land-notify.mjs) moved OUT to the path-compat shim left
// behind at scripts/landing-queue-watch.mjs, which calls `setDeadLandToast` before running `main`.
// A checkout without a project layer, or a caller that invokes this core module directly, simply
// keeps the no-op default. The board line is the channel the alarm rides on either way (see
// raiseDeadLandAlarm).

let deadLandToast = () => {};
/** Inject the dead-land desktop notifier (title, body) — best-effort, must never throw. */
export function setDeadLandToast(fn) {
  if (typeof fn !== 'function') throw new TypeError('setDeadLandToast: expected a function');
  deadLandToast = fn;
}

// plan 6902: the project's merge-recovery callback for the stale-while-queued probe, injected by
// the shim the same way as the toast (this core module imports no project code). Default null =
// no recovery, so a checkout without a project layer probes exactly as before. With it, a
// conflict the land's recovery step would resolve (a data shard merged field by field) is not
// reported as stale.
let mergeRecovery = null;
/** Inject the recoverMergeTree-shaped callback the advisory probe hands conflicts to. */
export function setMergeRecovery(fn) {
  if (typeof fn !== 'function') throw new TypeError('setMergeRecovery: expected a function');
  mergeRecovery = fn;
}

// Each poll shells `landing-queue.mjs status`, which `git fetch`es origin/master AND the
// queue ref (plan 3973: the doc lives on refs/heads/coord/landing-queue; this file never
// reads it directly — the status subprocess is the one reader it needs).
// 120s keeps head-detection timely while halving the fetch load a 60s default would
// add to the already-contended shared `.git` (×5-7 parallel waiters); being a couple
// minutes late to land is harmless. Override with --interval for a faster local test.
export const DEFAULT_INTERVAL_SEC = 120;
export const DEFAULT_TIMEOUT_SEC = 14400; // 4h — bounds a wedged-queue zombie watcher
// plan 3422 D3: was 0 (off — deep positions never heartbeated, and only the position-<=2
// self-arm below kept an entry demote-fresh). The 2026-08-24 landing audit measured what that
// costs: plan 2347 waited quietly ~124 min at a deep position, its queue heartbeat aged past
// DEFAULT_DEMOTE_STALE_MIN, and a waiter demoted it to the tail JUST as it reached position 2 —
// the entry was stale on arrival because nothing had refreshed it on the way there. The default
// is now the self-arm cadence itself, so the watcher heartbeats at EVERY position and an entry
// can never approach the head already stale. Defined below SELF_ARM_HEARTBEAT_SEC (a `const` is
// in TDZ until its own initializer runs, so this cannot be hoisted above it).
// plan 1807 lever 2: near-head fast poll. position <= this threshold uses nearSec
// instead of the (slower) base interval — position 1 and 0 are both terminal
// (watchVerdict returns done:true before the sleep is ever reached), so in practice
// only position 2 exercises this tier; a waiter one slot from head still gets it.
// This DOES reintroduce some of the git-fetch-contention cost the 120s-vs-60s
// reasoning above was written to avoid — deliberately, and narrowly scoped: at most
// ONE waiter across the whole fleet is ever at position 2 at a time (a FIFO has a
// single occupant per position), so the added fetch volume is one extra poll every
// 30s from a single session, not a fleet-wide amplification. A failed status read
// falls back to the (slower) far tier (selectPollIntervalSec's null-position
// branch), so contention-driven read failures self-throttle rather than compound.
export const NEAR_POSITION_THRESHOLD = 2;
export const DEFAULT_NEAR_INTERVAL_SEC = 30;
// plan 2085: the self-armed near-head heartbeat cadence. DERIVED from the plan-1682
// demote threshold (3× margin — a cadence at or past the threshold would make the
// self-arm decorative), so a future re-tune of DEFAULT_DEMOTE_STALE_MIN moves it in
// lockstep (review r2 [6]). = 300 s today, matching the manual `--heartbeat-every 300`
// workaround the plan-1999 incident applied; the margin relation is additionally pinned
// by a regression test in landing-queue-watch.test.mjs.
export const SELF_ARM_HEARTBEAT_SEC = Math.floor((DEFAULT_DEMOTE_STALE_MIN * 60) / 3);
// plan 3422 D3 (see the note above NEAR_POSITION_THRESHOLD): heartbeating is ON at every
// position, at the same demote-derived cadence the near-head self-arm uses. An explicit
// --heartbeat-every still overrides it, and near head effectiveHeartbeatSec still tightens a
// slower flag value to the self-arm cadence.
export const DEFAULT_HEARTBEAT_SEC = SELF_ARM_HEARTBEAT_SEC;
// plan 2085 review [5]: the head-exit refresh is skipped when THIS watcher wrote a
// heartbeat within the last minute — the entry is already demote-fresh, so a second
// back-to-back coordWrite buys zero freshness.
export const HEAD_EXIT_REFRESH_MIN_AGE_MS = 60_000;
// plan 2085 review [2]: the longest one ping may hold the watcher up. A heartbeat is a
// best-effort liveness stamp, and on the head-exit path it sits between "your turn" and the exit
// that re-invokes the waiting session.
export const HEARTBEAT_WAKE_BOUND_MS = 60_000;
// plan 9304: when a ping still running is given up, so a hung one cannot block the next. One ping
// interval, by when a newer one is due. Coordination git work measured p95 ~26 s over 20 hours
// (2026-09-22, plan 4087 T0/S8), so this is more than ten times a slow one.
export const HEARTBEAT_GIVE_UP_MS = SELF_ARM_HEARTBEAT_SEC * 1000;
// plan 1682: minimum gap between demote ATTEMPTS against one long-held head — a refusal
// (head actively mid-land past the threshold, e.g. a slow merge-step battery) must not
// re-fetch on every 120s poll.
export const DEMOTE_RETRY_MS = 4 * 60_000;

// plan 2331: minimum gap between REAP attempts. Same cadence rationale as demote/steal —
// a refusal (grace still pending, board LANDING) must not re-fetch on every poll.
// The CLI's own arm-then-fire grace (default 10 min) is a SEPARATE, longer-running clock
// on the queue doc itself; this throttle only bounds how often THIS watcher pays for the
// spawn+fetch while that grace plays out.
export const REAP_RETRY_MS = DEMOTE_RETRY_MS;
// Repeated status failures (transient git-fetch churn is normal; a persistent run is
// a corrupt queue doc) — bail to ERROR so a broken queue surfaces instead of spinning.
const MAX_CONSECUTIVE_ERRORS = 8;

// plan 4096 T2: anchored on the `scripts/` directory NAME (scripts-anchor.mjs), not on this file's
// own depth — every one of these is a top-level scripts/ command, and this module now lives one
// level down in scripts/coord/. The watcher runs inside the worktree it is keeping hot, so the
// sibling copy found from THIS file's own directory is the right one for that worktree.
const HERE_DIR = dirname(fileURLToPath(import.meta.url));
const LQ_CLI = scriptsFileFrom('landing-queue.mjs', HERE_DIR);

// --- pure --------------------------------------------------------------------

// The terminal/continue decision for one status read. `position` is 1-based; 0 means
// "not in the queue" (landing-queue-lib positionOf). Total functions only.
export function watchVerdict({ position, total }) {
  if (position === 1) {
    return { kind: 'head', done: true, code: 0, message: `your turn to land (1/${total})` };
  }
  if (position === 0) {
    return {
      kind: 'gone',
      done: true,
      code: 3,
      message: 'no longer in the queue (landed already, or the head slot was stolen)',
    };
  }
  return { kind: 'waiting', done: false, code: null, message: `position ${position}/${total}` };
}

// Boolean-aware arg parser — since plan 1777 a spec'd wrapper over the shared coord-git
// parseFlags (plan 1769). Throws on a missing slug or a non-positive numeric flag so a
// typo fails loudly at the CLI rather than waiting forever; an unknown flag now ALSO
// throws (the old loop silently consumed `--typo value` pairs — the 1769 strictness).
// plan 5282: `--keep-hot` and `--pure-poll` stay in the boolean list as no-ops (keep-hot is gone,
// so every watcher is the pure poll) — removing them would turn a stale-but-safe invocation into a
// hard "unknown flag" throw.
// `--near-interval` is plan 1807 lever 2: the fast-tier cadence at position <=
// NEAR_POSITION_THRESHOLD; `--interval` keeps meaning the base/far-tier cadence.
export function parseWatchArgs(argv) {
  const { positionals, flags } = parseFlags(argv, {
    label: 'landing-queue-watch',
    value: ['interval', 'timeout', 'heartbeat-every', 'near-interval'],
    boolean: ['json', 'keep-hot', 'pure-poll'],
  });
  const slug = positionals[0];
  if (!slug) throw new Error('landing-queue-watch: needs a <slug>');

  const num = (name, val, def) => {
    if (val == null) return def;
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0)
      throw new Error(`--${name} must be a positive number (got "${val}")`);
    return n;
  };
  return {
    slug,
    intervalSec: num('interval', flags.interval, DEFAULT_INTERVAL_SEC),
    timeoutSec: num('timeout', flags.timeout, DEFAULT_TIMEOUT_SEC),
    heartbeatEverySec: num('heartbeat-every', flags['heartbeat-every'], DEFAULT_HEARTBEAT_SEC),
    nearIntervalSec: num('near-interval', flags['near-interval'], DEFAULT_NEAR_INTERVAL_SEC),
    json: flags.json === true,
  };
}

// plan 1807 lever 2: pure poll-interval selection. position null (status read failed
// this poll) falls back to farSec — fail toward the SLOWER, already-safe cadence rather
// than hammering a possibly-broken queue doc. position <= NEAR_POSITION_THRESHOLD (in
// practice only 2 — see the constant's comment) gets nearSec; everything else farSec.
// plan 2085 review [8]: the ONE near-head predicate — poll cadence and heartbeat
// self-arm key off the SAME window by construction (a drift between the two literal
// checks would desync polling speed from heartbeat cadence exactly at the boundary).
// null/0 (failed status read / gone) is never near.
export function isNearHead(position, threshold = NEAR_POSITION_THRESHOLD) {
  return position != null && position >= 1 && position <= threshold;
}

export function selectPollIntervalSec({
  position,
  nearSec = DEFAULT_NEAR_INTERVAL_SEC,
  farSec = DEFAULT_INTERVAL_SEC,
}) {
  return isNearHead(position) ? nearSec : farSec;
}

// plan 2085: pure heartbeat-cadence selection — the self-arm twin of
// selectPollIntervalSec. Deep positions (or an unknown position after a failed status
// read) keep the given value verbatim: 0 stays pure-read, an explicit
// --heartbeat-every keeps its whole-wait meaning. At position <= threshold the watcher
// self-arms: heartbeating turns ON at SELF_ARM_HEARTBEAT_SEC even flagless, and an
// explicit slower flag is tightened to the self-arm cadence (min) — near head the
// demote clock (DEFAULT_DEMOTE_STALE_MIN) is the binding constraint, not the flag.
// An explicit FASTER flag wins (min again). Total function.
export function effectiveHeartbeatSec({
  position,
  heartbeatEverySec,
  selfArmSec = SELF_ARM_HEARTBEAT_SEC,
  threshold = NEAR_POSITION_THRESHOLD,
}) {
  if (!isNearHead(position, threshold)) return heartbeatEverySec;
  return heartbeatEverySec > 0 ? Math.min(heartbeatEverySec, selfArmSec) : selfArmSec;
}

// plan 3422 D3: the heartbeat-NOW decision, pure so the transition arm is unit-testable apart
// from the loop's clock bookkeeping.
//
// Two independent reasons to write. (1) CADENCE — the usual `hbSec` window since this watcher's
// last write (seeded at watcher start, so a fresh watcher does not write on its first poll).
// (2) THE NEAR-HEAD TRANSITION ARM — the poll that FIRST observes near-head writes immediately,
// whatever the cadence clock says. That second reason exists because the observation itself can
// be stale: away from the head the poll interval is DEFAULT_INTERVAL_SEC (120 s), so the move
// into position <= threshold may have happened up to a full far-interval ago, and the entry can
// reach the head — where the plan-1682 demote check actually fires — inside that gap. Arming on
// the transition closes it; waiting out another cadence window does not. `prevPosition` is
// Infinity before the first poll, so a watcher that STARTS near head arms on poll 1 (the case
// where the slot has been sitting unrefreshed since some other session enqueued it).
export function shouldHeartbeatNow({
  position,
  prevPosition,
  hbSec,
  lastWriteMs,
  cadenceSeedMs,
  nowMs,
  threshold = NEAR_POSITION_THRESHOLD,
}) {
  if (isNearHead(position, threshold) && !isNearHead(prevPosition, threshold)) {
    return { write: true, reason: 'near-head-transition' };
  }
  if (!(hbSec > 0)) return { write: false, reason: 'off' };
  if (nowMs - (lastWriteMs ?? cadenceSeedMs) >= hbSec * 1000) {
    return { write: true, reason: 'cadence' };
  }
  return { write: false, reason: 'within-window' };
}

// plan 1682 (review [5]): the demote-sentinel decision as a PURE step so the clock
// bookkeeping is unit-testable. Given this poll's observed head + verdict kind and the
// carried state, returns the next { observedHead, headSinceMs, nextDemoteMs } plus
// `attempt` — whether THIS poll should fire a demote. Invariants the tests pin:
// the observation clock resets ONLY on an actual head change (never on a mere re-poll);
// only 'waiting' polls ever attempt; the same head must have been observed continuously
// ≥ staleMs; attempts are spaced ≥ retryMs apart regardless of the attempt's outcome.
// plan 2266: shared core factored out for the new stealSentinelStep (mirrors how
// landing-queue-lib.mjs's headDisplacementVerdict was factored out of steal/demote —
// review 1682 [3]'s lesson: twin hand-rolled per-verb clock skeletons are exactly where
// a fix lands in one verb and stays a hole in the other). demoteSentinelStep keeps its
// existing name/params/return shape (a thin wrapper) so no caller or test changes.
function sentinelStep({
  head,
  kind,
  nowMs,
  observedHead,
  headSinceMs,
  nextAttemptMs,
  staleMs,
  retryMs,
}) {
  if (head !== observedHead) {
    return { observedHead: head, headSinceMs: nowMs, nextAttemptMs, attempt: false };
  }
  if (kind !== 'waiting' || nowMs - headSinceMs < staleMs || nowMs < nextAttemptMs) {
    return { observedHead, headSinceMs, nextAttemptMs, attempt: false };
  }
  return { observedHead, headSinceMs, nextAttemptMs: nowMs + retryMs, attempt: true };
}

export function demoteSentinelStep({
  head,
  kind,
  nowMs,
  observedHead,
  headSinceMs,
  nextDemoteMs,
  staleMs = DEFAULT_DEMOTE_STALE_MIN * 60_000,
  retryMs = DEMOTE_RETRY_MS,
}) {
  const r = sentinelStep({
    head,
    kind,
    nowMs,
    observedHead,
    headSinceMs,
    nextAttemptMs: nextDemoteMs,
    staleMs,
    retryMs,
  });
  return {
    observedHead: r.observedHead,
    headSinceMs: r.headSinceMs,
    nextDemoteMs: r.nextAttemptMs,
    attempt: r.attempt,
  };
}

// plan 2266: the steal-sentinel's own clock — SAME throttle cadence as the demote sentinel
// (DEMOTE_RETRY_MS), but its OWN observedHead/headSinceMs/nextStealMs triple (never shared
// with the demote sentinel's): the two verbs' staleMs thresholds differ (15 min vs 45 min),
// so a shared clock would let whichever verb resets first silently rearm the other early.
export const STEAL_RETRY_MS = DEMOTE_RETRY_MS;

export function stealSentinelStep({
  head,
  kind,
  nowMs,
  observedHead,
  headSinceMs,
  nextStealMs,
  staleMs = DEFAULT_STEAL_STALE_MIN * 60_000,
  retryMs = STEAL_RETRY_MS,
}) {
  const r = sentinelStep({
    head,
    kind,
    nowMs,
    observedHead,
    headSinceMs,
    nextAttemptMs: nextStealMs,
    staleMs,
    retryMs,
  });
  return {
    observedHead: r.observedHead,
    headSinceMs: r.headSinceMs,
    nextStealMs: r.nextAttemptMs,
    attempt: r.attempt,
  };
}

// plan 2331 (sonnet-review fix): the reap-sentinel's own clock, mirroring
// stealSentinelStep — SAME shared `sentinelStep` core, its OWN observedHead/
// headSinceMs/nextReapMs triple (never shared with demote's or steal's: reap's
// staleMs threshold, 45 min, differs from demote's 15 min, and reusing steal's clock
// would let whichever verb resets first silently rearm the other early — the same
// reasoning STEAL_RETRY_MS's header already gives for not sharing with demote).
// This watcher-side clock only decides WHEN to spawn `landing-queue.mjs reap` — the
// CLI's own arm-then-fire grace (landing-queue-lib.mjs reapVerdict) is the real
// eligibility gate and is re-verdicted fresh on every spawn, exactly like demote/
// steal's CLI-side gates.
export function reapSentinelStep({
  head,
  kind,
  nowMs,
  observedHead,
  headSinceMs,
  nextReapMs,
  staleMs = DEFAULT_REAP_STALE_MIN * 60_000,
  retryMs = REAP_RETRY_MS,
}) {
  const r = sentinelStep({
    head,
    kind,
    nowMs,
    observedHead,
    headSinceMs,
    nextAttemptMs: nextReapMs,
    staleMs,
    retryMs,
  });
  return {
    observedHead: r.observedHead,
    headSinceMs: r.headSinceMs,
    nextReapMs: r.nextAttemptMs,
    attempt: r.attempt,
  };
}

// plan 2274 Fix 1: should THIS poll run the (non-mutating) STALE-WHILE-QUEUED probe? It is
// ALWAYS ON (no opt-in flag) — the plan-2233 post-mortem's gap was a branch
// going stale across the WHOLE deep-queue wait (position 8), not just the plan-1805 near-head
// window, and it must never mutate the worktree (the post-mortem's near-miss WAS a mutating
// rebuild). Only while WAITING (head → land; gone → exit), and only when origin/master
// ADVANCED since the last probe — re-probing an unchanged tip is a wasted merge-tree call. A
// null tip (rev-parse failed) skips this poll rather than probing against an unknown base. Pure.
export function staleWhileQueuedShouldProbe({ kind, tip, lastProbedTip }) {
  if (kind !== 'waiting') return false;
  if (!tip) return false;
  return tip !== lastProbedTip;
}

// plan 2274 Fix 1: render the loud advisory line for a conflicted probe. `culpritText` is
// formatConflictCulprits' output (land-lib.mjs) — may be '' when attribution itself failed
// (best-effort; a probe must never crash the watcher over a diagnostic-only step).
export function formatStaleWhileQueued(slug, files, culpritText) {
  const body =
    culpritText && culpritText.trim() ? culpritText : files.map((f) => `  - ${f}`).join('\n');
  return (
    `STALE-WHILE-QUEUED (plan 2274): ${slug}'s branch now CONFLICTS with the current ` +
    `origin/master — reconcile during the wait (the slot is kept), not at head:\n${body}`
  );
}

// --- IO ----------------------------------------------------------------------

// plan 2738: LQW_FAKE_STATUS_JSON may be a single payload (as since plan 968) or an ARRAY of
// payloads — a SCRIPT of what successive polls see, the last entry repeating forever, so a test
// can express the queue MOVING across polls. Pure, so the indexing rule is pinned by a test rather than by a CLI trace.
export function fakeStatusFor(json, pollIndex) {
  const injected = JSON.parse(json);
  if (!Array.isArray(injected)) return json;
  if (!injected.length) throw new Error('LQW_FAKE_STATUS_JSON: empty poll script');
  return JSON.stringify(injected[Math.min(pollIndex, injected.length - 1)]);
}

// One read of the canonical status (reuses landing-queue.mjs's freshness + orphan-prune
// — no re-implementation, no drift from what a human sees). LQW_FAKE_STATUS_JSON injects
// a payload for a deterministic dry trace (mirrors done-worktree's DW_FAKE_QUEUE_POS).
function readStatus(slug, pollIndex = 0) {
  const raw =
    process.env.LQW_FAKE_STATUS_JSON !== undefined
      ? fakeStatusFor(process.env.LQW_FAKE_STATUS_JSON, pollIndex)
      : execFileSync('node', [LQ_CLI, 'status', slug, '--json'], { encoding: 'utf8' });
  const st = JSON.parse(raw);
  if (typeof st.position !== 'number' || typeof st.total !== 'number') {
    throw new Error(`malformed status payload: ${raw}`);
  }
  return st;
}

// ── plan 3422 D5: the dead-land watchdog's IO half ───────────────────────────────────────────
// The verdict itself is pure (`deadLandVerdict` in landing-queue-lib.mjs); this supplies the two
// IO facts it needs.
//
// The pid probe mirrors landing-queue.mjs's own `demoteHolderPidAlive` gate-for-gate — IN_LAND,
// same host, a usable recorded pid — and returns the same tri-state, so the watchdog and the
// demote verb can never disagree about whether a holder is provably gone. `pidAlive` itself is
// worktree-lock.mjs's probe, already imported here and already what the locks use.
function headHolderPidAlive(st) {
  if (!st || st.headState !== IN_LAND_STATE) return null;
  // Host match uses the FIRST-DNS-LABEL normalization, not `!==` (gpt-review 4e2194 / 65cbed /
  // 4fabf4 / 5fbb2f, CONFIRMED across four angles). `landing-queue.mjs` writes `host: flags.host ??
  // hostname()`, which on Windows can disagree in case/form with this process's `hostname()` — the
  // exact drift plan 3226 documents. A strict compare returns `null` (unprobeable) for the SAME
  // machine, which silently disables the alarm rather than failing loudly, and it would disagree
  // with deadLandVerdict's own same-host predicate one call away. (landing-queue.mjs's
  // demoteHolderPidAlive still uses a strict compare; that is pre-existing and outside this plan's
  // surface — recorded as infra-debt rather than changed under a landing-mutex diff.)
  if (!st.headHost || firstHostLabel(st.headHost) !== firstHostLabel(hostname())) return null;
  const pidNum = Number(st.headPid);
  if (!st.headPid || !Number.isFinite(pidNum) || pidNum <= 0) return null;
  return pidAlive(pidNum);
}

// The sidecar is read ONLY to answer "did this land already end?" — never as a liveness signal
// (see deadLandVerdict's header: it is written on process exit, so its mtime cannot corroborate
// a running land). It is done-worktree.mjs's file, read here strictly read-only.
//
// The read swallows everything: an absent or unreadable sidecar is a legitimate state (the land
// never wrote one), and a watchdog that can crash the wait loop is worse than no watchdog.
export function readLandResultSidecar(mainDir, slug) {
  // The mtime probe that used to sit here is GONE with the signal it fed (gpt-review 956a88): the
  // verdict no longer takes a `sidecarMtimeMs`, so stat-ing the file was dead weight that also
  // implied a liveness meaning the file cannot carry.
  try {
    return {
      sidecar: JSON.parse(
        readFileSync(join(mainDir, '.scratch', `done-worktree-${slug}.result.json`), 'utf8'),
      ),
    };
  } catch {
    // Absent, unreadable, or torn mid-write — all legitimate, and all mean "no terminal record I
    // can trust", which the verdict already treats as "keep judging on the pid".
    return { sidecar: null };
  }
}

// Raise the alarm. Repo-side only, per the plan's Q3 ruling (option A): a board line via
// coordWrite + a best-effort desktop notification. Deliberately NOT a new log file and NOT a new
// hook — the board is where a human already looks, and the `resume` cell is precisely "what has to
// happen for this to move again".
//
// Writing to the HEAD's row means writing to another session's row, which is why this fires ONCE
// per head (the caller's `alarmedHead` latch) and never mutates the queue itself. If the board
// write fails, the stderr line above it has already carried the alarm — nothing here is allowed to
// throw into the poll loop.
function raiseDeadLandAlarm(headSlug, verdict) {
  console.error(
    `landing-queue-watch: ⚠ DEAD-LAND SUSPECTED at the queue head (${headSlug}) — ${verdict.reason} (plan 3422 D5)`,
  );
  if (process.env.LQW_FAKE_STATUS_JSON !== undefined) return; // dry trace: never write
  try {
    execFileSync(
      'node',
      [
        join(dirname(LQ_CLI), 'board.mjs'),
        'update',
        headSlug,
        '--resume',
        `⚠ DEAD-LAND SUSPECTED (plan 3422 D5) — ${verdict.reason}. Verify against git before acting (a sidecar can be stale, plan 2917): \`git merge-base --is-ancestor <mergeSha> origin/master\`. If the land is genuinely dead, its slot is steal/reap-eligible on the usual clocks.`,
      ],
      { encoding: 'utf8', timeout: 60_000 },
    );
  } catch (e) {
    console.error(`landing-queue-watch: dead-land board note failed (non-fatal) — ${e.message}`);
  }
  // The repo's ONE "notify a human if that channel happens to exist" helper, reused rather than
  // re-typed (gpt-review 7d8839 / 7fa184). It is currently a no-op on this machine — notify.py
  // exits silently without `windows_toasts` — which is exactly why the board line above, not this,
  // is the channel the alarm actually rides on.
  try {
    deadLandToast(`Dead land suspected: ${headSlug}`, verdict.reason);
  } catch {
    /* best-effort: a notifier failure must never reach the poll loop */
  }
}

// plan 9304: the ping. HEARTBEAT_WAKE_BOUND_MS bounds the WAIT only. It used to kill the ping too
// (execFileSync's `timeout`), so a slow ref push, a slow local ref step or a fallback write that
// began late was cut off and nothing reached the queue: a live waiter read as dead. Now a slow
// ping keeps running while the watcher polls on, one at a time, up to HEARTBEAT_GIVE_UP_MS. It
// ends with the watcher (spawnWithTreeKill): a ping that outlived it could stamp an entry that
// has already left the queue.
//
// `lastSentMs` is the START of the newest ping known to have been sent, because that is the time
// its stamp carries. "Sent" is the CLI's own success line, printed only after the ref push or the
// fallback write returned; the queue sweep that can follow it (plan 3450) is not part of it.
// Exported with its limits as parameters so the tests can run it in seconds.
export function createHeartbeatSender({
  cli = LQ_CLI,
  wakeBoundMs = HEARTBEAT_WAKE_BOUND_MS,
  giveUpMs = HEARTBEAT_GIVE_UP_MS,
  log = (line) => console.error(`landing-queue-watch: ${line}`),
} = {}) {
  let running = null;
  let lastSentMs = null;

  function start(slug) {
    const ping = { sent: false, gaveUp: false, done: null };
    const startedMs = Date.now();
    const child = spawnWithTreeKill('node', [cli, 'heartbeat', slug], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (ping.sent || !out.split('\n').some((l) => `${l} `.startsWith(`heartbeat ${slug} `)))
        return;
      ping.sent = true;
      lastSentMs = startedMs;
    });
    const giveUp = setTimeout(() => {
      ping.gaveUp = true;
      log(
        `heartbeat: gave up on a ping after ${Math.round(giveUpMs / 1000)}s ` +
          `(${ping.sent ? 'sent, its queue sweep had not finished' : 'not sent'})`,
      );
      killProcessTree(child);
    }, giveUpMs);
    ping.done = waitForExit(child).then(({ code, error }) => {
      clearTimeout(giveUp);
      running = null;
      if (!ping.sent && !ping.gaveUp) {
        log(`heartbeat failed (non-fatal) — ${error?.message ?? `exit ${code}`}`);
      }
    });
    running = ping;
  }

  return {
    get lastSentMs() {
      return lastSentMs;
    },
    // Resolves 'sent', 'failed', or 'running' (still not sent at the bound, and left to finish).
    // While one ping is running a new call starts nothing: it returns at once, or with `join`
    // waits within the bound for one that is not sent yet.
    async ping(slug, { join: joinRunning = false } = {}) {
      if (running?.sent) return 'sent';
      if (running && !joinRunning) return 'running';
      if (!running) start(slug);
      const ping = running;
      let timer;
      const bound = new Promise((resolve) => {
        timer = setTimeout(resolve, wakeBoundMs, 'bound');
      });
      const ended = await Promise.race([ping.done, bound]);
      clearTimeout(timer);
      if (ping.sent) return 'sent';
      if (ended !== 'bound') return 'failed';
      log(
        `heartbeat not confirmed after ${Math.round(wakeBoundMs / 1000)}s — leaving it to finish ` +
          'while the wait goes on (plan 9304)',
      );
      return 'running';
    },
  };
}

// The dry trace (LQW_FAKE_STATUS_JSON) never writes: every ping counts as sent at once.
function dryHeartbeatSender() {
  let lastSentMs = null;
  return {
    get lastSentMs() {
      return lastSentMs;
    },
    async ping() {
      lastSentMs = Date.now();
      return 'sent';
    },
  };
}

function tryQueueVerb(verb, slug) {
  if (process.env.LQW_FAKE_STATUS_JSON !== undefined) return false;
  try {
    execFileSync('node', [LQ_CLI, verb, slug], { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}
const tryDemote = (slug) => tryQueueVerb('demote', slug);
const tryMechanicalSteal = (slug) => tryQueueVerb('steal', slug);

const tryReap = (slug) => tryQueueVerb('reap', slug);

// The live origin/master tip in the worktree the watcher was launched from (the stale-while-queued
// probe's base). LQW_FAKE_ORIGIN_TIP injects it for a deterministic test (mirrors
// LQW_FAKE_STATUS_JSON). null on a rev-parse failure → the probe skips the poll.
function originTip() {
  if (process.env.LQW_FAKE_ORIGIN_TIP !== undefined) return process.env.LQW_FAKE_ORIGIN_TIP;
  try {
    // plan 4096: an ambient GIT_DIR/GIT_WORK_TREE could otherwise redirect this cwd-scoped
    // read at a different repo than the worktree the watcher was launched from (see
    // scripts/coord/child-env.mjs gitRepoIsolatedEnv()). Local, network-free read.
    return execFileSync('git', ['rev-parse', 'origin/master'], {
      encoding: 'utf8',
      env: gitRepoIsolatedEnv(),
    }).trim();
  } catch {
    return null;
  }
}

// plan 2274 Fix 1: non-mutating merge-tree dry-run of the watcher's own branch (HEAD in this
// worktree) vs a given origin/master tip — WITHOUT any rebase/mutation (the near-miss this fix
// exists to prevent, a rebuild subagent restoring stale content over landed work, makes
// "advisory only, never touches the worktree" a hard requirement here, not a style choice).
// Delegates the actual dry-run + exit-code classification to L.mergeTreeConflictProbe, SHARED
// with done-worktree.mjs's plan-1805 preconvergeProbe (review fix: the two had silently
// diverged before this extraction — see that function's header comment). LQW_FAKE_STALE_PROBE
// injects a result for a deterministic test: 'clean' → no conflicts, a comma-separated path
// list → those files conflict (mirrors LQW_FAKE_ORIGIN_TIP / LQW_FAKE_PREP). Returns null when
// the probe itself is unavailable this tick — callers treat null as "skip this round", never as
// "clean" (fail-open, same posture as preconvergeProbe).
function staleWhileQueuedProbe(masterTip) {
  if (process.env.LQW_FAKE_STALE_PROBE !== undefined) {
    const fake = process.env.LQW_FAKE_STALE_PROBE;
    return fake === 'clean'
      ? { conflicted: false, files: [] }
      : { conflicted: true, files: fake.split(',') };
  }
  return mergeTreeConflictProbe(
    // plan 4096: an ambient GIT_DIR/GIT_WORK_TREE could otherwise redirect this local,
    // network-free merge-tree dry run at a different repo (gitRepoIsolatedEnv()).
    (args) => execFileSync('git', args, { encoding: 'utf8', env: gitRepoIsolatedEnv() }),
    masterTip,
    'HEAD',
    { recoverMergeTree: mergeRecovery, repo: process.cwd() },
  );
}

// plan 2274 Fix 1: best-effort culprit attribution for the probe's conflicted files — reuses
// land-lib.mjs's plan-1000 attributeConflict/formatConflictCulprits (the SAME naming the
// at-head LAND_BLOCKED_HOLDING seam already uses) so a queued waiter sees the identical "who
// landed this" text it would otherwise only see hours later, at head. Never throws: a git
// failure (no resolvable merge-base, etc.) degrades to '' and the caller falls back to a bare
// file list (formatStaleWhileQueued handles the empty case).
function staleWhileQueuedCulprits(files) {
  if (process.env.LQW_FAKE_STALE_PROBE !== undefined) return ''; // dry trace: no real commits to attribute
  try {
    // plan 4096: an ambient GIT_DIR/GIT_WORK_TREE could otherwise redirect this local,
    // network-free merge-base read at a different repo (gitRepoIsolatedEnv()).
    const base = execFileSync('git', ['merge-base', 'HEAD', 'origin/master'], {
      encoding: 'utf8',
      env: gitRepoIsolatedEnv(),
    }).trim();
    if (!base) return '';
    return formatConflictCulprits(attributeConflict(process.cwd(), files, base));
  } catch {
    return '';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function emitFinal(opts, kind, code, message, st) {
  if (opts.json) {
    console.log(
      JSON.stringify({
        slug: opts.slug,
        kind,
        position: st ? st.position : null,
        total: st ? st.total : null,
        code,
      }),
    );
  } else {
    console.log(`${kind.toUpperCase()} ${opts.slug} — ${message}`);
  }
}

export async function main(argv) {
  let opts;
  try {
    opts = parseWatchArgs(argv);
  } catch (e) {
    console.error(e.message);
    return 5;
  }
  const { slug, intervalSec, timeoutSec, heartbeatEverySec, nearIntervalSec } = opts;
  console.error(
    `landing-queue-watch: watching ${slug} — interval ${intervalSec}s (${nearIntervalSec}s at ` +
      `position <=${NEAR_POSITION_THRESHOLD}), timeout ${timeoutSec}s` +
      // plan 2085 review [3] + r2 [8]: the banner reports the EFFECTIVE cadences as two
      // clearly-labeled clauses, not the raw flag — a flagless launch still self-arms
      // near head, and a banner claiming heartbeating is off is what sends an operator
      // reaching for the --heartbeat-every "fix".
      `, heartbeat at deep positions: ${heartbeatEverySec > 0 ? `every ${heartbeatEverySec}s` : 'off'}` +
      `, self-armed every ${effectiveHeartbeatSec({ position: NEAR_POSITION_THRESHOLD, heartbeatEverySec })}s ` +
      `at position <=${NEAR_POSITION_THRESHOLD} (plan 2085)`,
  );

  const startMs = Date.now();
  // The heartbeat clock (plan 2085 r2 [10]: ONE mutable timestamp, two anchors).
  // cadenceSeedMs (immutable) anchors the FIRST scheduled bump: the launching session
  // just enqueued/heartbeated via done-worktree, so the entry is fresh at t=0 and the
  // flag's "every Ns" contract counts from launch, not from the first poll.
  // `heartbeats.lastSentMs` records when THIS watcher last ACTUALLY wrote (null = never). The
  // head-exit refresh gates on it alone, never the seed (a mid-wait relaunch breaks the seed's
  // freshness assumption).
  const cadenceSeedMs = Date.now();
  const heartbeats =
    process.env.LQW_FAKE_STATUS_JSON !== undefined ? dryHeartbeatSender() : createHeartbeatSender();
  // plan 3422 D3: the position the PREVIOUS poll observed, so shouldHeartbeatNow can arm on the
  // transition into near-head. Infinity (not null) before the first poll — isNearHead(null) is
  // false too, but Infinity says "definitely not near head yet" without leaning on that, so a
  // watcher launched while ALREADY near head arms on poll 1 instead of waiting a cadence window.
  let prevHeartbeatPosition = Infinity;
  // plan 3422 D5: the head slug this watcher has already alarmed about. One alarm per head — the
  // board write touches ANOTHER session's row, so re-writing it every poll would be both noise and
  // needless coordWrite contention. Resets when the head changes (a new head is a new question).
  let deadLandAlarmedHead = null;
  let consecutiveErrors = 0;
  let lastProbedTip = null; // plan 2274 Fix 1: the origin/master tip the last STALE-WHILE-QUEUED probe checked
  // plan 1682: local same-head observation clock gating demote attempts (see header)
  let observedHead = null;
  let headSinceMs = Date.now();
  let nextDemoteMs = 0;
  // plan 2266: the steal-sentinel's OWN clock (never shared with the demote sentinel's —
  // see stealSentinelStep's header)
  let observedStealHead = null;
  let stealHeadSinceMs = Date.now();
  let nextStealMs = 0;
  // plan 2331: the reap-sentinel's OWN clock (never shared with demote's or steal's —
  // see reapSentinelStep's header)
  let observedReapHead = null;
  let reapHeadSinceMs = Date.now();
  let nextReapMs = 0;
  // Which poll this is (0-based) — only read by the LQW_FAKE_STATUS_JSON poll script.
  let pollIndex = 0;

  for (;;) {
    let st = null;
    try {
      st = readStatus(slug, pollIndex);
      consecutiveErrors = 0;
    } catch (e) {
      if (++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        emitFinal(opts, 'error', 5, `status read failed ${consecutiveErrors}x: ${e.message}`, null);
        return 5;
      }
      console.error(
        `landing-queue-watch: status read failed (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}) — ${e.message}`,
      );
    }

    if (st) {
      const v = watchVerdict(st);
      if (v.done) {
        // plan 2085: refresh the queue heartbeat once before exiting at HEAD — the woken
        // session's done-worktree spends ~26 s in pre-queue preflight before its own
        // queue step stamps, and a stale entry in exactly that window is what the
        // plan-1682 demote sentinels punish (the livelock this plan closes). Best-effort;
        // 'gone' has no entry left to refresh. Skipped when the entry was bumped within
        // the last minute (review [5]: a self-arm write one 30 s poll earlier already
        // leaves ~14 min of demote headroom — no second coordWrite for zero freshness).
        if (v.kind === 'head') {
          // Gate on a write THIS watcher actually made (never the start-time seed — after
          // a mid-wait relaunch the seed is an assumption, and skipping on it could leave
          // a genuinely stale entry unrefreshed at head).
          const { lastSentMs } = heartbeats;
          const ageMs = lastSentMs == null ? Infinity : Date.now() - lastSentMs;
          if (ageMs >= HEAD_EXIT_REFRESH_MIN_AGE_MS) {
            console.error(
              'landing-queue-watch: head reached — refreshing queue heartbeat before exit (plan 2085)',
            );
            await heartbeats.ping(slug, { join: true });
          } else {
            console.error(
              `landing-queue-watch: head reached — own heartbeat write is ${Math.round(ageMs / 1000)}s ` +
                'fresh, skipping the pre-exit refresh (plan 2085)',
            );
          }
        }
        emitFinal(opts, v.kind, v.code, v.message, st);
        return v.code;
      }
      console.error(`landing-queue-watch: ${slug} ${v.message}`);
      // plan 1682: waiter-side auto-demote of a stale, not-landing head (see header).
      // The decision is the pure demoteSentinelStep above (review 1682 [5] — testable
      // clock bookkeeping); only the tryDemote IO stays here.
      const sen = demoteSentinelStep({
        head: st.head,
        kind: v.kind,
        nowMs: Date.now(),
        observedHead,
        headSinceMs,
        nextDemoteMs,
      });
      ({ observedHead, headSinceMs, nextDemoteMs } = sen);
      if (sen.attempt && tryDemote(slug)) {
        console.error(
          `landing-queue-watch: demoted stale not-landing head ${st.head} to the tail (plan 1682) — re-polling`,
        );
        continue;
      }
      // plan 2266: after a failed/absent demote, attempt a MECHANICAL steal — same throttle
      // cadence as the demote sentinel above, its own clock (see stealSentinelStep). The CLI
      // only takes the head when the recorded {host, pid} proves the holder verifiably gone;
      // anything else is a harmless refusal (no --confirm-holder-gone passed — this watcher
      // never asserts a human check).
      const senSteal = stealSentinelStep({
        head: st.head,
        kind: v.kind,
        nowMs: Date.now(),
        observedHead: observedStealHead,
        headSinceMs: stealHeadSinceMs,
        nextStealMs,
      });
      ({ observedHead: observedStealHead, headSinceMs: stealHeadSinceMs, nextStealMs } = senSteal);
      // plan 2280: st already carries headHost/headPid from this poll's own status read
      // (readStatus is slug-scoped) — skip the steal spawn (and its own fetch) when a
      // cross-host or pid-less head means it would only be refused anyway.
      if (
        senSteal.attempt &&
        stealLocallyEligible({
          headHost: st.headHost,
          headPid: st.headPid,
          probingHost: hostname(),
        }) &&
        tryMechanicalSteal(slug)
      ) {
        console.error(
          `landing-queue-watch: dead head ${st.head} mechanically reaped (plan 2266) — re-polling`,
        );
        continue;
      }
      const senReap = reapSentinelStep({
        head: st.head,
        kind: v.kind,
        nowMs: Date.now(),
        observedHead: observedReapHead,
        headSinceMs: reapHeadSinceMs,
        nextReapMs,
      });
      ({ observedHead: observedReapHead, headSinceMs: reapHeadSinceMs, nextReapMs } = senReap);
      if (senReap.attempt && st.headState !== IN_LAND_STATE && tryReap(slug)) {
        console.error(
          `landing-queue-watch: dead not-landing head ${st.head} auto-reaped (plan 2331) — re-polling`,
        );
        continue;
      }
      // plan 2085: effectiveHeartbeatSec self-arms heartbeating at position <=
      // NEAR_POSITION_THRESHOLD even when --heartbeat-every was not passed, so a
      // long-waiting entry approaches head demote-fresh (the flagless canonical wait
      // used to arrive > DEFAULT_DEMOTE_STALE_MIN stale and get demoted mid-preflight).
      // plan 3422 D5: DEAD-LAND WATCHDOG. Runs on the WAITING path only — a watcher that has
      // reached the head has already exited above, so the head being judged here is always some
      // other session's land, which is exactly the case nobody was watching (plan 2347's overnight
      // death went ~9h unnoticed). Alarms, never displaces: demote/steal/reap own displacement on
      // their own clocks, and none of them tells a human.
      // The latch is keyed on the RESIDENCY, not the slug alone (gpt-review 7e56ce / ed4ca8 /
      // f8c54d, CONFIRMED across three angles): a slug that lands, dies, gets demoted, and later
      // returns to the head is a NEW question, and a slug-only latch would stay armed forever and
      // never alarm the second death. The head's heartbeat stamp identifies the residency — it is
      // re-stamped on every enqueue/requeue (`requeueEntry` refreshes `heartbeatIso`), so a
      // returning slug carries a different one. The re-arm is also checked UNCONDITIONALLY: the
      // earlier cut only reached the reset inside a `st.head !== alarmed` guard, so the alarmed
      // head could never clear its own latch.
      // The key is slug + pid + heartbeat TOGETHER, because no single component identifies a
      // residency and the review found each one-component version in turn: a heartbeat stamp is
      // mutable and two requeues can share a millisecond (98b46d / 64c2b5), and an OS pid is
      // reused, so a later residency could inherit an already-alarmed key and stay silent (0c6bcd
      // / 38e3b6 / 12f817 / aa82c6 / 9fa0d4). Together they are stable exactly where it matters: a
      // DEAD land stamps neither again, so the key is frozen for as long as the alarm should stay
      // latched, while a returning residency differs in at least one component.
      const deadLandKey = st.head
        ? `${st.head}@${st.headPid ?? ''}@${st.headHeartbeatIso ?? ''}`
        : null;
      if (!st.head || st.headState !== IN_LAND_STATE) {
        deadLandAlarmedHead = null; // nothing landing at the head — re-arm for whoever lands next
      } else if (deadLandKey !== deadLandAlarmedHead) {
        // `resolveMain` THROWS on an unresolvable checkout, and an uncaught throw here would kill
        // the whole watcher over a diagnostic read (gpt-review df6e75). The watchdog is strictly
        // advisory — it must never be able to end a wait it is only observing.
        let sidecar = null;
        try {
          sidecar = readLandResultSidecar(resolveMain({ assertMaster: false }), st.head).sidecar;
        } catch {
          /* no readable MAIN — the verdict simply judges on the pid, its load-bearing signal */
        }
        const dead = deadLandVerdict({
          headSlug: st.head,
          headState: st.headState,
          headHost: st.headHost,
          thisHost: hostname(),
          headHeartbeatIso: st.headHeartbeatIso,
          holderPidAlive: headHolderPidAlive(st),
          sidecar,
          nowMs: Date.now(),
        });
        if (dead.alarm) {
          raiseDeadLandAlarm(st.head, dead);
          deadLandAlarmedHead = deadLandKey;
        }
      }
      // plan 3422 D3: heartbeating is now armed at EVERY position (DEFAULT_HEARTBEAT_SEC is the
      // self-arm cadence, not 0), and shouldHeartbeatNow additionally forces a write on the poll
      // that first observes near-head — see its header for why the cadence clock alone leaves a
      // full far-interval gap exactly at the transition that matters.
      const hbSec = effectiveHeartbeatSec({ position: st.position, heartbeatEverySec });
      const hbDecision = shouldHeartbeatNow({
        position: st.position,
        prevPosition: prevHeartbeatPosition,
        hbSec,
        lastWriteMs: heartbeats.lastSentMs,
        cadenceSeedMs,
        nowMs: Date.now(),
      });
      prevHeartbeatPosition = st.position;
      if (hbDecision.write) {
        const sent = (await heartbeats.ping(slug)) === 'sent';
        if (sent && hbDecision.reason === 'near-head-transition') {
          console.error(
            `landing-queue-watch: reached position ${st.position} — heartbeat armed on the ` +
              'near-head transition (plan 3422 D3)',
          );
        }
      }
      // plan 2274 review fix: ONE originTip() per poll for the stale-probe below (it and keep-hot
      // each used to call it — a needless second `git rev-parse
      // origin/master` subprocess every poll, doubling the shared-.git touch this file's own
      // interval tuning exists to limit across 5-7 parallel waiters).
      const pollTip = originTip();
      // plan 2274 Fix 1: STALE-WHILE-QUEUED freshness probe — ALWAYS ON (no flag), because the
      // plan-2233 post-mortem's gap was a branch going conflicted across the WHOLE deep-queue
      // wait, discovered only at head. Non-mutating (git merge-tree --write-tree only writes a
      // tree object) — this never touches the worktree.
      // Only re-probes when origin/master ADVANCED since the last check (lastProbedTip).
      {
        if (staleWhileQueuedShouldProbe({ kind: v.kind, tip: pollTip, lastProbedTip })) {
          const probe = staleWhileQueuedProbe(pollTip);
          // plan 2274 review fix: advance lastProbedTip ONLY on a DEFINITIVE result (clean or
          // conflicted) — a transient probe failure (null, e.g. merge-tree lock contention from
          // a sibling session in this shared-.git) must be retried on the NEXT poll, not marked
          // "already checked" for the rest of a deep queue wait (mirrors done-worktree.mjs's
          // preconvergeProbe, which caches the same way).
          if (probe) {
            lastProbedTip = pollTip;
            if (probe.conflicted) {
              const culprits = staleWhileQueuedCulprits(probe.files);
              console.error(
                `landing-queue-watch: ${formatStaleWhileQueued(slug, probe.files, culprits)}`,
              );
            }
          }
        }
      }
    }

    if (Date.now() - startMs >= timeoutSec * 1000) {
      const where = st ? `position ${st.position}/${st.total}` : 'status unread';
      emitFinal(opts, 'timeout', 4, `still ${where} after ${timeoutSec}s`, st);
      return 4;
    }
    const nextPollSec = selectPollIntervalSec({
      position: st ? st.position : null,
      nearSec: nearIntervalSec,
      farSec: intervalSec,
    });
    pollIndex++;
    await sleep(nextPollSec * 1000);
  }
}

// plan 4096 T2: this core module carries NO project wiring (Rule 3) — a direct invocation (this
// guard, or a test spawning this file by path) runs with the no-op `deadLandToast` default. The
// path-compat shim at scripts/landing-queue-watch.mjs is where a real checkout's project-layer
// notifier gets wired in via `setDeadLandToast` before it calls this same `main`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error('landing-queue-watch:', e.message);
      process.exit(5);
    },
  );
}
