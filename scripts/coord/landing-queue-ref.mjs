#!/usr/bin/env node
// scripts/coord/landing-queue-ref.mjs (plan 3973)
// The landing-queue DOCUMENT's transport: the whole `landing-queue.md` lives as the one file in
// the tree of a commit chain on the coord ref `refs/heads/coord/landing-queue`, written by CAS
// (compare-and-swap) push. Sibling of queue-heartbeat-ref.mjs, which owns the per-slug liveness
// stamp on `refs/heads/coord/queue-heartbeat/<slug>`.
//
// WHY CAS AND NOT THE HEARTBEAT'S FORCE PUSH. The heartbeat ref has ONE writer per slug, so
// last-write-wins is correct there. The queue doc has MANY writers (every session's verbs), and
// a forced push would silently drop a sibling's enqueue that landed between our read and our
// write. So the write is the claim-CAS shape from claim-plan.mjs `acquireRef`: build a commit
// whose PARENT is the tip we read, push it NON-force; a rejected non-fast-forward means a rival
// wrote first — re-read, re-run the transform, retry (bounded). Exactly one writer wins each
// round, and the loser's transform re-runs against the winner's doc, which is what makes
// concurrent enqueues commute into FIFO push order (the same property coordWrite's rebase-retry
// gave the master-doc transport).
//
// THE LOCAL VIEW (plan 3973 D1) is the ordinary remote-tracking ref
// `refs/remotes/origin/coord/landing-queue`, never a local branch: a plain `git fetch origin`
// with the default refspec refreshes it for free, and the explicit refspec below refreshes it in
// a single-branch clone (a cloud sandbox). Readers that must not pay a fetch per call (the
// redgreen statusline poller, session-priority's spawn hot path) read that ref as-is.
//
// TRI-STATE READS (plan 3973 D3, the plan-3459 rule): ABSENT is data (no queue yet — the ref has
// never been written), FAULT is a refusal (origin unreachable, an unreadable object). The two
// must never collapse: a fetch failure read as "empty queue" would let a displacement verb
// judge a queue it never saw. `readQueueRef` proves ABSENT only by an `ls-remote` that succeeds
// and lists nothing (fetch mode) or by a missing local tracking ref (no-fetch mode).
//
// FAIL-SAFE DIRECTIONS mirror queue-heartbeat-ref.mjs: a write that cannot land THROWS (a verb
// must never report success over a dropped write); a read that cannot be trusted reports a
// fault the caller must honour, never a synthesized empty doc presented as the queue.
//
// OBJECT CHURN: one blob + one tree + one commit per write, all reachable from the ref's tip
// chain, so nothing here is a prune candidate; the chain itself is the queue's history
// (`git log refs/remotes/origin/coord/landing-queue`), which measure-land-duration.mjs mines
// for the post-cut-over enqueue/dequeue markers (plan 3973 D5).

import {
  git as coordGit,
  gitWithLockRetry,
  errText,
  sleepSync,
  lsRemoteTimed,
} from './coord-git.mjs';
// coord-refs.mjs is the ONE authority for coordination ref names (plan 3756) — never hand-build.
import { coordRef, COORD_PREFIX } from './coord-refs.mjs';
import { classifyPushResult } from './claim-plan-lib.mjs';
import { initialQueueDoc, parseQueue } from './landing-queue-lib.mjs';

/** The queue document's ref on origin (branch-shaped: the proxy-safe namespace, plan 3756). */
export const QUEUE_REF = coordRef('landing-queue');
/** The local remote-tracking view of QUEUE_REF (plan 3973 D1). */
export const QUEUE_REF_LOCAL = `refs/remotes/origin/${QUEUE_REF.slice('refs/heads/'.length)}`;
/** The explicit, forced fetch refspec — forced so a single-branch clone still tracks it. */
export const QUEUE_FETCH_REFSPEC = `+${QUEUE_REF}:${QUEUE_REF_LOCAL}`;
/**
 * The file name inside the ref's tree. This module is the ONLY one that knows it: every reader
 * goes through `readQueueDoc` below, every writer through `mutateQueueRef`.
 */
export const QUEUE_DOC_NAME = 'landing-queue.md';
/** The CAS retry budget (plan 3973 D2: bounded, ~150 doc writes/day so contention is rare). */
export const QUEUE_CAS_ATTEMPTS = 12;
/** The `Queue-Attempt:` trailer every ref commit carries — T4 counts collisions from it. */
export const QUEUE_ATTEMPT_TRAILER = 'Queue-Attempt';

// Plan bodies reach `refs/heads/*` through the cloud proxy; this ref rides the same namespace.
if (!QUEUE_REF.startsWith(COORD_PREFIX)) {
  throw new Error(`landing-queue-ref: ${QUEUE_REF} is outside the coord namespace`);
}

const HUSKY0 = { HUSKY: '0' }; // a ref push carries no branch diff → no hook battery
// Probes whose FAILURE is an expected answer (a fetch of a not-yet-existing ref, a show of an
// absent path) must not spray git's `fatal:` line onto the caller's stderr — execFileSync
// inherits stderr unless told otherwise, and the error object carries the text anyway.
const QUIET = { stdio: ['ignore', 'pipe', 'pipe'] };
// git's "this ref must not exist" sentinel for an `update-ref <ref> <new> <old>` CAS.
const ZERO_OID = '0'.repeat(40);
// `git ls-remote` output `<sha>\t<ref>` → the sha, or null on empty output.
function shaFromLsRemote(out) {
  const line = String(out || '')
    .split('\n')
    .find((l) => l.trim());
  return line ? line.split('\t')[0].trim() || null : null;
}

// The fetch of the queue ref by explicit refspec, in the SAME round trip as `master` (plan 3973
// review round 3, keys da94f5 / 61f4ff): origin/master is the other side of the D4 divergence
// comparison and the seed view for an absent ref, and fetching only the refspec left that side
// at whatever this checkout last saw — so a master-side old-code write that landed since could
// pass the guard unseen. `{ ok, masterFetched }` or `{ ok: false, error, masterFetched }` — a
// missing remote ref ALSO fails the fetch (`couldn't find remote ref`), so a failure here is not
// yet a fault; `readQueueRef` disambiguates with ls-remote.
export function fetchQueueRef(mainDir, { gitImpl = coordGit } = {}) {
  try {
    gitWithLockRetry(mainDir, ['fetch', '--quiet', 'origin', 'master', QUEUE_FETCH_REFSPEC], {
      _git: gitImpl,
      ...QUIET,
    });
    return { ok: true, masterFetched: true };
  } catch (error) {
    // A named refspec whose remote ref does not exist fails the WHOLE fetch, master included —
    // the normal pre-cut-over state, where the master doc IS the live queue. Fetch it on its own
    // (the same fallback redgreen's freshCoordDoc takes) rather than hand the accessor a master
    // snapshot of unknown age and call the read freshened.
    let masterFetched = false;
    try {
      gitWithLockRetry(mainDir, ['fetch', '--quiet', 'origin', 'master'], {
        _git: gitImpl,
        ...QUIET,
      });
      masterFetched = true;
    } catch {
      /* origin unreachable — the caller's `fetched: false` says the doc may be stale */
    }
    return { ok: false, error, masterFetched };
  }
}

// Does the ref exist on ORIGIN? Tri-state, because "ls-remote failed" and "ls-remote listed
// nothing" are the two answers this module must never confuse (plan 3973 D3).
export function lsRemoteQueueRef(mainDir, { gitImpl = coordGit } = {}) {
  let out;
  try {
    // plan 1475's shared, 5s-capped helper (the same one every claim read goes through), not a
    // private `ls-remote` with its own timeout: a proxy that hangs must fail this read fast, and
    // a future fix to that cap must reach the queue too (plan 3973 review, key 87557c).
    out = lsRemoteTimed(mainDir, QUEUE_REF, { _git: gitImpl });
  } catch (error) {
    return { state: 'fault', error };
  }
  const sha = shaFromLsRemote(out);
  return sha ? { state: 'present', sha } : { state: 'absent' };
}

// A FAILED fetch of the queue ref, classified. This is the ONE place that decision lives,
// because a fetch fails IDENTICALLY for the two answers this module must never confuse: origin
// has no such ref (data: ABSENT — `fatal: couldn't find remote ref …`, the normal pre-cut-over
// state) and origin could not be reached (a FAULT). `ls-remote` is the arbiter, exactly as the
// tri-state rule in the header requires — an absence is PROVEN, never inferred from the failed
// fetch alone (plan 3973 review round 2, keys c0bd5b / ad2818 / b03ae5 / 07876e / f19b59 / ebcc3e).
function classifyFailedFetch(mainDir, fetchError, { gitImpl = coordGit, masterFetched = false }) {
  const ls = lsRemoteQueueRef(mainDir, { gitImpl });
  if (ls.state === 'absent') {
    // Origin is the authority: a stale local tracking ref (a ref origin no longer has) must not
    // resurrect a queue nobody else can see. Best-effort; a failure here only costs a later
    // bootstrap its first attempt. A no-op when nothing is tracked locally.
    try {
      gitImpl(mainDir, ['update-ref', '-d', QUEUE_REF_LOCAL], QUIET);
    } catch {
      /* nothing local to drop */
    }
    return { state: 'absent', fetched: true, masterFetched };
  }
  // ls-remote faulted, or it lists the ref while the fetch of it failed (transient): either way
  // this run did not get a trustworthy view.
  return { state: 'fault', error: fetchError, fetchFailed: true, masterFetched };
}

// The LOCAL tracking ref's tip, without a fetch: `for-each-ref` prints nothing (exit 0) for a
// missing ref and throws only on a genuine fault — the same reason the pinned snapshot in
// landing-queue.mjs probes with `ls-tree` rather than `show`.
function readLocalQueueTip(mainDir, { gitImpl = coordGit } = {}) {
  let out;
  try {
    out = gitImpl(mainDir, ['for-each-ref', '--format=%(objectname)', QUEUE_REF_LOCAL]);
  } catch (error) {
    return { state: 'fault', error };
  }
  const sha = String(out || '').trim();
  // `local: true` marks an absence proven only by THIS checkout's tracking ref — a single-branch
  // clone that never fetched the coord ref looks exactly like an empty queue here (plan 3973
  // review, key 81b940). Callers that must not mistake the two ask for `fetchIfAbsent` below.
  return sha ? { state: 'present', sha } : { state: 'absent', local: true };
}

// The doc at a given ref commit. A failure here is unambiguously a fault: the sha came from a
// ref that exists, so the path is known present. Exported for the history miners
// (measure-land-duration.mjs, plan 3973 D5) so nothing outside this module spells the file name.
export function readDocAtSha(mainDir, sha, { gitImpl = coordGit } = {}) {
  try {
    return { state: 'present', doc: gitImpl(mainDir, ['show', `${sha}:${QUEUE_DOC_NAME}`]), sha };
  } catch (error) {
    return { state: 'fault', error, sha };
  }
}

// Read the queue document from the ref. Tri-state:
//   { state: 'present', doc, sha }   the doc at the ref tip (the local tracking ref, freshened
//                                    first when `fetch` is true)
//   { state: 'absent' }              proven: ls-remote lists no such ref (fetch mode, and after a
//                                    `fetchIfAbsent` fetch that failed), or the local tracking
//                                    ref does not exist (no-fetch mode — then `local: true`,
//                                    because this checkout may simply never have fetched the ref;
//                                    `fetchIfAbsent` turns that into one explicit fetch before
//                                    the answer is believed)
//   { state: 'fault', error, fetchFailed, unverifiedLocalAbsence }
//                                    the ref could not be read — a failed fetch AND ls-remote
//                                    (fetchFailed: true; `unverifiedLocalAbsence: true` when that
//                                    happened under `fetchIfAbsent`, i.e. the local absence could
//                                    not be proven either way), or an unreadable object. Callers
//                                    that displace a head MUST refuse on this; reporters may
//                                    degrade to the cached local tip via
//                                    `readQueueRef(…, { fetch: false })`.
// `fetched: true` rides on any result this call actually refreshed (or authoritatively probed)
// from origin — the accessor below turns it into its own `fetched` field, so a no-fetch reader
// cannot present a cached tracking ref as a freshened one.
export function readQueueRef(
  mainDir,
  { fetch = true, fetchIfAbsent = false, gitImpl = coordGit } = {},
) {
  let fetched = false;
  // Whether THIS read refreshed origin/master too (the combined fetch above, or its master-only
  // fallback). The master doc is a second document with its own freshness, and the accessor
  // reports it separately so a master-sourced doc cannot ride the ref's `fetched` flag.
  let masterFetched = false;
  if (fetch) {
    const f = fetchQueueRef(mainDir, { gitImpl });
    masterFetched = f.masterFetched === true;
    if (!f.ok) return classifyFailedFetch(mainDir, f.error, { gitImpl, masterFetched });
    fetched = true;
  }
  let tip = readLocalQueueTip(mainDir, { gitImpl });
  if (!fetch && fetchIfAbsent && tip.state === 'absent') {
    // A MISSING tracking ref is not a proven empty queue — it is "this checkout has never seen
    // the ref" (a single-branch clone, a fresh sandbox). The no-fetch readers that would act on
    // "not queued" (the spawn scheduler, the close-out) pay ONE fetch here rather than believe
    // it. And when that fetch FAILS the absence is still unproven, so it goes through the same
    // arbiter every other fetch failure does: origin saying "no such ref" makes the absence real,
    // anything else is a FAULT the caller must honour — returning the unproven local absence as
    // data is what hid a live landing head from the spawn scheduler and the close light.
    const f = fetchQueueRef(mainDir, { gitImpl });
    masterFetched = f.masterFetched === true;
    if (!f.ok) {
      const c = classifyFailedFetch(mainDir, f.error, { gitImpl, masterFetched });
      return c.state === 'fault' ? { ...c, unverifiedLocalAbsence: true } : c;
    }
    fetched = true;
    tip = readLocalQueueTip(mainDir, { gitImpl });
  }
  if (tip.state !== 'present') return fetched ? { ...tip, fetched, masterFetched } : tip;
  return { ...readDocAtSha(mainDir, tip.sha, { gitImpl }), fetched, masterFetched };
}

// A queue document that does not PARSE is a fault, never an empty queue (plan 3973 review round
// 2, key fb32a3): with the master doc tombstoned the D4 comparison never runs, so nothing else
// looks at the text — a reader would judge a queue it could not read and a writer would overwrite
// it. The one-line heal is to inspect the document and push a repaired one.
const queueDocFault = (error, where, inspect) =>
  Object.assign(
    new Error(
      `landing-queue-ref: ${where} could not be read as a queue table (` +
        `${String(error?.message ?? error).trim()}) — a malformed queue doc is a fault, never an ` +
        `empty queue, so this read refuses. Inspect it with \`${inspect}\` and heal it.`,
    ),
    { cause: error },
  );

export function validateQueueDoc(doc, where, inspect) {
  let parsed;
  try {
    parsed = parseQueue(doc);
  } catch (error) {
    return { parsed: null, fault: queueDocFault(error, where, inspect) };
  }
  if (!parsed.sawHeader) {
    return {
      parsed: null,
      fault: queueDocFault(
        new Error('the QUEUE region carries no table header row'),
        where,
        inspect,
      ),
    };
  }
  return { parsed, fault: null };
}

// The synthesized-empty answer every unreadable branch returns: a doc that PARSES (so no caller
// crashes on it) with `source` saying it is empty because nothing could be read.
// Derived THROUGH parseQueue rather than hand-built (plan 3973 review round 4, key e963b1): an
// unreadable read must hand back exactly the parse a genuinely empty queue gives, and a future
// parser field would otherwise appear on one of the two and not the other.
const EMPTY_PARSE = parseQueue(initialQueueDoc());
const unreadable = (fault, { fetched = false } = {}) => ({
  doc: initialQueueDoc(),
  parsed: EMPTY_PARSE,
  sha: null,
  source: 'none',
  fetched,
  fault,
});

export function readQueueDoc(
  mainDir,
  { fetch = true, fetchIfAbsent = false, gitImpl = coordGit } = {},
) {
  const r = readQueueRef(mainDir, { fetch, fetchIfAbsent, gitImpl });
  // What the READ actually did, not what was asked for: a `fetch: false` reader that took the
  // `fetchIfAbsent` fetch did freshen the ref, and one that did not is looking at a tracking ref
  // of unknown age. The statusline keys its "may be stale" marking off exactly this.
  const freshened = r.fetched === true;
  let parsed = null;
  if (r.state === 'fault' && r.fetchFailed) {
    // Degrade to the cached tracking ref for the doc, but say the fetch failed: a reporter shows
    // the last-known queue, a displacing verb refuses on `fetched: false`. The cached text gets
    // the SAME validation the fetched one does — a malformed doc that happened to be cached is
    // no more an empty queue than a malformed doc that was just fetched.
    const cached = readQueueRef(mainDir, { fetch: false, gitImpl });
    if (cached.state === 'present') {
      const v = validateQueueDoc(
        cached.doc,
        `the cached queue document on ${QUEUE_REF_LOCAL}` +
          `${cached.sha ? ` (${String(cached.sha).slice(0, 10)})` : ''}`,
        `git show ${cached.sha ?? QUEUE_REF_LOCAL}:${QUEUE_DOC_NAME}`,
      );
      if (v.fault) return unreadable(v.fault);
      return {
        doc: cached.doc,
        parsed: v.parsed,
        sha: cached.sha,
        source: 'ref-cached',
        fetched: false,
        fault: null,
      };
    }
    return unreadable(r.error);
  }
  if (r.state === 'fault') {
    return unreadable(r.error, { fetched: freshened });
  }
  if (r.state === 'present') {
    const v = validateQueueDoc(
      r.doc,
      `the queue document on ${QUEUE_REF}${r.sha ? ` (${String(r.sha).slice(0, 10)})` : ''}`,
      `git show ${r.sha ?? QUEUE_REF}:${QUEUE_DOC_NAME}`,
    );
    if (v.fault) return unreadable(v.fault, { fetched: freshened });
    parsed = v.parsed;
  }
  if (r.state === 'absent') {
    return {
      doc: initialQueueDoc(),
      parsed: EMPTY_PARSE,
      sha: null,
      source: 'empty',
      fetched: freshened,
      fault: null,
    };
  }
  return { doc: r.doc, parsed, sha: r.sha, source: 'ref', fetched: freshened, fault: null };
}

// ── Writes ──────────────────────────────────────────────────────────────────────────────────

// One CAS write: blob → tree → commit (parent = the tip we read, or none for a bootstrap) →
// NON-force push. `{ ok: true, sha }` on a win; `{ ok: false, nonFf: true, error }` when origin
// rejected the push as a non-fast-forward (a rival wrote first — the caller re-reads and
// retries); THROWS on any other push failure (auth, network, a hook) — see the fail-safe above.
export function writeQueueRefCAS(mainDir, { parentSha = null, doc, message, gitImpl = coordGit }) {
  if (typeof doc !== 'string' || !doc) throw new Error('landing-queue-ref: doc must be text');
  const blob = gitImpl(mainDir, ['hash-object', '-w', '--stdin'], { input: doc }).trim();
  const tree = gitImpl(mainDir, ['mktree'], {
    input: `100644 blob ${blob}\t${QUEUE_DOC_NAME}\n`,
  }).trim();
  const args = ['commit-tree', tree, '-m', message];
  if (parentSha) args.splice(2, 0, '-p', parentSha);
  const commit = gitImpl(mainDir, args).trim();
  try {
    // gitWithLockRetry: the push also updates the local tracking ref, and under 5–7 sessions
    // sharing one `.git` that ref-lock can race a sibling's fetch (a transient, retried there).
    // A non-ff rejection is NOT a lock condition, so it surfaces immediately, as required.
    gitWithLockRetry(mainDir, ['push', '--quiet', 'origin', `${commit}:${QUEUE_REF}`], {
      env: HUSKY0,
      _git: gitImpl,
      ...QUIET,
    });
  } catch (error) {
    const r = classifyPushResult({ ok: false, stderr: errText(error) });
    if (r.lost) return { ok: false, nonFf: true, error };
    throw error;
  }
  // A single-branch clone's push does not touch refs/remotes/origin/*; pin the local view to what
  // origin now holds so a no-fetch reader (redgreen, session-priority) sees this write at once.
  // COMPARE-AND-SWAP on the local ref (plan 3973 review, key 58b143): between our push and this
  // line a sibling can fetch a NEWER tip into the same tracking ref (5–7 sessions share one
  // `.git`), and an unconditional set would REWIND the local view over the sibling's write —
  // exactly the stale-doc failure a no-fetch reader cannot detect. Pass the tip we built on as
  // the expected old value (the all-zero oid for a bootstrap: "this ref must not exist yet"), so
  // the update applies only while the local view is still the one we wrote from.
  try {
    gitImpl(mainDir, ['update-ref', QUEUE_REF_LOCAL, commit, parentSha || ZERO_OID], QUIET);
  } catch {
    // Someone else moved it — never force it backwards; re-fetch so the local view ends up at
    // least as new as origin (best effort; the next fetching read refreshes it anyway).
    fetchQueueRef(mainDir, { gitImpl });
  }
  return { ok: true, sha: commit };
}

// The parentless seed for the ABSENT case (plan 3973 D3). A lost race means a sibling seeded
// first: re-read and hand back the winner's view so the caller can re-run its transform on it.
export function bootstrapQueueRef(mainDir, doc, { message, gitImpl = coordGit } = {}) {
  const w = writeQueueRefCAS(mainDir, {
    parentSha: null,
    doc,
    message: message ?? `coord(queue): bootstrap ${QUEUE_REF} (plan 3973)`,
    gitImpl,
  });
  if (w.ok) return { ok: true, sha: w.sha };
  return { ok: false, nonFf: true, winner: readQueueRef(mainDir, { fetch: true, gitImpl }) };
}

// The jittered back-off between CAS attempts (200–800 ms). Injectable so the unit tests do not
// sleep; `Atomics.wait`-based because the whole file family is synchronous.
export function jitteredSleep(sleep = sleepSync) {
  sleep(200 + Math.floor(Math.random() * 600));
}

export function mutateQueueRef(
  mainDir,
  {
    message,
    mutate,
    attempts = QUEUE_CAS_ATTEMPTS,
    gitImpl = coordGit,
    sleep = jitteredSleep,
    commitMessage = (attempt) =>
      `${message}\n\n${QUEUE_ATTEMPT_TRAILER}: ${attempt}\nCoord-Write: landing-queue`,
  },
) {
  if (typeof mutate !== 'function') throw new Error('landing-queue-ref: mutate required');
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const view = readQueueDoc(mainDir, { fetch: true, gitImpl });
    if (view.fault) {
      throw Object.assign(
        new Error(`landing-queue-ref: cannot write the queue — ${view.fault.message}`),
        { cause: view.fault, refusal: true },
      );
    }
    if (!view.fetched) {
      // `fetched` is the freshness of the doc actually returned, so this also catches the
      // pre-cut-over shape where the ref is absent and it was ORIGIN/MASTER's fetch that failed:
      // seeding the ref from a stale master table would drop every waiter added since.
      throw Object.assign(
        new Error(
          `landing-queue-ref: cannot write the queue — the queue document (source ` +
            `${view.source}) could not be fetched from origin, so it may be stale. Fix ` +
            `connectivity to origin and retry.`,
        ),
        { refusal: true },
      );
    }
    const next = mutate(view.doc, { queueSha: view.sha, attempt, source: view.source });
    const doc = next == null ? view.doc : next;
    if (view.sha && doc === view.doc) {
      return { sha: view.sha, attempts: attempt, unchanged: true, bootstrapped: false };
    }
    const w = writeQueueRefCAS(mainDir, {
      parentSha: view.sha,
      doc,
      message: commitMessage(attempt),
      gitImpl,
    });
    if (w.ok) {
      return { sha: w.sha, attempts: attempt, unchanged: false, bootstrapped: !view.sha };
    }
    last = w.error;
    if (attempt < attempts) sleep();
  }
  const err = new Error(
    `landing-queue-ref: ${QUEUE_REF} contended after ${attempts} attempts (every CAS push was ` +
      `rejected non-fast-forward) — a sibling is writing the queue faster than this session can ` +
      `re-read it; retry.`,
  );
  err.cause = last;
  throw err;
}
