// scripts/coord/ref-lease.mjs — the ONE module that reads, acquires and releases a plan's
// claim ref (plan 5741 task 1, guard audit 2026-10-27 rank 28).
//
// Before this module the claim ref had three hand-rolled writers: claim-plan's `acquireRef` and
// `releaseOwnClaimRef`, and release-claim's tombstone/delete pair. Each carried its own copy of
// the lease (a tombstone parented on the exact claim commit, or a `--force-with-lease` delete),
// and claim-plan could not call release-claim without closing an import cycle (release-claim
// imported `readHolder` from claim-plan). Every claim-ref push now lives here, and both of those
// modules import from this one; this module imports neither of them.
//
// The three verbs:
//
//   acquire(mainDir, { planId, message })        CAS acquire: a parentless push, or a
//                                                fast-forward over a tombstone. Exactly one
//                                                concurrent caller wins.
//   releaseExpected(mainDir, { planId, expectedSha, tip? })
//                                                release ONLY while the claim is `expectedSha`
//                                                (its tombstone parents on `tip` when given).
//                                                A moved tip reports the live holder and never
//                                                releases it: a caller that wants to release a
//                                                fresh holder must read it, judge it, and call
//                                                again with that sha.
//   readLease(mainDir, planId)                   the tip of the claim ref, tombstone or not,
//                                                with `held` and the parsed holder.
//
// plan 5741 task 5 (decision S2): the same CAS keyed by a FULL ref name, for a lease that is not
// a plan claim: `acquireRefLease`, `releaseRefLease` and `readRefTip`, and (plan 7009 Design 4)
// `pushLeasesAtomic`, the one multi-ref atomic push `acquireAll` and the per-plan spec-pass locks
// share (see "Ref-generic leases" below). Every coordination-lease push lives here.
//
// Leaf rule (docs/coord/scripts-layout.md): imports stay inside scripts/coord/.

import { hostname } from 'node:os';
import {
  git,
  gitWithLockRetry,
  errText,
  isNonFastForward,
  readRemoteRefCommit,
  lsRemoteTimed,
  derivedReadTimeoutMs,
} from './coord-git.mjs';
import {
  refForPlan,
  planIdOf,
  classifyPushResult,
  parseClaimMessage,
  buildClaimEventMessage,
  CLAIM_STATE_FIELDS,
  claimState,
  claimStateAt,
} from './claim-plan-lib.mjs';
import {
  claimIsHeld,
  claimRefCandidates,
  legacyClaimRef,
  buildTombstoneMessage,
  commitOnEmptyTree,
  planIdFromClaimRef,
  CLAIM_PREFIX,
} from './coord-refs.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';

const HUSKY0 = { ...process.env, HUSKY: '0' }; // ref pushes carry no branch diff → no hook

// The two halves of every lease write in this module: mint a message-only commit (parentless,
// or parented on the tip the caller judged), then push it NON-FORCE. Non-force is the whole CAS:
// a parentless commit lands only while the ref is absent, a child only while its parent is the tip.
function mintCommit(mainDir, gitImpl, { parent = null, message }) {
  return commitOnEmptyTree((args, input) => gitImpl(mainDir, args, { input }), {
    parent: parent || undefined,
    message,
  });
}

function pushCommit(mainDir, ref, commit, gitImpl) {
  gitImpl(mainDir, ['push', 'origin', `${commit}:${ref}`], { env: HUSKY0 });
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

// The `readRemoteRefCommit` shape against an injected git (the test seam acquire uses).
function readRemoteRefCommitWith(mainDir, ref, gitImpl) {
  const ls = gitImpl(mainDir, ['ls-remote', 'origin', ref]).trim();
  if (!ls) return null;
  const sha = ls.split('\t')[0];
  try {
    gitImpl(mainDir, ['fetch', '--quiet', 'origin', ref], { env: HUSKY0 });
    const raw = gitImpl(mainDir, ['cat-file', 'commit', sha]);
    const i = raw.indexOf('\n\n');
    return { sha, body: i === -1 ? '' : raw.slice(i + 2) };
  } catch (e) {
    if (!gitImpl(mainDir, ['ls-remote', 'origin', ref]).trim()) return null; // released mid-read
    throw e;
  }
}

// plan 3756: the tip of a plan's claim ref, tombstone or not, plus the ref it was found on. The
// unfiltered twin of `readHolder` below — for the readers that deliberately want to see a
// RELEASED claim (the reap chore; reconcile-board's orphan report, which would otherwise invite
// an operator to force-release a ref nobody holds).
export function readClaimRefTip(mainDir, planId, { gitImpl } = {}) {
  const read = gitImpl
    ? (ref) => readRemoteRefCommitWith(mainDir, ref, gitImpl)
    : (ref) => readRemoteRefCommit(mainDir, ref);
  for (const ref of claimRefCandidates(planId)) {
    const h = read(ref);
    if (h) return { ...h, ref };
  }
  return null;
}

// The lease as one value: `{ sha, body, ref, held, holder }`, or null when no claim ref exists.
// `held` is the plan-3756 rule (a ref is held unless its tip is a tombstone); `holder` is the
// parsed key=value metadata, which a tombstone also carries (it records who released it).
//
// plan 5741 task 4: `sha` is the CLAIM's identity, `tip` the ref's tip. They differ once an event
// commit sits on the claim (see claimView). `fields` is the claim's typed state.
export function readLease(mainDir, planId, { gitImpl } = {}) {
  const tip = readClaimRefTip(mainDir, planId, { gitImpl });
  if (!tip) return null;
  return claimView(tip);
}

// One tip read → the lease shape every reader shares. A held tip that is an EVENT commit names
// its claim in `claim=`; that sha, not the event's, is the lease's identity, so an event appended
// after a caller judged the claim never reads to it as a different holder. An event that names
// no readable claim sha keeps the tip's own sha: the conservative answer, since every lease
// against it then refuses rather than releasing something it did not judge.
export function claimView(tip) {
  const held = claimIsHeld(tip.body);
  const holder = parseClaimMessage(tip.body);
  const sha = held && holder?.event && holder.claimSha ? holder.claimSha : tip.sha;
  return { ...tip, sha, tip: tip.sha, held, holder, fields: holder?.fields ?? {} };
}

// Read the current holder of a plan's claim ref (for "taken by…" reporting). null if unheld.
// plan 3756: this is the seam that keeps the tombstone from leaking into every reader.
//
// Across the spine, "readHolder returned non-null" IS "the plan is held" — claimStatus,
// releaseClaim, the edit-plan/move-plan claimed-by-another gates, cut-worktree --adopt,
// post-checkout-claim-guard. Under tombstone release the ref still EXISTS after a release, so
// answering from existence alone would report every released plan as claimed. Filtering HERE
// makes all of those sites correct unchanged, and makes it impossible to half-apply the rule.
//
// (Plan 5364: it no longer walks the pre-flip `refs/claims/<id>` namespace; origin holds none.)
//
// plan 5741 task 4: the returned `sha` is the claim's identity and `tip` the ref's tip (claimView).
export function readHolder(mainDir, planId) {
  for (const ref of claimRefCandidates(planId)) {
    const h = readRemoteRefCommit(mainDir, ref);
    if (!h) continue;
    if (!claimIsHeld(h.body)) continue; // a tombstone means released, i.e. NOT held
    const { sha, tip, body } = claimView({ ...h, ref });
    return { sha, tip, body, ref };
  }
  return null;
}

// plan 3756: every plan currently HELD on origin, as { '<id>': { sha, ref, body } }.
//
// The sweep readers (reconcile-board, the boards, wake-stalls) used to answer "who is holding
// what?" from `ls-remote` alone, because a claim ref EXISTING was the same statement as a plan
// being held. Under tombstone release that stopped being true, and `ls-remote` reports only
// names and shas — it cannot tell a live claim from a released one. Every one of those readers
// would report released plans as claimed, which in the boards' case means an operator staring
// at plans nobody is working.
//
// So this resolves the tips, in ONE extra network call for the whole namespace rather than a
// fetch per ref: mirror the claim namespace into a private remote-tracking snapshot, then read
// every subject locally with a single `for-each-ref`. (The legacy `refs/claims/*` read that used
// to follow was retired in plan 5364: origin holds none.)
//
// `subject` is git's FOLDED one-line rendering of the claim commit, not its body — enough to
// tell held from released, but not to parse the holder's session/host/iso off. A caller that
// needs those reads the one ref it cares about through `readHolder`/`readClaimRefTip`; making
// this sweep return full bodies would cost a cat-file per ref and undo the point of it.
//
// The snapshot refs are `refs/remotes/claim-snapshot/*`, deliberately not under
// `refs/remotes/origin/` — a sweep must never disturb the tracking refs real branch tooling
// reads, and `--prune` here would then be dangerous rather than merely tidy.
const CLAIM_SNAPSHOT_PREFIX = 'refs/remotes/claim-snapshot/';
// plan 6083: the sweep's refspec, exported so a writer can carry it in the ONE fetch it already
// makes (with `--prune`) and then read the claims with `fetch: false`.
export const CLAIM_SNAPSHOT_REFSPEC = `+${CLAIM_PREFIX}*:${CLAIM_SNAPSHOT_PREFIX}*`;
export function heldClaimsMap(
  mainDir,
  {
    _git = git,
    includeReleased = false,
    includePayload = false,
    releasedState = false,
    fetch = true,
  } = {},
) {
  const held = {};
  try {
    // plan 6083: two sessions sweeping at once write the SAME local snapshot refs, and git then
    // fails one of them with `fetching ref … failed: incorrect old value provided` (seen
    // 2026-11-13 ending a move-plan). That is contention on the shared .git, not a failed read:
    // the shared ref-race classifier retries it, and any other failure surfaces at once.
    if (fetch)
      gitWithLockRetry(
        mainDir,
        ['fetch', '--quiet', '--prune', 'origin', CLAIM_SNAPSHOT_REFSPEC],
        // plan 4087 T2: capped like every other claim read, at the ONE derived cap (see
        // derivedReadTimeoutMs's own header) — these callers are reporters and guards, and an
        // unreachable origin must fail fast rather than hang a board render.
        { _git, timeout: derivedReadTimeoutMs(mainDir) },
      );
    if (includePayload) {
      // Board consumers need host/session identity and tombstones from the SAME tip.
      // One Git read supplies immutable messages and ids, with no per-plan ref re-probe.
      const out = _git(mainDir, [
        'for-each-ref',
        '--format=%(refname)%00%(objectname)%00%(contents)%1e',
        CLAIM_SNAPSHOT_PREFIX,
      ]);
      for (const row of String(out)
        .split('\x1e')
        .map((s) => s.trim())
        .filter(Boolean)) {
        const [snapRef, sha, body] = row.split('\0');
        const holder = parseClaimMessage(body);
        if (!holder || snapRef !== CLAIM_SNAPSHOT_PREFIX + holder.planId)
          throw new Error(`unreadable claim record at ${sha}`);
        if (!includeReleased && holder.released) continue;
        // plan 5741 task 4: `sha` is the claim's identity (an event tip names it), `tip` the tip.
        const view = claimView({ sha, body, ref: refForPlan(holder.planId) });
        held[holder.planId] = { ...holder, sha: view.sha, tip: view.tip, ref: view.ref };
      }
      if (includeReleased && releasedState) resolveReleasedState(mainDir, held, _git);
      return held;
    }
    // plan 5741 task 4: the whole message, not just the subject, so an EVENT tip resolves to the
    // claim it belongs to (`claim=`) — the map's `sha` is the claim's identity, as everywhere.
    const out = _git(mainDir, [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(contents)%1e',
      `${CLAIM_SNAPSHOT_PREFIX}*`,
    ]);
    for (const row of String(out)
      .split('\x1e')
      .map((s) => s.replace(/^\s+/, ''))
      .filter(Boolean)) {
      const [snapRef, sha, body = ''] = row.split('\0');
      if (!snapRef || !sha) continue;
      const id = planIdFromClaimRef(
        `${CLAIM_PREFIX}${snapRef.slice(CLAIM_SNAPSHOT_PREFIX.length)}`,
      );
      if (!id) continue;
      if (!claimIsHeld(body)) continue; // a tombstone: the ref is there, the lock is not
      const view = claimView({ sha, body, ref: `${CLAIM_PREFIX}${id}` });
      held[id] = { sha: view.sha, tip: view.tip, ref: view.ref, subject: body.split('\n')[0] };
    }
  } catch (e) {
    // plan 3756 review: do NOT swallow this. Falling through would return an empty map,
    // and every caller reads a missing id as "this plan is FREE" — the unsafe
    // direction, which is how you get two sessions on one plan or a claimed branch deleted. An
    // unreadable origin is an ERROR, and each caller decides how to degrade safely.
    throw new Error(`claim-plan: could not read the claim namespace from origin: ${e.message}`);
  }
  return held;
}

// plan 5741 task 4: a tombstone records who released a claim, not what state the claim was in.
// That state is on the tombstone's PARENT (the claim commit, or the newest event of it), which
// the snapshot fetch already brought in. One `git show` for every tombstone at once puts the
// ended claim's `fields` on its entry (as `releasedFields`), so a reader can still ask "which
// batch did this released plan belong to" after the land released it.
//
// plan 6101: both reads take their object ids on STDIN (`git log --no-walk --stdin`), never on
// argv. One id per released claim on the command line passed the Windows 32,767-character limit
// at ~800 tombstones (1,672 claim refs on 2026-11-13) and killed every released-state caller with
// `spawnSync git ENAMETOOLONG`; stdin has no length limit, and it stays two reads for the whole
// namespace. Results pair with claims by commit id (`%H`), never by output position: `git log`
// prints a repeated id once, so a positional pairing could put one claim's state on another.
const commitRows = (mainDir, _git, ids, format) =>
  String(
    _git(mainDir, ['log', '--no-walk', '--stdin', `--format=%x1e%H%x00${format}`], {
      input: `${ids.join('\n')}\n`,
    }),
  )
    .split('\x1e')
    .map((row) => row.replace(/^\s+/, '').split('\0'))
    .filter(([sha]) => sha);

function resolveReleasedState(mainDir, held, _git) {
  const released = Object.values(held).filter((c) => c.released && c.tip);
  if (!released.length) return;
  // `%P` of each tombstone, then the parents' bodies.
  const parentOf = new Map();
  for (const [sha, parents = ''] of commitRows(
    mainDir,
    _git,
    [...new Set(released.map((c) => c.tip))],
    '%P',
  ))
    parentOf.set(sha.trim(), parents.trim().split(' ')[0] || null);
  const wanted = [...new Set([...parentOf.values()].filter(Boolean))];
  if (!wanted.length) return; // unreadable: no state, never a guessed one
  const byParent = new Map();
  for (const [sha, body = ''] of commitRows(mainDir, _git, wanted, '%B'))
    byParent.set(sha.trim(), parseClaimMessage(body)?.fields ?? {});
  for (const c of released) {
    const parent = parentOf.get(c.tip);
    if (parent && byParent.has(parent)) c.releasedFields = byParent.get(parent);
  }
}

// plan 5741 task 4: the plans a batch train claimed, read off the claims themselves — every live
// claim whose `batch` field names `slug` (the batch claim seeds it in the claim commit). This
// replaced the batch manifest file: a member that derails releases its claim and drops out on
// its own, and there is no second record to drift from the claims. Sorted numerically. Throws
// when origin cannot be read (heldClaimsMap's fail-closed contract): an unreadable namespace is
// never an empty batch.
//
// `released: true` returns instead the members whose claim was RELEASED while in this batch (the
// tombstone's ended claim carried `batch=<slug>`) and has not been re-claimed since: what the land
// reads after its own post-merge release, to finish a close-out a crash interrupted.
export function batchMembersFromClaims(
  mainDir,
  slug,
  { released = false, _heldClaimsMap = heldClaimsMap } = {},
) {
  const held = _heldClaimsMap(mainDir, {
    includePayload: true,
    includeReleased: released,
    releasedState: released,
  });
  return Object.entries(held)
    .filter(([, c]) =>
      released
        ? c?.released && c.releasedFields?.batch === slug
        : c && !c.released && c.fields?.batch === slug,
    )
    .map(([id]) => id)
    .sort((a, b) => Number(a) - Number(b));
}

// Is a pre-flip `refs/claims/<id>` currently HELD? Legacy refs are released by DELETE, so
// existence is holding — no tombstone can appear there.
function legacyHolds(mainDir, legacyRef, { gitImpl = git } = {}) {
  try {
    return gitImpl(mainDir, ['ls-remote', 'origin', legacyRef]).trim().length > 0;
  } catch {
    // Unreachable origin: assume held. The safe direction is refusing a claim, never
    // handing out a second one.
    return true;
  }
}

// plan 6924 (Design 4): run one bounded git READ at the derived cap and, on ETIMEDOUT only, once
// more at twice that cap. A second time-out rethrows with the git call and both caps in the
// message (the error's `code` is kept). Any other error rethrows untouched. Reads only: a push
// must never go through this (a retried push could mint twice).
export function retryTimedOutReadOnce(mainDir, label, read) {
  const first = derivedReadTimeoutMs(mainDir);
  try {
    return read(first);
  } catch (e) {
    if (e?.code !== 'ETIMEDOUT') throw e;
  }
  const second = first * 2;
  try {
    return read(second);
  } catch (e) {
    if (e?.code !== 'ETIMEDOUT') throw e;
    e.message = `${label} timed out twice (caps ${first} ms and ${second} ms): ${e.message}`;
    throw e;
  }
}

// plan 3554: the 2026-08-31 drain proved a ref push can land while its transport reports
// failure. The freshly minted commit is unique, so one read of the exact ref is a total
// answer; do not fetch, retry, or infer ownership from the push exit code on that path.
//
// plan 4087 T2 (S3): ONE retry with a DOUBLED cap before giving up — the measured GitHub
// baseline is ~2s, so a genuine timeout here is very likely transient load.
export function verifyRemoteRef(mainDir, ref, expectedSha, { gitImpl = git } = {}) {
  const out = retryTimedOutReadOnce(mainDir, `git ls-remote origin ${ref}`, (timeout) =>
    lsRemoteTimed(mainDir, ref, { _git: gitImpl, timeout }),
  ).trim();
  for (const line of out.split('\n')) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length === 2 && fields[1] === ref) {
      return { verdict: fields[0] === expectedSha ? 'ours' : 'other', sha: fields[0] };
    }
  }
  return { verdict: 'absent', sha: null };
}

// ---------------------------------------------------------------------------
// Acquire
// ---------------------------------------------------------------------------

// Acquire the claim ref for `planId` by pushing a unique parentless commit object.
// Returns { won:true, ref, sha } on success, { won:false, lost:true, ref } when a sibling already
// holds it. Throws (with the stderr) on a real push failure.
export function acquire(mainDir, { planId, message, gitImpl = git, _reclaim = true }) {
  const ref = refForPlan(planId);
  const legacyRef = legacyClaimRef(planId);
  const commit = mintCommit(mainDir, gitImpl, { message });
  try {
    pushCommit(mainDir, ref, commit, gitImpl);
    // plan 3756 — the one legacy race worth closing. A session running PRE-flip code claims
    // `refs/claims/<id>` and cannot see our branch-shaped ref at all, so it can never yield
    // to us; if one took the old ref while we were pushing the new one, both of us would
    // believe we hold the plan. Re-read, and hand ours straight back if so.
    if (legacyRef !== ref && legacyHolds(mainDir, legacyRef, { gitImpl })) {
      releaseOwn(mainDir, { planId, expectedSha: commit, reason: 'yielded to a legacy claim' });
      return { won: false, lost: true, ref: legacyRef };
    }
    return { won: true, ref, sha: commit };
  } catch (e) {
    const stderr = errText(e);
    const r = classifyPushResult({ ok: false, stderr });
    // plan 3756 — a non-ff rejection no longer means "someone holds this". A RELEASED claim is a
    // ref pointing at a tombstone, and the parentless push above is rejected non-ff against it
    // exactly as against a live claim. So on a non-ff we look at what is actually there: a live
    // claim is still a loss; a tombstone is ours to take by re-pushing a commit PARENTED on that
    // tip (a fast-forward, accepted unless a rival appended first). `_reclaim` stops that retry
    // recursing more than one level.
    if (!r.error && _reclaim) {
      const retry = reclaimOverTombstone(mainDir, { planId, message, gitImpl, ref, legacyRef });
      if (retry) return retry;
    }
    if (!r.error) return { won: false, lost: true, ref };
    let verification;
    try {
      verification = verifyRemoteRef(mainDir, ref, commit, { gitImpl });
    } catch (verifyError) {
      throw new Error(
        `claim-plan: push to ${ref} failed (not a lock contention):\n${stderr}\n` +
          `claim-plan: verification of ${ref} also failed:\n${errText(verifyError)}`,
      );
    }
    if (verification.verdict === 'ours') {
      console.error(`WARNING claim-plan: push to ${ref} reported failure but landed: ${stderr}`);
      return { won: true, ref, sha: commit };
    }
    if (verification.verdict === 'other') {
      console.error(
        `WARNING claim-plan: push to ${ref} failed and verification found another holder: ${stderr}`,
      );
      return { won: false, lost: true, ref };
    }
    // 'absent' — the write genuinely did not land. A lock acquisition returns a verdict or
    // throws, never a silent third state (plan 3554).
    throw new Error(`claim-plan: push to ${ref} failed (not a lock contention):\n${stderr}`);
  }
}

// plan 3756: the non-ff retry described in `acquire`. Returns a verdict when it could establish
// one, or null to let the caller fall back to the ordinary "lost". Every failure mode resolves
// to null, i.e. to LOST: refusing a claim we might have taken costs one drain cycle, while
// handing out a second claim on a held plan is the one outcome the ref exists to prevent.
function reclaimOverTombstone(mainDir, { planId, message, gitImpl, ref, legacyRef }) {
  let tip;
  try {
    tip = readClaimRefTip(mainDir, planId, { gitImpl });
  } catch {
    return null;
  }
  // Not a tombstone on OUR ref → a live holder, or a legacy ref we must not chain onto.
  if (!tip || tip.ref !== ref || claimIsHeld(tip.body)) return null;
  try {
    const commit = mintCommit(mainDir, gitImpl, { parent: tip.sha, message });
    pushCommit(mainDir, ref, commit, gitImpl);
    if (legacyRef !== ref && legacyHolds(mainDir, legacyRef, { gitImpl })) {
      releaseOwn(mainDir, { planId, expectedSha: commit, reason: 'yielded to a legacy claim' });
      return { won: false, lost: true, ref: legacyRef };
    }
    return { won: true, ref, sha: commit };
  } catch {
    return null; // a rival appended first (or the retry failed) — lost, per above
  }
}

// ---------------------------------------------------------------------------
// Release
// ---------------------------------------------------------------------------

// plan 6527 task 1: a caller-supplied tip, accepted only when its commit (read from the LOCAL
// object store, no network: the caller read or pushed it) is a held lease view whose claim sha
// is `expectedSha`. That keeps "never release a holder you were not given" a property of this
// module, not of its callers. null means: do not use it.
function verifiedTip(mainDir, tip, expectedSha) {
  if (!tip || tip === expectedSha) return null;
  try {
    const raw = git(mainDir, ['cat-file', 'commit', tip]);
    const i = raw.indexOf('\n\n');
    const view = claimView({ sha: tip, body: i === -1 ? '' : raw.slice(i + 2) });
    return view.held && view.sha === expectedSha ? tip : null;
  } catch {
    return null;
  }
}

/**
 * Release the claim ref ONLY while its tip is `expectedSha` — the exact claim commit the caller
 * read and judged (or pushed itself).
 *
 * The release appends a `claim RELEASED` tombstone PARENTED on `expectedSha` (or on a newer
 * event of that same claim). The push is a fast-forward only while origin still points there,
 * so a re-acquired claim rejects it non-ff (plan 3756; the proxy 403s deletes). The legacy
 * `--force-with-lease` delete branch went with plan 5741 task 5: readers return only
 * branch-shaped refs since plan 5364, and its last user was the spec-sweep lock's legacy ref.
 *
 * Returns `{ released: true, reason }` with the caller's `reason` (or 'released') on success,
 * `{ released: true, reason: 'already-gone' }` when a sibling released it first, and
 * `{ released: false, reason: 'holder-changed', holder }` when the lease refused because a NEW
 * claim now holds the ref. The fresh read on a refusal is for REPORTING only: this function
 * never releases a holder it did not get as `expectedSha`. Throws on a real push failure.
 *
 * `_readHolder` is a test seam (the F-014 read→release race).
 */
export function releaseExpected(
  mainDir,
  { planId, expectedSha, tip = null, ref = null, reason = null, _readHolder = readHolder },
) {
  if (!expectedSha) throw new Error('ref-lease: releaseExpected needs an expectedSha');
  const target = ref ?? refForPlan(planId);
  const done = { released: true, reason: reason ?? 'released' };
  // The push was refused. Re-read to tell a race from a failure: a released ref means the goal
  // state holds; a NEW holder is holder-changed; our own claim still standing means the refusal
  // was something else (a hook, say, which also prints `! [remote rejected]`), so rethrow it.
  const refused = (e, read = undefined) => {
    const fresh = read === undefined ? _readHolder(mainDir, planId) : read;
    if (!fresh) return { released: true, reason: 'already-gone' };
    if (fresh.sha === expectedSha) throw e;
    return {
      released: false,
      reason: 'holder-changed',
      holder: { ...(parseClaimMessage(fresh.body) ?? {}), sha: fresh.sha },
    };
  };
  // plan 5741 task 4: the tombstone goes on the TIP, which is the claim commit itself or the
  // newest event of that same claim. plan 6527 task 1: a caller that already knows the tip (it
  // read the holder, or appended the event itself) passes it as `tip`, and the first push
  // parents on it — one push even when events sit on the claim. The tip is checked LOCALLY
  // first (localClaimTip: it must read as held and name `expectedSha` as its claim); anything
  // else, an unreadable object included, falls back to `expectedSha` silently. A non-ff whose
  // fresh read still names OUR claim, under a newer tip, is an event appended since: re-parent
  // on that tip and push again. The lease is unchanged: the tombstone only ever lands while the
  // ref still belongs to `expectedSha`.
  let parent = verifiedTip(mainDir, tip, expectedSha) ?? expectedSha;
  for (let attempt = 0; ; attempt++) {
    try {
      const msg = buildTombstoneMessage({
        planId: planIdOf(planId),
        sessionUuid: coordinationSessionId() || 'unknown', // plan 5364: host-neutral owner id
        host: hostname(),
        iso: new Date().toISOString(),
        reason,
        claimSha: expectedSha,
      });
      const tomb = mintCommit(mainDir, git, { parent, message: msg });
      pushCommit(mainDir, target, tomb, git);
      return done;
    } catch (e) {
      if (!isNonFastForward(e)) throw e;
      const fresh = _readHolder(mainDir, planId);
      const tip = fresh?.tip ?? fresh?.sha;
      if (!fresh || fresh.sha !== expectedSha || tip === parent || attempt >= EVENT_RACE_RETRIES) {
        return refused(e, fresh);
      }
      parent = tip;
    }
  }
}

// Best-effort release of a claim THIS process pushed (rollback paths). True when the ref is
// unheld afterwards by our hand or a sibling's; false when the lease refused or the push failed —
// a refusal means someone else owns the ref now, which is the safe outcome, not one to escalate.
export function releaseOwn(mainDir, { planId, expectedSha, reason = null }) {
  try {
    return releaseExpected(mainDir, { planId, expectedSha, reason }).released;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Ref-generic leases (plan 5741 task 5, decision S2)
// ---------------------------------------------------------------------------
//
// The claim CAS above, keyed by a FULL ref name instead of a plan id, for a lease that is not a
// plan claim (the per-plan spec-pass locks, plan 7009). These verbs only move the ref; what a holder
// message says and when a holder is stale belong to the caller.
//
// Every failed push is judged by ONE read of the ref's live tip (`verifyRemoteRef`), never by
// the exit code or the stderr wording alone: a push can land while reporting failure (plan
// 3554), and a server-side refusal prints `! [remote rejected]` exactly like contention does.
// So: our commit on the tip is a win; a tip that MOVED off the one we built on is contention;
// a tip still where we built (or a create refused while the ref is absent) means the push was
// refused for another reason, which is an error carrying the push's stderr.

// The tip of any ref on origin: `{ sha, body } | null`. The read half of the generic lease.
export function readRefTip(mainDir, ref, { gitImpl } = {}) {
  return gitImpl
    ? readRemoteRefCommitWith(mainDir, ref, gitImpl)
    : readRemoteRefCommit(mainDir, ref);
}

// One read after a failed push of `commit` (built on `base`, null for a create).
// → { kind: 'ours' | 'absent' | 'unmoved' | 'moved' | 'error', tip?, stderr? }
function judgeFailedPush(mainDir, { ref, commit, base, stderr, gitImpl }) {
  let v;
  try {
    v = verifyRemoteRef(mainDir, ref, commit, { gitImpl });
  } catch (verifyError) {
    return {
      kind: 'error',
      stderr: `${stderr}\nref-lease: verification of ${ref} also failed:\n${errText(verifyError)}`,
    };
  }
  if (v.verdict === 'ours') {
    console.error(`WARNING ref-lease: push to ${ref} reported failure but landed: ${stderr}`);
    return { kind: 'ours' };
  }
  if (v.verdict === 'absent') return { kind: 'absent' };
  if (v.sha === base) return { kind: 'unmoved' };
  return { kind: 'moved', tip: v.sha };
}

/**
 * Acquire the lease on `ref` by pushing a commit carrying `message`, non-force.
 *
 * `expectTip` null: create the ref (a parentless commit lands only while the ref is absent).
 * `expectTip` a sha: fast-forward over EXACTLY that tip (a commit parented on it), the CAS a
 * takeover of a stale holder or a re-acquire over a released tip needs. The caller must have read
 * that tip through `readRefTip` (which fetches it), since the new commit's parent must exist
 * locally. Exactly one concurrent caller over the same tip wins. (A ref that vanished since the
 * caller read it is free: the push creates it, and that is a win.)
 *
 * Returns
 *   { won: true, ref, sha }                         the lease is ours (sha = our commit)
 *   { won: false, busy: true, ref, tip, stderr }    the tip is not what we built on; `tip` is
 *                                                   the live tip, for the caller to re-judge
 *   { won: false, error: true, ref, stderr }        the push failed for a non-contention reason
 */
export function acquireRefLease(mainDir, { ref, message, expectTip = null, gitImpl = git }) {
  if (!ref) throw new Error('ref-lease: acquireRefLease needs a ref');
  let commit = null;
  try {
    commit = mintCommit(mainDir, gitImpl, { parent: expectTip, message });
    pushCommit(mainDir, ref, commit, gitImpl);
    return { won: true, ref, sha: commit };
  } catch (e) {
    const stderr = errText(e);
    if (!commit) return { won: false, error: true, ref, stderr };
    const j = judgeFailedPush(mainDir, { ref, commit, base: expectTip, stderr, gitImpl });
    if (j.kind === 'ours') return { won: true, ref, sha: commit };
    if (j.kind === 'moved') return { won: false, busy: true, ref, tip: j.tip, stderr };
    // 'absent' is a refusal too: a non-force push to an absent ref creates it, whatever its
    // parent, so only a server that refused the write leaves the ref absent afterwards.
    return {
      won: false,
      error: true,
      ref,
      stderr:
        j.kind === 'error'
          ? j.stderr
          : `${stderr}\nref-lease: push to ${ref} refused while the ref ${
              j.kind === 'absent' ? 'is absent' : 'still points at the tip it built on'
            }: not lock contention.`,
    };
  }
}

/**
 * Release the lease on `ref` ONLY while its tip is `expectedSha`, by pushing a release commit
 * (`message`) parented on it: the tombstone-not-delete shape claims use (plan 3756; the cloud
 * proxy 403s deletes). A holder that moved the tip since the caller judged it rejects the push.
 * Like acquireRefLease, the caller must have read `expectedSha` through `readRefTip` first.
 *
 * Returns
 *   { released: true, ref, sha }                                 our release commit is the tip
 *   { released: false, reason: 'holder-changed', ref, tip }      the tip moved; nothing released
 *   { released: false, reason: 'absent', ref }                   the ref is gone after a refused
 *                                                                push (nothing left to release)
 *   { released: false, reason: 'error', error: true, ref, stderr } a non-contention push failure
 */
export function releaseRefLease(mainDir, { ref, expectedSha, message, gitImpl = git }) {
  if (!ref) throw new Error('ref-lease: releaseRefLease needs a ref');
  if (!expectedSha) throw new Error('ref-lease: releaseRefLease needs an expectedSha');
  let commit = null;
  try {
    commit = mintCommit(mainDir, gitImpl, { parent: expectedSha, message });
    pushCommit(mainDir, ref, commit, gitImpl);
    return { released: true, ref, sha: commit };
  } catch (e) {
    const stderr = errText(e);
    if (!commit) return { released: false, reason: 'error', error: true, ref, stderr };
    const j = judgeFailedPush(mainDir, { ref, commit, base: expectedSha, stderr, gitImpl });
    if (j.kind === 'ours') return { released: true, ref, sha: commit };
    if (j.kind === 'moved') return { released: false, reason: 'holder-changed', ref, tip: j.tip };
    if (j.kind === 'absent') return { released: false, reason: 'absent', ref };
    return {
      released: false,
      reason: 'error',
      error: true,
      ref,
      stderr:
        j.kind === 'error'
          ? j.stderr
          : `${stderr}\nref-lease: release of ${ref} refused while its tip is ${expectedSha}.`,
    };
  }
}
const ATOMIC_UNSUPPORTED_RX = /does not support --atomic|atomic push.*not supported/i;

// plan 3554 for several refs at once: ONE `ls-remote` naming every ref (lsRemoteTimed takes a
// list), at the capped read with its one doubled retry. -> Map(ref -> live sha | null). Throws
// when the read fails.
function liveTips(mainDir, refs, gitImpl) {
  const out = retryTimedOutReadOnce(
    mainDir,
    `git ls-remote origin (${refs.length} refs)`,
    (timeout) => lsRemoteTimed(mainDir, refs, { _git: gitImpl, timeout }),
  );
  const tips = new Map(refs.map((r) => [r, null]));
  for (const line of String(out).split('\n')) {
    const f = line.trim().split(/\s+/u);
    if (f.length === 2 && tips.has(f[1])) tips.set(f[1], f[0]);
  }
  return tips;
}

// One ref's verdict after a failed atomic push of `sha` built on `parent`, from its live tip.
function leaseVerdict(lease, live) {
  if (live === lease.sha) return { won: true, reason: 'landed', tip: live };
  if (live !== null && live !== (lease.parent ?? null)) {
    return { won: false, reason: 'moved', tip: live };
  }
  return { won: false, reason: 'refused', tip: live };
}

/**
 * Push several lease commits in ONE `git push --atomic` (plan 7009 Design 4, S8): the push
 * mechanics `acquireAll` and the spec-pass locks share. It never rolls anything back: what a
 * partial result means is the caller's call (a batch claim hands its wins back, a spec lock
 * keeps them).
 *
 * `leases`: [{ ref, parent, message }]. Each commit is minted on the empty tree, parented on
 * `parent` (a sha the caller read through `readRefTip`, so it is local), or parentless when
 * `parent` is null. The push is NON-FORCE, the CAS every lease in this module uses: a parentless
 * commit lands only while its ref is absent, a child only while its parent is still the tip, and
 * the atomic transaction moves every ref or none.
 *
 * After any failed push, ONE read of every ref's live tip judges it (plan 3554: a push can land
 * while its transport reports failure), never the exit code or stderr wording alone. A server
 * without atomic push (ATOMIC_UNSUPPORTED_RX) gets the same commits pushed one at a time, each
 * judged by one read of its ref, and every win stands; `oneByOneFallback: false` returns instead,
 * so a caller with its own one-at-a-time shape (acquireAll) runs that.
 *
 * Returns {
 *   ok,           every ref won
 *   atomic,       true: the results come from the one atomic push; false: one at a time, or
 *                 nothing pushed (unsupported with oneByOneFallback false)
 *   unsupported?, true when the server refused `--atomic`
 *   contention,   some ref's tip moved off the parent its commit was built on
 *   stderr?,      the failed push's stderr (the atomic push, or the first failed single push)
 *   results: [{ ref, parent, sha, won, reason, tip?, stderr? }], in `leases` order; reason is
 *     'pushed'             the push succeeded
 *     'landed'             the push reported failure but the ref holds our commit (a win)
 *     'moved'              lost: `tip` is the live tip, not the parent we built on
 *     'refused'            not landed although the ref did not move (`tip`: its live tip or null):
 *                          the transaction fell with another ref, or the server refused the write
 *     'error'              the verification read failed; `stderr` says why
 *     'atomic-unsupported' not pushed (oneByOneFallback false)
 * }
 * Throws only when minting a commit fails (nothing has been pushed then).
 */
export function pushLeasesAtomic(mainDir, { leases, gitImpl = git, oneByOneFallback = true }) {
  if (!Array.isArray(leases) || leases.length === 0) {
    throw new Error('ref-lease: pushLeasesAtomic needs at least one lease');
  }
  const minted = leases.map(({ ref, parent = null, message }) => {
    if (!ref) throw new Error('ref-lease: pushLeasesAtomic needs a ref on every lease');
    return { ref, parent, sha: mintCommit(mainDir, gitImpl, { parent, message }) };
  });
  try {
    gitImpl(mainDir, ['push', '--atomic', 'origin', ...minted.map((m) => `${m.sha}:${m.ref}`)], {
      env: HUSKY0,
    });
    return leaseOutcome(
      minted.map((m) => ({ ...m, won: true, reason: 'pushed' })),
      { atomic: true },
    );
  } catch (e) {
    const stderr = errText(e);
    if (ATOMIC_UNSUPPORTED_RX.test(stderr)) {
      if (oneByOneFallback) return pushLeasesOneByOne(mainDir, minted, gitImpl);
      return leaseOutcome(
        minted.map((m) => ({ ...m, won: false, reason: 'atomic-unsupported' })),
        { atomic: false, unsupported: true, stderr },
      );
    }
    let tips;
    try {
      tips = liveTips(
        mainDir,
        minted.map((m) => m.ref),
        gitImpl,
      );
    } catch (verifyError) {
      const why = `${stderr}\nref-lease: verification also failed:\n${errText(verifyError)}`;
      return leaseOutcome(
        minted.map((m) => ({ ...m, won: false, reason: 'error', stderr: why })),
        { atomic: true, stderr },
      );
    }
    const results = minted.map((m) => ({ ...m, ...leaseVerdict(m, tips.get(m.ref)) }));
    if (results.every((r) => r.won)) {
      console.error(`WARNING ref-lease: atomic push reported failure but landed: ${stderr}`);
    }
    return leaseOutcome(results, { atomic: true, stderr });
  }
}

function leaseOutcome(results, extra) {
  return {
    ok: results.every((r) => r.won),
    contention: results.some((r) => r.reason === 'moved'),
    ...extra,
    results,
  };
}

// The one-at-a-time half of pushLeasesAtomic, for a server that refuses `--atomic`. Every lease
// is pushed whatever the earlier ones did; a failed push is judged by one read of its ref.
function pushLeasesOneByOne(mainDir, minted, gitImpl) {
  let firstStderr = null;
  const results = minted.map((m) => {
    try {
      pushCommit(mainDir, m.ref, m.sha, gitImpl);
      return { ...m, won: true, reason: 'pushed' };
    } catch (e) {
      const stderr = errText(e);
      firstStderr ??= stderr;
      const j = judgeFailedPush(mainDir, {
        ref: m.ref,
        commit: m.sha,
        base: m.parent,
        stderr,
        gitImpl,
      });
      if (j.kind === 'ours') return { ...m, won: true, reason: 'landed', tip: m.sha };
      if (j.kind === 'moved') return { ...m, won: false, reason: 'moved', tip: j.tip, stderr };
      if (j.kind === 'error') return { ...m, won: false, reason: 'error', stderr: j.stderr };
      const tip = j.kind === 'absent' ? null : m.parent;
      return { ...m, won: false, reason: 'refused', tip, stderr };
    }
  });
  return leaseOutcome(results, {
    atomic: false,
    unsupported: true,
    ...(firstStderr === null ? {} : { stderr: firstStderr }),
  });
}

// ---------------------------------------------------------------------------
// The typed event chain (plan 5741 task 4)
// ---------------------------------------------------------------------------

// How many times a push may lose to a concurrent event on the SAME claim before giving up. Each
// loss means another writer appended to this claim in the read→push window; a handful in a row
// is not contention any real workload produces, so the last loss surfaces as an error.
const EVENT_RACE_RETRIES = 4;

/**
 * Append a typed event to the claim `claimSha` of `planId` (see the chain format in
 * claim-plan-lib.mjs). The write is leased the same way a release is: it lands only while the
 * ref still belongs to `claimSha`, as a fast-forward on the current tip.
 *
 * Returns `{ appended: true, sha, fields }` (`fields` = the claim's state after the event),
 * `{ appended: true, unchanged: true, fields, tip }` when the claim already carries exactly that
 * state (no write), `{ appended: false, reason: 'released' }` when nothing holds the ref, or
 * `{ appended: false, reason: 'holder-changed', holder }` when another claim holds it now.
 * Throws on a real push failure. `_readHolder` / `gitImpl` are test seams.
 */
export function appendClaimEvent(
  mainDir,
  { planId, claimSha, type, set, gitImpl = git, _readHolder = readHolder },
) {
  if (!claimSha) throw new Error('ref-lease: appendClaimEvent needs the claim sha it judged');
  const id = planIdOf(planId);
  for (let attempt = 0; ; attempt++) {
    const lease = _readHolder(mainDir, id);
    if (!lease) return { appended: false, reason: 'released' };
    const holder = parseClaimMessage(lease.body);
    if (lease.sha !== claimSha) {
      return {
        appended: false,
        reason: 'holder-changed',
        holder: { ...(holder ?? {}), sha: lease.sha },
      };
    }
    const prior = holder?.fields ?? {};
    const message = buildClaimEventMessage({
      planId: id,
      claimSha,
      holder,
      type,
      by: coordinationSessionId() || 'unknown',
      at: new Date().toISOString(),
      prior,
      set,
    });
    const fields = parseClaimMessage(message).fields ?? {};
    // plan 6527 task 1: the read tip rides the no-write answer, so a caller can still release on it.
    if (sameFields(prior, fields)) {
      return { appended: true, unchanged: true, fields, tip: lease.tip ?? lease.sha };
    }
    const commit = mintCommit(mainDir, gitImpl, { parent: lease.tip ?? lease.sha, message });
    try {
      pushCommit(mainDir, lease.ref, commit, gitImpl);
      return { appended: true, sha: commit, fields };
    } catch (e) {
      if (isNonFastForward(e)) {
        if (attempt >= EVENT_RACE_RETRIES) throw e;
        continue; // the tip moved (an event, a release, a re-claim): re-read and re-judge
      }
      // plan 3554: a push can land while its transport reports failure; the commit is unique.
      const v = verifyRemoteRef(mainDir, lease.ref, commit, { gitImpl });
      if (v.verdict === 'ours') return { appended: true, sha: commit, fields };
      throw e;
    }
  }
}

function sameFields(a, b) {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

// ---------------------------------------------------------------------------
// Session state on the claim (plan 5741 task 4, step 3)
// ---------------------------------------------------------------------------

// claimState / claimStateAt live in claim-plan-lib (pure, cycle-free); re-exported here.
export { claimState, claimStateAt };

/**
 * Set a held plan's session state (ACTIVE | PAUSED | LANDING) by appending a `state` event to its
 * claim. `expectSha` names the claim the caller judged (the land's recorded claim sha, the reaper's
 * verdict); without it the event goes on whatever claim holds the plan now, which is right only
 * for a session stating its own plan's state (the `claim-plan state` CLI).
 *
 * Returns appendClaimEvent's result, or `{ appended: false, reason: 'released' }` when the plan is
 * not held. Never touches the board.
 */
export function setClaimState(
  mainDir,
  { planId, state, expectSha = null, gitImpl = git, _readHolder = readHolder },
) {
  if (!CLAIM_STATE_FIELDS.state.includes(state)) {
    throw new Error(`ref-lease: claim state must be one of ${CLAIM_STATE_FIELDS.state.join('/')}`);
  }
  let claimSha = expectSha;
  if (!claimSha) {
    const lease = _readHolder(mainDir, planIdOf(planId));
    if (!lease) return { appended: false, reason: 'released' };
    claimSha = lease.sha;
  }
  return appendClaimEvent(mainDir, {
    planId,
    claimSha,
    type: 'state',
    set: { state },
    gitImpl,
    _readHolder,
  });
}

// ---------------------------------------------------------------------------
// Acquire several claims at once (plan 5741 task 3, session decision S3)
// ---------------------------------------------------------------------------

/**
 * Acquire every claim in `claims` ([{ planId, message }]) in ONE `git push --atomic`, so a batch
 * train is never claimed partly (plan 2556): either every member ref moves or none does.
 *
 * Each member is read first. A held member is a loss before anything is pushed; a released one
 * (tombstone tip) gets a commit parented on that tip, an absent one a parentless commit, exactly
 * the two shapes `acquire` uses for one ref. The push is then one transaction, through the shared
 * `pushLeasesAtomic` (plan 7009 Design 4); the claim-only parts (the single-claim path, the
 * legacy-claim yield, and handing every win back on a partial result) stay here.
 *
 * Returns `{ won: true, claims: [{ planId, ref, sha }] }`, or
 * `{ won: false, lost: true, lostOn, holder }` naming the first member found held (holder is the
 * parsed claim record, or null). Throws on a real push failure that left nothing of ours behind.
 *
 * A server without atomic-push support falls back to the one-at-a-time loop with roll-back (the
 * pre-5741 batch shape), so a proxy that lacks the capability degrades, never strands a train.
 */
export function acquireAll(mainDir, { claims, gitImpl = git, _acquire = acquire }) {
  if (!Array.isArray(claims) || claims.length === 0) {
    throw new Error('ref-lease: acquireAll needs at least one claim');
  }
  if (claims.length === 1) {
    const a = _acquire(mainDir, { ...claims[0], gitImpl });
    if (a.won) return { won: true, claims: [{ planId: claims[0].planId, ref: a.ref, sha: a.sha }] };
    return {
      won: false,
      lost: true,
      lostOn: claims[0].planId,
      holder: heldRecord(mainDir, claims[0].planId, gitImpl),
    };
  }
  const leases = [];
  for (const { planId, message } of claims) {
    const ref = refForPlan(planId);
    const tip = readClaimRefTip(mainDir, planId, { gitImpl });
    if (tip && (tip.ref !== ref || claimIsHeld(tip.body))) {
      return { won: false, lost: true, lostOn: planId, holder: parseClaimMessage(tip.body) };
    }
    leases.push({ planId, ref, parent: tip ? tip.sha : null, message });
  }
  const pushed = pushLeasesAtomic(mainDir, { leases, gitImpl, oneByOneFallback: false });
  if (pushed.unsupported) return acquireOneByOne(mainDir, { claims, gitImpl, _acquire });
  const planned = leases.map((l, i) => ({
    planId: l.planId,
    ref: l.ref,
    sha: pushed.results[i].sha,
    legacyRef: legacyClaimRef(l.planId),
    result: pushed.results[i],
  }));
  const won = () => ({
    won: true,
    claims: planned.map(({ planId, ref, sha }) => ({ planId, ref, sha })),
  });
  const releaseOurs = (members, reason) => {
    for (const p of members) releaseOwn(mainDir, { planId: p.planId, expectedSha: p.sha, reason });
  };
  const yieldToLegacy = () => {
    const legacy = planned.find(
      (p) => p.legacyRef !== p.ref && legacyHolds(mainDir, p.legacyRef, { gitImpl }),
    );
    if (!legacy) return null;
    releaseOurs(planned, 'yielded to a legacy claim');
    return { won: false, lost: true, lostOn: legacy.planId, holder: null };
  };
  if (pushed.ok) return yieldToLegacy() ?? won();
  const stderr = pushed.stderr ?? '';
  // An atomic push cannot half-land; if a server let it, hand back what is ours.
  const ours = planned.filter((p) => p.result.won);
  if (ours.length) releaseOurs(ours, 'atomic claim push half-landed');
  // The transaction was refused as a whole (a rejection, not a transport failure), or a member's
  // ref holds another commit now: name the member a rival took, when a re-read can still see it.
  if (
    !classifyPushResult({ ok: false, stderr }).error ||
    planned.some((p) => !p.result.won && p.result.tip)
  ) {
    return { won: false, lost: true, ...firstHeld(mainDir, planned, gitImpl) };
  }
  const head = `claim-plan: atomic push of ${planned.length} claims failed (not a lock contention):\n`;
  const verifyFailed = planned.find((p) => p.result.reason === 'error');
  if (verifyFailed) {
    throw new Error(head + verifyFailed.result.stderr.replace('\nref-lease: ', '\nclaim-plan: '));
  }
  throw new Error(head + stderr);
}

function heldRecord(mainDir, planId, gitImpl) {
  try {
    const tip = readClaimRefTip(mainDir, planId, { gitImpl });
    return tip && claimIsHeld(tip.body) ? parseClaimMessage(tip.body) : null;
  } catch {
    return null;
  }
}

function firstHeld(mainDir, planned, gitImpl) {
  for (const p of planned) {
    const holder = heldRecord(mainDir, p.planId, gitImpl);
    if (holder) return { lostOn: p.planId, holder };
  }
  return { lostOn: null, holder: null };
}

// The pre-atomic shape, kept only for a server that refuses `--atomic`.
function acquireOneByOne(mainDir, { claims, gitImpl, _acquire }) {
  const won = [];
  for (const c of claims) {
    let a;
    try {
      a = _acquire(mainDir, { ...c, gitImpl });
    } catch (e) {
      for (const w of won)
        releaseOwn(mainDir, {
          planId: w.planId,
          expectedSha: w.sha,
          reason: 'batch claim rolled back',
        });
      throw e;
    }
    if (!a.won) {
      for (const w of won)
        releaseOwn(mainDir, {
          planId: w.planId,
          expectedSha: w.sha,
          reason: 'batch claim rolled back',
        });
      return {
        won: false,
        lost: true,
        lostOn: c.planId,
        holder: heldRecord(mainDir, c.planId, gitImpl),
      };
    }
    won.push({ planId: c.planId, ref: a.ref, sha: a.sha });
  }
  return { won: true, claims: won };
}

// Pause a plan whose claim is ACTIVE (plan 5741 task 4): a dead worker's plan, or one parked into
// a waiting lane. Never a LANDING claim (a held head-tenure marker: a seed-lane
// LAND_BLOCKED_HOLDING seam keeps it on purpose so a --resume re-enters the merge with its slot)
// and never an already-PAUSED one. The event names the claim this read judged, so a claim taken
// over in between is left alone. Returns { paused, reason? }; a plan not held is a benign no-op.
export function pauseClaimIfActive(
  mainDir,
  planId,
  { _readLease = readLease, _setState = setClaimState } = {},
) {
  const lease = _readLease(mainDir, planIdOf(planId));
  const state = claimState(lease);
  if (state !== 'ACTIVE') return { paused: false, reason: state ?? 'released' };
  const r = _setState(mainDir, { planId, state: 'PAUSED', expectSha: lease.sha });
  return r.appended ? { paused: true } : { paused: false, reason: r.reason };
}
