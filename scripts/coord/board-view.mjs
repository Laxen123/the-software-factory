// Plan 5449: one read projection over independently pinned coordination sources.
// The board on the plans ref is session metadata, never proof of ownership.
import { extractPlanRefs } from './board-lib.mjs';
import { git } from './coord-git.mjs';
import { heldClaimsMap } from './claim-plan.mjs';
import { readQueueDoc } from './landing-queue-ref.mjs';
import { claimedIdOfBasename } from './plan-id-index.mjs';
import { IN_LAND_STATE, firstHostLabel } from './landing-queue-lib.mjs';
import {
  splitBoard,
  intentClaimIds,
  dataRowsOf,
  boardSessionMetadata,
  formatBoardRows,
  LANDING_STATE,
  PAUSED_STATE,
  batchSlugOfCell,
} from './board-lib.mjs';
import { renderPlanStatus, lifecyclePlanStatus } from './plan-body-state.mjs';
import { ioFromReader, overlayIo } from './tree-io.mjs';
import { readPlanSnapshot, planStoreWrite } from './plan-store-ref.mjs';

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
  return state === '🔄 ACTIVE' ? '🔄 IN PROGRESS' : state || '⚠ UNCLAIMED';
}

/** Fetch the namespace once, then read immutable claim commits (including tombstones).
 * A failed fetch is never a free claim. The private tracking namespace is the same
 * one used by the public claim sweep; it is not a claim-acquisition mechanism.
 */
export function readBoardClaims(repoDir, { _git = git, heldClaims = heldClaimsMap } = {}) {
  return new Map(
    Object.entries(
      heldClaims(repoDir, {
        _git,
        includeReleased: true,
        includePayload: true,
      }),
    ),
  );
}

/** Optional write provenance: faults remain visible, never masquerade as no claims.
 * Existing command guards retain responsibility for strict/fault policy. */
export function readIntentClaims(repoDir) {
  try {
    return new Map(
      [...readBoardClaims(repoDir)].filter(([, c]) => !c.released).map(([id, c]) => [id, c.sha]),
    );
  } catch (e) {
    console.error(`board: PAUSED intent unavailable: ${e.message}`);
    return { fault: true };
  }
}

/** Assemble once per operation. No global transaction across refs is claimed. */
export function readBoardView(repoDir, { snapshot, claims, queue, ...opts } = {}) {
  snapshot ??= readPlanSnapshot(repoDir, opts);
  if (claims == null) {
    try {
      claims = readBoardClaims(repoDir, opts);
    } catch (cause) {
      throw Object.assign(
        new Error(`board-view: claim authority unavailable: ${cause.message}`, { cause }),
        {
          code: 'BOARD_AUTHORITY_UNAVAILABLE',
        },
      );
    }
  }
  queue ??= readQueueDoc(repoDir, { fetch: true, gitImpl: opts._git || git });
  if (queue.fault || queue.fetched === false)
    throw Object.assign(
      new Error(
        `board-view: queue authority unavailable: ${queue.fault?.message || 'fetch failed'}`,
      ),
      { code: 'BOARD_AUTHORITY_UNAVAILABLE' },
    );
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
    const marker = /<!-- intent-claim:([^ >]+) -->/.exec(cells[3]);
    const ids = intentClaimIds(cells);
    const stamped = new Map((marker?.[1] || '').split(',').map((pair) => pair.split('=')));
    // Legacy metadata retains its pre-projection behavior. Explicit intent is
    // valid only for the exact live claim commits observed when PAUSED was written.
    const intentCurrent =
      !marker ||
      (marker[1] !== '?' &&
        stamped.size === ids.length &&
        ids.every((id) => {
          const claim = claims.get(id);
          return (
            stamped.has(id) && stamped.get(id) === (!claim || claim.released ? 'none' : claim.sha)
          );
        }));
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
    else if (cells[2] === LANDING_STATE) state = LANDING_STATE;
    else if (
      signal?.state === IN_LAND_STATE &&
      (!owners.length || owners.some((o) => hostsMatch(o.host, signal.host)))
    )
      state = LANDING_STATE;
    else if (!owners.length) state = '⚠ UNCLAIMED';
    else if (intentCurrent && cells[2] === PAUSED_STATE) state = PAUSED_STATE;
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
          return renderPlanStatus(rec.text, '⚠ STATUS UNAVAILABLE');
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
