// Archive/repark, board, session and dependent routing share the close-out tree IO seam.
// Normal lands seal this overlay into the merge; legacy recovery publishes it via coordWrite.
import { PLAN_PATH_RX } from '../build-index-lib.mjs';
// plan 5730: the ready/ gates come from the one lane-admission predicate (a pure leaf).
import { readPlanRecord, legalParentEpicLines } from '../plan-record.mjs';
import { routeReleasedPlan } from '../promotion-route.mjs';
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
    'SEAM',
    'ambiguousCarryForwardMints',
    'archivePlanAction',
    'buildPlanIdIndex',
    'carryForwardAlreadyFiled',
    'carryForwardMints',
    'classifyBlocked',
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
  blockedByLib: Object.freeze([
    'DELIVERY_KEY',
    'makeArchiveIsShipped',
    'makeArchiveIsUndelivered',
    'makeFoldChainWalker',
    'readBlockedSince',
    'readDeliveryFact',
    'rewriteFirstBlockedByLine',
    'stripBlockedByMirror',
    'tailOnlyBlockedByLines',
    'withDeliveryFact',
  ]),
  boardLib: Object.freeze([
    'findRowLineIndex',
    'removeRows',
    'rowKeysForPlan',
    'rowSlugsForPlanIdLines',
    'splitBoard',
  ]),
  buildIndexLib: Object.freeze([
    'MUTATION_BANNER_FLAG',
    'READY_FOLDER',
    'WAITING_BLOCKED_FOLDER',
    'cloudExecUnstampedWarning',
    'isWaitingFolder',
  ]),
  drainRun: Object.freeze(['carryForwardSlug', 'readOperatorSpendCeilingUsd']),
  dry: Object.freeze(['heartbeatDays']),
  env: Object.freeze(['DRY']),
  execModelStamp: Object.freeze(['ensureExecModelForExemptMechanical']),
  planBodyState: Object.freeze([
    'setStatusLine',
    'setUnblock',
    'stampArchivedStatus',
    'stampHeartbeatRun',
    'stampPromotedStatus',
    'stampWaitingOperatorStatus',
  ]),
  planCostBanner: Object.freeze(['promotionSpendHold']),
  queueDrain: Object.freeze(['originExecutedPlanIds', 'readCloudExecStamp']),
  spawn: Object.freeze(['node', 'run']),
  spine: Object.freeze(['emitSeam', 'landDeliveryFact', 'resolvePlanRelForSlug', 'tryStep']),
});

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
          const changes = closeOutChanges(MAIN, reader, () => {
            if (recovered.batch) closeOutBatch(MAIN, recovered);
            else closeOutSingle(MAIN, recovered);
          });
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
  // non-existent archive path AFTER the merge landed (the opaque crash this plan fixes).
  // `archivedRel` distinguishes them; seam cleanly on (b) — never crash. Covers BOTH modern
  // and legacy slugs (the seam is NOT gated on planId — the crash class is identical).
  if (!D.env.DRY && !src && !archivedRel) {
    D.spine.emitSeam(
      D.L.SEAM.ARCHIVE_UNRESOLVED,
      `cannot resolve plan file for ${planId ? `id ${planId}` : `slug ${state.slug}`} under ` +
        `docs/superpowers/plans/ — not in any live status folder nor archive/. The merge ` +
        `already landed; locate/restore the plan file, then re-invoke done-worktree.`,
      state,
    );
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
  const heartbeatDays = D.env.DRY
    ? D.L.readHeartbeatDays('---\nheartbeat: ' + (D.dry.heartbeatDays() ?? '') + '\n---\n')
    : src && existsSync(`${MAIN}/${src}`)
      ? D.L.readHeartbeatDays(readFileSync(`${MAIN}/${src}`, 'utf8'))
      : null;
  const heartbeat = heartbeatDays != null;
  // Mark the outcome so formatReport says "re-filed to waiting-date/", not "archived" — set
  // regardless of whether the stamp below runs, so the report is honest even on an edge where
  // the moved file is momentarily absent.
  if (heartbeat) state.heartbeatReparked = base;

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
  const dest = heartbeat
    ? `docs/superpowers/plans/${D.buildIndexLib.WAITING_DATE_FOLDER}/${base}`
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
      } else {
        const archived = D.L.statusAlreadyCompleted(body)
          ? body
          : D.planBodyState.stampArchivedStatus(body, { date: state.date, via: 'done-worktree' });
        writeFileSync(planAbs, stampArchiveMetadata(archived, archiveMetadata(state)));
      }
    }
    // plan 4502 S1: record the land's delivery fact on the archived body BEFORE the promoter
    // below reads it — a heartbeat re-file never archives, so it records none.
    if (!heartbeat) recordDeliveryFact(MAIN, planAbs, state);
  }

  // 6b: a heartbeat tick releases waiters whose blockedSince is strictly before its date
  // (plan 5712); an archive land promotes dependents as before.
  const promotedMoves = promoteWaitingBlocked(MAIN, base, state, { heartbeat });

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
    D.spine.emitSeam(
      D.L.SEAM.ARCHIVE_UNRESOLVED,
      `batch ${state.slug}: cannot resolve plan file for member id ${id} under ` +
        `docs/superpowers/plans/ — not in any live status folder nor archive/. The merge already ` +
        `landed; locate/restore the plan file, then re-invoke done-worktree.`,
      state,
    );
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
  // plan 665 G2: snapshot the tracked plan files ONCE so the per-item idempotency check
  // (carryForwardAlreadyFiled) doesn't re-shell `git ls-files` per bullet. A stub minted
  // earlier in THIS loop is absent from the snapshot, but each item has a distinct slug so
  // it can never false-match a later item; the snapshot's only job is detecting stubs filed
  // by a PRIOR (interrupted) close-out run.
  const planFiles = D.env.DRY
    ? []
    : D.spawn
        .run('git', ['-C', MAIN, 'ls-files', 'docs/superpowers/plans'])
        .split('\n')
        .filter(Boolean);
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
        readBody: (rel) => readFileSync(`${MAIN}/${rel}`, 'utf8'),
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

// plan 4502 S1 / plan 8053: the ONE generator of the system park line for a dependent whose every
// open blocker archived without proof of its promised work, and its exact parser. The parser is
// what lets `--correct-delivery` tell this system park from a hand-written hold (it accepts only
// these bytes; anything else is left for the operator). `event` names what released the pass:
// `landed` for a land, `delivery corrected` for a correction.
export function undeliveredParkLine({ named, archivedId, event = 'landed', date, mergeSha }) {
  return (
    `**Blocked-by:** [axis: hold] blocker plan ${named.join(', ')} archived without proof of ` +
    `its promised work (\`delivery: not-delivered|unverified\`, recorded from its land diff) ` +
    `— plan ${archivedId} ${event} ${date} (\`${mergeSha}\`)`
  );
}
const UNDELIVERED_PARK_RX =
  /^\*\*Blocked-by:\*\* \[axis: hold\] blocker plan (\d{3,}(?:, \d{3,})*) archived without proof of its promised work \(`delivery: not-delivered\|unverified`, recorded from its land diff\) — plan (\d{3,}) (landed|delivery corrected) (\d{4}-\d{2}-\d{2}) \(`([0-9a-f]{7,64})`\)$/;
/** The parsed system park line, or null for any other text. */
export function parseUndeliveredParkLine(line) {
  const text = String(line ?? '').trimEnd();
  const m = UNDELIVERED_PARK_RX.exec(
    text.startsWith('**Blocked-by:**') ? text : `**Blocked-by:** ${text}`,
  );
  return m
    ? { named: m[1].split(', '), archivedId: m[2], event: m[3], date: m[4], mergeSha: m[5] }
    : null;
}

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
  } = {},
) {
  const D = landDeps();
  // plan 3961 T3.1: the default can no longer sit in the parameter list itself — default
  // parameter expressions evaluate before the function body runs, and `D` (from `landDeps()`)
  // does not exist yet at that point. Resolved here instead, immediately after `D` is bound;
  // behavior is unchanged (a caller-supplied `writeText` still wins, exactly as before).
  if (writeText === undefined)
    writeText = pendingCloseOut() ? writeFileSync : D.atomicWrite.atomicWriteTextSync;
  // plan 4534: lazy once-per-pass ceiling read, including a failed read.
  readCeiling ??= D.drainRun.readOperatorSpendCeilingUsd;
  let ceilingRead = false;
  let ceiling;
  let ceilingError;
  let ceilingFailed = false;
  if (D.env.DRY) return [];
  // `\d{3,}` throughout this fn so a 4-digit plan id (1000+) is parsed in full, not
  // truncated to its first 3 digits — else landing a 4-digit plan computes a wrong
  // archivedId and skips 4-digit waiting-blocked plans from auto-promotion (plan 1002).
  const archivedId = (archivedBase.match(/^(\d{3,})/) || [])[1];
  if (!archivedId) return [];

  // id → status-folder map from the (staged) index. The just-archived plan's
  // `git mv … archive/` was staged above, so statusOf(archivedId) === 'archive' here.
  let tracked;
  try {
    tracked = closeOutRun('git', ['-C', MAIN, 'ls-files', 'docs/superpowers/plans'])
      .split('\n')
      .filter(Boolean);
  } catch (e) {
    // plan 5897 D5: never `return []` here. A routing skipped at THIS land is never retried by a
    // later one (a dependent is only re-examined when ITS blocker archives), so fail loudly on the
    // resumable path the runbook documents instead of silently dropping every promotion.
    throw new Error(
      `promoteWaitingBlocked: git ls-files failed (${e.message || e}); fix and re-run ` +
        `done-worktree ${state.slug ?? '<slug>'} --finish-close-out`,
    );
  }
  const statusMap = new Map();
  // plan 1836: id -> tracked rel path, so an id that resolves to 'archive' can have its
  // content lazily read (via isShipped below) without a second corpus scan.
  const relById = new Map();
  for (const rel of tracked) {
    const m = rel.match(PLAN_PATH_RX);
    if (m) {
      statusMap.set(m[2], m[1]);
      relById.set(m[2], rel);
    }
  }
  const statusOf = (id) => statusMap.get(id) ?? null;
  // plan 1836: an archived blocker only counts as CLEARED when its body carries the
  // ✅ COMPLETED stamp (archive/ alone holds "shipped OR closed" plans — see
  // blocked-by-lib.mjs's classifyBlocked doc). Lazy + memoized: reads at most one file
  // per referenced-and-archived blocker id, not the whole archive/ tree.
  // plan 6442: one fold-chain walker shared by the shipped test (a folded blocker is judged by
  // its fold target) and the selection test below (a dependent of a folded plan is examined when
  // the fold target lands), so each archive is read once per pass.
  const walkFold = D.blockedByLib.makeFoldChainWalker(relById, (rel) =>
    readFileSync(`${MAIN}/${rel}`, 'utf8'),
  );
  const isShipped = D.blockedByLib.makeArchiveIsShipped(
    relById,
    (rel) => readFileSync(`${MAIN}/${rel}`, 'utf8'),
    { walkFold },
  );
  // plan 6442: true when `id` is the plan just archived, or an archived plan whose fold chain
  // reaches it (the folded work landed with it). Lazy and memoized through walkFold, so only
  // the archived blockers waiting-blocked/ plans actually name are walked.
  const landsWithArchived = (id) =>
    id === archivedId || (statusOf(id) === 'archive' && walkFold(id).chain.includes(archivedId));
  // plan 4502 S1: an archive recorded `delivery: not-delivered|unverified` is NOT shipped (isShipped above
  // already says so — it stays the one gate). This twin only ROUTES: a dependent whose every
  // remaining blocker is such an archive has nothing left that could ever clear it, so it is
  // parked for the operator instead of sleeping in waiting-blocked/ forever.
  const isUndeliveredOnDisk = D.blockedByLib.makeArchiveIsUndelivered(relById, (rel) =>
    readFileSync(`${MAIN}/${rel}`, 'utf8'),
  );
  // plan 4502 review: a blocker whose fact this land FAILED to record (recordDeliveryFact's
  // fail-closed list) reads as not shipped and undelivered for this pass.
  const factFailed = new Set(state.deliveryFactFailed || []);
  const isShippedOrHeld = (id) => !factFailed.has(id) && isShipped(id);
  const isUndelivered = (id) => factFailed.has(id) || isUndeliveredOnDisk(id);

  const candidates = tracked.filter(
    (r) => r.startsWith('docs/superpowers/plans/waiting-blocked/') && /\/\d{3,}-[^/]*\.md$/.test(r),
  );

  // Review fix (plan 3111, round-1 finding 18 then round-2 findings 4/14 — all CONFIRMED):
  // resolve origin's execution branches ONCE for the whole promotion pass, not once per
  // promoted plan (N blocking `ls-remote` calls at a 20s timeout each, inside the close-out
  // spine), and resolve them LAZILY — on the first plan that actually reaches the promotion,
  // not merely because `waiting-blocked/` is non-empty. Round 1 keyed on `candidates.length`,
  // which made every land with ANY waiting-blocked file pay the round trip even when each one
  // is unrelated to the archived plan, review-held or banner-held and nothing is promoted.
  //
  // Memoized across the loop via `resolved`, so a pass that promotes several plans still reads
  // origin once. Shared with syncAdoptBranchStamp through its ONE `lsRemote` seam (round-2
  // finding 14 removed the second `branchMap` input). A throw can never reach the spine:
  // `null` propagates as "origin unreadable", which STRIPS NOTHING.
  const adoptBranchLsRemote = makeAdoptBranchLsRemote(
    () => D.queueDrain.originExecutedPlanIds(MAIN),
    executedPlanIds,
  );

  const moved = [];
  for (const rel of candidates) {
    let baseName = rel.split('/').pop();
    const selfId = (baseName.match(/^(\d{3,})/) || [])[1] || null;
    const read = D.spine.tryStep(state, `read ${rel}`, () =>
      readFileSync(`${MAIN}/${rel}`, 'utf8'),
    );
    // plan 5897 (c): tryStep answers null for a failed read; name the candidate on stderr and in
    // state.unreadableBlocked (printed in the land summary) instead of passing it over silently.
    if (read === null) {
      (state.unreadableBlocked ||= []).push(baseName);
      process.stderr.write(
        `done-worktree: WARNING — could not read waiting-blocked/ candidate ${baseName}; it was ` +
          `NOT routed this land (re-check it by hand).\n`,
      );
    }
    const body = read || '';
    // plan 2446: a **Blocked-by:** line parked inside a close-out tail is never
    // counted toward classifyBlocked's blocker set below (the tail rule is skip,
    // not gate) — but the unsafe direction (an author mistakenly parking the plan's
    // REAL blocker there) must not be silent. Printed on every pass this plan is
    // still in waiting-blocked/, regardless of which blocker this particular land
    // just archived, so it keeps surfacing until the author fixes it.
    const tailSkipped = D.blockedByLib.tailOnlyBlockedByLines(body);
    if (tailSkipped.length) {
      (state.tailBlockedBySkipped ||= []).push(baseName);
      process.stderr.write(
        `done-worktree: NOTE — ${baseName} has a **Blocked-by:** line inside a close-out-tail ` +
          `section, NOT counted toward its drainable body's blocker set (plan 2446): ` +
          `${tailSkipped.join('; ')}\n`,
      );
    }
    const since = heartbeat ? D.blockedByLib.readBlockedSince(body) : null;
    const isReleased = (id) =>
      heartbeat && id === archivedId && since !== null && since < state.date;
    const c = D.L.classifyBlocked(body, statusOf, selfId, isShippedOrHeld, isReleased);
    // only act on a plan whose dependency set actually INCLUDES the plan we just
    // archived — otherwise an unrelated land would re-promote it on every pass.
    // plan 6442: or names a plan that was folded into it (directly or along a fold chain).
    if (!c.ids.some(landsWithArchived)) continue;
    if (heartbeat && !isReleased(archivedId)) continue;
    // plan 4502 S1: every still-open blocker is an archive whose land did NOT deliver its
    // promised work. Never ready/ (nor pending-approval/ — a spec-pass cannot supply the missing
    // work either): waiting-operator/, naming each such blocker and the missing fact, under the
    // `hold` axis with `unblock: decision` (reopen the blocker, or rule the dependent unblocked).
    const undeliveredIds =
      c.kind === 'blocked' &&
      c.openIds.length > 0 &&
      c.openIds.every((id) => statusOf(id) === 'archive' && isUndelivered(id))
        ? c.openIds
        : null;
    if (undeliveredIds) {
      const named = undeliveredIds.join(', ');
      const opDest = `docs/superpowers/plans/waiting-operator/${baseName}`;
      D.spine.tryStep(state, `park ${baseName} in waiting-operator (undelivered blocker)`, () => {
        // Same move idiom, body-first ordering and mirror strip as the banner/evidence arm below
        // (its comments carry the why: plain `git mv` so a tracked duplicate fails loudly, the
        // body computed before the move so a throw moves nothing).
        const newBody = D.blockedByLib.stripBlockedByMirror(
          D.planBodyState.setUnblock(
            D.planBodyState.stampWaitingOperatorStatus(
              D.blockedByLib.rewriteFirstBlockedByLine(body, () =>
                undeliveredParkLine({
                  named: undeliveredIds,
                  archivedId,
                  event,
                  date: state.date,
                  mergeSha: state.mergeSha,
                }),
              ),
              {
                date: state.date,
                reason: `blocker ${named} archived without proof of its promised work`,
              },
            ),
            'decision',
          ),
        );
        if (!D.env.DRY) ensureDestination(MAIN, opDest);
        closeOutGit(MAIN, ['mv', rel, opDest]);
        if (!D.env.DRY) {
          try {
            writeText(`${MAIN}/${opDest}`, newBody);
          } catch (e) {
            // plan 5897 (a): move the file back and rethrow so tryStep records the failed step
            // and the on-disk state (still in waiting-blocked/) agrees with it.
            closeOutGit(MAIN, ['mv', opDest, rel]);
            throw new Error(
              `could not rewrite ${baseName} after moving it to waiting-operator/ (moved back, ` +
                `left in waiting-blocked/): ${e.message || e}`,
            );
          }
        }
        moved.push(opDest);
        (state.promotedOldPaths ||= []).push(rel);
        (state.promotedToOperator ||= []).push(baseName);
        process.stderr.write(
          `done-worktree: WARNING — moved ${baseName} from waiting-blocked/ to waiting-operator/ ` +
            `instead of promoting it: blocker ${named} archived without proof of its promised work.\n`,
        );
      });
      continue;
    }
    // plan 3975 ruling (operator, 2026-09-12): "unblocked" is kind 'review' OR
    // 'promotable' — both mean every named plan-blocker is archived-and-shipped
    // (classifyBlocked's own doc). Neither kind sleeps in waiting-blocked/ any longer;
    // where it goes next depends on ONE thing — is it specced? — never on `c.gate`
    // (a non-plan gate word surviving in the Blocked-by line no longer parks a
    // SPECCED plan here at all; see the ready/-gate branch below).
    if (c.kind !== 'review' && c.kind !== 'promotable') continue;
    // "Specced" is the SAME predicate move-plan <id> ready's own promotion gate uses
    // (specReviewGateError): `stage: specced` passes, `specReview: exempt-mechanical`
    // passes, a missing `stage:` key at all passes (the grandfather clause for a
    // legacy pre-plan-1292 plan), and only an explicit `stage: stub` with no
    // specReview stamp fails. A non-null return here means NOT specced.
    const planRecord = readPlanRecord(body, { basename: baseName });
    // plan 6673: the routing decision (specced? ready/ gates? spend hold?) lives in the shared
    // promotion-route leaf, the same router date-status --promote calls. This function keeps
    // every read through the land container (the lazy ceiling read below, the config read),
    // every write and every message.
    const route = routeReleasedPlan(planRecord, {
      baseName,
      label: 'done-worktree',
      releasedNote: () => `last plan-blocker ${archivedId} ${event} ${state.date}`,
      warn: (line) => process.stderr.write(`${line}\n`),
      // plan 4071 (T2/D1): evidenceGated comes from coord.config.json's planCategories.evidenceGated.
      // Any throw (a bad config value included) downgrades to the warning, never aborts the land.
      getEvidenceGated: () => closeOutConfig(MAIN).planCategories.evidenceGated,
      getSpendHold: () => {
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
    if (route.to === 'pending-approval') {
      // plan 1371 D7: pending-approval/ is the folder an un-reviewed stub rests in —
      // not another sleep in waiting-blocked/. A spec-pass or the operator's approval
      // is this plan's exit from here, same as a fresh mint. Strike the stale
      // Blocked-by line through IN PLACE (never drop it outright — the struck line is
      // the audit trail of what this plan was waiting on) and note the clearance.
      const paDest = `docs/superpowers/plans/pending-approval/${baseName}`;
      D.spine.tryStep(state, `park ${baseName} in pending-approval`, () => {
        // Review round 2: this arm deliberately matches the sibling ready/ arm's move
        // idiom below (plain ensureMvDestDir + gitMain(['mv', …]), no `-f`) instead of
        // movePlanFileIdempotent — that helper's `-f` is documented (its own header
        // comment) as the archive/heartbeat mover's tolerance for a leftover UNTRACKED
        // destination copy from a crashed prior run, with a restore-move half-state
        // healer this route does not need. Worse, `-f` would silently OVERWRITE a
        // TRACKED file already at the destination, where a plain `git mv` fails safely
        // — and a tracked file already at pending-approval/<baseName> here means a
        // duplicate-plan board violation that must fail loudly, not be clobbered.
        //
        // review fix F4: the Status line must be rewritten too, same as the sibling
        // --respec feature (move-plan.mjs's respecToPendingApproval) — otherwise the
        // moved file still reads its stale waiting-blocked **Status:** line after
        // landing in pending-approval/, leaving the branch internally inconsistent.
        //
        // Review round 2 (R2-3): the new body is computed HERE, before the move — pure
        // string work, so a throw during computation aborts this whole tryStep callback
        // (nothing below it runs: no move, no `moved.push`) rather than leaving the plan
        // already re-filed with a stale or half-written body. The disk WRITE stays AFTER
        // the move (same as the sibling ready/ arm, and for the same reason: it must land
        // at `paDest`, which the pathspec-scoped close-out commit already names) — only a
        // genuine disk-write failure can still fall in that post-move window.
        //
        // plan 4324: the plan is leaving waiting-blocked/, so its blockedBy/blockedReason
        // frontmatter mirror is stripped in the same write (the shared authority, never a
        // hand-rolled key delete).
        const newBody = D.blockedByLib.stripBlockedByMirror(
          D.planBodyState.setStatusLine(
            D.blockedByLib.rewriteFirstBlockedByLine(
              body,
              (oldLine) =>
                `~~${oldLine}~~ CLEARED ${state.date} — last plan-blocker ${archivedId} ` +
                `${event} (\`${state.mergeSha}\`); awaiting spec-pass`,
            ),
            `**Status:** 📋 STUB — re-filed waiting-blocked→pending-approval ${state.date} ` +
              `(last plan-blocker ${archivedId} ${event}).`,
          ),
        );
        if (!D.env.DRY) ensureDestination(MAIN, paDest);
        closeOutGit(MAIN, ['mv', rel, paDest]);
        if (!D.env.DRY) {
          try {
            writeText(`${MAIN}/${paDest}`, newBody);
          } catch (e) {
            process.stderr.write(
              `done-worktree: WARNING — moved ${baseName} to pending-approval/ but could not ` +
                `rewrite its Blocked-by line (the stale line and its blockedBy/blockedReason ` +
                `mirror may survive; stamp-blocked-by.mjs --check reports it): ${e.message || e}\n`,
            );
          }
        }
        moved.push(paDest);
        (state.promotedOldPaths ||= []).push(rel);
        (state.promotedToPending ||= []).push(baseName);
        // Review round 2 (R2-4): printed on the SUCCESS path only, from inside the
        // tryStep callback — it used to sit OUTSIDE tryStep and fire unconditionally,
        // announcing a completed move even when tryStep had swallowed a failure above.
        process.stderr.write(
          `done-worktree: unblocked but not specced — moved ${baseName} from waiting-blocked/ ` +
            `to pending-approval/ (last plan-blocker ${archivedId} ${event}); awaiting a spec-pass.\n`,
        );
      });
      continue;
    }
    if (route.to === 'waiting-operator') {
      // plan 3975 ruling: either ready/-gate failing on a SPECCED plan is an operator
      // matter, not a reason to leave it asleep in waiting-blocked/ — park it in
      // waiting-operator/ instead, naming the failed gate right in the Blocked-by line
      // (the text is composed by the shared router).
      // Review fix F1: the park stamps `unblock: manual|decision` in the SAME write (the router
      // picks the value; move-plan's OPERATOR_UNBLOCK gate refuses a park without one).
      const { gateText, unblock: unblockValue, spendHeld: spendHold } = route;
      const opDest = `docs/superpowers/plans/waiting-operator/${baseName}`;
      D.spine.tryStep(state, `park ${baseName} in waiting-operator`, () => {
        // Review round 2: this arm deliberately matches the sibling ready/ arm's move
        // idiom below (plain ensureMvDestDir + gitMain(['mv', …]), no `-f`) instead of
        // movePlanFileIdempotent — that helper's `-f` is documented (its own header
        // comment) as the archive/heartbeat mover's tolerance for a leftover UNTRACKED
        // destination copy from a crashed prior run, with a restore-move half-state
        // healer this route does not need. Worse, `-f` would silently OVERWRITE a
        // TRACKED file already at the destination, where a plain `git mv` fails safely
        // — and a tracked file already at waiting-operator/<baseName> here means a
        // duplicate-plan board violation that must fail loudly, not be clobbered.
        //
        // Review round 2 (R2-2): stamp the Status line via the SAME shared helper
        // drain-run.mjs's parkToWaitingOperator already uses for this exact purpose
        // (plan-body-state's stampWaitingOperatorStatus) — otherwise this park leaves
        // the moved body's Status line stale, unlike the sibling pending-approval arm
        // above, which already rewrites its own Status line via setStatusLine.
        //
        // Review round 2 (R2-3): the new body is computed HERE, before the move — pure
        // string work, so a throw during computation aborts this whole tryStep callback
        // (nothing below it runs: no move, no `moved.push`) rather than leaving the plan
        // already re-filed WITHOUT the mandatory `unblock:` marker waiting-operator/
        // requires. The disk WRITE stays AFTER the move (same as the sibling ready/ arm,
        // and for the same reason: it must land at `opDest`, which the pathspec-scoped
        // close-out commit already names) — only a genuine disk-write failure can still
        // fall in that post-move window.
        //
        // plan 4324: leaving waiting-blocked/ → strip the blockedBy/blockedReason mirror.
        const newBody = D.blockedByLib.stripBlockedByMirror(
          D.planBodyState.setUnblock(
            D.planBodyState.stampWaitingOperatorStatus(
              D.blockedByLib.rewriteFirstBlockedByLine(body, () =>
                spendHold
                  ? `**Blocked-by:** ${gateText}`
                  : `**Blocked-by:** ${gateText} (last plan-blocker ${archivedId} ${event} ${state.date})`,
              ),
              { date: state.date, reason: gateText },
            ),
            unblockValue,
          ),
        );
        if (!D.env.DRY) ensureDestination(MAIN, opDest);
        closeOutGit(MAIN, ['mv', rel, opDest]);
        if (!D.env.DRY) {
          try {
            writeText(`${MAIN}/${opDest}`, newBody);
          } catch (e) {
            // plan 5897 (a): move the file back and rethrow so tryStep records the failed step
            // and the on-disk state (still in waiting-blocked/) agrees with it.
            closeOutGit(MAIN, ['mv', opDest, rel]);
            throw new Error(
              `could not rewrite ${baseName} after moving it to waiting-operator/ (moved back, ` +
                `left in waiting-blocked/): ${e.message || e}`,
            );
          }
        }
        moved.push(opDest);
        (state.promotedOldPaths ||= []).push(rel);
        (state.promotedToOperator ||= []).push(baseName);
        // Review round 2 (R2-4): printed on the SUCCESS path only, from inside the
        // tryStep callback — it used to sit OUTSIDE tryStep and fire unconditionally,
        // announcing a completed move even when tryStep had swallowed a failure above.
        process.stderr.write(
          `done-worktree: WARNING — moved ${baseName} from waiting-blocked/ to waiting-operator/ ` +
            `instead of ready/: ${gateText}.\n`,
        );
      });
      continue;
    }
    // Plan 2973: THIRD arm, deliberately WARN-AND-PROMOTE — unlike the two arms above, this
    // one never parks the plan. An absent `cloudExec:` stamp breaks nothing downstream (the
    // plan still drains locally, queue-drain.mjs --cloud simply excludes it), whereas a throw
    // here — or holding it back like the banner/evidence arms — would abort a LAND MID-FLIGHT
    // over a bookkeeping gap that costs nothing to fix later with one stamp command. So: print
    // the same shared warning to stderr, do NOT push to a `state.promote*Pending` list, do NOT
    // `continue` — execution falls straight through to the promotion below.
    const cloudExecWarn = D.buildIndexLib.cloudExecUnstampedWarning(baseName, body);
    if (cloudExecWarn) process.stderr.write(`done-worktree: WARNING — ${cloudExecWarn}\n`);
    // plan 3468: writer 3 of 3 into ready/ must apply plan 3461's Sol-default ruling too;
    // plan 3463 closed the two interactive writers, while this close-out path still let an
    // exempt-mechanical plan enter ready/ without an execModel frontmatter stamp.
    const promotedBody = D.execModelStamp.ensureExecModelForExemptMechanical(body);
    const dest = `docs/superpowers/plans/ready/${baseName}`;
    D.spine.tryStep(state, `promote ${baseName}`, () => {
      // plan 1452/1475 (item 2): git mv does NOT create the destination directory; a status lane
      // with zero files in it (a fresh sibling's ready/) is absent from the checkout. coord-git's
      // shared ensureMvDestDir mkdirs it first (recursive, idempotent) — no-op in DRY mode since
      // gitMain's own DRY branch never touches the real filesystem there.
      if (!D.env.DRY) ensureDestination(MAIN, dest);
      closeOutGit(MAIN, ['mv', rel, dest]);
      // plan 2378 step 4: apply the SAME body treatment move-plan's promote path applies
      // (plan-body-state's stampPromotedStatus → dropBlockedBy + a promoted Status line).
      // Until now this close-out promoter re-filed a waiting-blocked/ dependent as a pure
      // R100 rename with no body rewrite, so the two promotion paths disagreed about body
      // hygiene and a plan promoted THIS way kept a now-dead **Blocked-by:** line in
      // ready/ — 2358 after 2357 archived, same day (2026-07-25). Functionally tolerated
      // (queue-drain's staleBlockedBy path still lets such a plan through) but the body
      // lies, and a stale Blocked-by in ready/ is exactly what the new lint bucket in
      // lint-stale-blocked.mjs reports. Fixing it at the source leaves that lint nothing
      // to find rather than teaching it to tolerate the shape.
      //
      // Written AFTER the `git mv` so the content lands at `dest`, which the pathspec-
      // scoped close-out commit already names (via `moved`). Best-effort by design: this
      // runs inside the close-out spine, where a throw would abort a land MID-FLIGHT for a
      // cosmetic body fix — the same WARN-AND-CONTINUE contract as the cost-banner arm
      // above. The promotion itself (the part that matters) is already staged.
      if (!D.env.DRY) {
        try {
          // Reuse `body` — already read from `rel` at the top of this iteration, and
          // `git mv` moves bytes without changing them, so a second readFileSync of the
          // destination would return the identical content (review finding: redundant
          // re-read). One read per candidate, not two.
          //
          // Review fix (plan 3111 round 3, finding 1 — CONFIRMED): ATOMIC replace, not a
          // truncating writeFileSync. Pre-existing line, but the identical failure class the
          // adopt-stamp write immediately below was just hardened against, in the same function
          // and on the same file: a plain write opens O_TRUNC, so an ENOSPC/EIO partway through
          // leaves a TORN plan body — and the catch below only WARNS, so the close-out commit a
          // few lines later stages that truncated body and lands a corrupted plan in ready/.
          //
          // plan 4324: leaving waiting-blocked/ → strip the blockedBy/blockedReason mirror in
          // the same atomic write.
          writeText(
            `${MAIN}/${dest}`,
            D.blockedByLib.stripBlockedByMirror(
              D.planBodyState.stampPromotedStatus(promotedBody, {
                target: D.buildIndexLib.READY_FOLDER,
                fromStatus: D.buildIndexLib.WAITING_BLOCKED_FOLDER,
                date: state.date,
                // plan 4502 S2: name the land that cleared it, so it can be re-checked.
                unblockedBy: { id: archivedId, sha: state.mergeSha },
              }),
            ),
          );
        } catch (e) {
          process.stderr.write(
            `done-worktree: WARNING — promoted ${baseName} to ready/ but could not rewrite its ` +
              `body (the stale Blocked-by line and its blockedBy/blockedReason mirror may survive; ` +
              `stamp-blocked-by.mjs --check reports it): ${e.message || e}\n`,
          );
        }
        // plan 3111: writer 3 of 3 into ready/. Bring the promoted plan's `adoptBranch:` stamp
        // into agreement with what origin carries, in the same close-out commit that promotes it —
        // otherwise a plan auto-promoted here can enter the drain's queue carrying a dead pointer,
        // or (the case this plan exists for) WITHOUT the stamp its preserved branch needs, and be
        // excluded by the plan-2863 gate forever.
        //
        // BEST-EFFORT, NEVER THROWS — the same contract as the body rewrite immediately above and
        // the bannerErr arm earlier: this is a NETWORK call newly entering the land close-out
        // spine, and the failure mode to avoid is a transient `ls-remote` blip aborting an
        // otherwise-successful land. The authority already converts every failure into
        // 'unavailable' + a warning (which STRIPS NOTHING — an unreadable origin must never be
        // mistaken for "no branches found"); the try/catch is the belt-and-suspenders that makes
        // "cannot throw" true by construction rather than by the callee's good behaviour.
        // Ordering: AFTER the stampPromotedStatus write, because both mutate the same file and the
        // authority reads it from disk.
        try {
          const adopt = syncCloseOutAdopt(MAIN, dest, {
            lsRemote: adoptBranchLsRemote,
          });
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
      }
      // Dependent promotions share the close-out overlay with the archive.
      // Plan lists are built on read from their final locations.
      moved.push(dest);
      // `git mv` also stages the deletion of the OLD path (`rel`); the pathspec-
      // scoped close-out commit must name it too or the deletion is stranded
      // (plan 378). Mirrors move-plan.mjs committing both oldRel + newRel.
      (state.promotedOldPaths ||= []).push(rel);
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
    externalPlans
      ? { reader: snapshot.reader, includePath: (path) => !snapshot.ownsPath(path) }
      : {},
  );
  delete attempt.deliveryCandidateSha;
  delete attempt.mergeSha;
  Object.assign(state, attempt);
  state.closeOutSealed = true;
  if (externalPlans) state.planStoreCloseOutBase = closeOutBase;
  return sealed;
}
