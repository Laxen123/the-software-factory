// Plan 5449: one read projection over independently pinned coordination sources.
// The board on the plans ref is session metadata, never proof of ownership.
import { extractPlanRefs } from './board-lib.mjs';
import { git } from './coord-git.mjs';
import { heldClaimsMap, claimState, CLAIM_SNAPSHOT_REFSPEC } from './ref-lease.mjs';
import { readQueueDoc, QUEUE_REF, QUEUE_FETCH_REFSPEC } from './landing-queue-ref.mjs';
import { parseClaimLsRemote, planIdFromClaimRef } from './coord-refs.mjs';
import { DRAIN_STATUS_FETCH_REFSPEC } from './drain-status.mjs';
import { claimedIdOfBasename } from './plan-id-index.mjs';
import { IN_LAND_STATE, firstHostLabel } from './landing-queue-lib.mjs';
import {
  splitBoard,
  dataRowsOf,
  boardSessionMetadata,
  formatBoardRows,
  LANDING_STATE,
  PAUSED_STATE,
  batchSlugOfCell,
} from './board-lib.mjs';
import {
  renderPlanStatus,
  lifecyclePlanStatus,
  UNCLAIMED_STATE,
  STATUS_UNAVAILABLE_STATE,
} from './plan-body-state.mjs';
import { ioFromReader, overlayIo } from './tree-io.mjs';
import { readPlanSnapshot, planStoreWrite, timedPhase } from './plan-store-ref.mjs';

const EMPTY_BOARD =
  '<!-- BOARD-START -->\n| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |\n|---|---|---|---|---|---|\n<!-- BOARD-END -->\n';
const adoptBranchSlug = (branch) => branch?.replace(/^(?:worktree-|claude\/drain-)/, '');
const hostsMatch = (a, b) => Boolean(firstHostLabel(a) && firstHostLabel(a) === firstHostLabel(b));
const safe = (s) =>
  String(s ?? '')
    .replaceAll('|', '&#124;')
    .replaceAll('\n', ' ');

// Lifecycle-only records never need the strict claims/queue projection.
function statusForRecord(rec, cfg, statuses) {
  if (rec.statusFolder === cfg.lanes.archive) return null;
  if (rec.statusFolder !== cfg.lanes.inProgress)
    return lifecyclePlanStatus(rec.statusFolder, cfg.lanes.archive, cfg.lanes);
  const state = statuses.get(rec.key);
  return state === '🔄 ACTIVE' ? '🔄 IN PROGRESS' : state || UNCLAIMED_STATE;
}

/** Fetch the namespace once, then read immutable claim commits (including tombstones).
 * A failed fetch is never a free claim. The private tracking namespace is the same
 * one used by the public claim sweep; it is not a claim-acquisition mechanism.
 */
export function readBoardClaims(
  repoDir,
  { _git = git, heldClaims = heldClaimsMap, fetch = true } = {},
) {
  return new Map(
    Object.entries(
      heldClaims(repoDir, {
        _git,
        includeReleased: true,
        includePayload: true,
        fetch,
      }),
    ),
  );
}

// Plan 6083: what a writer's snapshot fetch carries for the board, so a run makes ONE fetch. A
// writer passes a `boardSources` holder; the snapshot read adds these refspecs to its combined
// fetch (with `--prune`, which the claim sweep needs) and, when that fetch succeeds, marks the
// holder `prefetched`. The board then reads claims and queue from the refs just fetched.
// A function, not a constant: these modules import each other, and a module-level read of the
// two refspecs fails when ref-lease.mjs is the first module a process loads.
// Plan 9479: the ready board's checker reads the drain statuses too and asks for them with
// `statuses: true` on its holder. No writer reads them, so no writer fetches them.
export function boardSourceRefspecs({ statuses = false } = {}) {
  return [
    QUEUE_FETCH_REFSPEC,
    CLAIM_SNAPSHOT_REFSPEC,
    ...(statuses ? [DRAIN_STATUS_FETCH_REFSPEC] : []),
  ];
}

/** Plan 9479: the claim and queue tips in one `git ls-remote` output, as
 * `{ claims: { <plan id>: <tip> }, queue: <tip> | null }`. A released claim is listed too: its ref
 * still stands. */
export function listedBoardTips(lsRemoteOutput) {
  const queue = String(lsRemoteOutput ?? '')
    .split('\n')
    .map((line) => line.trim().split('\t'))
    .find(([, ref]) => ref === QUEUE_REF);
  return { claims: parseClaimLsRemote(lsRemoteOutput), queue: queue?.[0] ?? null };
}

/** Plan 9479: a `boardSources` holder for the process that draws the ready board, filled from the
 * refs the checker's combined fetch brought in. `listed` is what origin listed right after that
 * fetch. Claims and queue are each taken only when the local refs hold exactly the listed tips.
 * Otherwise (no listing, a claim taken, changed or released in between, an unreadable record) that
 * source stays out of the holder, and whoever needs it fetches it as before. */
export function boardSourcesFromListing(repoDir, listed, { _git = git } = {}) {
  const holder = {};
  if (listed?.claims) {
    try {
      const claims = readBoardClaims(repoDir, { _git, fetch: false });
      if (
        claims.size === Object.keys(listed.claims).length &&
        [...claims.values()].every((c) => c.tip === listed.claims[planIdFromClaimRef(c.ref)])
      )
        holder.claims = claims;
    } catch {
      // The ordinary read reports what is wrong.
    }
  }
  if (listed?.queue) {
    const queue = readQueueDoc(repoDir, { fetch: false, gitImpl: _git });
    if (!queue.fault && queue.sha === listed.queue) holder.queue = { ...queue, fetched: true };
  }
  return holder;
}

/** Plan 6083: drop a run's claims and queue, so the next board build reads them again. A writer
 * calls this whenever it rebuilds on a moved tip: its decisions on the new tip must not rest on
 * claims read before another session published. */
export function forgetBoardSources(boardSources) {
  if (!boardSources) return;
  delete boardSources.claims;
  delete boardSources.queue;
  delete boardSources.prefetched;
}

/** Assemble once per operation. No global transaction across refs is claimed. */
export function readBoardView(repoDir, { snapshot, claims, queue, boardSources, ...opts } = {}) {
  snapshot ??= readPlanSnapshot(repoDir, opts);
  // Plan 6083: one writer run builds this view several times (its read pass, a rebuild on a
  // moved tip, the MAIN view refresh after its publish). `boardSources` is that run's holder:
  // the claims and queue are read once (about 6 s of fetches on 2026-11-13) and reused by every
  // later build in the same run. A failed read is never kept, so the next build reads again.
  claims ??= boardSources?.claims;
  queue ??= boardSources?.queue;
  const prefetched = boardSources?.prefetched === true;
  if (claims == null) {
    try {
      claims = timedPhase('boardClaims', () =>
        readBoardClaims(repoDir, { ...opts, fetch: !prefetched }),
      );
    } catch (cause) {
      throw Object.assign(
        new Error(`board-view: claim authority unavailable: ${cause.message}`, { cause }),
        {
          code: 'BOARD_AUTHORITY_UNAVAILABLE',
        },
      );
    }
  }
  queue ??= timedPhase('boardQueue', () =>
    prefetched
      ? // The queue ref was fetched by the run's snapshot fetch moments ago (see above).
        { ...readQueueDoc(repoDir, { fetch: false, gitImpl: opts._git || git }), fetched: true }
      : readQueueDoc(repoDir, { fetch: true, gitImpl: opts._git || git }),
  );
  if (queue.fault || queue.fetched === false)
    throw Object.assign(
      new Error(
        `board-view: queue authority unavailable: ${queue.fault?.message || 'fetch failed'}`,
      ),
      { code: 'BOARD_AUTHORITY_UNAVAILABLE' },
    );
  if (boardSources) Object.assign(boardSources, { claims, queue });
  const cfg = snapshot.io.config();
  const boardPath = snapshot.manifest?.boardPath || cfg.paths.boardFile;
  const metadata = snapshot.reader.read(boardPath);
  // Missing metadata is not a missing plan/claim. A malformed present table fails closed.
  const { body } = splitBoard(metadata ?? EMPTY_BOARD);
  const sessions = snapshot.boardSessions || boardSessionMetadata(metadata ?? EMPTY_BOARD);
  const records = snapshot.listPlans();
  const rows = [...dataRowsOf(body.split('\n'))].map(({ cells }) => [...cells]);
  const resolveReference = (reference) => {
    const exact = records.filter(
      (r) => r.path === reference.full || r.path.endsWith('/' + reference.full),
    );
    const original = records.filter(
      (r) => r.originalPath === reference.full || r.originalPath.endsWith('/' + reference.full),
    );
    const named = records.filter((r) => r.basename === reference.filename);
    const candidates = exact.length === 1 ? exact : original.length === 1 ? original : named;
    if (candidates.length) return candidates.length === 1 ? candidates[0] : null;
    const id = claimedIdOfBasename(reference.filename);
    const byId = id ? records.filter((r) => r.id === id) : [];
    return byId.length === 1 ? byId[0] : null;
  };
  const recordsFor = (cells) => {
    const references = extractPlanRefs(String(cells[3]));
    const ids = new Set(references.map((r) => claimedIdOfBasename(r.filename)).filter(Boolean));
    const id = claimedIdOfBasename(cells[0]);
    if (id) ids.add(id);
    const matches = [];
    for (const reference of references) {
      const rec = resolveReference(reference);
      if (rec && !matches.includes(rec)) matches.push(rec);
    }
    const found = new Set(matches.map((r) => r.id));
    for (const id of ids) {
      if (found.has(id)) continue;
      const candidates = records.filter((r) => r.id === id);
      // Exceptional historical identities are never collapsed by numeric id.
      if (candidates.length === 1) matches.push(candidates[0]);
    }
    return matches;
  };
  const represented = new Set(rows.flatMap((cells) => recordsFor(cells).map((r) => r.key)));
  // In-progress records and owners must remain visible even without imported metadata.
  for (const rec of records) {
    const owner = claims.get(rec.id);
    if (
      represented.has(rec.key) ||
      (rec.statusFolder !== cfg.lanes.inProgress && (!owner || owner.released))
    )
      continue;
    const slug = adoptBranchSlug(rec.metadata?.adoptBranch) || rec.basename.replace(/\.md$/, '');
    rows.push([
      slug,
      '`PENDING`',
      '',
      `\`${rec.statusFolder}/${rec.basename}\``,
      owner?.iso || '—',
      '—',
    ]);
  }
  const lifecycleStatus = (folder) => lifecyclePlanStatus(folder, cfg.lanes.archive, cfg.lanes);
  const statuses = new Map();
  const projected = rows.map((cells) => {
    const members = recordsFor(cells);
    if (!members.length) return cells; // non-plan legacy rows keep their explicit metadata
    const owners = members.map((r) => claims.get(r.id)).filter((c) => c && !c.released);
    const meta = sessions[cells[0]];
    const metaHost = meta?.host;
    // plan 5741 task 4: the session state is the owners' claim state (ref-lease claimState), never
    // the row's State cell — a PAUSED or LANDING ends with the claim it was written on.
    const ownerStates = owners.map((o) => claimState(o));
    const entry = queue.parsed?.entries?.find(
      (e) =>
        e.slug === cells[0] ||
        members.some((r) => e.slug === adoptBranchSlug(r.metadata?.adoptBranch)),
    );
    // A queue head alone is not a land. Keep the explicit merge-window marker,
    // including the representative member row used by batch seed protections.
    const batchEntry = queue.parsed?.entries?.find((e) => e.slug === batchSlugOfCell(cells[3]));
    const signal = [entry, batchEntry].find((e) => e?.state === IN_LAND_STATE);
    let state;
    if (members.every((r) => r.statusFolder === cfg.lanes.archive)) state = '✅ COMPLETED';
    else if (
      members.every(
        (r) =>
          r.statusFolder === members[0].statusFolder && r.statusFolder !== cfg.lanes.inProgress,
      )
    )
      state = lifecycleStatus(members[0].statusFolder);
    else if (ownerStates.includes('LANDING')) state = LANDING_STATE;
    else if (
      signal?.state === IN_LAND_STATE &&
      (!owners.length || owners.some((o) => hostsMatch(o.host, signal.host)))
    )
      state = LANDING_STATE;
    else if (!owners.length) state = UNCLAIMED_STATE;
    else if (ownerStates.every((st) => st === 'PAUSED')) state = PAUSED_STATE;
    else state = '🔄 ACTIVE';
    cells[2] = state;
    // Replace plan references from records, retaining session/host/provenance and batch prose.
    const replacements = new Map(
      extractPlanRefs(String(cells[3])).map((ref) => [ref.full, resolveReference(ref)]),
    );
    // Replace in one pass: newly rendered references must not become another record's input.
    const refs = [...replacements.keys()].sort((a, b) => b.length - a.length);
    if (refs.length) {
      const rx = new RegExp(
        refs.map((ref) => ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
        'g',
      );
      cells[3] = cells[3].replace(rx, (ref) => {
        const rec = replacements.get(ref);
        return rec ? `${rec.statusFolder}/${rec.basename}` : ref;
      });
    }
    for (const rec of members) statuses.set(rec.key, state);
    if (owners.length) {
      const hosts = [...new Set(owners.map((o) => o.host || '?'))].join(', ');
      if (metaHost && !owners.every((o) => hostsMatch(o.host, metaHost)))
        cells[3] = cells[3].replace(/(host[=\s]+`?)[^`\s·,)]+/i, (_, h) => h + safe(hosts));
      if (!metaHost) cells[3] += ` · host ${safe(hosts)}`;
    }
    return cells;
  });
  const content = formatBoardRows(metadata ?? EMPTY_BOARD, projected);
  return {
    snapshot,
    claims,
    queue,
    content,
    boardPath,
    // Sources are pinned independently; consumers can report the exact observations.
    sources: {
      plans: snapshot.sha,
      policy: snapshot.policySha,
      claims: Object.fromEntries([...claims].map(([id, c]) => [id, c.sha])),
      queue: queue.sha,
    },
    renderPlan: (rec) => {
      const status = statusForRecord(rec, cfg, statuses);
      return status === null ? rec.text : renderPlanStatus(rec.text, status);
    },
  };
}

/** Plan reads render lifecycle status by default. Only in-progress plans and
 * board reads lazily assemble the projection; plan-body reads tolerate authority faults. */
export function boardViewIo(repoDir, snapshot, opts = {}) {
  let view;
  const get = () => (view ??= readBoardView(repoDir, { ...opts, snapshot }));
  const plans = new Map(snapshot.listPlans().map((r) => [r.path, r]));
  const boardPath = snapshot.manifest?.boardPath || snapshot.io.config().paths.boardFile;
  return {
    ...snapshot.io,
    boardView: get,
    read(path) {
      if (path === boardPath) return get().content;
      const rec = plans.get(path);
      if (!rec) return snapshot.io.read(path);
      const cfg = snapshot.io.config();
      if (rec.statusFolder === cfg.lanes.inProgress) {
        try {
          return get().renderPlan(rec);
        } catch (err) {
          if (err.code !== 'BOARD_AUTHORITY_UNAVAILABLE') throw err;
          return renderPlanStatus(rec.text, STATUS_UNAVAILABLE_STATE);
        }
      }
      const status = statusForRecord(rec, cfg);
      return status === null ? rec.text : renderPlanStatus(rec.text, status);
    },
  };
}

/** Metadata writes always transform the fresh raw table inside the store's CAS replay.
 * Never pass a projected complete board back to a writer.
 */
export function mutateBoardMetadata(repoDir, transform, opts = {}) {
  return planStoreWrite(repoDir, {
    ...opts,
    mutate(reader) {
      const path = (reader.io || ioFromReader(reader)).config().paths.boardFile;
      const before = reader.read(path) ?? EMPTY_BOARD;
      const content = transform(before, reader);
      return { [path]: content };
    },
  });
}

/** Existing guards remain until 5450. Judge current lifecycle, not historical
 * stored Status, while retaining every other invariant and raw write byte.
 */
export function validationPlanIo(io, changes) {
  const pending = overlayIo(io, changes);
  if (!io.phase2Complete) return pending;
  const prefix = `${io.plansRoot || 'docs/superpowers/plans'}/`;
  return {
    ...pending,
    read(path) {
      const text = pending.read(path);
      if (text === null || !path.startsWith(prefix)) return text;
      const folder = path.slice(prefix.length).split('/')[0];
      const lanes = io.config().lanes;
      return renderPlanStatus(text, lifecyclePlanStatus(folder, lanes.archive, lanes));
    },
  };
}
