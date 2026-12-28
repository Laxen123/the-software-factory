#!/usr/bin/env node
// scripts/coord/spec-sweep-lock.mjs — the per-plan spec-pass locks (plan 7009; plan 1915 began
// the lock, plan 5741 task 5 made it a lease of ref-lease.mjs).
//
// WHAT IS LOCKED: each plan's spec-pass lock is its own ref, `specLockRef(<id>)` =
// `refs/heads/coord/spec-locks/<canonical id>` (coord-refs.mjs), plus one named subject, `upkeep`
// (`refs/heads/coord/spec-locks/upkeep`), the cloud sweep's board upkeep. Operator instruction
// 2026-11-29 (plan 7009): the lock sits on each plan, not on the whole spec pass, so passes over
// different plans never wait for each other. That replaces the board-wide shape of the
// 2026-09-13 ruling; the half of that ruling every pass still obeys is kept: a pass takes a
// plan's lock BEFORE it reads the plan.
//
// THE RUN ID (plan 7009 S1): a run id ties one pass's locks together and is the only proof of
// ownership. It is `--run <id>` when given, else the session id (the canonical coordination
// session id of coord-session-id.mjs; one outside the run shape gives a run derived from its
// hash, see resolveRunId), else a fresh random id. Because the default
// is the session id, a session that lost its `acquire` output re-runs `acquire` and wins
// idempotently (`reacquired`). Every JSON answer prints `run`.
//
// THE LEASE: a lock is a message-only commit whose subject line carries the subject and the run
// (`spec-lock plan=<id|upkeep> run=<run>`, so a folded-subject read judges it with no per-ref
// cat-file), then `account=`, `started=`, `host=` and `ttl=` lines. Release appends a
// `spec-lock RELEASED plan=<…> run=<…>` marker parented on the holder it releases (the cloud
// proxy 403s deletes, plan 3756), so each subject keeps one ref for life and the next acquire
// fast-forwards over the marker. A lock is stale once older than ITS OWN declared TTL
// (DEFAULT_TTL_MINUTES when it declares none), never the taker's; a takeover is a CAS over
// exactly the stale tip judged.
//
// ONE PUSH: an acquire reads every asked ref in one round (one ls-remote naming them, one fetch
// into a snapshot namespace, local reads; plan 7009 S7), and takes the free ones with ONE
// `pushLeasesAtomic` (ref-lease.mjs, the push mechanics shared with `acquireAll`, S8). The spec
// lock keeps partial wins (a server without atomic push gets them one at a time). A refused
// transaction re-reads and re-judges, up to ACQUIRE_ROUNDS, so a plan a rival took in the window
// moves to `heldByOthers` and the rest are taken. This module mints no commit itself.
//
// LOCKING UNAVAILABLE: a push refused for a reason that is not contention (a proxy-only cloud
// sandbox without the configured PAT, a permission denial) is CLI exit 4: the caller proceeds
// UNLOCKED and says so in its summary. A missing lock must never wedge a pass.
//
// A LOST PICK (`acquire --pending`): when a rival takes part or all of the capped pick before the
// push, the call picks again from the deferred plans, up to ACQUIRE_ROUNDS rounds in all.
//
// Usage (`node scripts/spec-sweep-lock.mjs …`; `--plans` takes digits, comma-separated, no
// spaces, canonicalised once at parse, so 7, 007 and 0007 name one lock):
//   acquire (--plans <id,…> | --pending) [--fold] [--upkeep] [--run <id>] [--ttl-minutes <n>] [--account <a>]
//   acquire --upkeep [--run <id>] …
//     --pending requests the pending-approval plans owed a review (see listPendingStubs).
//     Both plan forms apply the category cap in spec-pass step 5, counting the run's live locks.
//     --fold requires --plans and bypasses the cap for a fold.
//     stdout { run, taken, reacquired, heldByOthers: [{ id, run, account, started }], upkeep? }
//     Plan acquires also report `deferred`, the requested plans left waiting by the cap.
//     --pending also reports `holds`, the run's live plan locks after the call (upkeep not counted).
//     exit 0 = at least one subject taken or reacquired (upkeep counts); 3 = nothing taken;
//     4 = locking unavailable (proceed unlocked); the call releases what it took itself and
//         lists it in `rolledBack` (`rollbackFailed` when that release failed too). A plan in
//         `reacquired` or `rollbackFailed` is still held live: its brief says Lock: run=<run>;
//         one another run took over before the roll-back is `lost` (held by that run, not this);
//     2 = usage.
//   renew --run <id> [--ttl-minutes <n>]
//     renews every live lock of the run in one atomic push (fresh start, the holder's own TTL
//     unless the flag is given). stdout { run, renewed, lost }; exit 0 / 3 (none live) / 4.
//   release --run <id> [--plans <ids>] [--upkeep]      the named subjects of that run, or all
//   release --plans <ids> [--upkeep] --force            the named locks whatever their run
//     stdout { run, released, absent, notHolder: [{ id, run, account, started }] }; exit 0 on
//     every clean outcome (idempotent; another run's lock is `notHolder` and freed only with
//     --force), 4 only when a release push fails for a non-contention reason.
//   status [--plans <ids>] [--run <id>]
//     stdout { run, runs: { <run>: [{ id, account, started, host, ttlMinutes, ageMinutes, stale }] } }
//   The retired board-wide shapes (bare `acquire`, `--sha`, `--ref`, `renew --plans`) answer
//   exit 2 with one line naming the per-plan form.
//
// Leaf rule (docs/coord/scripts-layout.md): imports stay inside scripts/coord/ and Node
// built-ins, so the CLI runs on a fresh clone with no install. The plan store and
// build-index-lib.mjs load lazily for `--pending` and capped `--plans` when held plus candidates
// exceed SPEC_PASS_MIXED_CAP. The dispatch guard and the stamp import this module on every call.
//
// Tests: scripts/coord/spec-sweep-lock.test.mjs.

import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import { git, lsRemoteTimed, resolveMain, parseFlags } from './coord-git.mjs';
import {
  SPEC_LOCK_PREFIX,
  SPEC_LOCK_UPKEEP,
  canonicalPlanId,
  specLockRef,
  specLockSubjectFromRef,
} from './coord-refs.mjs';
import { pushLeasesAtomic, retryTimedOutReadOnce } from './ref-lease.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';
import { fetchRetryingRefClash } from './git-fetch-retry.mjs';

// plan 5741: the lease TTL a holder declares when it names none — 90 minutes, the measured length
// of a long spec pass with room to spare (plan 5741 task 5).
export const DEFAULT_TTL_MINUTES = 90;

// How many times one call re-reads and re-judges after a refused transaction (plan 7009 Design 4).
// Each round means a rival took, released or renewed one of the asked refs in our read→push
// window; three in a row is churn no real cadence produces.
export const ACQUIRE_ROUNDS = 3;

// plan 7009 S1: the shape of a run id (it rides in a commit subject line and a brief's `Lock:`).
export const RUN_ID_RX = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// The one line every retired board-wide shape answers with (plan 7009 S5).
export const PER_PLAN_FORM =
  'the spec lock is per plan since plan 7009: acquire --plans <id,id> [--upkeep] [--run <id>] ' +
  '(or acquire --pending, or acquire --upkeep alone), renew --run <id>, release --run <id> [--plans <ids>]';

const HUSKY0 = { HUSKY: '0' }; // a ref fetch carries no branch diff → no hook

// Local snapshot refs a read fetches into: never under refs/remotes/origin/, so real branch
// tooling never sees them, and `--prune` on the whole-prefix read stays merely tidy.
const SNAPSHOT_PREFIX = 'refs/remotes/spec-lock-snapshot/';
const ROW_FORMAT = '--format=%(refname)%00%(objectname)%00%(contents)%1e';

// --- message format ------------------------------------------------------------

const LOCK_SUBJECT_RX = /^spec-lock plan=(\S+) run=(\S+)\s*$/m;
const RELEASED_RX = /^spec-lock RELEASED(?:\s|$)/m;

const oneLine = (v) =>
  String(v ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();

/** The lock commit message. `subject` is a canonical plan id or 'upkeep'. */
export function buildLockMessage({ subject, run, account, startedAt, host, ttlMinutes }) {
  return (
    `spec-lock plan=${subject} run=${run}\n` +
    `account=${oneLine(account)}\n` +
    `started=${startedAt}\n` +
    `host=${oneLine(host)}\n` +
    `ttl=${ttlMinutes || DEFAULT_TTL_MINUTES}\n`
  );
}

/** `{ subject, run, account, started, host, ttl }` or null when `body` is not a lock commit. */
export function parseLockMessage(body) {
  const msg = String(body || '');
  if (RELEASED_RX.test(msg)) return null;
  const head = msg.match(LOCK_SUBJECT_RX);
  if (!head || msg.indexOf(head[0]) !== 0) return null;
  const get = (k) => (msg.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1] ?? null;
  const ttl = Number(get('ttl'));
  return {
    subject: head[1],
    run: head[2],
    account: get('account'),
    started: get('started'),
    host: get('host'),
    ttl: Number.isFinite(ttl) && ttl > 0 ? ttl : null,
  };
}

/** The release marker for the holder of `subject` held by `run`. */
export function buildLockReleaseMessage({ subject, run, host, iso }) {
  return `spec-lock RELEASED plan=${subject} run=${run}\nhost=${oneLine(host)}\niso=${iso}\n`;
}

export function isLockReleaseMessage(msg) {
  return RELEASED_RX.test(String(msg ?? ''));
}

// The TTL a holder is judged by: the one it declared for itself, else the default.
export function holderTtlMinutes(holder) {
  return holder?.ttl > 0 ? holder.ttl : DEFAULT_TTL_MINUTES;
}

// Staleness off the holder's self-declared start time. An unparseable/absent timestamp counts as
// STALE: a corrupt lock must be recoverable by the next pass, not a permanent wedge; the CAS
// takeover keeps even a mis-judged staleness race down to one winner.
export function isStale(startedIso, ttlMinutes, nowMs) {
  const t = Date.parse(startedIso ?? '');
  if (Number.isNaN(t)) return true;
  return nowMs - t >= ttlMinutes * 60_000;
}

// A remote-side PERMISSION denial means this box cannot write the lock at all: "locking
// unavailable" (exit 4), never "busy" (review 1915 F0). `403` is word-bounded (plan 4359): git
// echoes the pushed 40-hex sha in every rejected-push line, and a bare `403` matched ~1% of shas.
const PERM_DENIED_RX = /permission denied|pre-receive hook declined|forbidden|\b403\b|protected/i;
export function isPermissionDeniedStderr(stderr) {
  return PERM_DENIED_RX.test(String(stderr ?? ''));
}

// --- run id and subjects ----------------------------------------------------------

/**
 * plan 7009 S1: this call's run id. `run` (the --run flag) wins and must match RUN_ID_RX (else
 * throws); else the session id from `env`: the canonical coordination session id only
 * (CLAUDE_SESSION_ID is unset in the harness, stamp-lib.mjs, plan 958, so it is never read; review
 * 7009 69d051, 771421). A session id that fits RUN_ID_RX is the run; one that does not (a `/`,
 * over 128 characters) gives `s-` + 32 hex of its sha256, so every caller, the stamp's
 * `random: false` included, derives the same run from it. An ambiguous or malformed identity
 * falls to random, as no identity does: a fresh random id, or null when `random` is false. → { run, source } with source 'flag' | 'session' | 'random' | 'none'.
 */
export function resolveRunId({ run, env = process.env, random = true } = {}) {
  if (run !== undefined && run !== null) {
    if (!RUN_ID_RX.test(String(run))) {
      throw new Error(`invalid --run "${run}" (letters, digits and . _ : -, at most 128)`);
    }
    return { run: String(run), source: 'flag' };
  }
  let sid = null;
  try {
    sid = coordinationSessionId(env);
  } catch {
    sid = null; // ambiguous or malformed identity: falls to random, never a guessed owner
  }
  if (sid) {
    // 32 hex = 128 bits of the sha256 (review 7009 020761): a collision-free name inside RUN_ID_RX.
    const derived = RUN_ID_RX.test(sid)
      ? sid
      : `s-${createHash('sha256').update(sid).digest('hex').slice(0, 32)}`;
    return { run: derived, source: 'session' };
  }
  if (!random) return { run: null, source: 'none' };
  return { run: `run-${randomBytes(8).toString('hex')}`, source: 'random' };
}

/**
 * `--plans` → canonical ids, deduplicated, in the order given. Each item must be all digits and
 * name a plan other than 0; throws a usage error otherwise.
 */
export function parsePlanList(value) {
  const items = String(value ?? '').split(',');
  const ids = [];
  for (const item of items) {
    const id = /^\d+$/.test(item) ? canonicalPlanId(item) : null;
    if (!id || id === '0') {
      throw new Error(
        `invalid --plans "${value}" (plan ids, digits only, comma-separated, no spaces)`,
      );
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

const bySubject = (a, b) =>
  a === SPEC_LOCK_UPKEEP ? 1 : b === SPEC_LOCK_UPKEEP ? -1 : Number(a) - Number(b);

// --- reads ---------------------------------------------------------------------

// A fetch that loses a ref-lock or ref-update race with another fetch writing the same local
// snapshot ref is retried once, by git-fetch-retry.mjs's shared bound (plan 6545's measurement);
// a race that persists past it surfaces as a read failure.
function fetchSnapshot(mainDir, refspecs, gitImpl, { prune = false } = {}) {
  return fetchRetryingRefClash(() =>
    retryTimedOutReadOnce(mainDir, 'git fetch origin (spec locks)', (timeout) =>
      gitImpl(mainDir, ['fetch', '--quiet', ...(prune ? ['--prune'] : []), 'origin', ...refspecs], {
        env: HUSKY0,
        timeout,
      }),
    ),
  );
}

// One local for-each-ref over snapshot refs → Map(subject → { sha, body }).
function snapshotRows(mainDir, patterns, gitImpl) {
  const out = gitImpl(mainDir, ['for-each-ref', ROW_FORMAT, ...patterns]);
  const tips = new Map();
  for (const row of String(out)
    .split('\x1e')
    .map((s) => s.replace(/^\s+/, ''))
    .filter(Boolean)) {
    const [snapRef, sha, body = ''] = row.split('\0');
    if (!snapRef || !sha) continue;
    const subject = specLockSubjectFromRef(
      `${SPEC_LOCK_PREFIX}${snapRef.slice(SNAPSHOT_PREFIX.length)}`,
    );
    if (subject) tips.set(subject, { sha, body });
  }
  return tips;
}

/**
 * The tips of the named subjects' lock refs on origin, in one round (plan 7009 S7): one capped
 * ls-remote naming them, one fetch of the present ones into the snapshot namespace, one local
 * for-each-ref. → Map(subject → { sha, body } | null). Throws when origin cannot be read.
 */
export function readLockTips(mainDir, subjects, { gitImpl } = {}) {
  const g = gitImpl ?? git;
  const refs = subjects.map((s) => specLockRef(s));
  const out = retryTimedOutReadOnce(
    mainDir,
    `git ls-remote origin (${refs.length} spec locks)`,
    (timeout) => lsRemoteTimed(mainDir, refs, { ...(gitImpl ? { _git: gitImpl } : {}), timeout }),
  );
  const present = new Set();
  for (const line of String(out).split('\n')) {
    const f = line.trim().split(/\s+/u);
    if (f.length === 2 && refs.includes(f[1])) present.add(f[1]);
  }
  const tips = new Map(subjects.map((s) => [s, null]));
  if (present.size === 0) return tips;
  const snaps = [...present].map((ref) => {
    const subject = specLockSubjectFromRef(ref);
    return { subject, ref, snap: `${SNAPSHOT_PREFIX}${subject}` };
  });
  fetchSnapshot(
    mainDir,
    snaps.map((x) => `+${x.ref}:${x.snap}`),
    g,
  );
  const rows = snapshotRows(
    mainDir,
    snaps.map((x) => x.snap),
    g,
  );
  for (const x of snaps) {
    if (!rows.has(x.subject)) throw new Error(`spec lock ${x.ref} listed but not fetched`);
    tips.set(x.subject, rows.get(x.subject));
  }
  return tips;
}

/**
 * Every spec-lock ref on origin, the way heldClaimsMap reads claims (plan 7009 S7): one fetch of
 * the whole prefix into the snapshot namespace, one for-each-ref. → Map(subject → { sha, body }).
 * Throws when origin cannot be read (an unreadable namespace is never "all free").
 */
export function readAllLockTips(mainDir, { gitImpl } = {}) {
  const g = gitImpl ?? git;
  fetchSnapshot(mainDir, [`+${SPEC_LOCK_PREFIX}*:${SNAPSHOT_PREFIX}*`], g, { prune: true });
  return snapshotRows(mainDir, [SNAPSHOT_PREFIX], g);
}

// One subject's verdict from its tip, for `run` (null judges for nobody).
// → { state: 'free' | 'stale' | 'mine' | 'other', parent, holder? }; `parent` is the sha a new
// commit on this ref must be built on (null for an absent ref).
function judgeTip(tip, { run, nowMs }) {
  if (!tip) return { state: 'free', parent: null };
  if (isLockReleaseMessage(tip.body)) return { state: 'free', parent: tip.sha };
  const h = parseLockMessage(tip.body);
  if (!h) return { state: 'stale', parent: tip.sha, holder: null }; // corrupt: recoverable
  const holder = { ...h, sha: tip.sha };
  if (isStale(h.started, holderTtlMinutes(h), nowMs)) {
    return { state: 'stale', parent: tip.sha, holder };
  }
  return { state: run && h.run === run ? 'mine' : 'other', parent: tip.sha, holder };
}

const holderBrief = (id, h) => ({
  id,
  run: h?.run ?? null,
  account: h?.account ?? null,
  started: h?.started ?? null,
});

// Classify one pushLeasesAtomic result: 'won' | 'retry' (contention: re-read and re-judge) |
// 'infra' (refused for a reason that is not contention).
function pushVerdict(r, outcome) {
  if (r.won) return 'won';
  if (r.reason === 'moved') return 'retry';
  if (r.reason === 'refused' && outcome.atomic && outcome.contention) return 'retry';
  return 'infra';
}

/**
 * plan 7009 Design 3: read-only view of ONE subject's lock, for a caller that must not take it
 * (the spec-pass dispatch guard, the --spec-review stamp). `planId` is a plan id in any form
 * canonicalPlanId reads ('7', '007', '0007-x') or 'upkeep'. One named read (readLockTips).
 * Returns
 *   { state: 'free', id }                                   absent or released
 *   { state: 'stale', id, run, account, started, sha }     older than the holder's own TTL
 *                                                           (run/account/started null when the
 *                                                           tip is unreadable as a lock)
 *   { state: 'live', id, run, account, started, ttlMinutes, sha }
 * The caller compares `run` with its own run id. Throws on an id specLockRef refuses and on a read
 * failure; each caller decides how to degrade.
 */
export function planLockView(mainDir, planId, { gitImpl, nowMs = Date.now() } = {}) {
  const id = specLockSubjectFromRef(specLockRef(planId));
  const tip = readLockTips(mainDir, [id], { gitImpl }).get(id);
  const j = judgeTip(tip, { run: null, nowMs });
  if (j.state === 'free') return { state: 'free', id };
  const brief = holderBrief(id, j.holder);
  if (j.state === 'stale') return { state: 'stale', ...brief, sha: tip.sha };
  return { state: 'live', ...brief, ttlMinutes: holderTtlMinutes(j.holder), sha: tip.sha };
}

// --- acquire ---------------------------------------------------------------------

/**
 * Take the free subjects among `subjects` (canonical plan ids and/or 'upkeep') for `run`.
 * Free = absent, released, or stale by its holder's own TTL; this run's own live lock is
 * `reacquired` and left as it is (no push: its start time stands; `renew` refreshes it); another
 * run's live lock is `heldByOthers`. The free ones go in ONE pushLeasesAtomic; contention re-reads
 * and re-judges the losers, up to ACQUIRE_ROUNDS. `wholePrefix` reads the whole prefix in the
 * first round (the --pending free-check) instead of the named refs.
 * Returns { run, taken, reacquired, heldByOthers, tookOver, upkeep?, unavailable?, stderr? }:
 * plan ids only in the lists; `upkeep` present only when asked ({ taken: true[, reacquired] }
 * or { taken: false, heldBy? }). `unavailable` marks a non-contention push failure (exit 4); the
 * wins of the same call are then released again: `taken` is [], `rolledBack` lists them, and
 * `rollbackFailed` the ones whose release failed too (ids include 'upkeep').
 */
export function acquireLocks(
  mainDir,
  {
    subjects,
    run,
    account,
    ttlMinutes = DEFAULT_TTL_MINUTES,
    nowMs = Date.now(),
    host = hostname(),
    wholePrefix = false,
    gitImpl,
  },
) {
  if (!run || !RUN_ID_RX.test(run)) throw new Error('acquireLocks needs a valid run id');
  const wanted = [...new Set(subjects)];
  const taken = [];
  const reacquired = [];
  const tookOver = [];
  const others = new Map();
  let unavailable = null;
  const message = (s) =>
    buildLockMessage({
      subject: s,
      run,
      account,
      startedAt: new Date(nowMs).toISOString(),
      host,
      ttlMinutes,
    });

  let pending = wanted;
  for (let round = 0; round < ACQUIRE_ROUNDS && pending.length; round++) {
    const tips =
      round === 0 && wholePrefix
        ? readAllLockTips(mainDir, { gitImpl })
        : readLockTips(mainDir, pending, { gitImpl });
    const free = [];
    for (const s of pending) {
      const j = judgeTip(tips.get(s) ?? null, { run, nowMs });
      if (j.state === 'mine') reacquired.push(s);
      else if (j.state === 'other') others.set(s, j.holder);
      else free.push({ s, j });
    }
    pending = [];
    if (free.length === 0) break;
    const outcome = pushLeasesAtomic(mainDir, {
      gitImpl,
      leases: free.map(({ s, j }) => ({
        ref: specLockRef(s),
        parent: j.parent,
        message: message(s),
      })),
    });
    outcome.results.forEach((r, i) => {
      const { s, j } = free[i];
      const v = pushVerdict(r, outcome);
      if (v === 'won') {
        taken.push(s);
        if (j.state === 'stale') tookOver.push(holderBrief(s, j.holder));
      } else if (v === 'retry') pending.push(s);
      else unavailable ??= r.stderr || outcome.stderr || `push refused (${r.reason})`;
    });
    if (unavailable) {
      pending = [];
      break;
    }
  }
  // Still contended after every round: name whatever holds each ref now.
  if (pending.length) {
    const tips = readLockTips(mainDir, pending, { gitImpl });
    for (const s of pending) {
      const j = judgeTip(tips.get(s) ?? null, { run, nowMs });
      if (j.state === 'mine') reacquired.push(s);
      else others.set(s, j.holder ?? null);
    }
  }

  const plansOnly = (xs) => xs.filter((s) => s !== SPEC_LOCK_UPKEEP).sort(bySubject);
  const result = {
    run,
    taken: plansOnly(taken),
    reacquired: plansOnly(reacquired),
    heldByOthers: plansOnly([...others.keys()]).map((s) => holderBrief(s, others.get(s))),
    tookOver: tookOver.filter((x) => x.id !== SPEC_LOCK_UPKEEP),
  };
  if (wanted.includes(SPEC_LOCK_UPKEEP)) {
    if (taken.includes(SPEC_LOCK_UPKEEP)) result.upkeep = { taken: true };
    else if (reacquired.includes(SPEC_LOCK_UPKEEP))
      result.upkeep = { taken: true, reacquired: true };
    else if (others.has(SPEC_LOCK_UPKEEP)) {
      const { id: _id, ...heldBy } = holderBrief(SPEC_LOCK_UPKEEP, others.get(SPEC_LOCK_UPKEEP));
      result.upkeep = { taken: false, heldBy };
    } else result.upkeep = { taken: false };
  }
  if (unavailable) {
    // Exit 4: the pass writes `Lock: unlocked` only for plans the run holds no lock on, and the
    // dispatch guard denies `unlocked` on a live lock of any run (plan 7009). Release, best
    // effort, exactly what THIS call took; a lock the run already held (`reacquired`) stays, and
    // so does a win whose release failed (`rollbackFailed`): the pass writes `Lock: run=<run>`
    // for both. A win another run took over before the roll-back is `lost` (its release answered
    // notHolder; review 7009 e488c1): this run holds no lock on it. The answer always carries
    // `run`, `reacquired`, `rollbackFailed` and `lost`.
    releaseOwnTakes(mainDir, result, taken, { run, host, gitImpl });
    Object.assign(result, { unavailable: true, stderr: unavailable });
  }
  return result;
}

// The exit-4 roll-back: release the takes of this call (`taken`, 'upkeep' included) and file each
// under rolledBack, lost or rollbackFailed beside whatever `result` already lists there.
function releaseOwnTakes(mainDir, result, taken, { run, host, gitImpl }) {
  const rolledBack = [...(result.rolledBack ?? [])];
  const rollbackFailed = [...(result.rollbackFailed ?? [])];
  const lost = [...(result.lost ?? [])];
  if (taken.length) {
    let rb;
    try {
      rb = releaseLocks(mainDir, { run, subjects: taken, host, gitImpl });
    } catch {
      rb = { released: [] };
    }
    const freed = new Set([...(rb.released ?? []), ...(rb.absent ?? [])]);
    const others = new Set((rb.notHolder ?? []).map((h) => h.id));
    for (const s of taken) {
      (freed.has(s) ? rolledBack : others.has(s) ? lost : rollbackFailed).push(s);
    }
  }
  result.taken = [];
  result.tookOver = [];
  if (result.upkeep?.taken && !result.upkeep.reacquired) result.upkeep = { taken: false };
  result.rolledBack = rolledBack.sort(bySubject);
  result.rollbackFailed = rollbackFailed.sort(bySubject);
  result.lost = lost.sort(bySubject);
}

// --- renew -----------------------------------------------------------------------

/**
 * Renew every live lock of `run` in one atomic push (plan 7009 Design 3): a new lock commit over
 * each tip with a fresh start, the holder's own account and TTL (or `ttlMinutes` when given).
 * A lock of the run that is stale, or that another run took in the window, is `lost`.
 * Returns { run, renewed, lost, unavailable?, stderr? }; ids include 'upkeep' when it is the run's.
 */
export function renewLocks(
  mainDir,
  { run, ttlMinutes, nowMs = Date.now(), host = hostname(), gitImpl },
) {
  if (!run || !RUN_ID_RX.test(run)) throw new Error('renewLocks needs a valid run id');
  const renewed = [];
  const lost = [];
  let unavailable = null;
  const all = readAllLockTips(mainDir, { gitImpl });
  let pending = [];
  for (const [s, tip] of all) {
    const j = judgeTip(tip, { run, nowMs });
    if (j.state === 'mine') pending.push(s);
    else if (j.state === 'stale' && j.holder?.run === run) lost.push(s);
  }
  let tips = all;
  for (let round = 0; round < ACQUIRE_ROUNDS && pending.length; round++) {
    if (round > 0) tips = readLockTips(mainDir, pending, { gitImpl });
    const live = [];
    for (const s of pending) {
      const j = judgeTip(tips.get(s) ?? null, { run, nowMs });
      if (j.state === 'mine') live.push({ s, j });
      else lost.push(s);
    }
    pending = [];
    if (live.length === 0) break;
    const outcome = pushLeasesAtomic(mainDir, {
      gitImpl,
      leases: live.map(({ s, j }) => ({
        ref: specLockRef(s),
        parent: j.parent,
        message: buildLockMessage({
          subject: s,
          run,
          account: j.holder.account,
          startedAt: new Date(nowMs).toISOString(),
          host,
          ttlMinutes: ttlMinutes ?? holderTtlMinutes(j.holder),
        }),
      })),
    });
    outcome.results.forEach((r, i) => {
      const v = pushVerdict(r, outcome);
      if (v === 'won') renewed.push(live[i].s);
      else if (v === 'retry') pending.push(live[i].s);
      else unavailable ??= r.stderr || outcome.stderr || `push refused (${r.reason})`;
    });
    if (unavailable) break;
  }
  lost.push(...pending); // churned through every round: not renewed
  const result = {
    run,
    renewed: renewed.sort(bySubject),
    lost: [...new Set(lost)].sort(bySubject),
  };
  if (unavailable) Object.assign(result, { unavailable: true, stderr: unavailable });
  return result;
}

// --- release ---------------------------------------------------------------------

/**
 * Release locks (plan 7009 Design 3). `subjects` given: those subjects; else every lock of `run`
 * (live or stale). A subject whose ref is absent or released is `absent`; another run's lock is
 * `notHolder` and left intact unless `force`. Each release marker is parented on the holder it
 * releases, all in one atomic push; contention re-reads and re-judges up to ACQUIRE_ROUNDS.
 * Returns { run, released, absent, notHolder, unavailable?, stderr? } (ids include 'upkeep').
 */
export function releaseLocks(
  mainDir,
  { run = null, subjects, force = false, host = hostname(), gitImpl } = {},
) {
  if (!force && (!run || !RUN_ID_RX.test(run))) {
    throw new Error('releaseLocks needs a valid run id (or force with named subjects)');
  }
  if (force && !subjects?.length) throw new Error('a forced release names its subjects');
  const released = [];
  const absent = [];
  const notHolder = new Map();
  let unavailable = null;
  let tips;
  let pending;
  if (subjects?.length) {
    pending = [...new Set(subjects)];
    tips = readLockTips(mainDir, pending, { gitImpl });
  } else {
    tips = readAllLockTips(mainDir, { gitImpl });
    pending = [...tips.keys()].filter((s) => parseLockMessage(tips.get(s)?.body)?.run === run);
  }
  for (let round = 0; round < ACQUIRE_ROUNDS && pending.length; round++) {
    if (round > 0) tips = readLockTips(mainDir, pending, { gitImpl });
    const go = [];
    for (const s of pending) {
      const tip = tips.get(s) ?? null;
      notHolder.delete(s);
      if (!tip || isLockReleaseMessage(tip.body)) {
        absent.push(s);
        continue;
      }
      const h = parseLockMessage(tip.body);
      if (force || (h && h.run === run)) go.push({ s, tip, holderRun: h?.run ?? 'unknown' });
      else notHolder.set(s, h);
    }
    pending = [];
    if (go.length === 0) break;
    const outcome = pushLeasesAtomic(mainDir, {
      gitImpl,
      leases: go.map(({ s, tip, holderRun }) => ({
        ref: specLockRef(s),
        parent: tip.sha,
        message: buildLockReleaseMessage({
          subject: s,
          run: holderRun,
          host,
          iso: new Date().toISOString(),
        }),
      })),
    });
    outcome.results.forEach((r, i) => {
      const v = pushVerdict(r, outcome);
      if (v === 'won') released.push(go[i].s);
      else if (v === 'retry') pending.push(go[i].s);
      else unavailable ??= r.stderr || outcome.stderr || `push refused (${r.reason})`;
    });
    if (unavailable) break;
  }
  // Churned through every round: report what holds each ref now, never a guess.
  if (pending.length && !unavailable) {
    const now = readLockTips(mainDir, pending, { gitImpl });
    for (const s of pending) {
      const tip = now.get(s);
      if (!tip || isLockReleaseMessage(tip.body)) absent.push(s);
      else notHolder.set(s, parseLockMessage(tip.body));
    }
  }
  const result = {
    run,
    released: released.sort(bySubject),
    absent: [...new Set(absent)].sort(bySubject),
    notHolder: [...notHolder.keys()].sort(bySubject).map((s) => holderBrief(s, notHolder.get(s))),
  };
  if (unavailable) Object.assign(result, { unavailable: true, stderr: unavailable });
  return result;
}

// --- status ----------------------------------------------------------------------

/**
 * Read-only: every lock (live and stale; released refs are free and not listed), grouped by run.
 * `subjects` limits the read to those refs; else the whole prefix. → { runs: { <run>: [{ id,
 * account, started, host, ttlMinutes, ageMinutes, stale }] } } (a corrupt tip lists under
 * 'unknown', stale).
 */
export function lockStatus(mainDir, { subjects, nowMs = Date.now(), gitImpl } = {}) {
  const tips = subjects?.length
    ? readLockTips(mainDir, subjects, { gitImpl })
    : readAllLockTips(mainDir, { gitImpl });
  const runs = {};
  for (const s of [...tips.keys()].sort(bySubject)) {
    const tip = tips.get(s);
    if (!tip || isLockReleaseMessage(tip.body)) continue;
    const h = parseLockMessage(tip.body);
    const ttlMinutes = holderTtlMinutes(h);
    const t = Date.parse(h?.started ?? '');
    (runs[h?.run ?? 'unknown'] ??= []).push({
      id: s,
      account: h?.account ?? null,
      started: h?.started ?? null,
      host: h?.host ?? null,
      ttlMinutes,
      ageMinutes: Number.isNaN(t) ? null : Math.round((nowMs - t) / 60_000),
      stale: isStale(h?.started, ttlMinutes, nowMs),
    });
  }
  return { runs };
}

// --- CLI -------------------------------------------------------------------------

// Operator instruction 2026-12-07 (plan 7587).
export const SPEC_PASS_ONE_CATEGORY_CAP = 8;
export const SPEC_PASS_MIXED_CAP = 4;

export function pickSpecPassSet(candidates, held) {
  // A missing category gives that plan its own group.
  const groupOf = ({ id, category }) => category ?? id;
  const groups = new Map();
  for (const plan of candidates) {
    const key = groupOf(plan);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(plan.id);
  }
  const ranked = [...groups.values()];
  for (const ids of ranked) ids.sort(bySubject);
  ranked.sort((a, b) => b.length - a.length || bySubject(a[0], b[0]));

  const heldGroups = new Set(held.map(groupOf));
  let lead;
  if (heldGroups.size === 0) lead = ranked[0];
  if (heldGroups.size === 1) lead = groups.get(groupOf(held[0]));
  const leadIds = lead ?? [];
  if (heldGroups.size <= 1 && held.length + leadIds.length >= SPEC_PASS_MIXED_CAP) {
    return { take: leadIds.slice(0, Math.max(0, SPEC_PASS_ONE_CATEGORY_CAP - held.length)) };
  }
  const ordered = [...leadIds, ...ranked.filter((group) => group !== lead).flat()];
  return { take: ordered.slice(0, Math.max(0, SPEC_PASS_MIXED_CAP - held.length)) };
}

// The live plan locks, split into `run`'s own ids and the other runs' holders. Upkeep is no plan.
function livePlanLocks(mainDir, { run, nowMs, gitImpl }) {
  const own = new Set();
  const others = new Map();
  const { runs } = lockStatus(mainDir, { nowMs, gitImpl });
  for (const [holderRun, locks] of Object.entries(runs)) {
    for (const lock of locks) {
      if (lock.stale || lock.id === SPEC_LOCK_UPKEEP) continue;
      if (holderRun === run) own.add(lock.id);
      else others.set(lock.id, holderBrief(lock.id, { ...lock, run: holderRun }));
    }
  }
  return { own, others };
}

// The candidates that fit beside the run's live locks `own`, by the category cap.
async function pickWithinCap(mainDir, candidates, own, snapshot) {
  if (own.size + candidates.length <= SPEC_PASS_MIXED_CAP) return candidates;
  // An unreadable store leaves categories unknown, so apply the mixed cap.
  const { planCategoryOf } = await import('./build-index-lib.mjs');
  const { loadCoordConfig } = await import('./coord-config.mjs');
  const { allowlist } = loadCoordConfig(mainDir).planCategories;
  const basenames = new Map(
    (snapshot?.listPlans({ includeText: false }) ?? []).map((record) => [
      canonicalPlanId(record.id),
      record.basename,
    ]),
  );
  const classify = (id) => {
    const category = planCategoryOf(basenames.get(id));
    return { id, category: allowlist.length && !allowlist.includes(category) ? null : category };
  };
  return pickSpecPassSet(candidates.map(classify), [...own].map(classify)).take;
}

// `--pending` only. When a rival took part or all of the pick between the pick and the push, pick
// again from the plans the cap left waiting, ACQUIRE_ROUNDS rounds in all. Each round re-reads the
// pending plans and the live locks. A failed read ends the refill and is thrown when the call
// holds nothing. -> { result, deferred, own }: `result` as acquireLocks answers, over all rounds.
async function refillLostPick(mainDir, state) {
  const { picked, readPending, lockArgs, err } = state;
  let { result, deferred, own } = state;
  let held = new Set([...own, ...result.taken, ...result.reacquired]);
  let lastPick = picked;
  let lastLost = result.heldByOthers;
  for (let round = 1; round < ACQUIRE_ROUNDS && !result.unavailable && deferred.length; round++) {
    if (!lastLost.some((h) => lastPick.includes(h.id))) break;
    let next;
    try {
      const { snapshot, requested } = await readPending();
      const live = livePlanLocks(mainDir, lockArgs);
      held = live.own;
      const gone = deferred.filter((id) => live.others.has(id)).map((id) => live.others.get(id));
      result = { ...result, heldByOthers: [...result.heldByOthers, ...gone] };
      deferred = deferred.filter(
        (id) => requested.includes(id) && !held.has(id) && !live.others.has(id),
      );
      lastPick = await pickWithinCap(mainDir, deferred, held, snapshot);
      if (lastPick.length === 0) break;
      next = acquireLocks(mainDir, { ...lockArgs, subjects: lastPick });
    } catch (error) {
      const holds = held.size + result.taken.length + result.reacquired.length;
      if (holds === 0 && !result.upkeep?.taken) throw error;
      err(`spec-sweep-lock: WARN stopped refilling the pick (${error.message}).`);
      break;
    }
    lastLost = next.heldByOthers;
    deferred = deferred.filter((id) => !lastPick.includes(id));
    held = new Set([...held, ...next.taken, ...next.reacquired]);
    const before = result;
    const union = (a, b) => [...new Set([...a, ...b])].sort(bySubject);
    result = {
      ...before,
      taken: union(before.taken, next.taken),
      reacquired: union(before.reacquired, next.reacquired),
      heldByOthers: [...before.heldByOthers, ...next.heldByOthers],
      tookOver: [...before.tookOver, ...next.tookOver],
    };
    if (next.unavailable) {
      const { rolledBack, rollbackFailed, lost, stderr } = next;
      Object.assign(result, { rolledBack, rollbackFailed, lost, stderr, unavailable: true });
      const upkeep = before.upkeep?.taken && !before.upkeep.reacquired ? [SPEC_LOCK_UPKEEP] : [];
      releaseOwnTakes(mainDir, result, [...before.taken, ...upkeep], lockArgs);
    }
  }
  return { result, deferred, own: held };
}

// plan 7009 S9: the pending-approval plans a spec pass is owed, from the plan store, imported
// lazily. Owed = the board's spec-review gate answers non-null
// (build-index-lib specReviewGateCode: 'stub' or 'provenance'; plan 7009 review round 3).
// `readSnapshot` is the test seam for plan-store-ref's readPlanSnapshot. → plan ids.
export async function listPendingStubs(mainDir, { readSnapshot } = {}) {
  const read = readSnapshot ?? (await import('./plan-store-ref.mjs')).readPlanSnapshot;
  const { specReviewGateCode } = await import('./build-index-lib.mjs');
  const scalar = (r, key) => String(r.metadata?.[key] ?? '').trim();
  return read(mainDir)
    .listPlans({ status: 'pending-approval', includeText: false })
    .filter(
      (r) =>
        specReviewGateCode(
          scalar(r, 'stage'),
          scalar(r, 'specReview'),
          scalar(r, 'specReviewBy'),
        ) !== null,
    )
    .map((r) => r.id);
}

/**
 * The CLI. `argv` is the argument list after the script path. Options are test seams: `env`
 * (session identity, COORD_ACCOUNT), `mainDir` (else resolveMain()), `gitImpl` (ref-lease's
 * seam), `nowMs`, `readPlanSnapshot` (plan-store-ref's reader), `out` / `err`
 * (line writers).
 * Returns the exit code.
 */
export async function main(argv = process.argv.slice(2), opts = {}) {
  const err = opts.err ?? ((s) => console.error(s));
  try {
    return await runCli(argv, { ...opts, err });
  } catch (e) {
    err(`spec-sweep-lock: ${e.message}`);
    return 2;
  }
}

async function runCli(argv, opts) {
  const { env = process.env, gitImpl, nowMs = Date.now(), err } = opts;
  const out = opts.out ?? ((s) => console.log(s));
  const { cmd, flags, positionals } = parseFlags(argv, {
    label: 'spec-sweep-lock',
    subcommand: true,
    value: ['plans', 'run', 'ttl-minutes', 'account', 'sha', 'ref'],
    boolean: ['pending', 'upkeep', 'force', 'fold'],
  });
  const usage = (what) => {
    err(`spec-sweep-lock: ${what}`);
    return 2;
  };
  const oldShape = () => usage(PER_PLAN_FORM);
  if (flags.sha !== undefined || flags.ref !== undefined) return oldShape();
  if (positionals?.length)
    return usage(`unexpected argument "${positionals[0]}"; ${PER_PLAN_FORM}`);
  if (!['acquire', 'renew', 'release', 'status'].includes(cmd)) {
    return usage('unknown command (use acquire | renew | release | status)');
  }
  if (flags.fold && (cmd !== 'acquire' || flags.plans === undefined || flags.pending)) {
    return usage('--fold requires acquire --plans and cannot be used with --pending');
  }
  if (cmd === 'acquire' && flags.plans === undefined && !flags.pending && !flags.upkeep) {
    return oldShape();
  }
  if (cmd === 'renew' && flags.plans !== undefined) return oldShape();

  let ttlMinutes;
  if (flags['ttl-minutes'] !== undefined) {
    ttlMinutes = Number(flags['ttl-minutes']);
    // No floor (plan 5741 task 5): the TTL is the HOLDER's own, so a small one can only make the
    // caller's own lock expire early, never a sibling's look stale.
    if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0) {
      return usage(`invalid --ttl-minutes "${flags['ttl-minutes']}" (must be a number > 0)`);
    }
  }
  const plans = flags.plans !== undefined ? parsePlanList(flags.plans) : null;
  if (plans && flags.pending) return usage('--plans and --pending are alternatives; give one');
  const named = [...(plans ?? []), ...(flags.upkeep ? [SPEC_LOCK_UPKEEP] : [])];
  const mainDir = opts.mainDir ?? resolveMain();
  const emit = (obj) => out(JSON.stringify(obj));

  if (cmd === 'acquire') {
    const { run } = resolveRunId({ run: flags.run, env });
    const readSnapshot = async () => {
      const read = opts.readPlanSnapshot ?? (await import('./plan-store-ref.mjs')).readPlanSnapshot;
      return read(mainDir);
    };
    const readPending = async () => {
      const current = await readSnapshot();
      const stubs = await listPendingStubs(mainDir, { readSnapshot: () => current });
      const ids = stubs.map((x) => canonicalPlanId(x)).filter((x) => x && x !== '0');
      return { snapshot: current, requested: [...new Set(ids)] };
    };
    let snapshot;
    let requested = plans ?? [];
    if (flags.pending) ({ snapshot, requested } = await readPending());

    const drafts = [];
    if (plans) {
      const { DRAFTS_FOLDER } = await import('./build-index-lib.mjs');
      try {
        snapshot = await readSnapshot();
      } catch (error) {
        err(
          'spec-sweep-lock: WARN could not check for drafts (' + error.message + '). Continuing.',
        );
      }
      if (snapshot) {
        const ids = new Set(
          snapshot
            .listPlans({ status: DRAFTS_FOLDER, includeText: false })
            .filter((r) => r.statusFolder === DRAFTS_FOLDER)
            .map((r) => canonicalPlanId(r.id)),
        );
        requested = requested.filter((id) => {
          if (!ids.has(id)) return true;
          drafts.push(id);
          err('spec-sweep-lock: plan ' + id + ' is still being discussed. Skipping it.');
          return false;
        });
      }
    }
    let subjects = [...requested, ...(flags.upkeep ? [SPEC_LOCK_UPKEEP] : [])];
    const heldByOthers = new Map();
    const planAcquire = Boolean(flags.pending || plans);
    let deferred = [];
    let own = new Set();
    let picked = [];
    if (planAcquire && !flags.fold) {
      const wanted = new Set(requested);
      const live = livePlanLocks(mainDir, { run, nowMs, gitImpl });
      own = live.own;
      for (const [id, brief] of live.others) if (wanted.has(id)) heldByOthers.set(id, brief);

      const candidates = requested.filter((id) => !own.has(id) && !heldByOthers.has(id));
      const take = await pickWithinCap(mainDir, candidates, own, snapshot);
      picked = take;
      deferred = candidates.filter((id) => !take.includes(id)).sort(bySubject);
      if (deferred.length && take.length === 0) {
        err(`spec-sweep-lock: run ${run} holds ${own.size} plans; ${deferred.length} deferred`);
      }
      subjects = [...take, ...requested.filter((id) => own.has(id))];
      if (flags.upkeep) subjects.push(SPEC_LOCK_UPKEEP);
    }
    if (requested.length === 0 && !flags.upkeep) {
      err('spec-sweep-lock: nothing to acquire (no pending-approval stub)');
    }
    const lockArgs = {
      run,
      account: flags.account || env.COORD_ACCOUNT || hostname(),
      ttlMinutes: ttlMinutes ?? DEFAULT_TTL_MINUTES,
      nowMs,
      host: hostname(),
      gitImpl,
    };
    let r = acquireLocks(mainDir, { ...lockArgs, subjects });
    if (flags.pending) {
      const state = { result: r, picked, deferred, own, readPending, lockArgs, err };
      ({ result: r, deferred, own } = await refillLostPick(mainDir, state));
    }
    const { stderr, unavailable, tookOver, ...shown } = r;
    if (tookOver.length) {
      err(`spec-sweep-lock: took over stale lock(s) ${tookOver.map((x) => x.id).join(',')}`);
    }
    for (const h of r.heldByOthers) heldByOthers.set(h.id, h);
    shown.heldByOthers = [...heldByOthers.values()].sort((a, b) => bySubject(a.id, b.id));
    if (plans) shown.drafts = drafts;
    if (planAcquire) shown.deferred = deferred;
    if (flags.pending) {
      const dropped = new Set([...(r.rolledBack ?? []), ...(r.lost ?? []), SPEC_LOCK_UPKEEP]);
      const live = [...own, ...r.taken, ...r.reacquired, ...(r.rollbackFailed ?? [])];
      shown.holds = new Set(live.filter((id) => !dropped.has(id))).size;
    }
    for (const h of shown.heldByOthers) {
      err(
        `spec-sweep-lock: plan ${h.id} is held by run ${h.run} (${h.account}, since ${h.started})`,
      );
    }
    if (unavailable) {
      const held = [...r.reacquired, ...r.rollbackFailed];
      err(
        'spec-sweep-lock: locking UNAVAILABLE (a push failed for a non-contention reason, likely ' +
          'a proxy-only sandbox without the configured PAT). Proceed UNLOCKED and say so' +
          (held.length
            ? `; this run still holds ${held.join(',')}, so those briefs say Lock: run=${run}`
            : '') +
          `.\n${stderr}`,
      );
      emit({ ...shown, unavailable: true });
      return 4;
    }
    emit(shown);
    const any = r.taken.length + r.reacquired.length > 0 || r.upkeep?.taken === true;
    return any ? 0 : 3;
  }

  if (cmd === 'renew') {
    if (flags.run === undefined) return usage(`renew needs --run <id>; ${PER_PLAN_FORM}`);
    const { run } = resolveRunId({ run: flags.run, env });
    const r = renewLocks(mainDir, { run, ttlMinutes, nowMs, gitImpl });
    const { stderr, unavailable, ...shown } = r;
    if (r.lost.length) err(`spec-sweep-lock: run ${run} no longer holds ${r.lost.join(',')}`);
    if (unavailable) {
      err(`spec-sweep-lock: renew push failed:\n${stderr}`);
      emit({ ...shown, unavailable: true });
      return 4;
    }
    emit(shown);
    if (r.renewed.length === 0) {
      err(`spec-sweep-lock: run ${run} holds no live lock; run acquire once`);
      return 3;
    }
    return 0;
  }

  if (cmd === 'release') {
    if (flags.force && named.length === 0) {
      return usage('release --force names its locks (--plans <ids> and/or --upkeep)');
    }
    if (!flags.force && flags.run === undefined) {
      return usage(`release needs --run <id> (or --plans <ids> --force); ${PER_PLAN_FORM}`);
    }
    const run = flags.run !== undefined ? resolveRunId({ run: flags.run, env }).run : null;
    const r = releaseLocks(mainDir, {
      run,
      subjects: named.length ? named : undefined,
      force: flags.force === true,
      gitImpl,
    });
    const { stderr, unavailable, ...shown } = r;
    for (const h of r.notHolder) {
      err(`spec-sweep-lock: NOT released ${h.id}: held by run ${h.run}, not ${run}; left intact`);
    }
    if (unavailable) {
      err(`spec-sweep-lock: release push failed:\n${stderr}`);
      emit({ ...shown, unavailable: true });
      return 4;
    }
    emit(shown);
    return 0;
  }

  // status
  const { run } = resolveRunId({ run: flags.run, env, random: false });
  emit({
    run,
    ...lockStatus(mainDir, { subjects: named.length ? named : undefined, nowMs, gitImpl }),
  });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
