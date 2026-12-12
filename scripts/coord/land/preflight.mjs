// Worktree preflight and current record readers for the review families.
// Family patch-id keys replace session lookup, delta carry and repin subprocesses.
import {
  readReviewRecord,
  reviewKeyPatchId,
  familyKeyPatchId,
  reviewRecordCurrent,
  reviewSubjectId,
} from '../review-record-store.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { landDeps } from './deps.mjs';
import { currentPlanIo, readPlanSnapshot } from '../plan-store-ref.mjs';
import { acceptanceSectionFingerprint } from '../acceptance-check.mjs';
import { batchMembersFromClaims } from '../ref-lease.mjs';

import { landSyncTimeout } from './deadline.mjs';
import { isAncestor, worktreeHeadSha, worktreeMutationKind } from './rebase-sync.mjs';
import { landSnapshot } from './land-snapshot.mjs';

export const CONTAINER_READS = Object.freeze({
  L: Object.freeze(['SEAM', 'filterPreflightDirty', 'parseFindingsRecord', 'planIdInTree']),
  dry: Object.freeze([
    'findings',
    'remoteBranchTip',
    'reviewProvenance',
    'reviewVerdict',
    'wikiDecision',
  ]),
  env: Object.freeze(['DRY']),
  spawn: Object.freeze(['run']),
  spine: Object.freeze(['emitSeam', 'sweepCheckpointOnWorktreeBranch']),
});

// plan 5282: the retained-entry heartbeat (armRetainedEntryHeartbeat and its tick, retry and
// AT_HEAD-stamp constants) is gone with the pre-queue gate phase it kept a queue slot alive through.

// A record read replaces the former per-family session lookup and carry computation.
const FAMILY_RECORD_READS = new WeakMap();
export function currentFamilyRecord(MAIN, slug, wtPath, familyKey, state = null) {
  const D = landDeps();
  if (D.env.DRY)
    return {
      planId: reviewSubjectId(slug),
      record: null,
      current: false,
      patchId: null,
      fault: null,
    };
  if (!reviewSubjectId(slug))
    return { planId: null, record: null, current: false, patchId: null, fault: null };
  const snap = state?.snapshot ?? landSnapshot();
  const owner = snap ?? state;
  let cache = owner ? FAMILY_RECORD_READS.get(owner) : null;
  if (cache?.has(familyKey)) return checkedFamilyRecord(cache.get(familyKey));
  const rr = readCurrentReviewRecord(MAIN, reviewSubjectId(slug), {
    tip: snap?.branchSha ?? worktreeHeadSha(wtPath),
    base: snap?.base?.sha,
    keyDir: wtPath,
    family: familyKey,
    key: (dir, tip, { base }) =>
      familyKeyPatchId(dir, tip, familyKey, { base, policy: snap?.policy }),
  });
  if (owner) {
    if (!cache) {
      cache = new Map();
      FAMILY_RECORD_READS.set(owner, cache);
    }
    cache.set(familyKey, rr);
  }
  return checkedFamilyRecord(rr);
}

function checkedFamilyRecord(rr) {
  if (rr.fault)
    throw Object.assign(new Error(rr.fault.message), { code: rr.fault.code, kind: rr.fault.kind });
  return rr;
}

export function readAcceptanceOutcome(MAIN, slug, wtPath, state = null) {
  try {
    const { record, current, planId } = currentFamilyRecord(
      MAIN,
      slug,
      wtPath,
      'acceptance',
      state,
    );
    if (!record) return { status: 'missing' };

    // Fall back to the acceptance runner's claim reader when the land has no batch manifest.
    const ids =
      state?.batch?.manifest?.members ??
      (/^batch-/i.test(planId) ? batchMembersFromClaims(MAIN, planId) : [planId]);
    if (!ids.length) throw new Error(`no claimed members found for ${planId}`);
    const plans = readPlanSnapshot(MAIN);
    const texts = ids.map((id) => {
      const text = plans.readPlan(id)?.text;
      if (typeof text !== 'string') throw new Error(`could not read plan ${id}`);
      return text;
    });
    const staleBecause = [];
    if (!current) staleBecause.push('patch-id');
    if (record.contentFingerprint !== acceptanceSectionFingerprint(texts).hash)
      staleBecause.push('acceptance fingerprint');
    if (staleBecause.length) return { status: 'stale', verdict: record.verdict, staleBecause };

    const counts = { met: 0, notMet: 0, cannotTell: 0 };
    const notMet = [];
    for (const { label, planId, answer, text } of record.acceptanceLines) {
      if (answer === 'met') {
        counts.met++;
      } else {
        counts[answer === 'not met' ? 'notMet' : 'cannotTell']++;
        notMet.push({ label, planId, answer, text });
      }
    }
    return {
      status: 'current',
      verdict: record.verdict,
      counts,
      notMet,
      unplannedFiles: record.unplannedFiles.length,
      shardChangeCount: record.shardChangeCount,
    };
  } catch (e) {
    return { status: 'fault', error: (e?.message ?? String(e)).replace(/\s+/g, ' ').trim() };
  }
}

function markerStatusTable(MAIN, slug, wtPath, handoffLayout, state = null) {
  const rows = [reviewRecordStatusRow(state)];
  for (const family of ['wiki', 'conclusion', 'liveCheck']) {
    try {
      const rr = currentFamilyRecord(MAIN, slug, wtPath, family, state);
      rows.push(
        !rr.record
          ? `${family}: not recorded`
          : `${family}: ${rr.record.verdict} @ patch-id ${shortKey(rr.record.patchId)} — ${rr.current ? 'current' : 'STALE'}`,
      );
    } catch (e) {
      rows.push(`${family}: unreadable (${e.code ?? 'ERROR'})`);
    }
  }
  const acceptance = state?.acceptance ?? readAcceptanceOutcome(MAIN, slug, wtPath, state);
  rows.push(
    `acceptance: ${acceptance.status}` +
      (acceptance.verdict ? ` — ${acceptance.verdict}` : '') +
      (acceptance.staleBecause ? ` (${acceptance.staleBecause.join(', ')})` : ''),
  );
  return `record status for ${slug}:\n${rows.map((r) => `  ${r}`).join('\n')}`;
}

// plan 2086: emitSeam + the marker-status-table append, in one place — the halt reason at
// every review/wiki/conclusion repin-refused seam (core-noun-ok: the three real MARKER_FAMILIES
// keys) wants the exact same
// `${reason}\n\n${markerStatusTable(...)}` shape; six hand-inlined copies of that
// concatenation is what the reviewer flagged as a drift risk (a future tweak to how the
// table is appended would need identical hand-edits at all six sites).
export function emitSeamWithMarkerTable(code, reason, MAIN, slug, wtPath, handoffLayout, state) {
  const D = landDeps();
  D.spine.emitSeam(
    code,
    `${reason}\n\n${markerStatusTable(MAIN, slug, wtPath, handoffLayout, state)}`,
    state,
  );
}

// ── plan 5742 B1: the review RECORD reader ───────────────────────────────────────────────────
// The review family's verdict and findings live in ONE record per plan on refs/heads/coord/reviews
// (review-record-store.mjs), keyed by the patch-id of merge-base..tip over the reviewable paths.
// A record is current for a tip iff its patchId equals that tip's key. There is no sha match, no
// repin, no data-only or no-logic carry: the key already ignores what those carried, and a pure
// rebase or a merge of origin/master leaves it unchanged.

// The ONE review-record read, usable inside the land and outside it (cloud-land.mjs reads the
// same way for the tip it hands off). `tip` and `base` are the commits the key is taken over: the
// land passes its snapshot's `branchSha` and `base.sha`, never a fresh `git rev-parse HEAD`.
// `keyDir` is any checkout whose object store holds `tip`.
// Returns { planId, record, current, patchId, fault }:
//   record   the stored record or null (none recorded, or no plan id)
//   current  record.patchId === patchId (the record reviewed THIS tip's reviewable content)
//   patchId  the tip's key: hex, 'empty' (no reviewable path changed) or null (uncomputable)
//   fault    null, or { kind: 'fetch' | 'malformed' | 'key', code, message } — a store read or key computation that failed.
//            A fault is NEVER "no review": the caller halts on it.
export function readCurrentReviewRecord(
  repoDir,
  planId,
  {
    tip,
    base,
    keyDir = repoDir,
    read = readReviewRecord,
    key = reviewKeyPatchId,
    family = 'review',
  } = {},
) {
  const out = { planId: planId || null, record: null, current: false, patchId: null, fault: null };
  if (!out.planId) return out;
  try {
    out.record = read(repoDir, out.planId, family).record ?? null;
  } catch (e) {
    out.fault = {
      kind: e?.code === 'MALFORMED_RECORD' ? 'malformed' : 'fetch',
      code: e?.code || 'READ_FAILED',
      message: e?.message || String(e),
    };
    return out;
  }
  if (!out.record) return out;
  try {
    out.patchId = tip ? (key(keyDir, tip, { base }) ?? null) : null;
  } catch (e) {
    out.fault = { kind: 'key', code: e?.code || 'KEY_FAILED', message: e?.message || String(e) };
  }
  out.current = reviewRecordCurrent(out.record, out.patchId);
  return out;
}

// One read per land, memoised on the land's `state` object (a WeakMap, so nothing lands in the
// state dump every seam halt prints). The review seam, the findings gate and the marker-status
// table all read this same result.
const REVIEW_RECORD_READS = new WeakMap();

// The land's review-record read. A fault maps to the seam the land already uses for a coord read
// that failed: an unreachable reviews ref is COORD_CONTENTION (the snapshot's own fetch-failure
// code: nothing held, a bare re-invoke re-fetches); a malformed stored record is PREFLIGHT_FAIL
// (a re-invoke would read the same bytes). `seamFault` carries { code, reason } for the caller to
// emit. DRY builds the result from the existing fakes: DW_FAKE_REVIEW_VERDICT (+ provenance) is a
// current record, DW_FAKE_FINDINGS its findings.
export function recordedReviewRecord(MAIN, slug, state = null) {
  if (state && REVIEW_RECORD_READS.has(state)) return REVIEW_RECORD_READS.get(state);
  const D = landDeps();
  let rr;
  if (D.env.DRY) {
    const verdict = D.dry.reviewVerdict();
    const fake = verdict && D.dry.findings() ? D.L.parseFindingsRecord(D.dry.findings()) : null;
    rr = {
      planId: reviewSubjectId(slug),
      record: verdict
        ? {
            verdict,
            patchId: 'dry',
            findings: fake?.findings ?? [],
            method: { lane: D.dry.reviewProvenance() || '' },
          }
        : null,
      current: Boolean(verdict),
      patchId: verdict ? 'dry' : null,
      fault: null,
    };
  } else {
    const snap = state?.snapshot ?? landSnapshot();
    rr = readCurrentReviewRecord(MAIN, reviewSubjectId(slug), {
      tip: snap?.branchSha ?? null,
      base: snap?.base?.sha ?? undefined,
    });
  }
  rr.seamFault = rr.fault
    ? {
        code: rr.fault.kind === 'fetch' ? D.L.SEAM.COORD_CONTENTION : D.L.SEAM.PREFLIGHT_FAIL,
        reason:
          rr.fault.kind === 'malformed'
            ? `the review record for plan ${rr.planId} on coord/reviews is malformed ` +
              `(${rr.fault.message}). NOT landed. A malformed record is never read as "no review": ` +
              `re-record the review (/gpt-review, or node scripts/record-review.mjs for a tier with ` +
              `no runner) so a valid record replaces it, then re-invoke.`
            : `could not read the review record for plan ${rr.planId} from origin's coord/reviews ` +
              `(${rr.fault.code}: ${rr.fault.message}). Nothing is held; re-invoke once origin is ` +
              `reachable. An unreadable record is never read as "no review".`,
      }
    : null;
  if (state) REVIEW_RECORD_READS.set(state, rr);
  return rr;
}

// How the review ran, for the land log and the status table: the record's method receipt (lane,
// model, counts) and who wrote it. Empty when the record carries none.
function reviewRecordProvenance(record) {
  if (!record) return '';
  const m = record.method || {};
  const counts =
    m.counts && typeof m.counts === 'object'
      ? Object.entries(m.counts)
          .map(([k, v]) => `${k}=${v}`)
          .join(' ')
      : '';
  const parts = [m.lane, m.model, counts].filter((p) => typeof p === 'string' && p.trim());
  const writer = record.writer?.kind ? ` [${record.writer.kind}]` : '';
  return parts.length ? `${parts.join(' ')}${writer}` : writer.trim();
}

// The short form of a patch-id key for operator-facing text.
const shortKey = (k) => (k ? (k === 'empty' ? 'empty' : String(k).slice(0, 9)) : 'uncomputable');

// The REVIEW_NEEDED seam's view of the one read: `{ verdict, detail }` when the record is current
// for the tip, else null. Same return shape the seam and its provenance log line always took.
export function currentReviewVerdict(MAIN, slug, state = null) {
  const rr = recordedReviewRecord(MAIN, slug, state);
  if (!rr.current || !rr.record) return null;
  return { verdict: rr.record.verdict, detail: reviewRecordProvenance(rr.record) };
}

// The stale-record facts the REVIEW_NEEDED reason names: a record exists but reviewed other
// reviewable content than the tip carries. null when there is no record, or it is current.
export function staleReviewRecordFacts(rr) {
  if (!rr?.record || rr.current) return null;
  return {
    verdict: rr.record.verdict,
    recordedPatchId: shortKey(rr.record.patchId),
    tipPatchId: shortKey(rr.patchId),
  };
}

// The marker-status table's Review row, from the memoised read (never a second read).
function reviewRecordStatusRow(state) {
  const rr = state ? REVIEW_RECORD_READS.get(state) : null;
  if (!rr) return 'Review: not read (the review record is read once, at the review seam)';
  if (rr.fault) return `Review: unreadable (${rr.fault.code})`;
  if (!rr.planId) return 'Review: no plan id in the slug, so no review record';
  if (!rr.record) return `Review: not recorded (no record for plan ${rr.planId} on coord/reviews)`;
  const prov = reviewRecordProvenance(rr.record);
  return (
    `Review: ${rr.record.verdict}${prov ? ` (${prov})` : ''} @ patch-id ` +
    `${shortKey(rr.record.patchId)} — ` +
    (rr.current
      ? 'current (the record key matches the tip)'
      : `STALE (the tip's key is ${shortKey(rr.patchId)})`)
  );
}

/** A current family record clears the checkpoint; DRY retains its existing hook. */
export function recordedWikiDecision(MAIN, slug, wtPath, state = null) {
  const D = landDeps();
  if (D.env.DRY) return D.dry.wikiDecision() || null;
  return recordedFamilyMarker(MAIN, slug, wtPath, 'wiki', state)?.verdict ?? null;
}

/** Current family record, in the seam's historical { verdict, detail } shape. */
export function recordedFamilyMarker(MAIN, slug, wtPath, familyKey, state = null) {
  try {
    const rr = currentFamilyRecord(MAIN, slug, wtPath, familyKey, state);
    return rr.current ? { verdict: rr.record.verdict, detail: rr.record.detail } : null;
  } catch (e) {
    if (e.kind !== 'key' || familyKey === 'liveCheck') throw e;
    // Lookup precedes the resume valve: a bad key remains a preflight halt even on --resume.
    const D = landDeps();
    D.spine.emitSeam(
      D.L.SEAM.PREFLIGHT_FAIL,
      `${familyKey} record key is uncomputable (${e.message}). NOT landed. Correct the configuration, then re-invoke.`,
      state ?? {},
    );
  }
}

export function recordedConclusionVerdict(MAIN, slug, wtPath, state = null) {
  return recordedFamilyMarker(MAIN, slug, wtPath, 'conclusion', state);
}

// Finding dispositions resolve against the current plans authority. A missing record or an
// authority fault never resurrects a legacy checkout plan. DRY has no real corpus.
// Plan 6952 shares one plans read across the findings gate to avoid a read per finding.
export function planExistsChecker(wtPath, { readIo = currentPlanIo } = {}) {
  let plans;
  return (id) => {
    const D = landDeps();
    if (D.env.DRY) return true;
    if (!String(id || '').trim()) return false;
    plans ??= readIo(wtPath).list('docs/superpowers/plans', { recursive: true }).join('\n');
    return D.L.planIdInTree(plans, id);
  };
}

export function planExistsAtLand(wtPath, id, opts = {}) {
  return planExistsChecker(wtPath, opts)(id);
}

// plan 1573: win32-only preflight for the ephemeral land checkout's Windows MAX_PATH (260)
// hazard. Session 1436 (2026-07-07) hit `fatal: … Filename too long` mid-land — the ephemeral
// dir name plus a sufficiently deep committed path (a large generated-data subtree, in that
// incident) overflowed
// MAX_PATH with `core.longpaths` unset — and unblocked it with a one-off repo-local
// `git config core.longpaths true`. land-lib's dir-name truncation (this same plan) removes
// most of the overflow, but a sufficiently deep committed path can still exceed MAX_PATH on a
// `core.longpaths`-unset checkout, so both fixes ship together. Spec verdict (board-pass
// 2026-07-07 evening): SET-SILENTLY when unset, not assert-and-instruct — self-healing matches
// done-worktree's style, the setting is safe on any Git-for-Windows this repo supports, and
// assert-and-instruct only turns a one-line fixable condition into an avoidable operator
// round-trip. Repo-local (`--local`), so it is shared by every worktree of this .git (confirmed
// by the session-1436 mitigation) — set once here, never re-asked.
// Exported for direct unit testing (done-worktree.test.mjs) — this shells out to REAL git
// (`run` is not mockable here), so tests drive it against a real temp repo.
export function ensureLongpathsWin32(MAIN) {
  const D = landDeps();
  if (process.platform !== 'win32' || D.env.DRY) return;
  let unset = false;
  try {
    D.spawn.run('git', ['-C', MAIN, 'config', '--get', 'core.longpaths']);
  } catch {
    unset = true; // `git config --get` exits non-zero only when the key is unset
  }
  // review fix: `current` not-'true' collapses BOTH "unset" and "explicitly false" into the same
  // branch — only genuinely UNSET may be silently set; an operator's deliberate `false` (e.g.
  // working around a tool that mishandles long-path-enabled repos) must never be clobbered.
  if (!unset) return;
  D.spawn.run('git', ['-C', MAIN, 'config', '--local', 'core.longpaths', 'true']);
  process.stdout.write(
    'done-worktree: core.longpaths was unset — set true repo-local (win32 MAX_PATH preflight, plan 1573)\n',
  );
}

// ── preflight (returns a seam or null) ───────────────────────────────
// Exported for direct unit testing (done-worktree.test.mjs) — like ensureLongpathsWin32
// above, this shells out to REAL git via `run()`, so tests drive it against a real repo.
export function preflight(wtPath, branch, state) {
  const D = landDeps();
  // plan 5282: under --dry-run only the pushed-tip check runs — its two reads carry their own DRY
  // fakes (DW_FAKE_BRANCH_TIP / DW_FAKE_REMOTE_BRANCH_TIP), so a dry trace can prove the refusal.
  if (D.env.DRY) return pushedTipSeam(wtPath, branch, state);
  ensureLongpathsWin32(state.main);
  // plan 3422 D4: an ORPHANED in-progress merge/rebase left in the worktree, caught HERE rather
  // than at the queue head (plan 1917 arrived at the head with an unfinished MERGE_HEAD carrying 32
  // unresolved conflicts). Both shapes stop here — conflicted (unmerged paths) and fully resolved
  // but uncommitted — with the state named and the remedy printed. It HALTS, never auto-aborts:
  // discarding someone's half-finished conflict resolution to save a preflight is not ours to do.
  // plan 5282: the spine itself never starts a rebase any more, so there is no spine-owned rebase
  // to resume here — any leftover mutation is the author's.
  const mut = worktreeMutationKind(wtPath);
  if (mut)
    return {
      code: D.L.SEAM.PREFLIGHT_FAIL,
      reason:
        `orphaned-merge-in-progress: this worktree has an unfinished ${mut} (plan 3422 D4). A land ` +
        `cannot merge over one. Finish it or discard it in the worktree FIRST, then re-invoke:\n` +
        `  finish:  resolve the conflicts, then ` +
        `${mut === 'merge' ? '`git commit`' : '`git rebase --continue`  (or `git am --continue`)'}\n` +
        `  discard: ${mut === 'merge' ? '`git merge --abort`' : '`git rebase --abort`  (or `git am --abort`)'}\n` +
        `This is NOT auto-aborted on purpose — discarding it would throw away real resolution ` +
        `work. ` +
        (mut === 'merge'
          ? `For a 🟥 seed shard, first run \`node scripts/project/seed-shard-merge.mjs resolve\` in this merge. ` +
            `For each shard it leaves (every conflicted shard if refused), even if only its sidecar conflicted, ` +
            `take both paths (\`git checkout origin/master -- <both paths>\`; \`git checkout --theirs\` for unmerged paths) ` +
            `and re-run the plan's apply script, never hand-merge `
          : `A 🟥 seed shard starts from origin/master's copy (\`git checkout --ours\` in this ${mut}) ` +
            `+ a re-run of the plan's apply script, never a hand-merge `) +
        `(push-and-land-triage.md § Seed shard conflict).`,
    };
  // plan 3974 T0: `--no-optional-locks` — a bare `git status` refreshes (writes) the worktree's
  // private index.
  const dirty = D.spawn.run('git', ['--no-optional-locks', '-C', wtPath, 'status', '--porcelain']);
  // plan 985: tolerate the lone cut-worktree `.owner` marker (see L.filterPreflightDirty) —
  // any OTHER dirty path still fails the clean-check.
  const meaningful = D.L.filterPreflightDirty(dirty);
  if (meaningful.length)
    return {
      code: D.L.SEAM.PREFLIGHT_FAIL,
      reason: `worktree not clean:\n${meaningful.join('\n')}`,
    };
  const pushed = pushedTipSeam(wtPath, branch, state);
  if (pushed) return pushed;
  // plan 3682: a worktree branch must never carry a committed sweep-checkpoint file (see
  // sweepCheckpointOnWorktreeBranch's header comment). A thrown diff failure is a hard
  // PREFLIGHT_FAIL here, never a silent pass-through.
  let sweepCheckpointHit;
  try {
    // plan 4057 defect 3 / plan 5729: the base is a SHA, never the mutable `origin/master` ref —
    // since 5729 the land snapshot's pinned masterTip (one fetch, already taken), so no ref churn
    // between this guard and the rest of the land can move it.
    sweepCheckpointHit = D.spine.sweepCheckpointOnWorktreeBranch(
      wtPath,
      branch,
      state.snapshot.masterTip,
    );
  } catch (err) {
    return {
      code: D.L.SEAM.PREFLIGHT_FAIL,
      reason:
        `sweep-checkpoint worktree-branch diff guard failed (plan 3682, fail-closed): ` +
        `${err.message || err}. Investigate (stale/locked refs, an unreachable origin/master, ` +
        `network), then re-run.`,
    };
  }
  if (sweepCheckpointHit)
    return {
      code: D.L.SEAM.PREFLIGHT_FAIL,
      reason:
        `worktree branch carries a committed weekly-sweep checkpoint file (plan 3682): ` +
        `${sweepCheckpointHit.join(', ')}. The sweep deletes this file on a COMPLETED pass, so ` +
        `a branch still carrying one means the render pass did NOT finish. Either finish it ` +
        `(pull this branch and re-run weekly-price-sweep.py with --resume --checkpoint-push ` +
        `until it completes and deletes the file) or drop it before landing ` +
        `(\`git rm ${sweepCheckpointHit.join(' ')}\` + commit).`,
    };
  return null;
}

// plan 5282: the merge takes origin/<branch> AS IT STANDS, pinned to the tip this land reviews.
// plan 5729: that pushed tip is the land snapshot's `branchSha` (one checked fetch, already taken;
// a branch absent on origin was refused there), so this check compares the worktree HEAD to it
// ONCE — no fetch and no ls-remote of its own. Local commits not yet pushed would be refused at the
// queue head (land-lib's `branch-tip-moved`) after the whole wait, and a remote someone else moved
// would be merged against a review that never saw it, so both stop here.
function pushedTipSeam(wtPath, branch, state) {
  const D = landDeps();
  const fail = (reason) => ({ code: D.L.SEAM.PREFLIGHT_FAIL, reason });
  // DRY: the check runs only when a scenario injects DW_FAKE_REMOTE_BRANCH_TIP (a dry worktree has
  // no real HEAD to compare); unset means "the branch is pushed".
  if (D.env.DRY && D.dry.remoteBranchTip() === undefined) return null;
  let head;
  let remote;
  try {
    head = worktreeHeadSha(wtPath);
  } catch (e) {
    return fail(`cannot read the worktree HEAD of ${branch}: ${e.message || e}`);
  }
  remote = state.snapshot.branchSha;
  if (remote === head) return null;
  if (!D.env.DRY && isAncestor(wtPath, remote, head)) {
    let aheadShas = '';
    try {
      aheadShas = D.spawn
        .run('git', ['-C', wtPath, 'rev-list', '--abbrev-commit', `${remote}..${head}`])
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' ');
    } catch {
      /* the count is decoration — the refusal stands without it */
    }
    return fail(
      `branch has unpushed commits: ${aheadShas || `${remote.slice(0, 9)}..${head.slice(0, 9)}`} — ` +
        `push them (\`git push origin ${branch}\`), re-record the review if the pushed tip is new, ` +
        `then re-invoke. The land merges origin/${branch} exactly as pushed.`,
    );
  }
  return fail(
    `origin/${branch} (${remote.slice(0, 9)}) is not the worktree HEAD (${head.slice(0, 9)}) and ` +
      `HEAD does not simply extend it — someone pushed the branch after this worktree's last ` +
      `commit, or the branch was force-pushed. NOT landed. Reconcile the worktree with ` +
      `origin/${branch} (\`git log --oneline ${head.slice(0, 9)}...origin/${branch}\` shows both ` +
      `sides), push the result, re-record the review for the new tip, then re-invoke.`,
  );
}
