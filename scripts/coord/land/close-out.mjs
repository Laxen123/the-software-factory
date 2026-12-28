// Archive/repark, board, session and dependent routing share the close-out tree IO seam.
// Normal lands seal this overlay into the merge; legacy recovery publishes it via coordWrite.
// plan 5730: the ready/ gates come from the one lane-admission predicate (a pure leaf).
import { readPlanRecord, legalParentEpicLines } from '../plan-record.mjs';
import {
  computeWaitingBlockedPromotions,
  planIndex,
  undeliveredParkLine,
  parseUndeliveredParkLine,
  PLANS_ROOT,
} from '../waiting-blocked-promotion.mjs';
import { heartbeatReleaseFor, gitMergeTickDate, readHeartbeatDays } from '../heartbeat-release.mjs';
// plan 8131: the mail-request close-out phase names (shared with queue-drain, ready-board,
// claim-plan and move-plan). Imported directly — a core module may import scripts/coord/**.
import {
  READY_FOLDER,
  MAIL_CLOSEOUT_PHASE,
  isMailCloseoutPhase,
  readMailRequestIds,
  readMergeReceipt,
  upsertFrontmatterKey,
} from '../build-index-lib.mjs';
import { mkdirSync, rmSync } from 'node:fs';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  pendingCloseOut,
  closeOutConfig,
  ensureDestination,
  removeStaleCopies,
  closeOutGit,
  closeOutRun,
  closeOutSession,
  syncCloseOutAdopt,
  withCloseOutTree,
  closeOutChanges,
  CLOSE_OUT_PHASE,
} from './close-out-io.mjs';
import { git, coordWrite } from '../coord-git.mjs';
import { currentPlanIo, readPlanSnapshot, planStoreWrite } from '../plan-store-ref.mjs';
import { boardViewIo } from '../board-view.mjs';
import { landDeps } from './deps.mjs';
import { stampArchiveMetadata } from '../plan-archive-meta.mjs';
// plan 3961 T3.3: dequeueQueueIfHeld moved to queue.mjs the same move that took it out of the
// `spine` group above — a sibling-core-module import, no container needed.
import { dequeueQueueIfHeld } from './queue.mjs';

// plan 4066 task 0: the member-level container-read manifest for this module — see
// preflight.mjs's own CONTAINER_READS comment for what asserts it and when, and
// container-manifest.mjs's header for the aggregator itself. Generated, not hand-typed;
// regenerate with the same scanner on a real change to this file's container reads.
export const CONTAINER_READS = Object.freeze({
  L: Object.freeze([
    'ARCHIVE_DELIVERY',
    'SEAM',
    'ambiguousCarryForwardMints',
    'archivePlanAction',
    'archiveUnresolvedReason',
    'buildPlanIdIndex',
    'carryForwardAlreadyFiled',
    'carryForwardMints',
    'classifyCarryForwards',
    'isMvBadSource',
    'isRowAbsentError',
    'nextHeartbeatDate',
    'planSummary',
    'readHeartbeatDays',
    'rowSlugFromIndex',
    'sessionNumFromSessionFile',
    'statusAlreadyCompleted',
  ]),
  atomicWrite: Object.freeze(['atomicWriteTextSync']),
  batchPaths: Object.freeze(['batchMdRel', 'stampBatchStatus']),
  blockedByLib: Object.freeze(['DELIVERY_KEY', 'readDeliveryFact', 'withDeliveryFact']),
  boardLib: Object.freeze([
    'findRowLineIndex',
    'removeRows',
    'rowKeysForPlan',
    'rowSlugsForPlanIdLines',
    'splitBoard',
  ]),
  buildIndexLib: Object.freeze(['MUTATION_BANNER_FLAG', 'isWaitingFolder']),
  drainRun: Object.freeze(['carryForwardSlug', 'readOperatorSpendCeilingUsd']),
  dry: Object.freeze(['heartbeatDays']),
  env: Object.freeze(['DRY']),
  planBodyState: Object.freeze(['stampArchivedStatus', 'stampHeartbeatRun']),
  planCostBanner: Object.freeze(['promotionSpendHold']),
  queueDrain: Object.freeze(['originExecutedPlanIds', 'readCloudExecStamp']),
  spawn: Object.freeze(['node']),
  spine: Object.freeze(['emitSeam', 'landDeliveryFact', 'resolvePlanRelForSlug', 'tryStep']),
});

function archiveDelivery(MAIN, state, phase) {
  const { ARCHIVE_DELIVERY } = landDeps().L;
  if (phase === CLOSE_OUT_PHASE.CANDIDATE) return ARCHIVE_DELIVERY.NOT_PUSHED;
  if (phase === CLOSE_OUT_PHASE.DELIVERED) return ARCHIVE_DELIVERY.MERGED;
  try {
    if (!state.mergeSha) return ARCHIVE_DELIVERY.UNCONFIRMED;
    git(MAIN, ['merge-base', '--is-ancestor', state.mergeSha, 'refs/remotes/origin/master']);
    return ARCHIVE_DELIVERY.MERGED;
  } catch {
    return ARCHIVE_DELIVERY.UNCONFIRMED;
  }
}

// The one ARCHIVE_UNRESOLVED halt: the pre-queue check and both close-outs use it, so the code, the
// slot release and the wording cannot differ. A merge that is not pushed records no merge sha.
export function haltArchiveUnresolved(MAIN, state, missing, phase = pendingCloseOut()?.phase) {
  const D = landDeps();
  const delivery = archiveDelivery(MAIN, state, phase);
  if (delivery === D.L.ARCHIVE_DELIVERY.NOT_PUSHED) state.mergeSha = null;
  state.archiveDelivery = delivery;
  D.spine.emitSeam(
    D.L.SEAM.ARCHIVE_UNRESOLVED,
    D.L.archiveUnresolvedReason({
      slug: state.slug,
      missing,
      delivery,
      mergeSha: state.mergeSha,
      batch: Boolean(state.batch),
    }),
    state,
  );
}

const planIdLabel = (slug) => {
  const planId = (String(slug).match(/^(\d{3,})-(?![0-9])/) || [])[1];
  return planId ? `id ${planId}` : `slug ${slug}`;
};

// The first plan this land would have to file that `lsPlans` holds neither live nor archived, as
// the label haltArchiveUnresolved prints, or null. Same resolvers as the close-outs below: the
// slug resolver for one plan (legacy names included), the exact id index for batch members.
export function missingPlanToFile(lsPlans, state) {
  const D = landDeps();
  if (state.batch) {
    const members = state.batch.manifest?.members || [];
    const index = D.L.buildPlanIdIndex(lsPlans, members);
    const gone = members.find((id) => {
      const rec = index.get(String(id));
      return !rec?.live && !rec?.archived;
    });
    return gone === undefined ? null : `member id ${gone}`;
  }
  const found =
    D.spine.resolvePlanRelForSlug(lsPlans, state.slug) ||
    D.spine.resolvePlanRelForSlug(lsPlans, state.slug, { archived: true });
  return found ? null : planIdLabel(state.slug);
}

function boardRemoveIdempotentRows(state, rowSlugs, label) {
  const D = landDeps();
  try {
    const overlay = pendingCloseOut();
    if (overlay) {
      const path = overlay.io().config().paths.boardFile;
      overlay.changes[path] = D.boardLib.removeRows(overlay.io().read(path), rowSlugs).content;
    } else D.spawn.node('board.mjs', 'remove', ...rowSlugs);
  } catch (e) {
    if (!D.L.isRowAbsentError(`${e.stderr || ''}${e.stdout || ''}${e.message || ''}`)) throw e;
  }
}

// plan 4695 D3: does MAIN's board file (the finish tree, just reset to origin/master) still carry
// any supplied row key? Fails TOWARD removing: DRY, an unreadable board or any parse error answers true, so
// the idempotent remove above runs exactly as it did before this check existed.
export function boardRowPresent(MAIN, slug) {
  const D = landDeps();
  if (D.env.DRY) return true;
  try {
    const { paths } = closeOutConfig(MAIN);
    const content = pendingCloseOut()
      ? readFileSync(`${MAIN}/${paths.boardFile}`, 'utf8')
      : currentPlanIo(MAIN).read(paths.boardFile);
    const lines = content.split('\n');
    return (Array.isArray(slug) ? slug : [slug]).some(
      (key) => D.boardLib.findRowLineIndex(lines, key) >= 0,
    );
  } catch {
    return true;
  }
}

// plan 651: stage the plan-file move to `dest` idempotently across whatever partial
// state a crashed prior run left behind (L.archivePlanAction decides). `src` is
// resolvePlanRel's result (null ⇒ already at `dest` ⇒ noop). The 'restore-move' path
// heals the "deletion unstaged + untracked dest copy" half-state the plan names: bring
// the tracked content back to src, then `git mv -f` it over the untracked dest copy.
// DRY keeps the plain `mv` trace greppable for the spine tests. `dest` is archive/<base>
// for a normal land and waiting-date/<base> for a plan-1329 heartbeat re-file — the
// move mechanics are identical, only the destination folder differs.
function movePlanFileIdempotent(MAIN, src, dest) {
  const D = landDeps();
  if (!src) return; // resolvePlanRel found it already at dest (or absent) — idempotent no-op
  // plan 1329: a heartbeat re-files INTO waiting-date/, a LIVE folder (unlike archive/, which
  // resolvePlanRel excludes → src null → the guard above). So on a heartbeat re-run after the
  // move already committed, resolvePlanRel resolves src = dest — `git mv a a` would error
  // "bad source". src === dest means the file is already where it belongs: idempotent no-op.
  if (src === dest) return;
  if (D.env.DRY) {
    closeOutGit(MAIN, ['mv', src, dest]);
    return;
  }
  const action = D.L.archivePlanAction(src, existsSync(`${MAIN}/${src}`));
  if (action === 'restore-move') {
    // tracked-but-missing working file: restore the committed content, then move it.
    closeOutGit(MAIN, ['checkout', 'HEAD', '--', src]);
  }
  if (action === 'move' || action === 'restore-move') {
    // plan 1452/1475 (item 2): git mv does NOT create the destination directory, and git cannot
    // track an empty one — so a status lane that has never held a file (a fresh archive/ on a
    // sibling with zero archived plans, a heartbeat's waiting-date/) is absent from the checkout
    // until the first file lands. coord-git's shared ensureMvDestDir mkdirs it (recursive,
    // idempotent) against the SAME tree the mv runs in — DRY already returned above, so this
    // branch is real-git only.
    ensureDestination(MAIN, dest);
    // -f tolerates a leftover untracked dest copy from a crashed prior run.
    try {
      closeOutGit(MAIN, ['mv', '-f', src, dest]);
    } catch (e) {
      // plan 960: `git mv` can rename the working-tree file (src→dest on disk) and THEN fail the
      // index write with the transient `unable to write new index file`. gitMain's retried
      // `git mv -f src dest` then dies "bad source" because src is already gone. Tolerate that ONLY
      // when the move demonstrably already happened (src absent, dest present): the lost index
      // update is recovered by the close-out `git add dest` + pathspec commit, which re-derive the
      // rename from the on-disk state. A "bad source" with src still present is a real error.
      const msg = `${e.stderr || ''}${e.message || ''}`;
      const moved = !existsSync(`${MAIN}/${src}`) && existsSync(`${MAIN}/${dest}`);
      if (!(D.L.isMvBadSource(msg) && moved)) throw e;
    }
  }
}

// plan 1508: verify the close-out ACTUALLY reached origin before the spine may report SUCCESS /
// closedOut:true. `board.mjs remove` publishes through its OWN coordWrite (objects pushed straight
// to origin; until plan 5400 a SEPARATE disposable clone directory) — a different process from the
// close-out archive commit's pushMaster(MAIN) above, so a local git success on MAIN proves
// nothing about whether THAT push actually landed on origin. Plan 1384's land reported
// SUCCESS/closedOut:true while its board-row-removal push silently never reached origin for
// ~2.5h, hard-blocking every sibling's pre-push (ARCHIVED_PLAN_ACTIVE_ROW). Fetch origin FRESH
// (a push performed from a different checkout does not update THIS worktree's remote-tracking
// ref) and assert on origin/master: every board row this close-out believes it removed is gone,
// and every plan it believes it archived actually sits in its expected status folder. Throws
// (never returns a boolean) on any mismatch, tagged `.closeOutUnverified` so main()'s catch can
// record a distinct CLOSEOUT_UNVERIFIED sidecar (never SUCCESS) instead of the generic CRASH
// label. Covers BOTH lanes: single-plan (state.slug / state.planArchived) and batch
// (state.batch.rowSlugs / state.batch.dispositions, stamped by closeOutBatch). No-op under DRY
// (nothing was really pushed). Exported for a direct real-git-fixture test.
//
// plan 1578 (generalizing this fix into the shared seam, review finding 5): coordWrite itself
// now asserts (assertPushReachedOrigin, coord-git.mjs) that ITS push reached origin before
// returning success — so `board.mjs remove`'s specific push (the trigger case above) is now
// caught INSIDE board.mjs/coordWrite, before this function ever runs, and the board-row-removal
// half of the checks below is BELT-AND-SUSPENDERS for that lane, not the primary guard anymore.
// This function is KEPT, not shrunk: the close-out archive commit (the `git mv` into archive/ +
// pushMaster(MAIN) above) is a SEPARATE push path that does not route through coordWrite at all,
// so the archive-file-landed check below remains the ONLY guard against that push silently never
// reaching origin. (It also still re-verifies board-row-removal as a genuine end-to-end assert —
// harmless and cheap once already fetched — rather than trusting coordWrite's internal check by
// name alone.)
// plan 1508 review fix (cleanup 5): the recurring "read something from origin/master, tag ANY
// failure closeOutUnverified" shape (fetch / board show / board parse / ls-tree, below) factored
// into one wrapper — a future tag/message change edits ONE place instead of 4 near-identical
// try/catch blocks.
export function recoverBatchStateFromPriorSidecar(prior) {
  const usable = prior && prior.code !== 'SUCCESS' ? prior.batch : null;
  const rowSlugs = (usable && usable.rowSlugs) || [];
  const dispositions = (usable && usable.dispositions) || [];
  return {
    manifest: null,
    dispositions,
    rowSlugs,
    recovered: rowSlugs.length > 0 || dispositions.length > 0,
  };
}

// Tag the error so main()'s catch can record CLOSEOUT_UNVERIFIED instead of the generic CRASH
// label, and carry a uniform recovery instruction (this is a bookkeeping-only gap — the merge
// already reached origin — re-invoking is safe/idempotent; a hand-merge is NEVER the recovery).
let _preResolvedExecutedPlanIds;

export function closeOut(MAIN, state, carryForwards, { executedPlanIds } = {}) {
  _preResolvedExecutedPlanIds = executedPlanIds;
  try {
    closeOutBody(MAIN, state, carryForwards);
  } finally {
    _preResolvedExecutedPlanIds = undefined;
  }
}

function closeOutBody(MAIN, state, carryForwards) {
  const D = landDeps();
  if (!D.env.DRY) {
    const snapshot = readPlanSnapshot(MAIN);
    if (snapshot.source === 'plans') {
      if (!/^[a-f0-9]{40,64}$/.test(state.mergeSha || '')) {
        throw new Error(
          'done-worktree: plan-store close-out requires a confirmed master merge SHA',
        );
      }
      git(MAIN, ['merge-base', '--is-ancestor', state.mergeSha, snapshot.policySha]);
      // The code merge and its master-only overlay are already proven. Never hold the
      // landing slot while the independent plan authority completes or is retried.
      dequeueQueueIfHeld(state);
      if (state.queued && !state.dequeued && !state.requeuedToTail) {
        throw new Error(
          'done-worktree: release the post-merge landing slot before retrying plan-store close-out',
        );
      }
      const key = `land:${state.slug}:${state.mergeSha}`;
      const receipt = { key, value: { slug: state.slug, mergeSha: state.mergeSha } };
      let result;
      let recovered;
      let before;
      result = planStoreWrite(MAIN, {
        tool: 'done-worktree',
        message: `docs(plans): finish close-out ${state.slug}`,
        receipt,
        mutate(reader) {
          recovered = structuredClone(state.planStoreCloseOutBase || state);
          delete recovered.planStoreCloseOutBase;
          recovered.mergeSha = state.mergeSha;
          delete recovered.deliveryCandidateSha;
          before = structuredClone(recovered);
          const mutate = () => {
            if (recovered.batch) closeOutBatch(MAIN, recovered);
            else closeOutSingle(MAIN, recovered);
          };
          const changes = closeOutChanges(MAIN, reader, mutate, CLOSE_OUT_PHASE.DELIVERED);
          return Object.fromEntries(
            Object.entries(changes).filter(([path]) => snapshot.ownsPath(path)),
          );
        },
      });
      const verified = readPlanSnapshot(MAIN, { plansSha: result.sha });
      if (JSON.stringify(verified.manifest.receipts[key]) !== JSON.stringify(receipt.value)) {
        throw new Error(
          `done-worktree: plan-store close-out receipt not verified for ${state.slug}`,
        );
      }
      if (recovered) {
        // Copy only algorithm effects; retain post-merge queue/delivery state from the spine.
        for (const [field, value] of Object.entries(recovered)) {
          if (JSON.stringify(value) !== JSON.stringify(before[field])) state[field] = value;
        }
      }
      state.planStoreCloseOut = { sha: result.sha, key, mergeSha: state.mergeSha };
      delete state.planStoreCloseOutBase;
      state.closeOutSealed = true;
    }
  }
  // Only recovery of pre-sealing lands needs a standalone bookkeeping publication.
  if (!D.env.DRY && !state.closeOutSealed) {
    const snapshot = structuredClone(state);
    let recovered;
    coordWrite(MAIN, {
      tool: 'done-worktree',
      message: `docs(plans): recover close-out ${state.slug}`,
      mutate: (reader) => {
        recovered = structuredClone(snapshot);
        return closeOutChanges(MAIN, reader, () => {
          if (recovered.batch) closeOutBatch(MAIN, recovered);
          else closeOutSingle(MAIN, recovered);
        });
      },
    });
    Object.assign(state, recovered);
    state.closeOutSealed = true;
  }

  // carry-forward gate: any ambiguous bullet with no --decision → seam, UNLESS
  // --carryforward-defer (the autonomous drain) is set, in which case we proceed and mint
  // each ambiguous bullet as its own pending-approval/ stub (plan 1419: every mint rests
  // there, uniformly with the decided bucket) — but LATER, alongside the decided cf.auto
  // bucket AFTER the parent's archive push (plan 629), so a follow-up is only opened once
  // the parent has genuinely landed (no orphan stub against an un-archived parent if the
  // close-out fails between here and the push).
  const cf = D.L.classifyCarryForwards(carryForwards || []);
  if (cf.ask.length && !state.decision && !state.carryforwardDefer) {
    D.spine.emitSeam(
      D.L.SEAM.CARRYFORWARD_AMBIGUOUS,
      `ambiguous carry-forwards: ${cf.ask.join(' | ')}`,
      state,
    );
  }

  // plan 4670 S3: normally already done by releaseSlotAfterMerge right after the merge push;
  // this call is the retry for a dequeue that failed there (and the only one on a re-invoke that
  // resumes straight into close-out).
  dequeueQueueIfHeld(state);
  mintCarryForwards(MAIN, state, cf.auto);
  if (state.carryforwardDefer && cf.ask.length) {
    mintCarryForwardItems(MAIN, state, D.L.ambiguousCarryForwardMints(cf.ask));
  }
  state.closedOut = true;
}

// plan 1364 review R2 (R2-3): the shared archive-note prefix — both closeOutSingle and
// closeOutBatch build the string "archived DATE (session N), merged SHA."; closeOutBatch
// appends its own trailing "— batch <slug> (N members)." tag after calling this. Extracted so
// the two note-building sites can't drift on the shared shape. The note is stored in the
// archived plan's frontmatter; its summary stays separate.
function archiveNotePrefix(state) {
  return `archived ${state.date} (session ${state.sessionN ?? '?'}), ${state.deliveryCandidateSha ? 'reviewed branch tip' : 'merged'} \`${state.mergeSha}\`.`;
}

function archiveMetadata(state) {
  return {
    archivedAt: state.date,
    // A sealed close-out records its reviewed branch tip; legacy recovery records the merge.
    mergedSha: state.mergeSha,
    archiveNote:
      archiveNotePrefix(state) +
      (state.batch?.manifest
        ? ` — batch ${state.slug} (${state.batch.manifest.members.length} members).`
        : ''),
  };
}

// plan 8131: does this landed plan go to the mail-request close-out phase instead of archive/?
// A plan carrying `mailRequests:` (the ledger mail ids it serves) stays open after merge until the
// change is verified live and the reply is sent or waived. A heartbeat plan keeps its own
// re-file (its cadence wins), and a plan already in the phase stays in it on a re-run.
export function isMailCloseoutRefile(body) {
  const text = String(body ?? '');
  if (readHeartbeatDays(text) != null) return false;
  return readMailRequestIds(text).length > 0 || isMailCloseoutPhase(text);
}

// plan 8131: the merge receipt the close-out stamps. `sha` is the confirmed master merge on the
// plan-store path; on the legacy sealed path (no plan store) the close-out is built inside the
// merge itself, so the sha is the reviewed branch tip and `shaKind` says so.
export function mailCloseoutReceipt(state, now = new Date()) {
  return {
    sha: state.mergeSha,
    ...(state.deliveryCandidateSha ? { shaKind: 'branch-tip' } : {}),
    branch: state.branch || `worktree-${state.slug}`,
    landedAt: now.toISOString(),
    ...(state.sessionN != null ? { session: state.sessionN } : {}),
  };
}

// plan 8131: stamp `phase: mail-closeout` + `mergeReceipt:` on the re-filed body. A body that
// already carries the phase and a receipt for the SAME sha is returned unchanged, so a replay
// after a completed or interrupted close-out never re-dates the receipt.
export function stampMailCloseout(body, receipt) {
  const prior = readMergeReceipt(body);
  if (isMailCloseoutPhase(body) && prior && prior.sha === receipt.sha) return body;
  const json = JSON.stringify(receipt).replace(/'/g, "''");
  return upsertFrontmatterKey(
    upsertFrontmatterKey(body, 'phase', MAIL_CLOSEOUT_PHASE, { preserveComment: false }),
    'mergeReceipt',
    `'${json}'`,
    { preserveComment: false },
  );
}

// The single-plan close-out (steps 3-15 of the original closeOut, extracted verbatim under
// plan 1364 Ship 3 so the batch branch above can sit beside it without duplicating the shared
// tail — LANDING row release / dequeue / carry-forward minting / `state.closedOut = true`,
// all now hoisted into closeOut itself). Behavior is BYTE-FOR-BYTE identical to before this
// extraction; only the enclosing function boundary moved.
function closeOutSingle(MAIN, state) {
  const D = landDeps();
  // SUCCESS: remove the board row outright (the lane's mutex marker), self-pushed.
  // Idempotent (plan 651): a re-run after a partial close-out finds the row already
  // gone — `row not found` is a benign no-op, not a crash. plan 4670 S3: an exclusive-lane land's
  // row (its 🟢 LANDING row) was already removed with the slot release after the merge push.
  // plan 4695 D3: skip the coord round trip when origin's board no longer carries the row (a
  // redo attempt after attempt 1 already removed it, or a slot release did). One file read.
  // plan 5385: the numeric identity survives case and SOL-segment drift.
  const planId = (state.slug.match(/^(\d{3,})-(?![0-9])/) || [])[1];
  let boardLines = [];
  if (!D.env.DRY) {
    try {
      boardLines = D.boardLib.splitBoard(readBoardFile(MAIN).content).body.split('\n');
    } catch {
      // Keep the basename fallback when the board cannot be read.
    }
  }
  const keys = D.boardLib
    .rowKeysForPlan(boardLines, planId, state.slug)
    .filter((key) => key !== state.landingRowRemoved);
  if (keys.length && boardRowPresent(MAIN, keys))
    boardRemoveIdempotentRows(state, keys, `board remove ${state.slug}`);

  // plan 822: resolve the plan file by its numeric ID (case-free), NOT the claimed slug.
  // The slug can lowercase the `NNN-PX-` category tag (`811-infra-…`) while the tracked file
  // keeps its mixed case (`811-Infra-…`); a slug-derived basename then mismatches the
  // case-sensitive ls-files match → src=null → the archive `git mv` no-ops and the close-out
  // `git add archive/<lowercase>.md` throws AFTER the merge landed, stranding the land at the
  // archive tail (2026-06-19, plan 811). Deriving base/arch from the REAL tracked basename
  // keeps the mv + add in case-lockstep — exactly what move-plan.mjs already does.
  // Modern-vs-legacy slug resolution now lives in resolvePlanRelForSlug (shared with
  // planPriorityFor — review 2328 reuse extraction); the plan-822 rationale is on it.
  const lsPlans = D.env.DRY
    ? ''
    : closeOutRun('git', ['-C', MAIN, 'ls-files', 'docs/superpowers/plans']);
  // null = the file is already in archive/ (a partial-crash re-run) → movePlanFileIdempotent no-ops
  // idempotently below. In --dry-run keep the deterministic in-progress/ fixture.
  // Both exclude archive/ → null when the plan is not in a LIVE status folder.
  const resolveLive = (opts) => D.spine.resolvePlanRelForSlug(lsPlans, state.slug, opts);
  const src = D.env.DRY ? `docs/superpowers/plans/in-progress/${state.slug}.md` : resolveLive();
  // When src is null the plan EITHER already moved to archive/ (idempotent re-run) OR is
  // genuinely missing. Resolve the archived copy to tell them apart AND recover the REAL
  // archived basename — otherwise base would fall back to the (possibly lowercase) slug and
  // idempotentArchiveIndex's exact-string key would miss the real-cased bullet → DUPLICATE.
  const archivedRel = !D.env.DRY && !src ? resolveLive({ archived: true }) : null;
  // Bug C (plan 822): src is null in TWO cases — (a) already in archive/ (a partial-crash
  // re-run → idempotent no-op, the normal path) and (b) the plan file is genuinely missing
  // from every status folder. Only (b) is broken; falling through would `git add` a
  // non-existent archive path (an opaque crash).
  // `archivedRel` distinguishes them; seam cleanly on (b) — never crash. Covers BOTH modern
  // and legacy slugs (the seam is NOT gated on planId — the crash class is identical).
  if (!D.env.DRY && !src && !archivedRel) {
    haltArchiveUnresolved(MAIN, state, planIdLabel(state.slug));
  }
  // Derive base/arch from the REAL tracked basename (case-preserving): from src (normal
  // land), else the already-archived file (idempotent re-run). The slug fallback is reached
  // only under DRY (where src is the deterministic fixture) — a non-DRY null/null seamed above.
  const base = src || archivedRel ? (src || archivedRel).split('/').pop() : `${state.slug}.md`;
  state.planArchived = base;

  // plan 1329: a recurring "heartbeat" plan (frontmatter `heartbeat: <days>`) NEVER
  // archives — running it IS the deliverable. Instead of the archive close-out below it
  // is RE-FILED to waiting-date/ +<days>, so it stays in the GENERATED active region and
  // never enters the hand-maintained archive narrative — whose consistency lint tripped
  // on every re-file before this plan (the per-cycle manual-reword toil, 1078 W27).
  // Detection reads the `heartbeat:` key off the resolved LIVE plan file (src); under DRY
  // it is injected via DW_FAKE_HEARTBEAT_DAYS so the spine test exercises the re-file
  // trace. A re-run after the plan already moved back to waiting-date/ still resolves it
  // via src (waiting-date/ is a live folder) and reads the same key → idempotent.
  // Route the DRY test hook through the SAME L.readHeartbeatDays parser as the real path (by
  // wrapping the injected value in a one-key frontmatter string) so the two can never diverge
  // on what counts as a valid heartbeat — and so `readHeartbeatDays` stays the single source of
  // truth (it already returns null-or-positive-int, so no follow-on re-check is needed).
  const srcBody =
    !D.env.DRY && src && existsSync(`${MAIN}/${src}`)
      ? readFileSync(`${MAIN}/${src}`, 'utf8')
      : null;
  const heartbeatDays = D.env.DRY
    ? D.L.readHeartbeatDays('---\nheartbeat: ' + (D.dry.heartbeatDays() ?? '') + '\n---\n')
    : srcBody !== null
      ? D.L.readHeartbeatDays(srcBody)
      : null;
  const heartbeat = heartbeatDays != null;
  // Mark the outcome so formatReport says "re-filed to waiting-date/", not "archived" — set
  // regardless of whether the stamp below runs, so the report is honest even on an edge where
  // the moved file is momentarily absent.
  if (heartbeat) state.heartbeatReparked = base;
  // plan 8131: a delivered mail-request plan is re-filed to ready/ in the close-out-only phase
  // instead of archived. A re-run finds it already in ready/ (a live folder, so src === dest)
  // and reads the same frontmatter, so the decision is stable across replays.
  const mailCloseout = !heartbeat && srcBody !== null && isMailCloseoutRefile(srcBody);
  if (mailCloseout) {
    if (!state.mergeSha) {
      throw new Error(
        `done-worktree: refusing to re-file ${base} for the mail-request close-out without a ` +
          'merge sha (plan 8131: a merge receipt is never stamped without a merge).',
      );
    }
    state.mailCloseoutRefiled = base;
  }

  // ── ATOMIC CLOSE-OUT MOVE (plan 399; heartbeat re-file plan 1329) ─────
  // The plan move, archive metadata, dependent moves and bookkeeping land in the same
  // close-out overlay. Plan lists are built on read and the historical archive ledger is frozen.
  //
  // Bug A (plan 367): resolve the plan's ACTUAL status folder — it is NOT always
  // in-progress/ (a drain operator-checkpoint block lands from waiting-operator/).
  // `src` (resolved by ID above, plan 822) carries the real status folder + casing.
  // `dest` = archive/<base> for a normal land, waiting-date/<base> for a heartbeat.
  // plan 3960 cluster-3 review fix: this write used to hardcode the literal folder names while
  // the VERIFY step a few hundred lines below (`expectDir`, ~13439) already read them through
  // ARCHIVE_FOLDER / WAITING_DATE_FOLDER — a renamed lane would break the two asymmetrically
  // (the write would land in the OLD name, the verify would look for the NEW one).
  // plan 8131: ready/<base> for a mail-request close-out re-file.
  const dest = heartbeat
    ? `docs/superpowers/plans/${D.buildIndexLib.WAITING_DATE_FOLDER}/${base}`
    : mailCloseout
      ? `docs/superpowers/plans/${READY_FOLDER}/${base}`
      : `docs/superpowers/plans/${D.buildIndexLib.ARCHIVE_FOLDER}/${base}`;
  // plan 651: idempotent across a crashed prior run's half-staged move (the bare
  // `if (src) git mv` used to crash on a leftover untracked dest copy / missing src).
  movePlanFileIdempotent(MAIN, src, dest);
  // plan 1175/1184: after the move, remove any stale UNTRACKED same-basename copy that remained
  // in another (non-archive/) plan subfolder — the auto-heal Stop-hook would re-track it and
  // trip archive-consistency next push. This is a GENERAL duplicate safety net (any non-archive/
  // folder), not archive-specific, so it runs on the heartbeat re-file too; it only removes
  // UNtracked dups, so the freshly-tracked waiting-date/ copy is never touched.
  if (!D.env.DRY && base) {
    removeStaleCopies(MAIN, base);
  }

  // Resolve the session file + number up-front — a heartbeat body stamp records the
  // session that ran, so sessionN must be known BEFORE the stamp. An archive stamp
  // doesn't use it, but sharing the resolution keeps one code path (plan 427: sessionN
  // ← the resolved session-file name; the board row that also carried it was removed
  // above). DRY leaves sessionN null so the dry-run note is byte-for-byte unchanged.
  const closeCfg = closeOutConfig(MAIN);
  const sf = closeOutSession(MAIN, state.slug, closeCfg.handoffLayout);
  state.sessionN = D.L.sessionNumFromSessionFile(sf);

  // Body stamp on the moved file at `dest` (re-staged into the one close-out commit;
  // plan 651: gate on the moved file existing, NOT `src`, so a re-run that already moved
  // it — src null — still stamps). A heartbeat re-file re-dates Blocked-by/Trip-date
  // +<days> and records the run (stampHeartbeatRun KEEPS the trip marker, deterministic
  // for the same run/next dates → idempotent re-run). A normal land stamps ✅ COMPLETED
  // + drops any stale Blocked-by/LAND_BLOCKED note (plan 619 — the 2026-06-14 plan-612
  // false-alarm where an archived body read READY + Blocked-by though the code shipped).
  if (!D.env.DRY) {
    const planAbs = `${MAIN}/${dest}`;
    if (existsSync(planAbs)) {
      const body = readFileSync(planAbs, 'utf8');
      if (heartbeat) {
        // Idempotency guard: if the body already records THIS land (its mergeSha, stable
        // across retries), skip re-stamping. Without it, a crash-retry on a LATER calendar
        // day would recompute nextDate/Last-run from the retry's wall-clock `state.date` and
        // drift the recurring cadence forward. (A crash BEFORE this stamp, retried a later
        // day, can still re-date by the retry-gap — self-correcting next cycle, matching the
        // archive path's own statusAlreadyCompleted tolerance.)
        if (!(state.mergeSha && body.includes(`landed \`${state.mergeSha}\``))) {
          writeFileSync(
            planAbs,
            D.planBodyState.stampHeartbeatRun(body, {
              runDate: state.date,
              nextDate: D.L.nextHeartbeatDate(state.date, heartbeatDays),
              sessionN: state.sessionN,
              mergeSha: state.mergeSha,
            }),
          );
        }
      } else if (mailCloseout) {
        // plan 8131: the plan stays open — no ✅ COMPLETED, no archive metadata; only the
        // phase and the merge receipt (idempotent for the same sha).
        const stamped = stampMailCloseout(body, mailCloseoutReceipt(state));
        if (stamped !== body) writeFileSync(planAbs, stamped);
      } else {
        const archived = D.L.statusAlreadyCompleted(body)
          ? body
          : D.planBodyState.stampArchivedStatus(body, { date: state.date, via: 'done-worktree' });
        writeFileSync(planAbs, stampArchiveMetadata(archived, archiveMetadata(state)));
      }
    }
    // plan 4502 S1: record the land's delivery fact on the archived body BEFORE the promoter
    // below reads it — a heartbeat re-file never archives, so it records none. plan 8131: nor
    // does a mail-request re-file; its merge receipt is the delivery proof until the final archive.
    if (!heartbeat && !mailCloseout) recordDeliveryFact(MAIN, planAbs, state);
  }

  // 6b: a heartbeat tick releases waiters whose blockedSince is strictly before its date
  // (plan 5712); an archive land promotes dependents as before. plan 8131: a mail-request
  // re-file archives nothing, so its dependents wait for the final archive (move-plan promotes
  // them then).
  const promotedMoves = mailCloseout ? [] : promoteWaitingBlocked(MAIN, base, state, { heartbeat });

  // plan 427: populate the summary the archive note + commit subject interpolate (from
  // the moved plan's frontmatter, now at `dest`). DRY leaves it null → dry-run note
  // unchanged.
  if (!D.env.DRY) {
    const planAbs = `${MAIN}/${dest}`;
    if (existsSync(planAbs)) {
      const archivedBody = readFileSync(planAbs, 'utf8');
      state.summary = D.L.planSummary(archivedBody);
      // plan 6860 S7: the closing plan's epic key, read once here so the carry-forward mints
      // (spineCarryForwardBody) copy it; a closing plan with no `epic:` key leaves it unset.
      const rec = readPlanRecord(archivedBody, { basename: planAbs.split('/').pop() });
      if (rec.epic) state.parentEpic = { epic: rec.epic, epicStep: rec.epicStep };
    }
  }
}

// plan 1455 review-fix: rowSlugFromIndex moved to done-worktree-lib.mjs (next to its sole input
// buildPlanIdIndex) so claim-plan.mjs's derail can reuse it without importing this heavy module.
// plan 3961 T3.1: its re-export for done-worktree.test.mjs stays in done-worktree.mjs, not here —
// a core module under scripts/coord/ may import only scripts/coord/** and node: builtins (Rule 3),
// so it cannot re-export directly from done-worktree-lib.mjs the way the command file could. This
// module's own code already reaches it as `D.L.rowSlugFromIndex`.

// plan 1478: does the board actually carry a row for `slug`? The plan-1478 crash is
// specifically a strict `board.mjs set-state <slug> LANDING` on a row that a mid-train
// derail already REMOVED — so gating on real row PRESENCE, not merely on the plan FILE
// resolving, is the fix. resolveBatchLandingRow below re-implements this same check inline
// against a pre-split board instead of calling this (review-fix: one parse instead of one
// per member), so this function itself has no runtime caller; it stays exported purely so
// done-worktree.test.mjs can exercise the row-presence logic directly. Malformed /
// sentinel-less board → false (treat as absent; a land can't stamp LANDING on a board it
// can't parse anyway).
export function boardHasRow(boardContent, slug) {
  const D = landDeps();
  try {
    return (
      D.boardLib.findRowLineIndex(D.boardLib.splitBoard(boardContent).body.split('\n'), slug) !== -1
    );
  } catch {
    return false;
  }
}

// plan 1801 (review-fix): the ONE board-file read idiom — resolve the configured board path
// and read it, a missing/unreadable board yielding '' (fail-closed, matching boardHasRow).
// Shared by main()'s LANDING-representative resolution and closeOutBatch's row-key assembly,
// which had each hand-rolled the same loadCoordConfig+readFileSync try/catch.
export function readBoardFile(MAIN) {
  const D = landDeps();
  const rel = closeOutConfig(MAIN).paths.boardFile;
  let content = '';
  try {
    content = pendingCloseOut()
      ? (pendingCloseOut().io().boardView?.().content ?? readFileSync(`${MAIN}/${rel}`, 'utf8'))
      : currentPlanIo(MAIN).read(rel) || '';
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Proven absent metadata is the only empty-board case.
  }
  return { rel, content };
}

// plan 1478 (belt-and-suspenders): pick the batch's 🟢 LANDING representative — the FIRST
// manifest member whose board row is genuinely PRESENT — and surface every member that
// resolves a row slug but has NO board row (a mid-train derail that did NOT reconcile the
// manifest via `claim-plan.mjs derail`). plan 1801: row presence is checked under BOTH keys —
// the basename-derived slug AND the stable planId — so a member renamed while claimed (its
// row still carrying the claim-time slug) counts as present, not stale. Pure (git-/fs-free)
// so it is directly unit-testable; main() feeds it the pre-built id→path index + the board
// content. Returns { landingRowSlug: string|null, staleMembers: [{ id, rowSlug }] }.
export function resolveBatchLandingRow(members, planIndex, boardContent) {
  const D = landDeps();
  const staleMembers = [];
  let landingRowSlug = null;
  // Parse/split the board ONCE up front, then test each member against the parsed lines — instead
  // of boardHasRow re-splitting the whole board per member (review-fix, mirrors landing-queue-lib's
  // batchMemberLandingRows). An unparseable board → no lines → every member counts as row-absent,
  // exactly matching boardHasRow's own fail-closed catch.
  let boardLines = null;
  try {
    boardLines = D.boardLib.splitBoard(boardContent).body.split('\n');
  } catch {
    boardLines = null;
  }
  for (const id of members) {
    const rs = D.L.rowSlugFromIndex(planIndex, id);
    if (!rs) continue; // no plan file resolves at all — archiveBatchMembers' ARCHIVE_UNRESOLVED seam owns it
    if (boardLines && D.boardLib.findRowLineIndex(boardLines, rs) !== -1) {
      if (!landingRowSlug) landingRowSlug = rs;
    } else {
      // plan 1801: before declaring the member stale, try the STABLE planId key — a plan
      // renamed while claimed (the execModel Infra↔FABLE stamp) desyncs the row's claim-time
      // slug from the current basename, but the row is genuinely PRESENT and perfectly valid
      // as the 🟢 LANDING representative. Only a member with no row under EITHER key is a
      // real unreconciled derail.
      const byId = boardLines ? D.boardLib.rowSlugsForPlanIdLines(boardLines, id) : [];
      if (byId.length) {
        if (!landingRowSlug) landingRowSlug = byId[0];
      } else {
        staleMembers.push({ id, rowSlug: rs });
      }
    }
  }
  return { landingRowSlug, staleMembers };
}

export function boardRemoveIdempotentBatch(state, rowSlugs) {
  if (!rowSlugs.length) return;
  boardRemoveIdempotentRows(
    state,
    rowSlugs,
    `board remove batch ${state.slug} (${rowSlugs.length} rows)`,
  );
}

// plan 1364 Ship 3: resolve + archive EVERY manifest member (or disposition it
// already-archived / reparked-skipped), promoting each archived member's waiting-blocked/
// dependents — PURELY local git (movePlanFileIdempotent / promoteWaitingBlocked never push), no
// other-script subprocess. Extracted out of closeOutBatch so it is directly unit-testable
// against a plain local temp repo (mirrors the promoteWaitingBlocked idiom exactly — no bare
// origin needed). A genuinely-missing member fires the SAME ARCHIVE_UNRESOLVED seam the
// single-plan path uses (emitSeam → SeamExit), named per-member — NOT covered by a direct
// unit test for that reason (see done-worktree.test.mjs). Exported.
// plan 1364 review R1 (F6): `planIndex` is the OPTIONAL pre-built `L.buildPlanIdIndex(lsPlans,
// members)` map — closeOutBatch builds it ONCE and passes it here (and reuses it for
// rowSlugOf) instead of each call site independently re-scanning the whole `lsPlans` listing
// via resolvePlanRelById. Falls back to building it locally (from `lsPlans`) so the direct
// unit tests below — which call this with only 3 args — are unaffected.
// @returns {{dispositions: object[], archivedBases: string[], archivedSrcs: string[], promotedMoves: string[]}}
export function archiveBatchMembers(MAIN, state, lsPlans, planIndex) {
  const D = landDeps();
  const index = planIndex || D.L.buildPlanIdIndex(lsPlans, state.batch.manifest.members);
  const dispositions = [];
  const archivedBases = [];
  const archivedSrcs = [];
  const promotedMoves = [];
  const factPaths = [];

  for (const id of state.batch.manifest.members) {
    const rec = index.get(String(id));
    const src = rec ? rec.live : null;
    if (src) {
      const srcFolder = src.split('/')[3]; // docs/superpowers/plans/<folder>/<basename>
      // plan 3960 review fix: the CONFIGURED-lane predicate (build-index-lib.mjs's isWaitingFolder)
      // — a renamed lanes.waiting* folder used to fail this literal `startsWith('waiting-')` test
      // and be archived here instead of skipped as reparked-skipped.
      if (typeof srcFolder === 'string' && D.buildIndexLib.isWaitingFolder(srcFolder)) {
        // Re-parked mid-train (an operator/reviewer moved it back to a waiting-* gate after
        // the batch claim projected it into in-progress/) — do NOT archive it; the close-out
        // for the REST of the batch still proceeds. Its claim ref should already be released
        // (release-claim runs for every member in releaseClaimAfterMerge regardless); surface
        // a warning so a genuinely-leaked ref is visible without blocking the land.
        dispositions.push({ id, disposition: 'reparked-skipped', path: src });
        (state.teardownErrors ||= []).push(
          `batch member ${id}: re-parked in ${srcFolder}/ mid-train — NOT archived by this close-out. ` +
            `Verify its refs/claims/${id} lock is released (reconcile-board heals a leak).`,
        );
        continue;
      }
      // plan 1364 review R2 (R2-5): `base` is `src.split('/').pop()` where `src` is already
      // confirmed truthy (the `if (src)` a few lines up) and never ends in a trailing slash —
      // it is always a non-empty string, so the `if (base)` guards on both call sites below
      // were dead (always true, added on this branch in Ship 3). Removed; both calls now run
      // unconditionally.
      const base = src.split('/').pop();
      // plan 8131: a mail-request member is re-filed to ready/ in the close-out-only phase, the
      // same as the single-plan path — a batch merge must never archive it early. A replay finds
      // it already in ready/ (src === dest) with the same receipt and changes nothing.
      const memberBody = existsSync(`${MAIN}/${src}`) ? readFileSync(`${MAIN}/${src}`, 'utf8') : '';
      if (isMailCloseoutRefile(memberBody)) {
        if (!state.mergeSha) {
          throw new Error(
            `done-worktree: refusing to re-file batch member ${base} for the mail-request ` +
              'close-out without a merge sha (plan 8131).',
          );
        }
        const ready = `docs/superpowers/plans/${READY_FOLDER}/${base}`;
        movePlanFileIdempotent(MAIN, src, ready);
        removeStaleCopies(MAIN, base);
        const readyAbs = `${MAIN}/${ready}`;
        if (existsSync(readyAbs)) {
          const body = readFileSync(readyAbs, 'utf8');
          const stamped = stampMailCloseout(body, mailCloseoutReceipt(state));
          if (stamped !== body) writeFileSync(readyAbs, stamped);
        }
        dispositions.push({ id, disposition: 'mail-closeout', path: ready });
        continue;
      }
      // plan 3960 review fix: ARCHIVE_FOLDER (configured), not a literal 'archive' — matches the
      // single-plan close-out's own dest at closeOutSingle above.
      const arch = `docs/superpowers/plans/${D.buildIndexLib.ARCHIVE_FOLDER}/${base}`;
      // Batch members always archive: a heartbeat plan can never reach here because main()'s
      // batch-detection guard (plan 1329) REFUSES the land before the merge if any member is a
      // heartbeat. So the single-plan closeOutSingle re-file branch is the only heartbeat path.
      movePlanFileIdempotent(MAIN, src, arch);
      removeStaleCopies(MAIN, base);
      const planAbs = `${MAIN}/${arch}`;
      if (existsSync(planAbs)) {
        // plan 3971 review r1 (D): the note built below no longer folds in a per-member
        // summary (archiveNotePrefix(state) is prefix-only) — `body` is read for the
        // ✅ COMPLETED stamp only now.
        const body = readFileSync(planAbs, 'utf8');
        const archived = D.L.statusAlreadyCompleted(body)
          ? body
          : D.planBodyState.stampArchivedStatus(body, { date: state.date, via: 'done-worktree' });
        writeFileSync(planAbs, stampArchiveMetadata(archived, archiveMetadata(state)));
        // plan 4502 S1: same as the single-plan path, but judged on THIS member's own commits
        // (the train shares one merge — a sibling's write must never satisfy this member).
        recordDeliveryFact(MAIN, planAbs, state, { memberId: id });
      }
      const moves = promoteWaitingBlocked(MAIN, base, state);
      promotedMoves.push(...moves);
      archivedBases.push(base);
      archivedSrcs.push(src);
      dispositions.push({ id, disposition: 'archived', path: arch });
      continue;
    }
    // src is null: either already archived (idempotent re-invoke of an earlier partial run
    // that landed THIS member's rename but crashed before the whole batch committed — cannot
    // happen for a genuinely atomic commit, but resolvable per-member for defense-in-depth) or
    // genuinely missing. resolvedRel distinguishes them, exactly like the single-plan path.
    const archivedRel = rec ? rec.archived : null;
    if (archivedRel) {
      // plan 4502 review: a re-run after a crash between THIS land's archive move of the member
      // and its delivery record must still record the fact and route its dependents. Scoped to
      // THIS land's own uncommitted archive (absent from HEAD): a member archived by an EARLIER
      // land (plan 4246's landed-member shape) is never re-judged against this train's merge.
      const archivedAbs = `${MAIN}/${archivedRel}`;
      if (!pathAtHead(MAIN, archivedRel) && existsSync(archivedAbs)) {
        writeFileSync(
          archivedAbs,
          stampArchiveMetadata(readFileSync(archivedAbs, 'utf8'), archiveMetadata(state)),
        );
        const hadFact = D.blockedByLib.readDeliveryFact(readFileSync(archivedAbs, 'utf8')) !== null;
        if (!hadFact && recordDeliveryFact(MAIN, archivedAbs, state, { memberId: id }) !== null) {
          factPaths.push(archivedRel);
        }
        promotedMoves.push(...promoteWaitingBlocked(MAIN, archivedRel.split('/').pop(), state));
      }
      dispositions.push({ id, disposition: 'already-archived', path: archivedRel });
      continue;
    }
    haltArchiveUnresolved(MAIN, state, `member id ${id}`);
  }

  return { dispositions, archivedBases, archivedSrcs, promotedMoves, factPaths };
}

// plan 4502 review: is `rel` committed at MAIN's HEAD? `ls-tree` prints nothing for an absent
// path and only THROWS on a real git failure — which reads as "at HEAD" (skip the recovery), so
// an operational error can never make this land re-judge an earlier land's archive.
function pathAtHead(MAIN, rel) {
  const D = landDeps();
  try {
    return (
      String(
        closeOutRun('git', ['-C', MAIN, 'ls-tree', '--name-only', 'HEAD', '--', rel]),
      ).trim() !== ''
    );
  } catch {
    return true;
  }
}

// plan 1364 Ship 3: the batch close-out — the batch analogue of closeOutSingle above. Every
// manifest member is resolved, archived (or dispositioned already-archived / reparked-skipped),
// its waiting-blocked/ dependents promoted (via archiveBatchMembers), ALL folded into ONE
// close-out commit (one manifest delete). Exported (mirrors the
// promoteWaitingBlocked idiom) so a real-git-fixture test can call it directly without driving
// the whole spine.
// plan 1467 archive-on-land (plan 1455 review-fix): stamp a landed batch's batch.md status→landed
// and git-mv it into docs/superpowers/batches/archive/<slug>/batch.md so the batch drops off the
// live roster (batches-view's loadBatchFolders AND claim-plan's candidateBatchSlugs both exclude
// archive/). No manifest is written since plan 5741 task 4, so batch.md is all there is to move.
// Returns { movedNew, movedOld } (repo-relative paths) for the caller to fold into its commit
// pathspec, or { movedNew: null, movedOld: null } for a batch with no folder — a graceful no-op.
// Exported for a
// direct real-git-fixture test (mirrors archiveBatchMembers); real-git only (the DRY close-out
// returns before reaching it).
export function archiveBatchFolder(MAIN, slug) {
  const D = landDeps();
  const src = D.batchPaths.batchMdRel(slug);
  if (!existsSync(`${MAIN}/${src}`)) return { movedNew: null, movedOld: null };
  writeFileSync(
    `${MAIN}/${src}`,
    D.batchPaths.stampBatchStatus(readFileSync(`${MAIN}/${src}`, 'utf8'), 'landed'),
  );
  const dest = `${D.batchPaths.batchArchiveDirRel(slug)}/batch.md`;
  ensureDestination(MAIN, dest);
  closeOutGit(MAIN, ['mv', '-f', src, dest]);
  return { movedNew: dest, movedOld: src };
}

function closeOutBatch(MAIN, state) {
  const D = landDeps();
  // `state.batch.manifest === null` means a PRIOR successful close-out commit already deleted
  // the manifest (see main()'s batch detection, which only allows this when the branch is
  // ALREADY LANDED) — every member is archived, every board row gone, session already
  // updated. Nothing left to stage; idempotent no-op so a bare re-invoke that crashed only
  // during TEARDOWN can still reach it cleanly.
  if (!state.batch.manifest) {
    state.batch.dispositions = state.batch.dispositions || [];
    return;
  }

  const lsPlans = D.env.DRY
    ? ''
    : closeOutRun('git', ['-C', MAIN, 'ls-files', 'docs/superpowers/plans']);
  // plan 1364 review R1 (F6): ONE pass over lsPlans building an id→path index, shared by
  // BOTH rowSlugOf (below) and archiveBatchMembers — replaces up to 4 independent
  // resolvePlanRelById re-scans of the full plans listing PER MEMBER with exactly one.
  const planIndex = D.env.DRY ? null : D.L.buildPlanIdIndex(lsPlans, state.batch.manifest.members);
  const rowSlugOf = (id) => D.L.rowSlugFromIndex(planIndex, id);
  // Parse the board ONCE, not per member (review-fix): rowKeysForPlan works on the pre-split
  // lines, mirroring resolveBatchLandingRow's one-time split. Unparseable board → no planId
  // keys (fail-closed); the basename-derived slugs still flow through.
  let boardRowLines = [];
  if (!D.env.DRY) {
    try {
      boardRowLines = D.boardLib.splitBoard(readBoardFile(MAIN).content).body.split('\n');
    } catch {
      boardRowLines = [];
    }
  }
  const rowSlugs = D.env.DRY
    ? state.batch.manifest.members.map((id) => `${id}-batch-member`)
    : [
        ...new Set(
          state.batch.manifest.members.flatMap((id) =>
            D.boardLib.rowKeysForPlan(boardRowLines, id, rowSlugOf(id)),
          ),
        ),
      ];
  state.batch.rowSlugs = rowSlugs;

  // plan 4670 S3 / plan 5385: skip the LANDING row already removed with the dequeue.
  // Multi-row removal tolerates absent keys, so the other members still get removed.
  boardRemoveIdempotentBatch(
    state,
    rowSlugs.filter((r) => r !== state.landingRowRemoved),
  );

  if (D.env.DRY) {
    // Minimal deterministic dry fixture (mirrors the single-plan DRY path's fixed
    // `docs/superpowers/plans/in-progress/${slug}.md` stand-in): every manifest member is
    // treated as a normal in-progress/ archive. Mixed-disposition / idempotent-reinvoke
    // behavior is covered by the real-git closeOutBatch tests, not the dry trace.
    const archivedBases = state.batch.manifest.members.map((id) => `${id}-Batch-member.md`);
    for (const base of archivedBases) {
      closeOutGit(MAIN, [
        'mv',
        `docs/superpowers/plans/in-progress/${base}`,
        `docs/superpowers/plans/archive/${base}`,
      ]);
    }
    state.planArchived = archivedBases.join(', ');
    state.batch.dispositions = state.batch.manifest.members.map((id) => ({
      id,
      disposition: 'archived',
    }));
    const sf = closeOutSession(MAIN, state.slug, closeOutConfig(MAIN).handoffLayout);
    state.sessionN = D.L.sessionNumFromSessionFile(sf);
    return;
  }

  const batchSession = closeOutSession(MAIN, state.slug, closeOutConfig(MAIN).handoffLayout);
  state.sessionN = D.L.sessionNumFromSessionFile(batchSession);
  const batchResult = archiveBatchMembers(MAIN, state, lsPlans, planIndex);
  const { dispositions, archivedBases, archivedSrcs, promotedMoves, factPaths = [] } = batchResult;
  state.batch.dispositions = dispositions;
  state.planArchived = archivedBases.length ? archivedBases.join(', ') : null;

  // Session history remains unchanged; resolve its number for archive provenance only.
  const closeCfg = closeOutConfig(MAIN);
  const sf = closeOutSession(MAIN, state.slug, closeCfg.handoffLayout);
  state.sessionN = D.L.sessionNumFromSessionFile(sf);

  // plan 5741 task 4: no manifest file to delete — a batch's members are its claims, which the
  // land's post-merge release already ended.

  // plan 1467 archive-on-land (plan 1455 review-fix): stamp a NEW-format batch's batch.md
  // status → landed and git-mv the folder into the archive subtree, IN THIS SAME close-out commit,
  // so the landed batch leaves the live roster (see archiveBatchFolder). The `git add` of the NEW
  // path (in `stage`) captures the stamped content on top of the rename; the OLD path rides
  // `renameOldPaths` as the rename's deletion side. A grandfathered LEGACY batch has no folder → a
  // graceful no-op (both null).
  const { movedNew: batchMdMovedNew, movedOld: batchMdMovedOld } = archiveBatchFolder(
    MAIN,
    state.slug,
  );
}

// Mint each `→ open new plan` carry-forward bullet as a real plan via the SAME
// race-safe two-step the drain uses (plan 388): `next-plan-id.mjs claim` reserves
// an id + writes the file to pending-approval/ (the default — and, since plan 1419,
// ONLY — mint target; no `--ready` flag is ever passed here, plan 1371 D2 forbids an
// unspecced `--ready` mint) + commits + pushes. EVERY mint
// rests in pending-approval/ now — a legacy `(ready)` bullet token no longer parks
// the stub anywhere else or skips anything; it only earns a one-line land-report
// warning (state.legacyReadyMints) that the flag is retired. next-plan-id.mjs
// self-pushes with non-ff recovery, so this carries no bespoke git. A failure to
// mint ONE bullet is recorded + skipped — it NEVER throws (the bullets survive in
// the handoff entry for manual recovery, so a flaky mint degrades, it doesn't abort
// the land). Populates state.newPlans (consumed by formatReport's "New plans
// opened:" line).
function mintCarryForwards(MAIN, state, autoBullets) {
  const D = landDeps();
  mintCarryForwardItems(MAIN, state, D.L.carryForwardMints(autoBullets));
}

// plan 629: the minting loop, factored out of mintCarryForwards so BOTH the decided
// `→ open new plan` bucket (carryForwardMints) and the auto-deferred ambiguous bucket
// (ambiguousCarryForwardMints, --carryforward-defer) file stubs through the same
// race-safe two-step. `mints` is the pre-formed {title, mutation, ready} list.
function mintCarryForwardItems(MAIN, state, mints) {
  const D = landDeps();
  if (!mints.length) return;
  const tmpDir = `${MAIN}/output`;
  if (!D.env.DRY) mkdirSync(tmpDir, { recursive: true }); // once, not per-bullet
  // plan 665 G2: snapshot the plan files ONCE for the per-item idempotency check
  // (carryForwardAlreadyFiled). A stub minted earlier in THIS loop is absent from the snapshot,
  // but each item has a distinct slug so it can never false-match a later item; the snapshot's
  // only job is detecting stubs filed by a PRIOR (interrupted) close-out run.
  // plan 8299: plan files live in the plan store, not in git's index.
  let planIo = null;
  let planFiles = [];
  if (!D.env.DRY) {
    try {
      planIo = readPlanSnapshot(MAIN).io;
      planFiles = planIo.list('docs/superpowers/plans', { recursive: true });
    } catch (e) {
      (state.teardownErrors ||= []).push(
        `already-filed follow-up check skipped, the plan store could not be read: ${e.message || e}`,
      );
    }
  }
  for (let i = 0; i < mints.length; i++) {
    const item = mints[i];
    const slug = D.drainRun.carryForwardSlug(item.title);
    const blurb = item.title.replace(/\s+/g, ' ').trim().slice(0, 160) || 'carry-forward';
    // plan 665 G2: skip a (parent, title) carry-forward a prior interrupted close-out
    // already filed — re-running closeOut must file the un-minted remainder, never a duplicate.
    if (
      !D.env.DRY &&
      D.L.carryForwardAlreadyFiled({
        files: planFiles,
        readBody: (rel) => planIo.read(rel) ?? '',
        parentSlug: state.slug,
        itemSlug: slug,
      })
    ) {
      (state.carryForwardsSkipped ||= []).push(item.title);
      continue;
    }
    if (D.env.DRY) {
      // representative dry trace — keeps next-plan-id claim greppable. Plan 1419: no
      // move-plan park call — every mint rests where the claim above already put it
      // (pending-approval/); a legacy `(ready)` token only earns a report warning below.
      D.spawn.node(
        'next-plan-id.mjs',
        'claim',
        '--category',
        'Other',
        '--slug',
        slug,
        '--body',
        `<tmp:${slug}>`,
        '--blurb',
        blurb,
        D.buildIndexLib.MUTATION_BANNER_FLAG,
        item.mutation,
        '--date',
        state.date,
      );
      if (item.ready) (state.legacyReadyMints ||= []).push(item.title);
      state.newPlans.push(`<id>-Other-${slug}.md`);
      continue;
    }
    const tmpFile = `${tmpDir}/.spine-carryforward-${state.slug}-${i}.md`;
    try {
      writeFileSync(tmpFile, spineCarryForwardBody(blurb, item, state));
      const out = D.spawn.node(
        'next-plan-id.mjs',
        'claim',
        '--category',
        'Other',
        '--slug',
        slug,
        '--body',
        tmpFile,
        '--blurb',
        blurb,
        D.buildIndexLib.MUTATION_BANNER_FLAG,
        item.mutation,
        '--date',
        state.date,
      );
      // next-plan-id prints the bare id to stdout (its message goes to stderr). SCAN
      // for the id line (not blindly the last line); \d{3,} future-proofs past 999.
      const id = out
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^\d{3,}$/.test(l))
        .pop();
      if (!id)
        throw new Error(
          `next-plan-id claim returned no id (stdout: ${JSON.stringify(out.trim())})`,
        );
      // plan 1419: no move-plan park call — the claim above already left the stub
      // resting in pending-approval/, which is where EVERY mint now rests. A legacy
      // `(ready)` bullet token no longer moves it; it only earns a report warning.
      if (item.ready) (state.legacyReadyMints ||= []).push(item.title);
      state.newPlans.push(`${id}-Other-${slug}.md`);
    } catch (e) {
      (state.mintErrors ||= []).push(`mint "${item.title}": ${e.message || e}`);
    } finally {
      try {
        if (existsSync(tmpFile)) rmSync(tmpFile, { force: true });
      } catch {
        /* best-effort temp cleanup */
      }
    }
  }
}

// The minted stub body. Mirrors the drain's renderCarryForwardPlanBody (plan 388)
// core-noun-ok: names a drain-run.mjs function this module cannot rename from core
// but is local so the spine owns its own provenance prose. `summary:` frontmatter is
// the EXACT `--blurb` passed to claim. Carries parseable mutation (under the
// configured banner label, not a hardcoded name) + $0 Cost banners (so a later
// `move-plan <id> ready` release stays lint-clean) and an honest
// pending-approval/ Status line + trip-condition. Plan 1419: EVERY carry-forward
// mint rests here now — there is no waiting-operator park branch, and a legacy
// `(ready)` bullet token no longer changes the Status line, the trip-condition, or
// `dest` (only mintCarryForwardItems' land-report warning notices the token). Exported
// (plan 1419) so tests can assert on the produced body text directly, the same
// direct-import pattern archiveBatchMembers/boardRemoveIdempotentBatch already use.
export function spineCarryForwardBody(blurb, item, state) {
  const D = landDeps();
  const banner =
    item.mutation === 'yes'
      ? `> 🟥 **${D.buildIndexLib.MUTATION_BANNER_LABEL}: YES** — auto-extracted stub; confirm the real ${D.buildIndexLib.MUTATION_BANNER_LABEL} status at triage.`
      : `> 🟩 **${D.buildIndexLib.MUTATION_BANNER_LABEL}: NO** — auto-extracted stub; confirm the real ${D.buildIndexLib.MUTATION_BANNER_LABEL} status at triage.`;
  // plan 1419: `dest` is now a constant — next-plan-id.mjs claim (no --ready flag is
  // ever passed here) always leaves the stub resting in pending-approval/, a
  // legitimate resting spot per plan 1371 D4, not a stranding.
  const dest = 'pending-approval/';
  // plan 6860 S7: a follow-up takes its parent's epic and step; a parent with no `epic:` key
  // gives neither. `epicStep` only rides with a real epic (a stand-alone `none` has no step).
  const parentEpic = state.parentEpic;
  const epicLines = legalParentEpicLines(parentEpic);
  const trip =
    'Confirm scope, run a spec-pass (or board-pass) to promote it, then ' +
    '`node scripts/move-plan.mjs <id> ready` to release it to the drain.';
  return [
    '---',
    `summary: ${blurb}`,
    ...epicLines,
    '---',
    '',
    banner,
    '> 💰 **Cost forecast:** $0 (stub — scoping only). Operator sets the real forecast at triage.',
    '',
    `# ${blurb}`,
    '',
    `**Status:** 🧺 PENDING-APPROVAL — auto-extracted by the done-worktree landing spine on ${state.date}.`,
    '',
    'Auto-extracted `→ open new plan` carry-forward from the done-worktree landing spine ' +
      `(plan 406), emitted in the worktree handoff entry while landing \`${state.slug}\`. This is a ` +
      "**stub**: it carries the follow-up's intent, not vetted steps or a real cost forecast. " +
      `Filed to \`${dest}\`.`,
    '',
    '## Trip-condition',
    '',
    trip,
    '',
    // plan 665 G2: idempotency provenance. A close-out interrupted after the merge push
    // but before/during the mint re-runs the WHOLE close-out; this marker (parent slug)
    // lets carryForwardAlreadyFiled detect an already-filed stub and skip re-minting it.
    // An HTML comment so it is invisible to build-index / lint-board / the banners and
    // survives verbatim into archive/. Keyed (parentSlug, itemSlug) — see the helper.
    `<!-- ${D.L.CARRY_FORWARD_MARKER}: ${state.slug} -->`,
    '',
  ].join('\n');
}

// 6b: scan waiting-blocked/ for plans now unblocked by THIS land — every named
// plan-blocker (by bare id, the real `**Blocked-by:**` convention) has archived.
// `promotable` (no other gate) → git mv to ready/; `review` (a non-plan gate also
// remains) → surfaced in the report, not moved. Returns the staged ready/ paths
// (folded into the close-out commit). plan 569: the prior full-filename grep +
// `Blocked-by-plan:` regex never matched a real plan, so this never fired (484).
// plan 4502 S1: record the land's DELIVERY FACT (frontmatter `delivery:
// delivered|not-delivered|unverified`)
// on the just-archived plan body at `planAbs`, derived from the land diff by the project-supplied
// `spine.landDeliveryFact` (core default: null = no fact, the legacy meaning). It runs after the
// merge sha is known and BEFORE promoteWaitingBlocked, whose `isShipped` predicate
// (blocked-by-lib's makeArchiveIsShipped) reads the fact back off this same working-tree file —
// that predicate stays the ONE shipped gate; nothing here decides promotion.
//
// Write-once (withDeliveryFact keeps an existing fact), so a close-out re-run after a partial
// crash never re-judges it. Best-effort by contract, like every other body write in this phase:
// the merge has already landed, so a failure here WARNS rather than stranding the close-out —
// but FAILS CLOSED for this run: the plan id lands on `state.deliveryFactFailed`, which
// promoteWaitingBlocked reads as "not shipped" (its dependents stay held, never promoted on an
// unrecorded fact). Exported for the real-git-fixture tests.
// `memberId` is set for a batch member: the whole train shares ONE merge, so the project must
// judge the member on its own commits, never on a sibling's.
export function recordDeliveryFact(MAIN, planAbs, state, { memberId = null } = {}) {
  const D = landDeps();
  if (D.env.DRY || !existsSync(planAbs)) return null;
  try {
    const body = readFileSync(planAbs, 'utf8');
    const existing = D.blockedByLib.readDeliveryFact(body);
    if (existing !== null) return existing;
    const fact = D.spine.landDeliveryFact({
      MAIN,
      body,
      mergeSha: state.deliveryCandidateSha || state.mergeSha,
      memberId,
      planId: (planAbs
        .split(/[\\/]/)
        .pop()
        .match(/^(\d{3,})/) || [])[1],
    });
    const next = D.blockedByLib.withDeliveryFact(body, fact);
    if (next !== body) writeFileSync(planAbs, next);
    const base = planAbs.split(/[\\/]/).pop();
    const deliveryKey = D.blockedByLib.DELIVERY_KEY;
    const recorded = D.blockedByLib.readDeliveryFact(next);
    if (recorded === 'not-delivered' || recorded === 'unverified') {
      (state.undelivered ||= []).push(base);
      process.stderr.write(
        `done-worktree: WARNING — ${base} archived without proof of its promised work (recorded ` +
          `\`${deliveryKey}: ${recorded}\` from the land diff of ` +
          `${state.mergeSha}); its waiting-blocked/ dependents will NOT auto-promote on it.\n`,
      );
    }
    return recorded;
  } catch (e) {
    const id = (planAbs
      .split(/[\\/]/)
      .pop()
      .match(/^(\d{3,})/) || [])[1];
    if (id) (state.deliveryFactFailed ||= []).push(id);
    process.stderr.write(
      `done-worktree: WARNING — could not record the delivery fact on ${planAbs}; its ` +
        `dependents are held this land (not promoted): ${e.message || e}\n`,
    );
    return null;
  }
}

// plan 4695 D3: the once-per-pass origin read behind the adoptBranch sync, extracted so a caller
// can hand in a map resolved before the close-out's race window. `preResolved !== undefined` is used
// as-is (null included: "origin unreadable, strip nothing"); otherwise `resolve` runs lazily, at
// most once, and a throw reads as null with a warning. Never throws.
export function makeAdoptBranchLsRemote(resolve, preResolved) {
  let resolved = preResolved !== undefined;
  let map = resolved ? preResolved : null;
  return () => {
    if (!resolved) {
      resolved = true;
      try {
        map = resolve();
      } catch (e) {
        map = null;
        process.stderr.write(
          `done-worktree: WARNING — could not read origin's execution branches for the ` +
            `adoptBranch sync (${e.message || e}); promoted plans keep their stamps as-is.\n`,
        );
      }
    }
    return map;
  };
}

// plan 4502 S1 / plan 8053: the system park line generator and its exact parser live with the
// shared promotion computation (plan 8072); re-exported so existing importers keep them.
export { undeliveredParkLine, parseUndeliveredParkLine };

// The land's waiting-blocked promoter (plan 8072): the shared computation decides every move;
// this wrapper keeps the reads, writes, messages and state lists of the close-out tree. A
// heartbeat tick counts each heartbeat blocker's latest tick (the shared resolver), with this
// land's own tick supplied before origin/master shows it.
export function promoteWaitingBlocked(
  MAIN,
  archivedBase,
  state,
  {
    writeText,
    readCeiling,
    executedPlanIds = _preResolvedExecutedPlanIds,
    heartbeat = false,
    event = 'landed',
    landedTick,
  } = {},
) {
  const D = landDeps();
  // plan 3961 T3.1: defaults that need `D` resolve after it is bound.
  if (writeText === undefined)
    writeText = pendingCloseOut() ? writeFileSync : D.atomicWrite.atomicWriteTextSync;
  // plan 4534: lazy once-per-pass ceiling read, including a failed read.
  readCeiling ??= D.drainRun.readOperatorSpendCeilingUsd;
  let ceilingRead = false;
  let ceiling;
  let ceilingError;
  let ceilingFailed = false;
  if (D.env.DRY) return [];
  // `\d{3,}` so a 4-digit plan id is parsed in full (plan 1002).
  const archivedId = (archivedBase.match(/^(\d{3,})/) || [])[1];
  if (!archivedId) return [];

  let tracked;
  try {
    tracked = closeOutRun('git', ['-C', MAIN, 'ls-files', 'docs/superpowers/plans'])
      .split('\n')
      .filter(Boolean);
  } catch (e) {
    // plan 5897 D5: never `return []` here; fail loudly on the resumable path instead of silently
    // dropping every promotion this event owes.
    throw new Error(
      `promoteWaitingBlocked: git ls-files failed (${e.message || e}); fix and re-run ` +
        `done-worktree ${state.slug ?? '<slug>'} --finish-close-out`,
    );
  }
  const { relById, statusOf } = planIndex(tracked);
  // plan 5897 (c): a candidate read goes through tryStep, so a failed read is a recorded step.
  const read = (rel) =>
    rel.startsWith(`${PLANS_ROOT}/waiting-blocked/`)
      ? D.spine.tryStep(state, `read ${rel}`, () => readFileSync(`${MAIN}/${rel}`, 'utf8'))
      : readFileSync(`${MAIN}/${rel}`, 'utf8');
  // plan 5712 / plan 8072: each heartbeat blocker's latest tick, this land's own included. A
  // resumed close-out dates its own tick by the landed merge when that merge is readable.
  const releaseFor = heartbeatReleaseFor({
    readBlockerContent: (id) =>
      relById.has(id) ? readFileSync(`${MAIN}/${relById.get(id)}`, 'utf8') : null,
    statusOf,
    repoRoot: MAIN,
    ...(landedTick ? { landedTick } : {}),
    currentTick: heartbeat
      ? { id: archivedId, date: gitMergeTickDate(archivedId, state.mergeSha, MAIN) ?? state.date }
      : null,
  });
  const result = computeWaitingBlockedPromotions({
    rels: tracked,
    read,
    archivedId,
    date: state.date,
    event,
    evidence: state.mergeSha ?? null,
    heartbeat,
    factFailed: state.deliveryFactFailed || [],
    releaseFor,
    warn: (line) => process.stderr.write(`${line}\n`),
    // plan 4071 (T2/D1): any throw downgrades to the router's warning, never aborts the land.
    getEvidenceGated: () => closeOutConfig(MAIN).planCategories.evidenceGated,
    getSpendHold: (baseName, body) => {
      let spendHold = null;
      try {
        if (D.queueDrain.readCloudExecStamp(body) === 'true') {
          if (!ceilingRead) {
            ceilingRead = true;
            try {
              ceiling = readCeiling(MAIN);
            } catch (e) {
              ceilingFailed = true;
              ceilingError = e;
            }
          }
          if (ceilingFailed) {
            process.stderr.write(
              `done-worktree: WARNING — spend check failed for ${baseName}; no spend hold applied: ${ceilingError?.message || String(ceilingError)}\n`,
            );
          } else {
            spendHold = D.planCostBanner.promotionSpendHold(baseName, body, ceiling);
          }
        }
      } catch (e) {
        // plan 4534 S3: never abort a land; the drain still guards runtime spend.
        process.stderr.write(
          `done-worktree: WARNING — spend check failed for ${baseName}; no spend hold applied: ${e?.message || String(e)}\n`,
        );
      }
      return spendHold ? { spendHold, ceiling } : null;
    },
  });
  for (const baseName of result.unreadable) {
    (state.unreadableBlocked ||= []).push(baseName);
    process.stderr.write(
      `done-worktree: WARNING — could not read waiting-blocked/ candidate ${baseName}; it was ` +
        `NOT routed this land (re-check it by hand).\n`,
    );
  }
  // plan 2446: printed on every pass the plan is still in waiting-blocked/.
  for (const { baseName, lines } of result.tailSkipped) {
    (state.tailBlockedBySkipped ||= []).push(baseName);
    process.stderr.write(
      `done-worktree: NOTE — ${baseName} has a **Blocked-by:** line inside a close-out-tail ` +
        `section, NOT counted toward its drainable body's blocker set (plan 2446): ` +
        `${lines.join('; ')}\n`,
    );
  }
  for (const { baseName, why } of result.left)
    process.stderr.write(`done-worktree: NOTE — left ${baseName} in waiting-blocked/: ${why}.\n`);

  // plan 3111: origin's execution branches, read once and lazily, on the first ready/ move.
  const adoptBranchLsRemote = makeAdoptBranchLsRemote(
    () => D.queueDrain.originExecutedPlanIds(MAIN),
    executedPlanIds,
  );
  const moved = [];
  // Park and stub moves: plain `git mv` (a tracked duplicate at the destination fails loudly), the
  // body already computed, so a failed write moves the file back and the step records the failure.
  const parkMove = (move, step, after) =>
    D.spine.tryStep(state, step, () => {
      ensureDestination(MAIN, move.dest);
      closeOutGit(MAIN, ['mv', move.rel, move.dest]);
      try {
        writeText(`${MAIN}/${move.dest}`, move.body);
      } catch (e) {
        closeOutGit(MAIN, ['mv', move.dest, move.rel]);
        throw new Error(
          `could not rewrite ${move.baseName} after moving it to ${move.dest.split('/').slice(-2)[0]}/ ` +
            `(moved back, left in waiting-blocked/): ${e.message || e}`,
        );
      }
      moved.push(move.dest);
      (state.promotedOldPaths ||= []).push(move.rel);
      after();
    });
  for (const move of result.moves) {
    const { baseName } = move;
    if (move.kind === 'error') {
      D.spine.tryStep(state, move.step, () => {
        throw new Error(
          `could not rewrite ${baseName} for its move (left in waiting-blocked/): ${move.error?.message || move.error}`,
        );
      });
      continue;
    }
    if (move.kind === 'pending-approval') {
      parkMove(move, `park ${baseName} in pending-approval`, () => {
        (state.promotedToPending ||= []).push(baseName);
        process.stderr.write(
          `done-worktree: unblocked but not specced — moved ${baseName} from waiting-blocked/ ` +
            `to pending-approval/ (last plan-blocker ${archivedId} ${event}); awaiting a spec-pass.\n`,
        );
      });
      continue;
    }
    if (move.kind === 'operator') {
      parkMove(move, `park ${baseName} in waiting-operator`, () => {
        (state.promotedToOperator ||= []).push(baseName);
        process.stderr.write(
          `done-worktree: WARNING — moved ${baseName} from waiting-blocked/ to waiting-operator/ ` +
            `instead of ready/: ${move.gateText}.\n`,
        );
      });
      continue;
    }
    // ready/: plan 2973 warns on an absent cloudExec stamp and still promotes.
    if (move.cloudExecWarn)
      process.stderr.write(`done-worktree: WARNING — ${move.cloudExecWarn}\n`);
    D.spine.tryStep(state, `promote ${baseName}`, () => {
      ensureDestination(MAIN, move.dest);
      closeOutGit(MAIN, ['mv', move.rel, move.dest]);
      // Best-effort body rewrite (plan 2378 step 4): the promotion itself is already staged. An
      // atomic write (plan 3111 round 3), so a failed write never leaves a torn body.
      try {
        if (move.bodyError)
          throw new Error(
            `could not rewrite ${baseName}: ${move.bodyError.message || move.bodyError}`,
          );
        writeText(`${MAIN}/${move.dest}`, move.body);
      } catch (e) {
        process.stderr.write(
          `done-worktree: WARNING — promoted ${baseName} to ready/ but could not rewrite its ` +
            `body (the stale Blocked-by line and its blockedBy/blockedReason mirror may survive; ` +
            `stamp-blocked-by.mjs --check reports it): ${e.message || e}\n`,
        );
      }
      // plan 3111: bring the `adoptBranch:` stamp into agreement with origin in the same
      // close-out. Never throws: an unreadable origin strips nothing.
      try {
        const adopt = syncCloseOutAdopt(MAIN, move.dest, { lsRemote: adoptBranchLsRemote });
        if (adopt.action !== 'noop')
          process.stderr.write(
            `done-worktree: adopt stamp — ${D.planAdoptBranch.describeAdoptAction(baseName, adopt)}\n`,
          );
      } catch (e) {
        process.stderr.write(
          `done-worktree: WARNING — promoted ${baseName} to ready/ but its adoptBranch stamp ` +
            `could not be synced (left as-is): ${e.message || e}\n`,
        );
      }
      moved.push(move.dest);
      // plan 378: the pathspec-scoped close-out commit names the old path too.
      (state.promotedOldPaths ||= []).push(move.rel);
      state.promoted.push(baseName);
    });
  }
  return moved;
}

// Called once per merge attempt, after project recovery and before final tree formatting.
export function sealCloseOutMergeTree(
  { MAIN, tree, base, head },
  state,
  { readSnapshot = readPlanSnapshot } = {},
) {
  const D = landDeps();
  const candidate = git(MAIN, [
    'commit-tree',
    tree,
    '-p',
    base,
    ...(head !== base ? ['-p', head] : []),
    '-m',
    'Close-out delivery proof candidate',
  ]).trim();
  const attempt = structuredClone(state);
  delete attempt.planStoreCloseOutBase;
  const snapshot = readSnapshot(MAIN, { policyRef: candidate });
  const externalPlans = snapshot.source === 'plans';
  if (snapshot.manifest?.phase2Complete)
    snapshot.io.boardView = boardViewIo(MAIN, snapshot).boardView;
  const closeOutBase = structuredClone(attempt);
  attempt.mergeSha = head; // stable provenance: the reviewed branch tip, never the candidate object
  attempt.deliveryCandidateSha = candidate;
  const sealed = withCloseOutTree(
    MAIN,
    tree,
    () => {
      if (attempt.batch) closeOutBatch(MAIN, attempt);
      else closeOutSingle(MAIN, attempt);
    },
    {
      phase: CLOSE_OUT_PHASE.CANDIDATE,
      ...(externalPlans && {
        reader: snapshot.reader,
        includePath: (path) => !snapshot.ownsPath(path),
      }),
    },
  );
  delete attempt.deliveryCandidateSha;
  delete attempt.mergeSha;
  Object.assign(state, attempt);
  state.closeOutSealed = true;
  if (externalPlans) state.planStoreCloseOutBase = closeOutBase;
  return sealed;
}
