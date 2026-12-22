// scripts/coord/waiting-blocked-promotion.mjs — the ONE computation of which waiting-blocked/
// plans an event releases, where each goes and what its body says afterwards (plan 8072).
//
// An event is one blocker closing: a land (`landed`), a delivery correction (`delivery
// corrected`) or a hand archive through move-plan (`archived`). Three callers share it:
//   - the land's close-out (`promoteWaitingBlocked`, scripts/coord/land/close-out.mjs) applies
//     the moves to its close-out tree through the land container;
//   - the delivery correction reaches it through that same land wrapper;
//   - `move-plan <id> archive` lays the moves into the same plan-store write as the archive, so a
//     blocker closed with no land re-checks its dependents (plan 8072 gap 1).
//
// PURE over its explicit inputs: it reads plans only through `read`, writes nothing and needs no
// land container. Routing stays with `routeReleasedPlan` (promotion-route.mjs), the one
// destination authority; the spend hold and the evidence-gated list come in as thunks the caller
// owns. Heartbeat release comes in as `releaseFor` (heartbeat-release.mjs), so every caller
// counts each heartbeat blocker's latest tick the same way the lint and the viewer do.
//
// What decides "cleared" is structured only: the archive's completion stamp, its recorded
// `delivery:` fact and its `foldedInto:` chain (blocked-by-lib.mjs). Archive prose is never read.

import { PLAN_PATH_RX, READY_FOLDER, WAITING_BLOCKED_FOLDER } from './build-index-lib.mjs';
import { cloudExecUnstampedWarning, readFrontmatterScalar } from './build-index-lib.mjs';
import {
  classifyBlocked,
  makeArchiveIsShipped,
  makeArchiveIsUndelivered,
  makeFoldChainWalker,
  rewriteFirstBlockedByLine,
  stripBlockedByMirror,
  tailOnlyBlockedByLines,
} from './blocked-by-lib.mjs';
import {
  setStatusLine,
  setUnblock,
  stampPromotedStatus,
  stampWaitingOperatorStatus,
} from './plan-body-state.mjs';
import { ensureExecModelForExemptMechanical } from './exec-model-stamp.mjs';
import { readPlanRecord } from './plan-record.mjs';
import { routeReleasedPlan } from './promotion-route.mjs';

export const PLANS_ROOT = 'docs/superpowers/plans';
const SHA40 = /^[0-9a-f]{40}$/;
const SHA_RX = /^[0-9a-f]{7,64}$/;
const DATE_RX = /^\d{4}-\d{2}-\d{2}$/;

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

/** The plan id → status folder and id → path maps of a list of tracked plan paths. */
export function planIndex(rels) {
  const statusMap = new Map();
  const relById = new Map();
  for (const rel of rels) {
    const m = rel.match(PLAN_PATH_RX);
    if (m) {
      statusMap.set(m[2], m[1]);
      relById.set(m[2], rel);
    }
  }
  return { statusMap, relById, statusOf: (id) => statusMap.get(id) ?? null };
}

// The land that left an undelivered blocker, read from its own archive stamps: a hand archive has
// no merge of its own, so a dependent parked for an undelivered blocker names THAT blocker's land
// (the land the correction's receipt check reads), never an invented one. null without proof.
function undeliveredLandEvidence(ids, read, relById) {
  if (ids.length !== 1) return null;
  try {
    const content = read(relById.get(ids[0]));
    const mergeSha = String(readFrontmatterScalar(content, 'mergedSha') ?? '').trim();
    const date = String(readFrontmatterScalar(content, 'archivedAt') ?? '').trim();
    return SHA40.test(mergeSha) && DATE_RX.test(date)
      ? { archivedId: ids[0], event: 'landed', date, mergeSha }
      : null;
  } catch {
    return null;
  }
}

// The provenance fragment a moved body names: the event's sha, or nothing for a hand archive.
const evidenceTail = (sha) => (sha ? ` (\`${sha}\`)` : '');

/**
 * Compute the moves one event makes.
 *
 * @param {object} o
 * @param {string[]} o.rels            every tracked plan path in the POST-event view
 * @param {(rel: string) => string} o.read   a plan's body (a throw counts as unreadable)
 * @param {string} o.archivedId        the blocker that closed
 * @param {string} o.date              the event's UTC date
 * @param {'landed'|'archived'|'delivery corrected'} [o.event]
 * @param {string|null} [o.evidence]   the sha naming the event (a land's reviewed tip; null for a
 *                                     hand archive, which has no merge of its own)
 * @param {boolean} [o.heartbeat]      the event is a heartbeat tick of `archivedId`
 * @param {string[]} [o.factFailed]    blockers whose delivery fact this land failed to record
 * @param {(content: string) => (id: string) => boolean} [o.releaseFor]  heartbeat release
 * @param {() => string[]} o.getEvidenceGated
 * @param {(baseName: string, body: string) => ({ spendHold: object, ceiling: unknown } | null)} o.getSpendHold
 * @param {(line: string) => void} [o.warn]
 * @param {string} [o.label]
 * @returns {{ moves: object[], unreadable: string[], tailSkipped: {baseName:string, lines:string[]}[], left: {baseName:string, why:string}[], stillWaiting: string[] }}
 *   `stillWaiting` names the plans left blocked on the closed blocker itself (plan 8300).
 */
export function computeWaitingBlockedPromotions({
  rels,
  read,
  archivedId,
  date,
  event = 'landed',
  evidence = null,
  heartbeat = false,
  factFailed = [],
  releaseFor = () => () => false,
  getEvidenceGated,
  getSpendHold = () => null,
  warn = () => {},
  label = 'done-worktree',
}) {
  const out = { moves: [], unreadable: [], tailSkipped: [], left: [], stillWaiting: [] };
  if (!archivedId) return out;
  const { relById, statusOf } = planIndex(rels);
  const readRel = (rel) => read(rel);
  // plan 6442: one fold-chain walker shared by the shipped test and the event selection.
  const walkFold = makeFoldChainWalker(relById, readRel);
  const isShipped = makeArchiveIsShipped(relById, readRel, { walkFold });
  const landsWithArchived = (id) =>
    id === archivedId || (statusOf(id) === 'archive' && walkFold(id).chain.includes(archivedId));
  const isUndeliveredOnDisk = makeArchiveIsUndelivered(relById, readRel);
  const failed = new Set(factFailed || []);
  const isShippedOrHeld = (id) => !failed.has(id) && isShipped(id);
  const isUndelivered = (id) => failed.has(id) || isUndeliveredOnDisk(id);

  const candidates = rels.filter(
    (r) =>
      r.startsWith(`${PLANS_ROOT}/${WAITING_BLOCKED_FOLDER}/`) && /\/\d{3,}-[^/]*\.md$/.test(r),
  );
  for (const rel of candidates) {
    const baseName = rel.split('/').pop();
    const selfId = (baseName.match(/^(\d{3,})/) || [])[1] || null;
    let body;
    try {
      body = read(rel);
    } catch {
      body = null;
    }
    if (body === null || body === undefined) {
      out.unreadable.push(baseName);
      body = '';
    }
    // plan 2446: a Blocked-by line inside a close-out tail never counts, but is surfaced.
    const tailLines = tailOnlyBlockedByLines(body);
    if (tailLines.length) out.tailSkipped.push({ baseName, lines: tailLines });
    const isReleased = releaseFor(body);
    const c = classifyBlocked(body, statusOf, selfId, isShippedOrHeld, isReleased);
    // Only a plan whose dependency set INCLUDES the closed blocker (or a plan folded into it) is
    // examined, so an unrelated event never re-routes it (plans 569, 6442).
    if (!c.ids.some(landsWithArchived)) continue;
    // A heartbeat tick examines only the waiters THIS tick releases (plan 5712).
    if (heartbeat && !isReleased(archivedId)) continue;

    // plan 4502 S1: every still-open blocker is an archive whose land did NOT deliver its
    // promised work → waiting-operator/ under the `hold` axis, never ready/ or pending-approval/.
    // A released heartbeat never counts as open, and never overrides an undelivered archive.
    const undeliveredIds =
      c.kind === 'blocked' &&
      c.openIds.length > 0 &&
      c.openIds.every((id) => statusOf(id) === 'archive' && isUndelivered(id))
        ? c.openIds
        : null;
    if (undeliveredIds) {
      // A land or correction with a readable sha names itself. A hand archive (no merge of its
      // own), or a resumed land whose merge sha is gone, names the undelivered blocker's own land
      // instead, so the line always carries a sha the correction's parser reads (plan 8072).
      let park = null;
      try {
        park =
          event !== 'archived' && SHA_RX.test(String(evidence ?? ''))
            ? { archivedId, event, date, mergeSha: String(evidence) }
            : undeliveredLandEvidence(undeliveredIds, readRel, relById);
      } catch {
        park = null;
      }
      if (!park) {
        // No land evidence for the undelivered blocker: never invent a receipt. The plan stays
        // where it is for the operator's decision.
        out.left.push({
          baseName,
          why: `blocker ${undeliveredIds.join(', ')} archived without proof of its promised work, and no land evidence names it`,
        });
        continue;
      }
      const named = undeliveredIds.join(', ');
      try {
        const newBody = stripBlockedByMirror(
          setUnblock(
            stampWaitingOperatorStatus(
              rewriteFirstBlockedByLine(body, () =>
                undeliveredParkLine({ named: undeliveredIds, ...park }),
              ),
              { date, reason: `blocker ${named} archived without proof of its promised work` },
            ),
            'decision',
          ),
        );
        out.moves.push({
          ids: c.ids,
          kind: 'undelivered',
          rel,
          dest: `${PLANS_ROOT}/waiting-operator/${baseName}`,
          baseName,
          body: newBody,
          named,
        });
      } catch (e) {
        out.moves.push({
          ids: c.ids,
          kind: 'error',
          rel,
          baseName,
          step: `park ${baseName} in waiting-operator (undelivered blocker)`,
          error: e,
        });
      }
      continue;
    }
    // plan 3975: "unblocked" is kind 'review' OR 'promotable'; where it goes depends on the router.
    if (c.kind !== 'review' && c.kind !== 'promotable') {
      // plan 8300: the closed blocker is itself still open for this plan (closed unshipped).
      if (c.kind === 'blocked' && c.openIds.some(landsWithArchived))
        out.stillWaiting.push(baseName);
      continue;
    }
    const planRecord = readPlanRecord(body, { basename: baseName });
    const route = routeReleasedPlan(planRecord, {
      baseName,
      label,
      releasedNote: () => `last plan-blocker ${archivedId} ${event} ${date}`,
      warn,
      getEvidenceGated,
      getSpendHold: () => getSpendHold(baseName, body),
    });
    if (route.to === 'pending-approval') {
      // plan 1371 D7: strike the stale Blocked-by line through IN PLACE (the audit trail) and
      // note the clearance; the Status line names the re-file.
      try {
        const newBody = stripBlockedByMirror(
          setStatusLine(
            rewriteFirstBlockedByLine(
              body,
              (oldLine) =>
                `~~${oldLine}~~ CLEARED ${date} — last plan-blocker ${archivedId} ` +
                `${event}${evidenceTail(evidence)}; awaiting spec-pass`,
            ),
            `**Status:** 📋 STUB — re-filed waiting-blocked→pending-approval ${date} ` +
              `(last plan-blocker ${archivedId} ${event}).`,
          ),
        );
        out.moves.push({
          ids: c.ids,
          kind: 'pending-approval',
          rel,
          dest: `${PLANS_ROOT}/pending-approval/${baseName}`,
          baseName,
          body: newBody,
        });
      } catch (e) {
        out.moves.push({
          ids: c.ids,
          kind: 'error',
          rel,
          baseName,
          step: `park ${baseName} in pending-approval`,
          error: e,
        });
      }
      continue;
    }
    if (route.to === 'waiting-operator') {
      // plan 3975: a ready/ gate failing on a SPECCED plan parks it for the operator, naming the
      // failed gate in its Blocked-by line and stamping `unblock:` in the same write.
      const { gateText, unblock, spendHeld } = route;
      try {
        const newBody = stripBlockedByMirror(
          setUnblock(
            stampWaitingOperatorStatus(
              rewriteFirstBlockedByLine(body, () =>
                spendHeld
                  ? `**Blocked-by:** ${gateText}`
                  : `**Blocked-by:** ${gateText} (last plan-blocker ${archivedId} ${event} ${date})`,
              ),
              { date, reason: gateText },
            ),
            unblock,
          ),
        );
        out.moves.push({
          ids: c.ids,
          kind: 'operator',
          rel,
          dest: `${PLANS_ROOT}/waiting-operator/${baseName}`,
          baseName,
          body: newBody,
          gateText,
        });
      } catch (e) {
        out.moves.push({
          ids: c.ids,
          kind: 'error',
          rel,
          baseName,
          step: `park ${baseName} in waiting-operator`,
          error: e,
        });
      }
      continue;
    }
    // ready/. Plan 2973: an absent `cloudExec:` stamp warns and still promotes. Plan 3468: an
    // exempt-mechanical plan gets its execModel stamp. Plan 2378: the promoted body drops the
    // dead Blocked-by line and names what cleared it (plan 4502 S2). A failure to rewrite the
    // body never stops the promotion: `body` is then null and the plan moves as it is.
    const cloudExecWarn = cloudExecUnstampedWarning(baseName, body);
    let newBody = null;
    let bodyError = null;
    try {
      newBody = stripBlockedByMirror(
        stampPromotedStatus(ensureExecModelForExemptMechanical(body), {
          target: READY_FOLDER,
          fromStatus: WAITING_BLOCKED_FOLDER,
          date,
          unblockedBy: {
            id: archivedId,
            sha: evidence || (event === 'archived' ? 'hand-archive' : null),
          },
        }),
      );
    } catch (e) {
      bodyError = e;
    }
    out.moves.push({
      ids: c.ids,
      kind: 'ready',
      rel,
      dest: `${PLANS_ROOT}/${READY_FOLDER}/${baseName}`,
      baseName,
      body: newBody,
      originalBody: body,
      bodyError,
      cloudExecWarn,
    });
  }
  return out;
}
