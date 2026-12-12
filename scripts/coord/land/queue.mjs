// plan 5282: the queue only WAITS. Everything that used to run while a land waited or before it
// enqueued — the detached keep-hot `--prep` dispatch and watcher auto-spawn, the queue-waiter
// pre-convergence rebase, the pre-queue freshen and the pre-gate rebase with their sync pin — is
// deleted with the rebase machinery. A land reaches the queue already merge-tested against
// origin/master (spine.mjs), and the merge at the head takes the branch as it stands.
//
// Rule 3 (docs/coord/scripts-layout.md): a non-test module under scripts/coord/ imports only
// scripts/coord/** and node: builtins, so every plain scripts/*.mjs module this code needs is
// read off the bound dependency container, `landDeps()` (deps.mjs), at call time. RECOVERY_VERBS
// is module-level data, so its four `localEligible` predicates call `landDeps()` inline — each
// runs only at poll time, long after done-worktree.mjs's own `bindLandDeps()` call.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { landDeps } from './deps.mjs';
import { ageMinutes } from '../excl-lock.mjs';
import { currentPlanIo } from '../plan-store-ref.mjs';

// plan 4066 task 0: the member-level container-read manifest for this module — see
// preflight.mjs's own CONTAINER_READS comment for what asserts it and when, and
// container-manifest.mjs's header for the aggregator itself. Generated, not hand-typed;
// regenerate with the same scanner on a real change to this file's container reads.
export const CONTAINER_READS = Object.freeze({
  L: Object.freeze([
    'EXCLUSIVE_LANE',
    'LAND_EVENT_KINDS',
    'NEAR_HEAD_POS',
    'REQUEUE_MAX',
    'SEAM',
    'buildPlanIdIndex',
    'conflictTallyTotal',
    'eventKindForReason',
    'freshTallies',
    'headHoldMinutes',
    'normalizeTallies',
    'queueWaitAtHeadReason',
    'queueWaitChunkReason',
    'queueWaitReason',
    'requeueTrip',
    'requeuedReason',
  ]),
  buildIndexLib: Object.freeze(['isHighPriorityTier']),
  coordGit: Object.freeze(['resolveMain', 'sleepSync']),
  dry: Object.freeze(['landAttempt', 'nextPriority', 'queuePos', 'queueStatus']),
  env: Object.freeze(['DRY']),
  landingQueueLib: Object.freeze([
    'AT_HEAD_STATE',
    'DEFAULT_DEMOTE_STALE_MIN',
    'IN_LAND_STATE',
    'demoteLocallyEligible',
    'reapLocallyEligible',
    'stealLocallyEligible',
  ]),
  spawn: Object.freeze(['node', 'run']),
  spine: Object.freeze(['emitSeam', 'nowIso', 'resolvePlanRelForSlug', 'stepLog']),
});

// plan 504: FIFO landing-queue bookkeeping. The slot is released on success and
// on every abort path — but HELD across QUEUE_WAIT (the whole point of queueing)
// and LAND_BLOCKED_HOLDING (hold-through-conflict). Best-effort: a flaky dequeue
// is recorded, never thrown — a dead entry is healed by the staleness steal.
export function dequeueQueueIfHeld(state) {
  const D = landDeps();
  // plan 1528: a requeued-to-tail land MOVED its entry (it must survive the halt) — never
  // dequeue it here. A distinct flag from state.dequeued so the terminal sidecar stays honest.
  if (!state.queued || state.dequeued || state.requeuedToTail) return;
  try {
    (() => D.spawn.node('landing-queue.mjs', 'dequeue', state.slug))();
    state.dequeued = true;
  } catch (e) {
    (state.teardownErrors ||= []).push(`queue-dequeue: ${e.message || e}`);
  }
}

function bestEffortQueueCall(state, args, label) {
  const D = landDeps();
  if (!state.queued) return null;
  try {
    return String(D.spawn.node('landing-queue.mjs', ...args) ?? '');
  } catch (e) {
    D.spine.stepLog(state, `landing queue: ${label} failed (non-fatal): ${e.message || e}`);
    return null;
  }
}

// Refresh the head's heartbeat-at on spine steps (plan 504): a head silent
// > 45 min is steal-eligible, so each completed step stamps liveness. `pid` (plan
// 2266) is optional — every ordinary liveness call omits it (heartbeatEntry leaves
// an existing pid untouched); only the at-head call site passes THIS process's pid.
// plan 2485: `progress` splits this one call into the two signals the demote gate needs
// apart. `true` — a COMPLETED SPINE STEP, i.e. this land actually moved toward merge —
// additionally stamps the queue entry's progressIso, the only thing that resets the
// convergence clock demoteVerdict now reads. `false` (the default) is liveness ONLY, and is
// what every wait/poll/pre-convergence site must pass: those are the ticks that kept a
// non-converging head looking healthy for hours, and stamping progress from them would
// rebuild the overloaded signal plan 2485 exists to split. Rule of thumb for a new call
// site: "did something finish that gets this branch closer to being merged?" — a rebase, a
// gate battery, a push, taking the head. Waiting for a lock, polling a queue position, or
// probing a merge from position 2 is not progress, however much work the process did.
export function queueHeartbeat(state, pid = undefined, { progress = false } = {}) {
  bestEffortQueueCall(
    state,
    [
      'heartbeat',
      state.slug,
      ...(pid != null ? ['--pid', String(pid)] : []),
      ...(progress ? ['--progress'] : []),
    ],
    'heartbeat',
  );
}

// plan 4338 T2: stamp THIS entry AT_HEAD — the position-1 state for a head that has not taken
// the merge path yet (see AT_HEAD_STATE in landing-queue-lib.mjs). The first stamp of a residency
// sets its progress baseline; `progress: true` additionally moves progressIso for a later S1
// event (a chunk that proved gate work). The CLI's transform no-ops for a non-head slug, so a
// caller that raced a queue move writes nothing wrong. Best-effort through bestEffortQueueCall
// like every sibling stamp: a lost stamp only leaves the entry on today's clocks. Returns what
// happened, so a one-shot caller can tell a retryable failure from a settled answer (reviews
// dc2a3b / d25537): 'applied' (the CLI stamped the head), 'not-head' (the CLI ran and left the
// entry alone — it is no longer the head, nothing to retry), or 'failed' (the call did not run or
// reported neither). `pid` (plan 4390) is stamped only by the land invocation's own at-head
// preflight, never by the --wait-chunk arrival (that process exits at the seam).
export function markQueueAtHead(state, { progress = false, pid = null } = {}) {
  const D = landDeps();
  const out = bestEffortQueueCall(
    state,
    [
      'heartbeat',
      state.slug,
      '--state',
      D.landingQueueLib.AT_HEAD_STATE,
      // plan 4390 D1: the land process's own pid rides the same heartbeat call so a sibling's
      // readLandingHead can verify a live AT_HEAD head (a pid-less AT_HEAD row yields nobody).
      ...(pid != null ? ['--pid', String(pid)] : []),
      ...(progress ? ['--progress'] : []),
    ],
    'heartbeat+at-head',
  );
  if (typeof out !== 'string') return 'failed';
  if (out.includes('(at-head)')) return 'applied';
  if (out.includes('not head')) return 'not-head';
  return 'failed';
}

// Pure: does a queueStatusView() result prove this slug already holds a REAL landing-queue
// slot? Factored out so the pre-enqueue-wait discovery below (which the blanket `if (DRY)
// return` at acquireWorktreeBeforePreflight's own top makes otherwise unreachable via the CLI
// dry-run harness) keeps a unit-testable core.
export function queueViewShowsRealSlot(view) {
  return Boolean(view?.mine);
}

// review fix (plan 2505 sonnet-review round 3 [1]): heartbeat a discovered-but-not-owned slot
// through queueHeartbeat itself — the higher-level helper whose default (no pid, no progress)
// arg-building already produces ['heartbeat', state.slug] — instead of hand-duplicating that
// arg array at a second call site (round 2's bestEffortQueueCall-direct version drifted from
// queueHeartbeat the moment a future change, like plan 2485's `progress` flag, touched only
// one of the two). A slot DISCOVERED via queueStatusRawQuery (below) was NOT created by this
// invocation, so heartbeating it must never route through the REAL state.queued — that flag
// doubles as crash-path dequeue OWNERSHIP (dequeueQueueIfHeld, line ~758; also main()'s
// unconditional catch-block release), and flipping it true from mere discovery would make an
// unrelated later throw in THIS process dequeue a slot a prep child is still legitimately
// using. The shallow clone satisfies queueHeartbeat's (via bestEffortQueueCall's) own gate for
// this ONE call without ever mutating the real state.
export function heartbeatDiscoveredQueueSlot(state) {
  queueHeartbeat({ ...state, queued: true });
}

// Bounded discovery retry budget: a query FAILURE (queueStatusRawQuery threw) self-heals
// within a few ticks rather than permanently latching the wait heartbeat-silent for the rest of
// a possibly-unbounded `--wait` prep. A clean result never consumes this budget (see below) —
// it is spent only on genuine transient failures.
const DISCOVERY_ATTEMPT_BUDGET = 3;

// plan 2538: queueStatusRawQuery is NOT a purely-local read — landing-queue.mjs's
// `status` verb goes through readFresh (`git fetch --quiet origin master` then
// `git show origin/master:<queueRel>`, falling back to the local copy only on
// fetch/show failure), so in principle a clean result could race a just-created
// remote entry. Investigation (this plan) found that race is narrower than that: the
// enqueue/reenter subprocess's own coordWrite push is SYNCHRONOUS and is verified
// against origin (assertPushReachedOrigin ls-remotes origin directly — never trusts a
// local success) before it returns, so by the time a PRIOR invocation of the same land
// has actually exited, its slot is provably already on origin — no staleness window.
// The one window that survives is a crash of the invoking process WHILE that
// subprocess is still mid-flight (an orphaned child can outlive a killed parent, and
// coordWrite's freshen/commit/push/verify loop can itself retry for a while under
// contention). recentEnqueueAttempt below detects exactly that narrow case via the
// plan-1528 land-attempt sidecar's `enqueueAttemptedIso` (stamped by `enq()` in
// queueEnqueueAndGate immediately BEFORE the subprocess runs, so it survives a crash
// mid-push) — a SEPARATE small budget (STALE_NEGATIVE_RETRY_BUDGET) retries a clean
// negative ONLY when that signal says a same-slug enqueue attempt is still recent.
// The ordinary "no prior attempt at all" negative never has that signal, so it still
// finalizes on the very first clean query — round 3's efficiency fix stays intact.
const STALE_NEGATIVE_RETRY_BUDGET = 3;

// Comfortably above coordWrite's worst-case attempt loop (up to its own `attempts`
// budget, each round paying a fetch + merge + commit + push + ls-remote verify under
// contention) without reopening round 1's "hammer the shared remote" finding — this
// bound only ever applies to the narrow crash-mid-push case above, never the ordinary
// no-prior-slot case (which has no `enqueueAttemptedIso` signal to match against).
const RECENT_ENQUEUE_ATTEMPT_WINDOW_MS = 3 * 60 * 1000;

// The real "did a PRIOR invocation of THIS SAME land recently start a real enqueue
// that might still be mid-push?" signal — see the plan-2538 comment above. Absent /
// stale / unreadable sidecar all read as false, matching every other land-attempt
// reader's fail-open handling (a lost signal only forgoes the bounded retry, it never
// produces a wrong verdict — the ordinary DISCOVERY_ATTEMPT_BUDGET/definitive-negative
// behavior is exactly what ran before this plan).
export function recentEnqueueAttempt(state) {
  const D = landDeps();
  try {
    const main = state.main || D.coordGit.resolveMain();
    const stampedIso = readLandAttempt(main, state.slug)?.enqueueAttemptedIso;
    if (!stampedIso) return false;
    const ageMs = Date.now() - Date.parse(stampedIso);
    return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= RECENT_ENQUEUE_ATTEMPT_WINDOW_MS;
  } catch {
    return false;
  }
}

// plan 2505: acquireWorktreeBeforePreflight's own state.queued stays false for the WHOLE
// pre-enqueue wait — queueEnqueueAndGate (which flips it true) runs strictly AFTER this
// function returns. A land re-invoked while its own prep child still holds the worktree lock
// already has a REAL slot from a PRIOR invocation, though: queueHeartbeat's bestEffortQueueCall
// gate would silently no-op on state.queued=false, leaving that slot's liveness stamp silent
// for the prep's whole duration (the d7e661baf-class steal-window this plan closes).
//
// Returns a closure over per-invocation discovery state so the CALLER (the wait loop) controls
// exactly when it runs:
// - review fix [0]: discovery does a real query (a blocking `git fetch` in the non-DRY path) —
//   NEVER on a zero-budget plain invocation (budgetMs===0), which plan 2458 protects as a
//   near-instant probe; that path stands down without a heartbeat, same as before this plan.
// - review fix [1]/[3]/round-3[0]: a single CLEAN POSITIVE result is always definitive and
//   ends discovery for the whole invocation immediately. A clean NEGATIVE is definitive too,
//   UNLESS recentEnqueueAttempt(state) says a same-slug enqueue attempt is still recent — plan
//   2538: that narrow case gets a SEPARATE, small bounded retry (STALE_NEGATIVE_RETRY_BUDGET)
//   instead of latching a possibly-stale negative for the rest of a possibly-unbounded `--wait`.
//   The ordinary not-queued-yet case (no recent attempt) is still definitive on the FIRST clean
//   query, so a `--wait` prep-wait never hammers the shared git remote the repo's own
//   queue-discipline rules (plan 1750/1795/2038) exist to avoid.
// - genuine query FAILURES (queueStatusRawQuery threw) spend a THIRD, independent budget
//   (DISCOVERY_ATTEMPT_BUDGET) and gate whether a query is attempted at all this tick — a
//   negative-but-recent retry never counts against it, and exhausting it (repeated failures)
//   stops querying without ever setting `done`, same as before this plan.
// The second arg's four fields default to the real I/O; a test overrides them to prove the
// review-fixed invariants above without a live landing-queue.mjs subprocess or the DRY guard
// that makes the enclosing wait loop itself unreachable from the CLI dry-run harness.
export function makeQueueHeartbeatStamper(
  budgetMs,
  {
    fetchView = queueStatusRawQuery,
    ownedHeartbeat = queueHeartbeat,
    unownedHeartbeat = heartbeatDiscoveredQueueSlot,
    recentAttempt = recentEnqueueAttempt,
  } = {},
) {
  const zeroBudget = budgetMs === 0;
  let queryAttemptsLeft = zeroBudget ? 0 : DISCOVERY_ATTEMPT_BUDGET;
  let staleNegativeAttemptsLeft = zeroBudget ? 0 : STALE_NEGATIVE_RETRY_BUDGET;
  let done = false; // a TRUSTED clean result was obtained — never query again this invocation
  let discovered = false;
  return (state) => {
    // Gated on queryAttemptsLeft ONLY (never staleNegativeAttemptsLeft): a repeated genuine
    // FAILURE must still stop after DISCOVERY_ATTEMPT_BUDGET tries regardless of how much
    // stale-negative budget remains unspent (that budget is only ever consumed by a CLEAN
    // negative result, never by a throw) — see the "repeated query FAILURES are BOUNDED" test.
    if (!done && !state.queued && queryAttemptsLeft > 0) {
      try {
        discovered = queueViewShowsRealSlot(fetchView(state));
        if (discovered) {
          done = true; // a positive is always definitive, immediately
        } else if (staleNegativeAttemptsLeft > 0 && recentAttempt(state)) {
          staleNegativeAttemptsLeft--; // spend the targeted budget, keep querying next tick
        } else {
          done = true; // definitive negative: no recent attempt to race, or that budget is spent
        }
      } catch {
        queryAttemptsLeft--; // only a genuine query FAILURE spends this budget
      }
    }
    if (state.queued) ownedHeartbeat(state);
    else if (discovered) unownedHeartbeat(state);
  };
}

function markQueueInLand(state) {
  bestEffortQueueCall(state, ['mark-in-land', state.slug], 'mark-in-land');
}

// plan 1682 / plan 2266: the ONE waiter-side auto-recovery skeleton — demote and the
// mechanical steal are both "run this landing-queue.mjs subcommand against our own slug;
// a refusal (or any transient failure) just means keep waiting; a success means we may be
// head now" (see the call sites in queueEnqueueAndGate for the per-verb gate details this
// deliberately does not re-derive). Extracted so the throttle/try-catch shape can't drift
// between the two verbs (review 1682 [3]'s lesson, applied to this newer pair). Returns
// true only on a taken action — the caller's own `continue` re-polls immediately.
function attemptAutoRecovery(state, { subcommand, successLog }) {
  const D = landDeps();
  try {
    D.spawn.node('landing-queue.mjs', subcommand, state.slug);
  } catch {
    return false; // refused (gate-specific) or transient — keep waiting
  }
  D.spine.stepLog(state, successLog);
  return true;
}

export const RECOVERY_VERBS = [
  {
    // plan 1682: a stale, NOT-landing head reworking OUTSIDE the spine (the 1674 hog).
    // CLI gates: heartbeat age > DEFAULT_DEMOTE_STALE_MIN, no 🟢 LANDING board row, and the
    // 2-per-24h starvation cap. Only the age gate is payload-knowable (plan 2334 closed the
    // gap reap inherited from this block).
    subcommand: 'demote',
    successLog: 'landing queue: stale not-landing head demoted to the tail (plan 1682)',
    // plan 2485: the head's state + progress stamp ride the pre-check too, or the
    // alive-but-not-converging class is filtered out HERE — one layer above the gate that
    // was just fixed to catch it — because its heartbeat is fresh by definition. A pre-2485
    // payload has neither field; both default to null and the axis abstains, i.e. the
    // pre-check falls back to the heartbeat answer.
    localEligible: ({ st, nowMs }) =>
      landDeps().landingQueueLib.demoteLocallyEligible({
        headHeartbeatIso: st.headHeartbeatIso,
        headState: st.headState ?? null,
        headProgressIso: st.headProgressIso ?? null,
        nowMs,
      }),
  },
  {
    // plan 2266: a head whose recorded {host, pid} proves the holder verifiably gone. No
    // --confirm-holder-gone is ever passed here, so a live/foreign-host/pid-less head is
    // refused harmlessly; the human-asserted steal stays a manual, out-of-band recourse.
    // plan 2280: the cross-host / pid-less refusals are payload-knowable.
    subcommand: 'steal',
    successLog: 'landing queue: dead head mechanically reaped (plan 2266)',
    localEligible: ({ st, host }) =>
      landDeps().landingQueueLib.stealLocallyEligible({
        headHost: st.headHost,
        headPid: st.headPid,
        probingHost: host,
      }),
  },
  {
    subcommand: 'reap',
    successLog: 'landing queue: dead not-landing head auto-reaped (plan 2331)',
    localEligible: ({ st, nowMs }) =>
      landDeps().landingQueueLib.reapLocallyEligible({
        headState: st.headState,
        headHeartbeatIso: st.headHeartbeatIso,
        nowMs,
      }),
  },
];

export function recoveryLadderForTick({
  st,
  fake = false,
  wait = false,
  chunk = false,
  attempted = new Set(),
  host,
  lane,
  nowMs,
  verbs = RECOVERY_VERBS,
}) {
  // position 1 is head (nothing to recover FROM); a faked queue position drives the
  // spine tests and must never spawn a real coord mutation.
  if (fake || !st || !(st.position > 1)) return [];
  const out = [];
  for (const v of verbs) {
    if (!wait && !chunk && attempted.has(v.subcommand)) continue;
    out.push({
      subcommand: v.subcommand,
      successLog: v.successLog,
      eligible: v.localEligible ? Boolean(v.localEligible({ st, host, lane, nowMs })) : true,
    });
  }
  return out;
}

const PLANS_DIR = 'docs/superpowers/plans';

// plan 4395 review E: the waiter's origin/master reads are bounded two ways. (1) the light
// fetch runs at most once per minute per process (a module timestamp — a failed fetch is
// throttled too) — below the 260s poll cadence, so every regular poll still sees a raise, while
// the immediate re-polls after a recovery action or a promote do not re-fetch; each fetch carries
// a 30s timeout so a stalled remote can never park the waiter; (2) the plan listing and blobs are memoized on
// the `origin/master` tip sha, so an unchanged tip costs one `git rev-parse` per poll instead
// of a full `ls-tree -r` over the plans tree plus a `git show`.
const ORIGIN_FETCH_INTERVAL_MS = 60_000;
const ORIGIN_FETCH_TIMEOUT_MS = 30_000;
let lastOriginFetchAt = null;
let originReadMemo = null; // { key, listing, texts: Map }

export function _resetOriginReadCachesForTest() {
  lastOriginFetchAt = null;
  originReadMemo = null;
}

export function lightFetchOriginMaster(main, { run, now = Date.now() } = {}) {
  if (lastOriginFetchAt !== null && now - lastOriginFetchAt < ORIGIN_FETCH_INTERVAL_MS) {
    return false;
  }
  lastOriginFetchAt = now;
  try {
    (run || landDeps().spawn.run)('git', ['-C', main, 'fetch', '--quiet', 'origin', 'master'], {
      timeout: ORIGIN_FETCH_TIMEOUT_MS,
    });
  } catch {
    /* offline — reads use the last-fetched origin/master */
  }
  return true;
}

// The memoized origin/master reader for one planPriorityFor call. A rev-parse failure just
// disables the memo for that call (reads go straight to git, as before).
function originReader(run, main) {
  let tip = null;
  try {
    tip = String(run('git', ['-C', main, 'rev-parse', 'origin/master'])).trim() || null;
  } catch {
    tip = null;
  }
  const key = tip ? `${main}\0${tip}` : null;
  if (key && originReadMemo?.key !== key) originReadMemo = { key, listing: null, texts: new Map() };
  const memo = key ? originReadMemo : null;
  // review round 6: list and read the tip captured above, not the ref — a concurrent fetch that
  // moves origin/master between the listing and a blob read must not split them across two trees.
  const treeish = tip ?? 'origin/master';
  return {
    listing() {
      if (memo?.listing != null) return memo.listing;
      const out = run('git', [
        '-C',
        main,
        'ls-tree',
        '-r',
        '--name-only',
        treeish,
        '--',
        PLANS_DIR,
      ]);
      if (memo) memo.listing = out;
      return out;
    },
    text(rel) {
      if (memo?.texts.has(rel)) return memo.texts.get(rel);
      const out = run('git', ['-C', main, 'show', `${treeish}:${rel}`]);
      if (memo) memo.texts.set(rel, out);
      return out;
    },
  };
}

// plan 2328: does this land carry the operator's `priority: high` stamp? Read at
// ENQUEUE time (plan-body reads otherwise happen only at archive, long after the
// queue insert). Single plan: resolvePlanRelForSlug above. Batch slug: priority if
// ANY member is stamped — resolved via the batch's member ids (read off their claims since
// plan 5741) through buildPlanIdIndex, never slug-parsing. Fail-safe: an unresolved/unreadable plan
// file reads as NOT priority — a lost stamp only ever costs queue position (a plain
// tail append), never correctness.
//
// plan 4395 F3: the stamp is read from FETCHED origin/master (`git ls-tree` + `git show`), not the
// land's own working tree. A land runs from a sandbox clone / worktree whose plan copy is
// whatever that checkout last saw, so an operator's mid-flight raise on master (plan 4342) never
// reached the queue, and a re-run after the raise re-enqueued PLAIN. The pre-queue freshen has
// already fetched. The working-tree read survives ONLY as the fallback when either git call
// throws or origin/master carries no such plan. `deps.run` is the spawn seam (tests).
export function planPriorityFor(main, slug, manifest, deps = {}) {
  const D = landDeps();
  const run = deps.run || D.spawn.run;
  const pick = (lsPlans) => {
    const rels = [];
    if (manifest) {
      const idx = D.L.buildPlanIdIndex(lsPlans, manifest.members);
      for (const rec of idx.values()) if (rec.live) rels.push(rec.live);
    } else {
      const rel = D.spine.resolvePlanRelForSlug(lsPlans, slug);
      if (rel) rels.push(rel);
    }
    return rels;
  };
  // A supplied run seam retains explicit historical/fixture behavior. Production current
  // priority reads one authority snapshot and never resurrects a stale checkout plan.
  const io = deps.io || (!deps.run ? currentPlanIo(main) : null);
  if (io) {
    const paths = io.list(PLANS_DIR, { recursive: true }).join('\n');
    return pick(paths).some((rel) => D.buildIndexLib.isHighPriorityTier(io.read(rel) || ''));
  }
  // plan 2520: routed through the ONE shared tier reader — stays a `high`-only flag,
  // byte-identical to before; a `medium`/`low` stamp only feeds queue-drain's sort, never
  // this queue-priority check.
  try {
    const origin = originReader(run, main);
    const rels = pick(origin.listing());
    if (rels.length) {
      return rels.some((rel) => D.buildIndexLib.isHighPriorityTier(origin.text(rel)));
    }
  } catch {
    /* fall through to the working-tree read */
  }
  const rels = pick(run('git', ['-C', main, 'ls-files', PLANS_DIR]));
  return rels.some((rel) => {
    try {
      return D.buildIndexLib.isHighPriorityTier(readFileSync(`${main}/${rel}`, 'utf8'));
    } catch {
      return false;
    }
  });
}

// plan 4395 F5: DW_FAKE_PRIORITY under --dry-run is a comma list consumed one entry per priority
// READ (the enqueue-time read, then one per waiting poll), the last entry repeating — so a test can
// script "starts plain, flips to high before poll 1" as `0,1`. A bare `1` / `0` behaves exactly as
// it did before the list form existed. The read counter is process-local (plan 5362: it lives in
// the dry group, dry-adapters.mjs's nextPriority), never a land-state field: state is persisted
// and printed, and the land-parity goldens pin its exact shape.

// plan 4395 F5: one waiter-side self-promote attempt. The stamp is re-read from FETCHED
// origin/master (a light fetch first, failure tolerated) so an operator raise that landed after
// this land enqueued reaches the queue without a dequeue + re-enqueue. Runs only for a PLAIN
// entry at position >= 2 (the head is mid-land; position 1 is sacred). On high, the atomic
// `promote` verb re-inserts the entry into the front block and `state.priority` flips so a later
// rejoin `enq()` carries `--priority`. Returns true when a promote was issued (the caller
// re-polls: our position just changed). A failure is logged and retried on the next poll.
function trySelfPromote(state) {
  const D = landDeps();
  let high;
  try {
    if (D.env.DRY) {
      high = D.dry.nextPriority();
    } else {
      const main = state.main || D.coordGit.resolveMain();
      lightFetchOriginMaster(main); // throttled to once per 5 min; failure tolerated
      high = planPriorityFor(main, state.slug, state.batch?.manifest ?? null);
    }
  } catch {
    return false; // an unreadable stamp reads as "not raised" — costs one poll, never correctness
  }
  if (!high) return false;
  try {
    D.spawn.node('landing-queue.mjs', 'promote', state.slug, '--session', state.session, '--json');
  } catch (e) {
    D.spine.stepLog(
      state,
      `landing queue: ⚡ priority raised but promote failed (will retry next poll) — ${e.message || e}`,
    );
    return false;
  }
  state.priority = true;
  D.spine.stepLog(
    state,
    'landing queue: ⚡ priority raised mid-wait — promoted into the front block',
  );
  return true;
}

export function queueEnqueueAndGate(state, wait, resume, chunkSec = 0) {
  const D = landDeps();
  const chunk = !wait && chunkSec > 0;
  // plan 2328: the priority feed-through — resolved LAZILY here, at its only consumer
  // (review 2328 efficiency finding: an unconditional read at lane-derivation time made
  // every post-merge --resume / already-landed bookkeeping re-run pay a git ls-files +
  // plan-body read for a value those fast paths never use). Batch: priority if ANY
  // manifest member carries the stamp. DRY has no real plan files; DW_FAKE_PRIORITY=1
  // is the dry-run harness hook (mirrors DW_FAKE_NODE_MODULES — honoured only under
  // --dry-run).
  state.priority = D.env.DRY
    ? D.dry.nextPriority()
    : planPriorityFor(
        state.main || D.coordGit.resolveMain(),
        state.slug,
        state.batch?.manifest ?? null,
      );
  D.spine.stepLog(
    state,
    `landing queue: enqueueing (lane=${state.lane}${state.priority ? ' ⚡ priority' : ''})`,
  );
  // plan 2517 (supersedes plan 2170 Ship 2's preserved-position ticket): a
  // dequeue-on-rework stamps a `reenterPending` marker in the land-attempt sidecar — not
  // a position to restore (there is none any more — operator ruling: "a plan carries no
  // priority... it re-enters at the TAIL"), just a flag telling the NEXT enqueue to route
  // through the `reenter` verb so the audit trail can name a rework re-entry distinctly
  // from a first-time enqueue. Consumed (cleared, in memory AND on disk) right after the
  // FIRST enqueue lands, so a later stolen/dropped rejoin from the wait loop is a plain
  // enqueue, not a second reenter audit line (review 2170 [2]'s stale-ticket concern, same
  // shape). A crash between enqueue and clear is harmless (reenter is idempotent on a
  // present slug).
  const priorAttempt = readLandAttempt(
    D.env.DRY ? null : state.main || D.coordGit.resolveMain(),
    state.slug,
  );
  let reenterPending = priorAttempt?.reenterPending === true;
  const prioArgs = () => (state.priority ? ['--priority'] : []);
  // plan 2561: enq() is called once normally (line ~2105) and again only on a stolen/
  // dropped rejoin (line ~2205's `enq(); continue;`) — a genuine re-entry where the sidecar
  // could have changed since `priorAttempt` was captured above. `firstEnqCall` lets the
  // stamp write below reuse that already-read `priorAttempt` on the common first-call path
  // instead of a redundant synchronous re-read, while still reading fresh on an actual retry
  // iteration.
  let firstEnqCall = true;
  const enq = () => {
    const isFirstCall = firstEnqCall;
    firstEnqCall = false;
    // plan 2538: stamp the moment we're ABOUT to invoke the real enqueue/reenter
    // subprocess, BEFORE it runs. coordWrite's push+verify (assertPushReachedOrigin
    // ls-remotes origin directly — scripts/coord/coord-git.mjs) is synchronous inside that
    // subprocess, so an ORDINARY call only returns once the entry is confirmed on
    // origin — no staleness window remains once this function returns and a LATER
    // invocation of the same land runs its own discovery (makeQueueHeartbeatStamper
    // below). The one window that survives is a crash of THIS process while the
    // subprocess is still mid-flight (an orphaned child can outlive a killed parent,
    // and coordWrite's own freshen/commit/push/verify loop can retry for a while
    // under contention) — recentEnqueueAttempt is how a fresh re-invocation's
    // discovery bounds a retry for exactly that case, instead of either latching a
    // false negative for the rest of the wait (round 4's PLAUSIBLE finding) or
    // re-querying every ordinary negative (round 3's efficiency finding). Best-effort:
    // a lost stamp only forgoes the bounded retry, it never causes a wrong verdict.
    if (!D.env.DRY) {
      try {
        const main = state.main || D.coordGit.resolveMain();
        writeLandAttempt(main, state.slug, {
          ...((isFirstCall ? priorAttempt : readLandAttempt(main, state.slug)) || {}),
          slug: state.slug,
          enqueueAttemptedIso: D.spine.nowIso(),
        });
      } catch {
        /* best-effort — see above */
      }
    }
    reenterPending
      ? D.spawn.node(
          'landing-queue.mjs',
          'reenter',
          state.slug,
          '--lane',
          state.lane,
          '--host',
          state.host,
          '--session',
          state.session,
          ...prioArgs(),
        )
      : D.spawn.node(
          'landing-queue.mjs',
          'enqueue',
          state.slug,
          '--lane',
          state.lane,
          '--host',
          state.host,
          '--session',
          state.session,
          ...prioArgs(),
        );
    if (reenterPending) {
      // Ticket consumed: clear the in-memory flag (so a stolen-entry rejoin is a plain
      // enqueue) and the on-disk sidecar field.
      reenterPending = false;
      if (!D.env.DRY) {
        // sonnet-review finding (2026-07-27): this used to reuse the already-read
        // `priorAttempt` (review 2170 [6]'s single-read optimization) instead of a second
        // disk read — but `priorAttempt` was captured BEFORE `enq()`'s plan-2538
        // `enqueueAttemptedIso` stamp above, so spreading it back here silently clobbered
        // that fresh stamp with the stale pre-enqueue snapshot on every rework re-entry,
        // reopening the exact stale-negative discovery window plan 2538 exists to close.
        // Read fresh so the just-written stamp survives the clear.
        const main = state.main || D.coordGit.resolveMain();
        const cleaned = { ...(readLandAttempt(main, state.slug) || {}), slug: state.slug };
        delete cleaned.reenterPending;
        writeLandAttempt(main, state.slug, cleaned);
      }
    }
  };
  enq();
  state.queued = true;
  // DW_FAKE_QUEUE_POS scripts the queue status; plan 5362: read through the dry group, so a
  // leaked value is inert on a real land (it used to be honoured outside --dry-run).
  const fake = D.dry.queuePos();
  if (D.env.DRY && !fake) {
    // dry trace only — no JSON to parse; treat as head-of-queue
    D.spawn.node('landing-queue.mjs', 'status', state.slug, '--json');
    return;
  }
  const pollSec = Number(process.env.DW_QUEUE_POLL_SEC || 260);
  // plan 2170 Ship 3: the chunk clock — one --wait-chunk call blocks at most chunkSec
  // seconds in this loop, then seams QUEUE_WAIT for a same-turn re-invoke.
  const chunkDeadlineMs = chunk ? Date.now() + chunkSec * 1000 : 0;
  let waited = false;
  let reenqueues = 0;
  const recoveryAttempted = new Set();
  for (;;) {
    const st = fake
      ? JSON.parse(fake)
      : JSON.parse(D.spawn.node('landing-queue.mjs', 'status', state.slug, '--json'));
    if (st.position === 1) {
      if (chunk) {
        // plan 2170: a chunk call is WAIT-ONLY — never proceed into the land (a
        // timeout-killed call must not die mid-merge, the plan-662 class). Bump the
        // heartbeat once at head-arrival (the watcher's head-exit arm, plan 2085) so
        // the bare re-invoke arrives demote-fresh, then seam out.
        // plan 4338 T2: that bump is now the AT_HEAD stamp — same heartbeat, plus the
        // residency's progress baseline on its first arrival, so the convergence axis has a
        // clock to read instead of abstaining for the whole catch-up.
        markQueueAtHead(state);
        state.queuePosition = 1;
        D.spine.emitSeam(D.L.SEAM.QUEUE_AT_HEAD, D.L.queueWaitAtHeadReason(), state, {
          keepQueue: true,
        });
      }
      break;
    }
    // plan 2170 Ship 3: chunk budget exhausted → seam QUEUE_WAIT (slot retained) for the
    // same-turn re-invoke. Lives at the TOP of the iteration, right after the at-head
    // check (review 2170 [1]): the `continue` paths below — the stolen-entry re-enqueue
    // and a successful stale-head demote — jump back here, so a demote chain or a rejoin
    // can never spin a chunk call past its bound; each continue gets one more poll, then
    // the deadline seams out.
    if (chunk && Date.now() >= chunkDeadlineMs) {
      // plan 2529: a farewell heartbeat — the process is alive at this seam by
      // definition, so stamping here (once per chunk, not per poll) restarts the
      // demote budget clock at the chunk boundary instead of leaving the entry
      // heartbeat-frozen for the whole inter-chunk re-arm gap. Gated on the SAME
      // near-head window as the in-loop self-arm below (line ~2066/2141 —
      // duplicated inline here because this branch's emitSeam halts (throws) before
      // that later computation runs): only a near/at-head entry's own heartbeat is
      // ever judged by the demote/steal/reap ladder, so a deep-position stamp buys
      // no protection and would just be an extra coordWrite against the shared
      // queue doc every ~10-min chunk (review finding, plan 2529).
      const nearHeadOnChunkExit = st.position > 1 && st.position <= D.L.NEAR_HEAD_POS;
      if (nearHeadOnChunkExit) queueHeartbeat(state);
      state.queuePosition = st.position;
      D.spine.emitSeam(D.L.SEAM.QUEUE_WAIT, D.L.queueWaitChunkReason(st, chunkSec), state, {
        keepQueue: true,
      });
    }
    if (st.position === 0 && !fake) {
      // we were stolen/dropped while waiting — rejoin at the tail. Bounded:
      // a slug that repeatedly fails to appear after its own enqueue means the
      // queue doc is broken — surface that instead of tight-spinning coordWrites.
      if (++reenqueues > 3) {
        throw new Error(
          `landing-queue gate: ${state.slug} absent from the queue after ${reenqueues} re-enqueues — ` +
            `the landing queue is likely corrupt; inspect it (and the enqueue output) before retrying.`,
        );
      }
      enq();
      continue;
    }
    // plan 4395 F5: a plain waiter re-reads its plan's stamp and self-promotes when it was raised
    // mid-flight. Position >= 2 here by construction (position 1 broke out above, position 0
    // re-enqueued and continued), so the head is never touched. A promote re-polls at once.
    if (!state.priority && st.position > 1 && trySelfPromote(state)) continue;
    let recovered = false;
    for (const verb of recoveryLadderForTick({
      st,
      fake: Boolean(fake),
      wait,
      chunk,
      attempted: recoveryAttempted,
      host: state.host,
      lane: state.lane,
      nowMs: Date.now(),
    })) {
      if (!verb.eligible) continue; // the CLI would only refuse — skip the spawn + its fetch
      // review [0]: the one-shot is spent HERE, on the spawn — see recoveryLadderForTick.
      recoveryAttempted.add(verb.subcommand);
      if (attemptAutoRecovery(state, verb)) {
        recovered = true;
        break;
      }
    }
    if (recovered) continue;
    // plan 2085 review [6]: the near-head window, computed ONCE per iteration — the heartbeat
    // self-arm and the sleep clamp below share it. Keyed on the spine's own near-head constant
    // (NEAR_HEAD_POS), not the watcher's NEAR_POSITION_THRESHOLD — importing across would invert
    // the module direction, and a drift between the two only shifts where the protection window
    // starts (the sleep clamp keeps the cadence itself demote-safe regardless).
    // plan 5282: nothing else runs while a land waits — no prep dispatch, no pre-convergence rebase.
    const nearHead = st.position > 1 && st.position <= D.L.NEAR_HEAD_POS;
    if (!wait && !chunk) {
      state.queuePosition = st.position; // plan 692: the 🔴 banner shows the FIFO position
      // plan 2517: the flagless probe's own entry can go stale with NO visible signal —
      // exit 18 looks identical whether the entry is fresh or about to be demoted, because
      // only the (wait || chunk) near-head self-arm below ever refreshes a heartbeat (plan
      // 2085), and it is UNREACHABLE for this branch. When the status read (the idempotent
      // re-enqueue this invocation just did) already shows THIS entry's own heartbeat older
      // than HALF the plan-1682 demote threshold, say so loudly and name the fix — a string
      // change composed from data already fetched, no new coordWrite on the flagless path.
      let staleNote = '';
      // ageMinutes (excl-lock.mjs) is the ONE heartbeat-age computation — NaN guard,
      // negative-delta clamp, one rounding mode — shared with every other lock/queue consumer.
      const ageMin = ageMinutes(st.heartbeatIso || '', Date.now());
      if (ageMin !== null && ageMin > D.landingQueueLib.DEFAULT_DEMOTE_STALE_MIN / 2) {
        staleNote =
          `\n\n⚠ STALE HEARTBEAT (plan 2517): this entry's OWN heartbeat is ~${ageMin} min ` +
          `old — over half the ${D.landingQueueLib.DEFAULT_DEMOTE_STALE_MIN}-min demote threshold. A flagless ` +
          `poll loop like this one never refreshes it (only the --wait/--wait-chunk near-head ` +
          `self-arm does, plan 2085), so this entry can be demoted to the tail while alive. ` +
          'Switch to `node scripts/done-worktree.mjs <slug> --wait-chunk`' +
          ` — it self-arms the heartbeat near the head and blocks in-process at zero ` +
          `model-token cost (plan 2170).`;
      }
      D.spine.emitSeam(
        D.L.SEAM.QUEUE_WAIT,
        // plan 2655: st.head is the HEAD slug (someone else); queueWaitReason also needs OUR
        // slug to produce a copy-paste-runnable recipe — spread it in rather than confusing the two.
        D.L.queueWaitReason({ ...st, slug: state.slug }) + staleNote,
        state,
        { keepQueue: true },
      );
    }
    // plan 2085: self-arm the own entry's heartbeat NEAR the head in the attended --wait
    // loop — closing the gap for the (wait || chunk) in-process waiters: nothing refreshed
    // a waiter's heartbeat during a long wait, so it reached head > DEFAULT_DEMOTE_STALE_MIN
    // stale and the plan-1682 waiter sentinels demoted it before this loop's own at-head
    // stamp (below) could run. This self-arm is UNREACHABLE for the flagless (!wait &&
    // !chunk) branch above — that gap is closed there only as a VISIBILITY fix (the
    // staleNote composed above, plan 2517), never a heartbeat refresh: a bare poll loop
    // still writes no heartbeat between invocations. Deep positions stay write-free (only a
    // HEAD's heartbeat is ever judged, and near-head is where the stale-arrival window opens).
    if ((wait || chunk) && !fake && nearHead) {
      queueHeartbeat(state);
    }
    // plan 2085 review [1] + r2 [6]: near head the sleep is CLAMPED so the heartbeat
    // cadence can never exceed the plan-1682 demote threshold — the self-arm above fires
    // once per iteration, so its real cadence IS the sleep length, and an env override
    // like DW_QUEUE_POLL_SEC=1000 would otherwise silently reopen the exact stale-arrival
    // window this plan closes. Derived from the threshold itself (3x margin, = 300 s
    // today) so a future re-tune of DEFAULT_DEMOTE_STALE_MIN moves this clamp with it;
    // the 260 s default pollSec sits under the cap, so default behavior is unchanged.
    let sleepSec = nearHead
      ? Math.min(pollSec, Math.floor((D.landingQueueLib.DEFAULT_DEMOTE_STALE_MIN * 60) / 3))
      : pollSec;
    // plan 2170: never sleep past the chunk deadline — the leftover is spent on one more
    // poll iteration, whose deadline check above then seams out.
    if (chunk) {
      sleepSec = Math.max(0, Math.min(sleepSec, Math.ceil((chunkDeadlineMs - Date.now()) / 1000)));
    }
    D.spine.stepLog(
      state,
      `landing queue: waiting at position ${st.position} (polling every ${sleepSec}s)`,
    );
    waited = true;
    D.coordGit.sleepSync(sleepSec * 1000);
    if (fake && !chunk) break; // test hook: one iteration only (a chunk exits via its deadline seam)
  }
  D.spine.stepLog(state, 'landing queue: at head of queue, proceeding');
  // Refresh the heartbeat ONLY when it could be stale — after a wait, or on a
  // resume (the idempotent re-enqueue kept the OLD entry + timestamps). A fresh
  // first-pass enqueue already stamped heartbeatIso seconds ago; an immediate
  // second coordWrite push would be pure contention (review fix, plan 504).
  // plan 2266 review fix: THIS process's pid rides the SAME call whenever it fires
  // here (waited/resume — exactly the case a resumed/restarted process reaches head
  // under a NEW pid) — markHeadAcquired below skips its own pid stamp in that case,
  // so a resumed residency never pays two back-to-back coordWrite pushes for one
  // head-acquisition.
  // plan 2485: head ACQUISITION is a progress stamp — it is the transition that starts this
  // residency's convergence clock, and without a baseline stamp the axis would abstain
  // forever (a null progressIso is fail-safe = immune). Every later spine step re-stamps;
  // a head that acquires the slot and then completes no step inside the leash is exactly
  // the alive-but-not-converging class.
  const heartbeatedHere = waited || resume;
  if (heartbeatedHere) queueHeartbeat(state, process.pid, { progress: true });
  // plan 3226: tell every child spawned from here it is running AT THE HEAD — the load-bearing
  // signal for session-priority.mjs's CPU-priority axis (see that module's header).
  process.env.LANDING_QUEUE_HEAD = state.slug;
  // plan 1528: we are at the head — stamp when THIS residency acquired it (the
  // requeue trip's cumulative head-hold clock; a holding-halt resume keeps the
  // stamp, a fresh residency re-stamps and zeroes the conflict counter).
  markHeadAcquired(state, { pidAlreadyStamped: heartbeatedHere });
  // plan 2414: stamp the free-lane liveness token every time we reach the head
  // (including a post-HOLDING resume, which needs it re-stamped). plan 2437: folded
  // into markHeadAcquired's own heartbeat call when heartbeatedHere is false — see
  // markHeadAcquired's fold comment for the full rationale; only the heartbeatedHere
  // branch (that fold didn't fire) still needs this standalone call.
  if (heartbeatedHere) markQueueInLand(state);
}

// ── plan 1528 Phase B: land-attempt state (requeue-to-tail bookkeeping) ───────
// Cross-invocation counters for ONE land attempt: when this slug's queue entry first
// reached the head slot, how many rebase/merge conflicts it burned there, and how many
// times it requeued to the tail. Lives beside the land-prep marker (MAIN/.scratch,
// gitignored, slug-keyed — same "survives the very rebase it describes" rationale).
// entryEnqueuedIso keys the head counters to ONE continuous queue residency: an abort
// path dequeues the entry, so a later invocation's fresh enqueue (new enqueuedIso)
// resets headAcquiredIso + the event tallies. requeueCount deliberately SURVIVES those
// resets — it is the per-land-attempt starvation cap (L.REQUEUE_MAX), cleared only on
// SUCCESS (clearLandAttempt beside the terminal sidecar write).
// plan 2453: the per-attempt EVENT counts live in ONE keyed `tallies` object (kinds
// declared in L.LAND_EVENT_KINDS), not N sibling scalars — see readLandAttempt's
// migration note for how a pre-2453 sidecar is carried over.
// plan 2538: exported (was module-private) so a test can populate/read the REAL sidecar
// file recentEnqueueAttempt reads from, instead of only exercising it through an
// injected mock — the plan's own ask for a test against the real staleness scenario.
export function landAttemptPath(main, slug) {
  return `${main}/.scratch/land-attempt-${slug}.json`;
}

// A record older than this is an ABANDONED attempt (review 1528 [2]): clearLandAttempt only
// runs on the clean-land path (every seam's SeamExit unwinds past it), so a torn-down/
// redone land would otherwise bequeath its requeueCount to an unrelated future attempt of the
// same slug — silently pre-capping its requeues. 24h is far beyond any live halt-resume cycle.
const LAND_ATTEMPT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// plan 2453 step 4: THE migration point. A record written by the pre-2453 code carries the
// event counts as sibling scalars (`conflictCount` / `pushStormCount`); a land attempt can
// be mid-flight across the deploy of this change, so the read carries those counts over
// into the keyed `tallies` object rather than silently resetting them (a reset would hand a
// two-conflict attempt a clean slate and lose exactly the arm-(a) demote plan 1528 exists
// to make). Normalizing HERE — at the single boundary — means every caller downstream sees
// only the new shape, and the legacy scalars are DROPPED so the two encodings can never
// coexist on disk and diverge (`...attempt` spreads at the write sites cannot carry them
// back). Applies to the DRY injection path too, so the plan-2432 spine tests keep exercising
// exactly the old-format sidecars they were written against.
function migrateLandAttempt(rec) {
  const D = landDeps();
  if (!rec || typeof rec !== 'object') return rec;
  const out = { ...rec, tallies: D.L.normalizeTallies(rec) };
  for (const def of Object.values(D.L.LAND_EVENT_KINDS)) {
    if (def.legacyField) delete out[def.legacyField];
  }
  return out;
}

// plan 2538: exported alongside landAttemptPath, same rationale.
export function readLandAttempt(main, slug) {
  const D = landDeps();
  // DRY test hook: DW_FAKE_LAND_ATTEMPT injects the attempt JSON (mirrors DW_FAKE_BATCH_MANIFEST).
  if (D.env.DRY) {
    try {
      const fake = D.dry.landAttempt();
      return fake ? migrateLandAttempt(JSON.parse(fake)) : null;
    } catch {
      return null;
    }
  }
  try {
    const rec = JSON.parse(readFileSync(landAttemptPath(main, slug), 'utf8'));
    const age = rec.updatedIso ? Date.now() - Date.parse(rec.updatedIso) : Infinity;
    return Number.isFinite(age) && age <= LAND_ATTEMPT_MAX_AGE_MS ? migrateLandAttempt(rec) : null;
  } catch {
    return null; // absent / unreadable → fresh attempt (counters start at zero)
  }
}

// plan 2538: exported alongside landAttemptPath, same rationale.
export function writeLandAttempt(main, slug, data) {
  const D = landDeps();
  if (D.env.DRY) return;
  try {
    mkdirSync(`${main}/.scratch`, { recursive: true });
    writeFileSync(
      landAttemptPath(main, slug),
      JSON.stringify({ ...data, updatedIso: new Date().toISOString() }, null, 2),
    );
  } catch {
    /* best-effort — a lost counter only delays a trip, never corrupts a land */
  }
}

// review fix (plan 2505 sonnet-review round 4 [1]): the raw query+parse core, shared by
// queueStatusView below (which swallows every failure into null — its established contract,
// several OTHER callers rely on that) and makeQueueHeartbeatStamper's discovery (which needs
// the opposite: a thrown failure it can retry, vs. a clean result — positive or negative — it
// can trust as definitive). One body, two callers wrapping it differently, instead of two
// hand-copied bodies drifting apart on a future landing-queue.mjs shape change.
function queueStatusRawQuery(state) {
  const D = landDeps();
  const st = JSON.parse(D.spawn.node('landing-queue.mjs', 'status', '--json'));
  const mine = (st.entries || []).find((e) => e.slug === state.slug) || null;
  return { total: st.total || 0, position: mine ? mine.position : 0, mine };
}

// The live queue view feeding the requeue trip: our own entry (for enqueuedIso), our
// position, and the total. null on any failure — the trip then refuses (hold as today).
export function queueStatusView(state) {
  const D = landDeps();
  // DRY test hook: DW_FAKE_QUEUE_STATUS injects the view (mirrors DW_FAKE_QUEUE_POS).
  if (D.env.DRY) {
    try {
      const fake = D.dry.queueStatus();
      return fake ? JSON.parse(fake) : null;
    } catch {
      return null;
    }
  }
  try {
    return queueStatusRawQuery(state);
  } catch {
    return null;
  }
}

// Stamp when THIS queue residency first reached the head slot — the requeue trip's
// cumulative head-hold clock. Re-invocations of a holding halt keep the stamp (same
// entryEnqueuedIso); a fresh residency (re-enqueued after an abort, or post-requeue)
// re-stamps and zeroes the event tallies. Best-effort; called from queueEnqueueAndGate
// the moment position 1 is reached.
// `pidAlreadyStamped` (plan 2266): true when the caller already issued a pid-carrying
// heartbeat THIS invocation (queueEnqueueAndGate's own waited/resume call, immediately
// before this runs) — skips the redundant second coordWrite in that case.
function markHeadAcquired(state, { pidAlreadyStamped = false } = {}) {
  const D = landDeps();
  if (D.env.DRY) return;
  try {
    const MAIN = state.main || D.coordGit.resolveMain(); // review 1528 [4]: never re-resolve when the spine already did
    const enqIso = queueStatusView(state)?.mine?.enqueuedIso || null;
    const prior = readLandAttempt(MAIN, state.slug) || {};
    // A residency is FRESH only when provably so: no stamp yet, or BOTH the prior and the
    // live enqueuedIso are known and differ. A prior stamped while queueStatusView was
    // transiently failing (entryEnqueuedIso null) must NOT read as fresh on the next,
    // successful call — that would reset the heavy-rework clock + conflict tally mid-attempt
    // (review 1528 [0]); instead BACKFILL the identity and keep the counters.
    const fresh =
      !prior.headAcquiredIso ||
      (enqIso && prior.entryEnqueuedIso && prior.entryEnqueuedIso !== enqIso);
    if (fresh) {
      writeLandAttempt(MAIN, state.slug, {
        slug: state.slug,
        entryEnqueuedIso: enqIso,
        headAcquiredIso: new Date().toISOString(),
        // plan 2453 reset site 1/3 — structural, never enumerated: every registered event
        // kind is zeroed per-residency because freshTallies() derives from the registry.
        tallies: D.L.freshTallies(),
        requeueCount: prior.requeueCount || 0,
        // plan 4338: the per-key chunk counts survive a new residency — they describe the ledger,
        // not the queue slot, and dropping them turned a real first chunk into a mere baseline.
        chunkProof: prior.chunkProof,
      });
    } else if (enqIso && !prior.entryEnqueuedIso) {
      writeLandAttempt(MAIN, state.slug, { ...prior, entryEnqueuedIso: enqIso });
    }
    // plan 2266 item 1 (review fix): stamp THIS PROCESS's pid (+ existing host) into the
    // QUEUE ENTRY itself — not just the local sidecar above — riding the existing
    // heartbeat command. Deliberately UNCONDITIONAL on `fresh`: `fresh` tracks residency
    // identity for the requeue-trip bookkeeping above, but the pid must track WHICH
    // PROCESS IS CURRENTLY RUNNING, which is a different question — a crashed/restarted
    // process resuming the SAME residency (same enqueuedIso, `fresh` false) runs under a
    // NEW OS pid, and gating the stamp on `fresh` left the OLD, now-dead pid recorded for
    // the rest of that residency (CONFIRMED review finding: a live resumed land could
    // then be mechanically "reaped" out from under itself by a waiter reading the stale
    // dead pid). A later waiter's mechanical steal-verdict (landing-queue-lib.mjs) can
    // then prove, on a SAME-host stale head, that THIS exact process is gone — no human
    // --confirm-holder-gone needed (the 2208 incident: a dead head wedged the FIFO for
    // hours because nothing but a human noticing could reclaim it). Skipped only when
    // the caller already stamped it moments ago in this same invocation (avoids a
    // redundant back-to-back coordWrite push under 5-7 parallel sessions). Best-effort,
    // covered by this function's own outer try/catch: a failed stamp only means that
    // later check falls back to the pre-2266 manual path, same as today.
    // plan 2437: fold the IN_LAND stamp (formerly markQueueInLand's own separate
    // coordWrite, unconditional right after this function returns — see the call site
    // in queueEnqueueAndGate) into THIS heartbeat call, one mutateQueue instead of two.
    // Only reachable here, not the pidAlreadyStamped branch (that call is skipped
    // entirely there; the call site stamps IN_LAND standalone in that branch instead).
    // review fix: routed through bestEffortQueueCall (not a bare node() swallowed by
    // this function's own silent outer catch) — plan 2414 made IN_LAND-stamp failures
    // loud on purpose (the incident: a silent mark-in-land failure reopened the
    // free-lane demote hole with no distinguishing symptom), and the fold must not
    // regress that back to silent.
    if (!pidAlreadyStamped) {
      // plan 2485: `--progress` rides this fold too — this IS the head-acquisition stamp
      // (the twin of the `heartbeatedHere` call above, for the branch where that one was
      // skipped), so the convergence clock gets its baseline on BOTH paths. Missing it on
      // this branch would leave every non-waited/non-resumed residency with a null
      // progressIso, i.e. permanently convergence-immune.
      bestEffortQueueCall(
        state,
        [
          'heartbeat',
          state.slug,
          '--pid',
          String(process.pid),
          '--state',
          D.landingQueueLib.IN_LAND_STATE,
          '--progress',
        ],
        'heartbeat+mark-in-land',
      );
    }
  } catch {
    /* best-effort — no stamp just means the head-hold arm can't trip */
  }
}

// plan 5741 task 4: the land's session state is each landing plan's CLAIM state (ref-lease
// setClaimState), written through `board.mjs set-state <id> <STATE> --expect-holder <sha>` with
// the claim sha the preflight read (state.snapshot.claimShas) — one call per plan, so a batch
// marks every member, and a claim taken over since the preflight refuses the write (exit 2). A
// plan with no live claim at preflight has nothing to mark: LANDING (the strict cross-session
// signal) refuses, a demote skips it. A demote of a claim the land already released is a no-op.
export function setLandClaimStates(state, target) {
  const D = landDeps();
  const shas = state.snapshot?.claimShas ?? {};
  const ids = Object.keys(shas);
  if (target === 'LANDING' && !ids.length) {
    throw new Error(
      'done-worktree: the preflight read no plan claim, so this land cannot set LANDING',
    );
  }
  for (const id of ids) {
    const sha = shas[id];
    if (!sha) {
      if (target === 'LANDING') {
        throw new Error(
          `done-worktree: plan ${id} held no claim at preflight, so this land cannot set LANDING ` +
            `(claim it, or hand it to its holder, and re-invoke)`,
        );
      }
      continue;
    }
    D.spawn.node('board.mjs', 'set-state', id, target, '--expect-holder', sha);
  }
}

// After a successful requeue, nothing of the head TENURE may stay held: flip the plans' claims
// from LANDING back to ACTIVE (plan 1528 B4(b): no stranded LANDING; ACTIVE is honest — the
// session is actively reworking). The free lane never set LANDING — clean no-op.
function releaseHeadTenureAfterRequeue(state) {
  const D = landDeps();
  if (state.lane !== D.L.EXCLUSIVE_LANE) return;
  try {
    setLandClaimStates(state, 'ACTIVE');
  } catch (e) {
    (state.teardownErrors ||= []).push(`claim ACTIVE after requeue: ${e.message || e}`);
    // A claim is still 🟢 LANDING: keep it marked held so the finally demotes it (plan 5398
    // review) instead of stranding a LANDING that demote/reap/steal all refuse.
    return;
  }
  state.landingRowSet = false;
  state.landingRowReleased = true;
}

// plan 1528 Phase B: evaluate the requeue trip at a halt site and, when it fires,
// execute the requeue. `conflict: true` burns one conflict on the attempt counter
// FIRST (arm a counts per land attempt); `rework: true` is the arm-(b) signal (a
// marker re-pin refused on non-identical patch-ids). The queue mutation is ONE
// atomic coordWrite commit (landing-queue.mjs requeue — dequeue+enqueue can never
// end half-done, B4(a)); on ANY failure this falls back to { requeued: false } and
// the caller proceeds with today's HOLDING/halt behavior, saying so. On success the
// head tenure is fully released (mutex + board row) and state is marked so the
// finally never dequeues the fresh tail entry.
// plan 2170: the rework/reworkFamily opts are GONE — every rework halt now routes through
// dequeueForRework (position-preserving release); this trip serves the CONFLICT arms only.
// plan 2453: the event is passed as its KIND (a key of L.LAND_EVENT_KINDS, resolved from
// the caller's already-discriminated seam reason) and burns that kind's own keyed tally.
// Which kinds feed the content-conflict arm is the registry's business, not this
// function's — plan 2432's decided semantics (a lost ff-only push race is not branch
// content in conflict, so it feeds NO conflict arm) live there unchanged.
function maybeRequeueToTail(state, { kind = null } = {}) {
  const D = landDeps();
  // The ENTIRE evaluation is best-effort: it runs at conflict halt sites whose contract is
  // "hold the slot" — any internal throw escaping here would fall to main()'s finally and
  // release the mutex + FIFO slot (the plan-1174 slot-loss class this feature must never
  // reintroduce — review 1528 [3]). So every failure degrades to { requeued: false }.
  try {
    const MAIN = D.env.DRY ? null : state.main || D.coordGit.resolveMain();
    const attempt = readLandAttempt(MAIN, state.slug) || {};
    // ONE increment path for every kind (the pre-2453 if/else-if chain grew a branch per
    // event type). `attempt.tallies` is ALREADY the fully-normalized, zero-filled object —
    // readLandAttempt routes every record through migrateLandAttempt — so this trusts that
    // single normalization rather than re-deriving it (review 2453 [0]); the `|| freshTallies()`
    // covers only the no-sidecar case, where readLandAttempt returned null.
    // `kind` is registry-VALIDATED by the caller (requeueOnConflictOrReturn resolves it via
    // L.eventKindForReason, which returns null or a registered key and nothing else), so an
    // unregistered kind cannot reach this increment — the guard lives at that one reachable
    // boundary instead of being duplicated here as an unreachable branch (review 2453 [1]).
    const tallies = attempt.tallies || D.L.freshTallies();
    if (kind) {
      tallies[kind] = (tallies[kind] || 0) + 1;
      writeLandAttempt(MAIN, state.slug, { slug: state.slug, ...attempt, tallies });
    }
    const view = queueStatusView(state);
    // Only a PROVABLE head with the trip conditions met requeues; anything unprovable
    // (status failure, not position 1) holds as today — never a speculative dequeue.
    if (!view || view.position !== 1) return { requeued: false };
    // plan 4338 T4 (session decision S3): the hold clock runs from the LATER of head acquisition
    // and the entry's last land-progress stamp — a head still proving gates keeps resetting it,
    // a head that stopped moving trips the same 8-min arm it always did.
    const headHoldMin = D.L.headHoldMinutes({
      headAcquiredIso: attempt.headAcquiredIso,
      progressIso: view.mine?.progressIso ?? null,
      nowMs: Date.now(),
    });
    const trip = D.L.requeueTrip({
      tallies,
      headHoldMin,
      waitersBehind: Math.max(0, (view.total || 0) - 1),
      requeueCount: attempt.requeueCount || 0,
    });
    if (!trip.requeue) {
      console.error(`done-worktree: requeue trip not taken — ${trip.why} (plan 1528)`);
      return { requeued: false };
    }
    let queue = null;
    try {
      const out = D.spawn.node(
        'landing-queue.mjs',
        'requeue',
        state.slug,
        '--lane',
        state.lane,
        '--host',
        state.host,
        '--note',
        `heavy head rework: ${trip.arms.join('; ')} (plan 1528)`,
        '--json',
      );
      // The requeue op itself reports the fresh tail position — no second status round-trip
      // (review 1528 [13]). DRY's faked node() returns '' → queue stays null (reason omits it).
      try {
        queue = JSON.parse(out);
      } catch {
        /* unparseable/dry output — position just won't show in the reason */
      }
    } catch (e) {
      console.error(
        `done-worktree: requeue-to-tail FAILED (${e.message || e}) — falling back to ` +
          `hold-through-conflict with the head slot RETAINED (plan 1528 B4(a) fallback).`,
      );
      return { requeued: false };
    }
    // The fresh TAIL entry must survive this halt: requeuedToTail makes dequeueQueueIfHeld
    // a no-op (a distinct flag, NOT state.dequeued — the entry was moved, not removed, and
    // the terminal sidecar must not claim a dequeue that never happened; review 1528 [5]).
    state.queued = true;
    state.requeuedToTail = true;
    releaseHeadTenureAfterRequeue(state);
    writeLandAttempt(MAIN, state.slug, {
      slug: state.slug,
      entryEnqueuedIso: null,
      headAcquiredIso: null,
      // plan 2453 reset site 2/3 — a fresh tail residency starts EVERY tally at zero.
      tallies: D.L.freshTallies(),
      requeueCount: (attempt.requeueCount || 0) + 1,
      chunkProof: attempt.chunkProof, // plan 4338 — see markHeadAcquired
    });
    return { requeued: true, arms: trip.arms, queue };
  } catch (e) {
    console.error(
      `done-worktree: requeue evaluation failed (${e.message || e}) — holding the slot as before plan 1528.`,
    );
    return { requeued: false };
  }
}

// plan 2517 (supersedes plan 2170 Ship 2's preserved-position half): release the queue
// slot for REWORK — a marker re-pin refused on non-identical patch-ids (review / decision /
// conclusion family) means source changed after the recorded decision: findings requiring
// code changes. That rework happens OUT of the lane (never on the head slot, never as a
// not-ready waiter drifting back to head); the released entry re-enters at the TAIL on its
// next enqueue (operator ruling, plan 2517: "a plan carries no priority... it shouldn't hog
// the head if it's not ready" — reversing plan 2170's preserved-position re-entry, which
// quietly re-granted the priority the 2026-07-10 "any session that isn't ready must leave
// its space at the head" directive removed). A `reenterPending` marker in the land-attempt
// sidecar tells the NEXT enqueue to route through the `reenter` verb (landing-queue.mjs) so
// the audit trail can still tell a rework re-entry from a first-time enqueue — position is
// no longer preserved. Supersedes plan 1528's requeue-to-tail for the rework arm ONLY;
// conflict trips keep the 1528 path (a patch-id change from resolving a rebase conflict is
// a resolution artifact — plan 1867 — so a rework signal at a nonzero content-conflict
// tally is left to the conflict arms, mirroring requeueTrip's own discrimination). Unlike
// the 1528 trip this fires at ANY queue position and with no waiters-behind gate: releasing
// a slot you are not ready to use is always correct. Best-effort like maybeRequeueToTail:
// any failure degrades to { dequeued: false } (the plain halt keeps the slot — exactly
// pre-2170 behavior).
export function dequeueForRework(state, reworkFamily, { what } = {}) {
  const D = landDeps();
  try {
    const MAIN = D.env.DRY ? null : state.main || D.coordGit.resolveMain();
    const attempt = readLandAttempt(MAIN, state.slug) || {};
    // plan 2432: CONTENT conflicts only. A push-storm exhaustion never rewrites the tree, so
    // it can produce no resolution artifact and must not block a rework release — before the
    // counter split it incremented the shared counter and wrongly did. plan 2453: "which
    // kinds are content conflicts" is the registry's answer (conflictTallyTotal), so this
    // hold automatically covers a future content-conflict kind and automatically ignores a
    // future non-arm one — the same discrimination requeueTrip's arm (a) makes.
    // (review 2453 [0]: attempt.tallies is already normalized by readLandAttempt — trust it.)
    if (D.L.conflictTallyTotal(attempt.tallies || {}) > 0) {
      console.error(
        `done-worktree: rework signal during a conflicted attempt — resolution artifact ` +
          `(plan 1867), holding the slot (conflict arms govern).`,
      );
      return { dequeued: false };
    }
    // review 2170 [4]: the per-land-attempt starvation cap (L.REQUEUE_MAX, shared with the
    // conflict-arm requeue path) bounds rework dequeues too — a flaky review loop must not
    // churn the shared queue doc with unbounded dequeue+reenter coordWrite pairs. Past the
    // cap, the plain halt keeps the slot (pre-2170 behavior); requeueCount clears only on a
    // successful land (clearLandAttempt) or the 24h sidecar TTL.
    if ((attempt.requeueCount || 0) >= D.L.REQUEUE_MAX) {
      console.error(
        `done-worktree: rework dequeue cap reached (${attempt.requeueCount}/${D.L.REQUEUE_MAX} this ` +
          `land attempt) — holding the slot (starvation/churn guard, plan 2170).`,
      );
      return { dequeued: false };
    }
    const view = queueStatusView(state);
    if (!view || view.position < 1) return { dequeued: false }; // not queued / status unavailable
    try {
      D.spawn.node('landing-queue.mjs', 'dequeue', state.slug);
    } catch (e) {
      console.error(
        `done-worktree: dequeue-for-rework FAILED (${e.message || e}) — holding the slot as before plan 2170.`,
      );
      return { dequeued: false };
    }
    state.queued = false;
    state.dequeued = true; // the finally's dequeueQueueIfHeld no-ops — already released
    if (view.position === 1) releaseHeadTenureAfterRequeue(state);
    writeLandAttempt(MAIN, state.slug, {
      ...attempt,
      slug: state.slug,
      entryEnqueuedIso: null,
      headAcquiredIso: null,
      tallies: D.L.freshTallies(), // plan 2453 reset site 3/3 — structural, never enumerated
      requeueCount: (attempt.requeueCount || 0) + 1, // counts toward the shared cap above
      reenterPending: true,
    });
    console.error(
      `done-worktree: queue slot RELEASED for rework (${what || `${reworkFamily} marker`}, plan 2517) — ` +
        `re-entry lands at the TAIL (a plan carries no priority — operator ruling, plan 2517).`,
    );
    return { dequeued: true };
  } catch (e) {
    console.error(
      `done-worktree: dequeue-for-rework evaluation failed (${e.message || e}) — holding the slot.`,
    );
    return { dequeued: false };
  }
}

export function requeueOnConflictOrReturn(state, { reason } = {}) {
  const D = landDeps();
  const kind = D.L.eventKindForReason(reason);
  if (reason && !kind) {
    console.error(
      `done-worktree: land-attempt event reason "${reason}" maps to no registered kind — ` +
        `not counted (add it to L.LAND_EVENT_KINDS.<kind>.reasons, plan 2453).`,
    );
  }
  const rq = maybeRequeueToTail(state, { kind });
  if (rq.requeued) {
    D.spine.emitSeam(
      D.L.SEAM.LAND_BLOCKED_REQUEUED,
      D.L.requeuedReason(rq.arms, state.lane, rq.queue, state.slug),
      state,
    );
  }
}
