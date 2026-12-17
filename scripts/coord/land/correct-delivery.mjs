// scripts/coord/land/correct-delivery.mjs — plan 8053: `done-worktree.mjs --correct-delivery`.
//
// WHAT THIS IS. Close-out records a delivery fact on every archived plan (plan 4502). When the
// fact is wrong in the unsafe-for-dependents direction (`not-delivered` or `unverified` on a land
// whose promised work was in fact done, or rightly not needed), this is the ONE way to change it:
//
//   node scripts/done-worktree.mjs --correct-delivery <id> --report <path> [--preview]
//
// It is a separate mode of the land command, run before any land startup: it joins no queue,
// claims nothing, merges nothing, tears down nothing and deploys nothing. `--preview` computes the
// same proposed changes from one current snapshot and publishes nothing.
//
// THE CHECKS (generic half, here). The plan is archived, completed, not folded, carries one
// recorded `not-delivered|unverified` fact and no earlier correction; its recorded merge is a
// full two-parent merge on master with the matching land receipt in the store manifest; a batch
// member is attributed by the receipt's batch slug in its archive note. The project then judges
// the evidence itself (container member `spine.correctionProof`, supplied by the project plugin;
// no plugin means no proof and a refusal). A positive answer names its proof kind (the report at
// the original merge, or the single pinned retrospective exception) and its source revision.
//
// THE WRITE. One plan-store publication, recomputed from the current tip on every attempt: the
// archive changes `delivery` to `delivered`, gains the project's stamps and the `deliveryCorrected`
// record (old value, date, session, merge, proof kind, source revision), and the dependents this
// correction releases move in the same commit. A receipt `delivery-correction:<id>` makes a repeat
// publish nothing; any failed dependent step aborts the whole write (no partial publication).
//
// THE DEPENDENTS. Only plans that name the corrected plan are examined. A waiting-blocked/
// dependent goes through the land's own promoter (classifyBlocked, the fold-aware shipped test,
// routeReleasedPlan with every spend, evidence, approval, cost and grill gate), with the event
// named `delivery corrected`. A waiting-operator/ dependent is reconsidered only when it is the
// exact system park for undelivered blockers (`unblock: decision`, the generated line, a matching
// land receipt for the land named at its end, and a prior waiting-blocked/ version of the record
// in the store history whose Blocked-by line the park replaced). Its original blockers are then
// restored from that history and it is routed like any other dependent; every manual, mixed,
// ambiguous, unrelated or still-blocked case stays where it is and the report says why.
import { git } from '../coord-git.mjs';
import { readPlanSnapshot, planStoreWrite } from '../plan-store-ref.mjs';
import { closeOutChanges, readFileSync, writeFileSync, closeOutGit } from './close-out-io.mjs';
import { promoteWaitingBlocked, parseUndeliveredParkLine } from './close-out.mjs';
import { landDeps } from './deps.mjs';
import {
  ARCHIVE_COMPLETED_RX,
  blockedByLines,
  classifyBlocked,
  correctDeliveryFact,
  hasFoldStatusLine,
  makeArchiveIsShipped,
  makeFoldChainWalker,
  readDeliveryCorrection,
  readDeliveryFact,
  readBlockedSince,
  rewriteFirstBlockedByLine,
} from '../blocked-by-lib.mjs';
import { heartbeatReleaseFor } from '../heartbeat-release.mjs';
import {
  hasFrontmatterKey,
  readFrontmatterScalar,
  upsertFrontmatterKey,
  PLAN_PATH_RX,
} from '../build-index-lib.mjs';
import { clearUnblock } from '../plan-body-state.mjs';

export const CONTAINER_READS = Object.freeze({
  spine: Object.freeze(['correctionProof']),
});

export const CORRECT_DELIVERY_FLAG = '--correct-delivery';
export const CORRECTION_RECEIPT_PREFIX = 'delivery-correction:';
const PLANS_ROOT = 'docs/superpowers/plans';
const SHA40 = /^[0-9a-f]{40}$/;

const USAGE =
  'usage: node scripts/done-worktree.mjs --correct-delivery <id> --report <path> [--preview] ' +
  '[--session <name>]';

/**
 * Parse the correction mode's argv. Any other flag or positional (a land slug, `--wait`,
 * `--finish-close-out`, `--dry-run`, …) is a mixed mode and refused.
 * @returns {{ id: string, report: string, preview: boolean, session: string|null }}
 */
export function parseCorrectDeliveryArgs(argv) {
  const out = { id: null, report: null, preview: false, session: null };
  const fail = (why) => {
    throw Object.assign(new Error(`done-worktree: ${why}\n${USAGE}`), { usage: true });
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) fail(`${a} needs a value`);
      return v;
    };
    if (a === CORRECT_DELIVERY_FLAG) {
      if (out.id !== null) fail(`${CORRECT_DELIVERY_FLAG} given twice`);
      out.id = value();
    } else if (a === '--report') {
      if (out.report !== null) fail('--report given twice');
      out.report = value();
    } else if (a === '--session') out.session = value();
    else if (a === '--preview') out.preview = true;
    else fail(`${a} cannot be combined with ${CORRECT_DELIVERY_FLAG} (it is a separate mode)`);
  }
  if (!/^\d{3,}$/.test(out.id ?? '')) fail(`${CORRECT_DELIVERY_FLAG} needs a plan id`);
  if (!out.report) fail('--report <path> is required');
  return out;
}

/** The single land receipt for `mergeSha` in the store manifest, or null (absent or ambiguous). */
export function landReceiptFor(manifest, mergeSha) {
  const hits = Object.entries(manifest?.receipts || {}).filter(
    ([key, v]) =>
      v &&
      typeof v.slug === 'string' &&
      v.mergeSha === mergeSha &&
      key === `land:${v.slug}:${mergeSha}`,
  );
  return hits.length === 1 ? hits[0][1] : null;
}

const scalar = (text, key) => String(readFrontmatterScalar(String(text || ''), key) ?? '').trim();
const isFolded = (text) => hasFrontmatterKey(text, 'foldedInto') || hasFoldStatusLine(text);

/**
 * The recorded land of an archived plan record, checked: a full two-parent merge on master
 * (`policySha`) with the matching land receipt. Returns `{ mergeSha, slug, memberId }` or
 * `{ error }`. A receipt whose slug is not the plan's own is accepted only as the batch its
 * archive note names (the member is then judged on its own commits).
 */
export function recordedLand(MAIN, { record, manifest, policySha }, { run = git } = {}) {
  const text = record.text ?? '';
  const id = record.id;
  const mergeSha = scalar(text, 'mergedSha');
  if (!SHA40.test(mergeSha)) return { error: `plan ${id} records no full merge sha` };
  let parents;
  try {
    parents = run(MAIN, ['rev-list', '--parents', '-n', '1', mergeSha]).trim().split(/\s+/);
  } catch (e) {
    return {
      error: `plan ${id}'s merge ${mergeSha} is not in this repository (${e.message || e})`,
    };
  }
  if (parents.length !== 3) return { error: `plan ${id}'s ${mergeSha} is not a two-parent merge` };
  try {
    run(MAIN, ['merge-base', '--is-ancestor', mergeSha, policySha]);
  } catch {
    return { error: `plan ${id}'s merge ${mergeSha} is not on master` };
  }
  const receipt = landReceiptFor(manifest, mergeSha);
  if (!receipt) return { error: `no single land receipt records plan ${id}'s merge ${mergeSha}` };
  const own = record.basename.replace(/\.md$/, '');
  // The receipt slug comes from the branch name, which may lowercase what the basename keeps
  // in mixed case (done-worktree-lib's canonical slug); the plan is the same either way.
  if (receipt.slug.toLowerCase() === own.toLowerCase())
    return { mergeSha, slug: receipt.slug, memberId: null };
  if (scalar(text, 'archiveNote').includes(` — batch ${receipt.slug} (`))
    return { mergeSha, slug: receipt.slug, memberId: id };
  return { error: `the land receipt for ${mergeSha} names ${receipt.slug}, not plan ${id}` };
}

/**
 * Generic eligibility of the archived target, judged on one record's text. Returns the land
 * (`{ mergeSha, slug, memberId }`) and the recorded fact, or `{ error }`.
 */
export function judgeTarget(MAIN, snapshot, record, { run = git } = {}) {
  if (!record) return { error: 'no such plan' };
  const text = record.text ?? '';
  const id = record.id;
  if (record.statusFolder !== 'archive') return { error: `plan ${id} is not archived` };
  if (!ARCHIVE_COMPLETED_RX.test(text)) return { error: `plan ${id} is not archived completed` };
  if (isFolded(text)) return { error: `plan ${id} was folded into another plan` };
  const fact = readDeliveryFact(text);
  if (fact !== 'not-delivered' && fact !== 'unverified')
    return { error: `plan ${id} records delivery ${fact ?? '(none, legacy)'}; nothing to correct` };
  if (readDeliveryCorrection(text) !== null)
    return { error: `plan ${id} already records a delivery correction` };
  const land = recordedLand(
    MAIN,
    { record, manifest: snapshot.manifest, policySha: snapshot.policySha },
    { run },
  );
  return land.error ? land : { ...land, fact };
}

// The archived record of `planId` with a checked land, for the project proof's attestations.
function landOfFrom(MAIN, snapshot, run) {
  return (planId) => {
    let record;
    try {
      record = snapshot.readPlan(String(planId));
    } catch {
      return null;
    }
    if (
      !record ||
      record.statusFolder !== 'archive' ||
      !ARCHIVE_COMPLETED_RX.test(record.text ?? '')
    )
      return null;
    const land = recordedLand(
      MAIN,
      { record, manifest: snapshot.manifest, policySha: snapshot.policySha },
      { run },
    );
    return land.error ? null : { mergeSha: land.mergeSha, slug: land.slug };
  };
}

// The first live Blocked-by line exactly as written (the same line the land rewrites), or null.
const firstLine = (text) => {
  const body = String(text || '');
  if (!blockedByLines(body).length) return null;
  let raw = null;
  rewriteFirstBlockedByLine(body, (old) => (raw = old));
  return raw;
};

/**
 * The original Blocked-by line a system park replaced, from the record's history on the plans
 * ref: the current waiting-operator/ stint is walked back to its first version (the park), whose
 * Blocked-by line must still equal `currentLine` (an edited park is not this system park), and the
 * version before it must sit in waiting-blocked/. Returns `{ original, parkSha }` or `{ error }`.
 */
export function parkedFromHistory(MAIN, plansTip, key, currentLine, { run = git } = {}) {
  const path = `records/${key}.json`;
  let shas;
  try {
    shas = run(MAIN, ['log', '--format=%H', plansTip, '--', path]).split('\n').filter(Boolean);
  } catch (e) {
    return { error: `store history unreadable (${e.message || e})` };
  }
  // Read versions newest first and stop at the first one outside waiting-operator/: only the
  // park and the version before it are needed.
  const versionAt = (sha) => {
    try {
      return { sha, rec: JSON.parse(run(MAIN, ['show', `${sha}:${path}`])) };
    } catch {
      return { sha, rec: null };
    }
  };
  const versions = [];
  for (const sha of shas) {
    versions.push(versionAt(sha));
    if (versions.at(-1).rec?.statusFolder !== 'waiting-operator') break;
  }
  if (versions[0]?.rec?.statusFolder !== 'waiting-operator')
    return { error: 'the store history has no waiting-operator/ version' };
  const i = versions.length - 1;
  if (versions[i].rec?.statusFolder !== 'waiting-blocked')
    return { error: 'no waiting-blocked/ version precedes the park in the store history' };
  if (firstLine(versions[i - 1].rec.text) !== currentLine)
    return { error: 'the Blocked-by line was edited after the park' };
  const original = firstLine(versions[i].rec.text);
  if (!original) return { error: 'the waiting-blocked/ version carries no Blocked-by line' };
  // plan 8072: the wait date travels with the line, so a heartbeat blocker that ticked after the
  // original wait began is judged against that wait, not against the park.
  return {
    original,
    parkSha: versions[i - 1].sha,
    blockedSince: readBlockedSince(versions[i].rec.text),
  };
}

/**
 * Inside the close-out overlay: restore each eligible system park among `archivedId`'s
 * waiting-operator/ dependents to waiting-blocked/ with its original Blocked-by line, so the
 * land promoter that runs next routes it. Returns one verdict per examined dependent.
 */
function reconsiderOperatorParks(MAIN, ctx) {
  const { archivedId, io, manifest, plansTip, run, statusOf, isShipped, releaseFor } = ctx;
  const verdicts = [];
  const lane = `${PLANS_ROOT}/waiting-operator/`;
  for (const rel of io.list(`${PLANS_ROOT}/waiting-operator`, { recursive: true })) {
    const m = rel.match(PLAN_PATH_RX);
    if (!m || !rel.startsWith(lane)) continue;
    const base = rel.split('/').pop();
    const body = readFileSync(`${MAIN}/${rel}`, 'utf8');
    const line = firstLine(body);
    const park = parseUndeliveredParkLine(line);
    const mentions = (line ?? '').match(/\d{3,}/g) || [];
    if (!park) {
      if (mentions.includes(archivedId))
        verdicts.push({
          base,
          from: 'waiting-operator',
          left: 'not the system park; a manual hold',
        });
      continue;
    }
    if (!park.named.includes(archivedId)) continue;
    const leave = (why) => verdicts.push({ base, from: 'waiting-operator', left: why });
    if (scalar(body, 'unblock') !== 'decision') {
      leave('its unblock marker is not `decision`');
      continue;
    }
    const receiptOk =
      park.event === 'landed'
        ? landReceiptFor(manifest, park.mergeSha) !== null &&
          (landReceiptFor(manifest, park.mergeSha).slug.startsWith(`${park.archivedId}-`) ||
            landReceiptFor(manifest, park.mergeSha).slug.startsWith('batch-'))
        : manifest?.receipts?.[`${CORRECTION_RECEIPT_PREFIX}${park.archivedId}`]?.mergeSha ===
          park.mergeSha;
    if (!SHA40.test(park.mergeSha) || !receiptOk) {
      leave(`no receipt matches the land its park names (plan ${park.archivedId})`);
      continue;
    }
    const stillOpen = park.named.filter((id) => !(statusOf(id) === 'archive' && isShipped(id)));
    if (stillOpen.length) {
      leave(`mixed: blocker ${stillOpen.join(', ')} still has no proof of its work`);
      continue;
    }
    const key = m[2];
    const history = parkedFromHistory(MAIN, plansTip, key, line, { run });
    if (history.error) {
      leave(`ambiguous: ${history.error}`);
      continue;
    }
    const unparked = clearUnblock(rewriteFirstBlockedByLine(body, () => history.original));
    const restored = history.blockedSince
      ? upsertFrontmatterKey(unparked, 'blockedSince', history.blockedSince)
      : unparked;
    // plan 8072: the same heartbeat release the promoter applies next (each blocker's latest tick).
    const c = classifyBlocked(restored, statusOf, key, isShipped, releaseFor(restored));
    if (!c.ids.includes(archivedId)) {
      leave('its original Blocked-by line does not name this plan');
      continue;
    }
    if (c.kind !== 'promotable' && c.kind !== 'review') {
      leave(`still blocked: plan ${c.openIds.join(', ')} open in its original Blocked-by line`);
      continue;
    }
    const dest = `${PLANS_ROOT}/waiting-blocked/${base}`;
    closeOutGit(MAIN, ['mv', rel, dest]);
    writeFileSync(`${MAIN}/${dest}`, restored);
    verdicts.push({
      base,
      from: 'waiting-operator',
      restored: history.original,
      parkSha: history.parkSha,
    });
  }
  return verdicts;
}

/**
 * The proposed changes for one attempt, computed from `reader` (a fresh store snapshot). Throws
 * on anything stale, unproven or partially failed, so no attempt publishes half a correction.
 */
export function computeCorrection(MAIN, reader, ctx) {
  const D = landDeps();
  const { id, report, date, session, snapshot, run = git, executedPlanIds, landedTick } = ctx;
  const io = reader.io;
  const record = snapshot.readPlan(id);
  const fresh = record ? io.read(record.path) : null;
  const judged = judgeTarget(MAIN, snapshot, record && { ...record, text: fresh }, { run });
  if (judged.error) throw new Error(`refused: ${judged.error}`);
  const proof = D.spine.correctionProof({
    MAIN,
    planId: id,
    body: fresh,
    mergeSha: judged.mergeSha,
    memberId: judged.memberId,
    report,
    landOf: landOfFrom(MAIN, snapshot, run),
  });
  if (!proof) throw new Error('refused: no project proof is registered for delivery corrections');
  if (!proof.ok) throw new Error(`refused: ${proof.reason}`);
  const correction = {
    from: judged.fact,
    on: date,
    session,
    merge: judged.mergeSha,
    proof: proof.kind,
    source: proof.source,
    report,
    ...(proof.kind === 'retrospective' ? { retrospective: true } : {}),
  };
  const corrected = correctDeliveryFact(fresh, { record: correction, stamps: proof.stamps || {} });
  const state = { date, mergeSha: judged.mergeSha, slug: `correct-delivery-${id}`, promoted: [] };
  let verdicts = [];
  let moved = [];
  const changes = closeOutChanges(MAIN, reader, () => {
    writeFileSync(`${MAIN}/${record.path}`, corrected);
    const relById = new Map();
    const statusMap = new Map();
    for (const rel of io.list(PLANS_ROOT, { recursive: true })) {
      const m = rel.match(PLAN_PATH_RX);
      if (m) {
        relById.set(m[2], rel);
        statusMap.set(m[2], m[1]);
      }
    }
    const read = (rel) =>
      rel === record.path ? corrected : readFileSync(`${MAIN}/${rel}`, 'utf8');
    const walkFold = makeFoldChainWalker(relById, read);
    const isShipped = makeArchiveIsShipped(relById, read, { walkFold });
    const statusOf = (pid) => statusMap.get(pid) ?? null;
    const releaseFor = heartbeatReleaseFor({
      readBlockerContent: (pid) => (relById.has(pid) ? read(relById.get(pid)) : null),
      statusOf,
      repoRoot: MAIN,
      ...(landedTick ? { landedTick } : {}),
    });
    verdicts = reconsiderOperatorParks(MAIN, {
      archivedId: id,
      io: { list: (dir, o) => io.list(dir, o) },
      manifest: snapshot.manifest,
      plansTip: snapshot.sha,
      run,
      statusOf,
      isShipped,
      releaseFor,
    });
    moved = promoteWaitingBlocked(MAIN, record.basename, state, {
      executedPlanIds,
      event: 'delivery corrected',
      ...(landedTick ? { landedTick } : {}),
    });
  });
  const failed = [...(state.teardownErrors || []), ...(state.unreadableBlocked || [])];
  if (failed.length) throw new Error(`refused: a dependent step failed: ${failed.join('; ')}`);
  return {
    changes: Object.fromEntries(
      Object.entries(changes).filter(([path]) => snapshot.ownsPath(path)),
    ),
    correction,
    proof,
    verdicts,
    moved,
    state,
  };
}

function describe(result, write) {
  const { correction, proof, verdicts, moved, state } = result;
  write(
    `correct-delivery: plan proof ${proof.kind} — ${proof.detail}\n` +
      `correct-delivery: delivery ${correction.from} → delivered (merge ${correction.merge}, ` +
      `source ${correction.source})\n`,
  );
  for (const v of verdicts) {
    write(
      v.left
        ? `correct-delivery: left ${v.base} in ${v.from}/ — ${v.left}\n`
        : `correct-delivery: restored ${v.base} from ${v.from}/ to its original Blocked-by ` +
            `(park ${String(v.parkSha).slice(0, 12)}) for routing\n`,
    );
  }
  for (const dest of moved) write(`correct-delivery: moved → ${dest}\n`);
  for (const base of state.promotedToOperator || [])
    write(`correct-delivery: ${base} parked for the operator by a release gate\n`);
  if (!moved.length) write('correct-delivery: no dependent moves\n');
}

/** What the receipt pins: the same values every attempt must recompute, or it is stale. */
const receiptOf = (r) => ({
  mergeSha: r.correction.merge,
  report: r.correction.report,
  proof: r.correction.proof,
  source: r.correction.source,
});

/**
 * The command. Returns the exit code: 0 applied, previewed or already applied; 1 refused.
 * @param {string} MAIN
 * @param {string[]} argv
 * @param {{ write?: (s:string)=>void, now?: () => Date, run?: Function,
 *           session?: string|null, executedPlanIds?: Set<string>,
 *           readSnapshot?: Function, publish?: Function }} [opts]
 */
export function runCorrectDelivery(MAIN, argv, opts = {}) {
  const write = opts.write ?? ((s) => process.stdout.write(s));
  const fail = (msg) => {
    write(`correct-delivery: ${String(msg).replace(/^refused: /, 'refused — ')}\n`);
    return 1;
  };
  let args;
  try {
    args = parseCorrectDeliveryArgs(argv);
  } catch (e) {
    return fail(e.message);
  }
  const run = opts.run ?? git;
  const readSnapshot = opts.readSnapshot ?? readPlanSnapshot;
  const publish = opts.publish ?? planStoreWrite;
  const date = (opts.now ? opts.now() : new Date()).toISOString().slice(0, 10);
  const session =
    args.session ??
    opts.session ??
    process.env.COORD_SESSION_ID ??
    process.env.CLAUDE_SESSION_ID ??
    null;
  const key = `${CORRECTION_RECEIPT_PREFIX}${args.id}`;
  const ctx = (snapshot) => ({
    id: args.id,
    report: args.report,
    date,
    session,
    run,
    snapshot,
    executedPlanIds: opts.executedPlanIds,
    landedTick: opts.landedTick,
  });
  let first;
  let snapshot0;
  try {
    snapshot0 = readSnapshot(MAIN);
    if (snapshot0.source !== 'plans')
      return fail('the plan store is not active; nothing to correct');
    const prior = snapshot0.manifest?.receipts?.[key];
    if (prior) {
      if (prior.report !== args.report)
        return fail(
          `plan ${args.id} was already corrected from ${prior.report}; refusing a second one`,
        );
      write(
        `correct-delivery: plan ${args.id} was already corrected (receipt ${key}); nothing to do\n`,
      );
      return 0;
    }
    first = computeCorrection(MAIN, snapshot0.reader, ctx(snapshot0));
  } catch (e) {
    return fail(e.message);
  }
  if (args.preview) {
    write(`correct-delivery: PREVIEW for plan ${args.id} — nothing is published\n`);
    describe(first, write);
    for (const [path, content] of Object.entries(first.changes))
      write(`correct-delivery: would ${content === null ? 'remove' : 'write'} ${path}\n`);
    return 0;
  }
  const pinned = receiptOf(first);
  let last = null;
  let published;
  try {
    published = publish(MAIN, {
      tool: 'done-worktree',
      message: `docs(plans): correct delivery of plan ${args.id}`,
      receipt: { key, value: pinned },
      mutate(reader) {
        // Every attempt judges the tip it builds on, never the first read.
        const snap =
          reader.tip && reader.tip === snapshot0.sha
            ? snapshot0
            : readSnapshot(MAIN, { plansSha: reader.tip, fetch: false });
        last = computeCorrection(MAIN, reader, ctx(snap));
        if (JSON.stringify(receiptOf(last)) !== JSON.stringify(pinned))
          throw new Error('refused: the proof changed between the first read and this attempt');
        return last.changes;
      },
    });
  } catch (e) {
    return fail(e.message);
  }
  // Verify by a fresh authority read of what was published.
  try {
    const verified = readSnapshot(MAIN, { plansSha: published.sha, fetch: false });
    const got = verified.manifest?.receipts?.[key];
    if (JSON.stringify(got) !== JSON.stringify(pinned))
      return fail(`published ${published.sha} but its receipt ${key} does not match`);
    const rec = verified.readPlan(args.id);
    if (readDeliveryFact(rec?.text) !== 'delivered' || readDeliveryCorrection(rec?.text) === null)
      return fail(`published ${published.sha} but plan ${args.id} does not read delivered`);
    for (const dest of last?.moved ?? []) {
      if (!verified.readPlan(dest))
        return fail(`published ${published.sha} but ${dest} is not in the store`);
    }
  } catch (e) {
    return fail(`could not verify the publication: ${e.message || e}`);
  }
  if (last) describe(last, write);
  write(`correct-delivery: published and verified plans ${published.sha} (receipt ${key})\n`);
  return 0;
}
