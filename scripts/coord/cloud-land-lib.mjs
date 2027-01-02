// scripts/coord/cloud-land-lib.mjs — the pure half of the `/cloud-land` hand-off (plan 4255).
//
// A LOCAL session that has finished building a plan hands its reviewed, pushed branch to a CLOUD
// drain, which adopts the branch and runs the land there. plan 5282: the land itself is a merge —
// no test runs at the land, anywhere — so the hand-off moves only the queue wait and the merge off
// the box. The CLI is `scripts/coord/cloud-land.mjs`; this module holds every decision that needs
// no git, so the hand-off writer and the drain oracle (`queue-drain.mjs`) read ONE definition.
//
// plan 5282 also retired the cloud fit check, the drain-side bounce counter (`landBounces:` and
// the `## Cloud-land bounce` note) and the fit route (`## Cloud-land fit check`): no land can
// overrun a cloud round any more. Old plan bodies may still carry those keys and notes; every
// reader here ignores them (no backfill).
//
// The LAND-PHASE AXIS (plan 4255 S1). `cloudExec` judges a plan's whole WORK, and a plan stamped
// `false` because its BUILD needed this box may still have a cloud-safe land. So the hand-off
// stamps a separate carrier — `landCloudExec: true` — and leaves `cloudExec`
// meaning what it always meant (re-executing the plan from scratch). The oracle admits a
// `cloudExec: false` plan through this carrier ONLY when it is a COMPLETE hand-off: the carrier,
// the `adoptBranch:` stamp (plan 3111), and the hand-off note this module renders. Any one of the
// three missing and the plan stays exactly as excluded as it was before plan 4255.
//
// Module layout: a non-test `.mjs` under `scripts/`, so it imports nothing outside `scripts/`
// (docs/coord/scripts-layout.md § Rule 1).

import { createHash } from 'node:crypto';
import {
  frontmatterEnd,
  hasFrontmatterKey,
  sectionBounds,
  isHighPriorityTier,
  readFrontmatterScalar,
  removeFrontmatterKey,
  upsertFrontmatterKey,
} from './build-index-lib.mjs';
import { restoreCloudExecAfterLocalLeg } from './cloud-exec-banner.mjs';

export const LAND_CLOUD_EXEC_KEY = 'landCloudExec';

// The heading the hand-off note opens with. The oracle keys "the built-branch note is present" on
// this exact heading, so it is spelled once, here.
export const CLOUD_LAND_NOTE_HEADING = '## Cloud-land hand-off';
const NOTE_HEADING_RX = /^## Cloud-land hand-off\b/gm; // only ever used with String#match (g = all)

// S3: the second hand-off is the one allowed bounce (a cloud-only flake handed back); a third is
// refused and reported, never re-handed.
export const MAX_CLOUD_LAND_HANDOFFS = 2;

// plan 5282: RETIRED (plan 4374's drain-side bounce counter). The key and heading names are kept
// only so a heartbeat reset can still clear them from an old plan body.
export const LAND_BOUNCES_KEY = 'landBounces';
export const CLOUD_LAND_BOUNCE_HEADING = '## Cloud-land bounce';
export const CLOUD_LAND_FIT_HEADING = '## Cloud-land fit check';

// Plan 4828: a heartbeat starts a new land cycle while keeping the old notes as history.
// Plan 6244: a plan handed to its local leg through `move-plan … --local-leg` (one cycle of
// `cloudExec: false` plus the `cloudExecRestore` marker) starts the new cycle back on the cloud
// lane. Only the marker triggers that; a plain `cloudExec: false` is kept.
// Plan 8457 D3: the hand-back count belongs to one cycle too. The key goes and its section becomes
// history, so the next cycle starts at zero and its progress proof is measured from origin/master.
// Plan 9608: so does a Sonnet drain's return to Opus. The override goes, its note stays as history.
export function resetCloudLandState(content) {
  let out = restoreCloudExecAfterLocalLeg(content);
  for (const key of [
    LAND_CLOUD_EXEC_KEY,
    'adoptBranch',
    LAND_BOUNCES_KEY,
    CLOUD_HANDBACKS_KEY,
    CLOUD_BUILDER_KEY,
    CLOUD_BUILDER_TRAIN_KEY,
  ]) {
    let next = removeFrontmatterKey(out, key);
    while (next !== out) {
      out = next;
      next = removeFrontmatterKey(out, key);
    }
  }
  for (const heading of [
    CLOUD_LAND_NOTE_HEADING,
    CLOUD_LAND_BOUNCE_HEADING,
    CLOUD_LAND_FIT_HEADING,
    CLOUD_HANDBACKS_HEADING,
    CLOUD_BUILDER_RETURN_HEADING,
  ]) {
    out = out.replace(
      new RegExp(`^${heading}\\b`, 'gm'),
      heading.replace('## Cloud', '## Past cloud'),
    );
  }
  return out;
}

// plan 4398: the cloud will not land this plan, and its build is DONE: a completed hand-off (or an
// old bounce note) flipped to `landCloudExec: false` by hand, with the `adoptBranch` stamp that lets
// a local drain land it. A bare `landCloudExec: false` with no built-branch note is NOT enough
// (review ee9610): an `adoptBranch` alone can name a half-built plan-3111 continuation, which must
// never be dispatched land-only. plan 5282: the bounce-cap and fit-route arms are retired — a stale
// `landBounces:` key or fit note no longer keeps a plan from a cloud drain. `_headSha` is kept for
// the callers' signature.
export function cloudWontLand(content, _headSha = null) {
  return (
    readLandStamps(content).landCloudExec === 'false' &&
    (hasCloudLandNote(content) || hasCloudLandBounceNote(content)) &&
    Boolean(readFrontmatterScalar(content, 'adoptBranch'))
  );
}

// Cloud drain hand-backs count independently of the retired land-bounce state.
export const CLOUD_HANDBACKS_KEY = 'cloudHandbacks';
// Source: the operator decision recorded in plan 5529 (2026-10-29, paraphrased and confirmed
// there): count every kind of cloud hand-back, and at two let cloud drains skip the plan until a
// local session claims it. Plan 6713 (operator ruling R1, 2026-11-25) narrowed WHICH hand-backs
// count, and plan 8457 (operator decision 2026-12-23) narrowed it again: only a move to ready/ that
// brings nothing new counts (judgeCloudHandback). The value itself is unchanged.
export const MAX_CLOUD_HANDBACKS = 2;
// Plan 8457 S2: how many progress hand-backs in one cycle leave the count alone, for a plan that is
// not a data pass, so a session cannot loop on tiny commits. Source: the most hand-backs to ready/
// any code-change plan needed since the count began on 2026-10-30 (plan 8097; measured over the
// plan store 2026-12-23).
export const MAX_UNCOUNTED_PROGRESS_HANDBACKS = 3;
export const CLOUD_HANDBACKS_HEADING = '## Cloud hand-backs';

export function readCloudHandbacks(content) {
  const raw = readFrontmatterScalar(content, CLOUD_HANDBACKS_KEY);
  if (!/^\d+$/.test(raw ?? '')) return 0;
  const count = Number(raw);
  return Number.isSafeInteger(count) ? count : 0;
}

export function cloudHandbacksExhausted(content) {
  return readCloudHandbacks(content) >= MAX_CLOUD_HANDBACKS;
}

function cloudHandbackLines(content) {
  const text = String(content ?? '');
  const section = sectionBounds(text, /^## Cloud hand-backs[ \t]*\r?$/);
  if (!section) return [];
  return text
    .slice(section.start, section.end)
    .split(/\r?\n/)
    .filter((line) => line.startsWith('- '));
}

export function lastCloudHandbackReason(content) {
  const last = cloudHandbackLines(content).at(-1);
  const separator = last?.indexOf(' — ');
  return separator >= 0 ? last.slice(separator + 3) : null;
}

// Plan 6713: the branch tip the latest hand-back line for `branch` recorded (`<branch>@<sha>`,
// before the line's ` — `), or null. Lines written before plan 6713 carry no tip.
function lastCloudHandbackTip(content, branch) {
  if (!branch) return null;
  const token = ` ${branch}@`;
  const lines = cloudHandbackLines(content);
  for (let i = lines.length - 1; i >= 0; i--) {
    const sep = lines[i].indexOf(' — ');
    const head = sep >= 0 ? lines[i].slice(0, sep) : lines[i];
    const at = head.indexOf(token);
    if (at < 0) continue;
    const m = /^[0-9a-f]{7,64}(?=\s|$)/.exec(head.slice(at + token.length));
    if (m) return m[0];
  }
  return null;
}

// Plan 6713 (operator ruling R1, 2026-11-25), widened by plan 8457 D2 to every plan: did this
// cloud hand-back bring new commits? The proof is git only and fails closed: any missing fact,
// failed check or throw returns `progress: false`, and the hand-back then counts.
//   content   the body being moved
//   target    the destination folder name; only 'ready' can be progress
//   localLeg  the `--local-leg` text; any value means not progress
//   branch    origin's one execution branch for the plan, tip its sha on origin
//   git       { hasCommit(tip), isAncestor(prior, tip), ownChange(tip, prior|null) } — booleans;
//             ownChange is "an own, non-merge, file-changing commit not on origin/master (and not
//             at prior)".
// `priorTip` is returned whenever it is known, so the caller can record it either way.
export function cloudHandbackProgress({ content, target, localLeg, branch, tip, git } = {}) {
  let priorTip = null;
  try {
    priorTip = lastCloudHandbackTip(content, branch);
    if (target !== 'ready') return { progress: false, priorTip };
    if (localLeg) return { progress: false, priorTip };
    if (!branch || !tip || !git) return { progress: false, priorTip };
    if (git.hasCommit(tip) !== true) return { progress: false, priorTip };
    // No line recorded a tip for this branch (no hand-back yet, or only waits and other branches):
    // measured from origin/master, once, because this hand-back records its own tip (plan 8457 D4).
    if (priorTip) {
      if (priorTip === tip) return { progress: false, priorTip };
      if (git.isAncestor(priorTip, tip) !== true) return { progress: false, priorTip };
    }
    return { progress: git.ownChange(tip, priorTip) === true, priorTip };
  } catch {
    return { progress: false, priorTip };
  }
}

// Plan 8457 D1/D2 (operator decision 2026-12-23): does this cloud hand-back count toward
// MAX_CLOUD_HANDBACKS? The one judge both writers ask (move-plan.mjs, drain-run.mjs). It counts what
// shows the cloud could not do the work: a move to ready/ with nothing new.
//   - A move to a waiting folder never counts: a waiting plan is offered to nobody until its wait
//     ends, so it cannot loop.
//   - A `--local-leg` hand-back never counts: it already takes the plan off the cloud this cycle.
//   - New commits never count for a data pass (plan 6713 R1). Any other plan has
//     MAX_UNCOUNTED_PROGRESS_HANDBACKS of them in one cycle; after that each one counts.
// Takes cloudHandbackProgress's arguments; returns what recordCloudHandback needs from the verdict.
export function judgeCloudHandback(facts = {}) {
  const { content, target, localLeg } = facts;
  const { progress, priorTip } = cloudHandbackProgress(facts);
  if (target !== 'ready' || localLeg) return { counts: false, progress, priorTip };
  if (!progress) return { counts: true, progress, priorTip };
  const bounded = readFrontmatterScalar(content, 'spendClass') !== 'data-pass';
  const earlier = cloudHandbackLines(content).filter((line) =>
    line.split(' — ')[0].includes(' progress from '),
  ).length;
  return { counts: bounded && earlier >= MAX_UNCOUNTED_PROGRESS_HANDBACKS, progress, priorTip };
}

// `counts` is judgeCloudHandback's verdict; a caller that passes none gets the plan 6713 behaviour
// (everything but recorded progress counts).
export function recordCloudHandback(
  content,
  { at, session, destination, reason, branch, tip, priorTip, progress, counts },
) {
  // Progress needs the tip it is recorded against; without one it is no progress line.
  const isProgress = Boolean(progress && branch && tip);
  const out =
    (counts ?? !isProgress)
      ? upsertFrontmatterKey(content, CLOUD_HANDBACKS_KEY, String(readCloudHandbacks(content) + 1))
      : String(content ?? '');
  const eol = out.includes('\r\n') ? '\r\n' : '\n';
  const singleLine = (value) =>
    String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  // A token never carries ` — `: whitespace is collapsed away and the token is space-free.
  const token = (value) => singleLine(value).replace(/\s|—/g, '');
  const tipToken = branch && tip ? ` ${token(branch)}@${token(tip)}` : '';
  const progressToken = isProgress
    ? ` progress from ${priorTip ? token(priorTip) : 'origin/master'}`
    : '';
  const line = `- ${singleLine(at)} ${singleLine(session)} ${singleLine(destination)}${tipToken}${progressToken} — ${singleLine(reason)}`;
  const section = sectionBounds(out, /^## Cloud hand-backs[ \t]*\r?$/);
  if (!section)
    return `${out.trimEnd()}${eol}${eol}${CLOUD_HANDBACKS_HEADING}${eol}${eol}${line}${eol}`;
  const end = section.end;
  return `${out.slice(0, end).trimEnd()}${eol}${line}${eol}${end < out.length ? eol : ''}${out.slice(end)}`;
}

export function resetCloudHandbacks(content) {
  return removeFrontmatterKey(content, CLOUD_HANDBACKS_KEY);
}

// ── A Sonnet drain's return to Opus (plan 9608) ─────────────────────────────────────────────
//
// `cloudBuilder: opus` says an Opus drain builds this plan for the rest of the cycle, whatever its
// execution notes say. It is a third thing beside the hand-back count (how often the cloud gave the
// plan back with nothing new) and `--local-leg` (only local work is left): none stands in for
// another. `cloudBuilderTrain` is added when the members of a batch came back together on ONE shared
// branch; they are then offered and claimed only together.

export const CLOUD_BUILDER_KEY = 'cloudBuilder';
export const CLOUD_BUILDER_TRAIN_KEY = 'cloudBuilderTrain';
export const CLOUD_BUILDER_RETURN_HEADING = '## Cloud builder hand-back';

// `<batch-slug> <id,id,…> <branch>@<tip>`: one line, so it survives as a frontmatter scalar.
const BUILDER_TRAIN_RX = /^(batch-[\w.-]+) (\d+(?:,\d+)+) ([\w./-]+)@([0-9a-f]{40})$/;

export function formatBuilderTrain({ slug, members, branch, tip }) {
  const raw = `${slug} ${members.map(String).join(',')} ${branch}@${tip}`;
  if (!BUILDER_TRAIN_RX.test(raw))
    throw new Error(
      `cloud-land-lib: cannot record the returned train "${raw}": it needs a batch-… slug, at ` +
        'least two member ids, and the shared branch with its full 40-character tip',
    );
  return raw;
}

// null when the plan has no such line; `{ raw, invalid: true }` when the line is empty or cannot be
// read (the plan is then held, never offered alone); else the parsed unit.
export function readBuilderTrain(content) {
  const text = String(content ?? '');
  if (!hasFrontmatterKey(text, CLOUD_BUILDER_TRAIN_KEY)) return null;
  const raw = readFrontmatterScalar(text, CLOUD_BUILDER_TRAIN_KEY) || '';
  const m = BUILDER_TRAIN_RX.exec(raw);
  if (!m) return { raw, invalid: true };
  return { raw, slug: m[1], members: m[2].split(','), branch: m[3], tip: m[4] };
}

// Drop one member from the returned-train line, for a member derailed after the train was taken
// again. The derailed plan itself, and a train left with one member, lose the line.
export function dropFromBuilderTrain(content, memberId, selfId) {
  const train = readBuilderTrain(content);
  if (!train || train.invalid || !train.members.includes(String(memberId))) return content;
  const members = train.members.filter((id) => id !== String(memberId));
  if (String(selfId) === String(memberId) || members.length < 2)
    return removeFrontmatterKey(content, CLOUD_BUILDER_TRAIN_KEY);
  return upsertFrontmatterKey(
    content,
    CLOUD_BUILDER_TRAIN_KEY,
    formatBuilderTrain({ ...train, members }),
  );
}

// What a return must say, in the order the note prints it. Every field is required, so a receiver
// never has to ask what was done.
export const BUILDER_RETURN_FIELDS = Object.freeze([
  ['reason', 'Why it goes to Opus'],
  ['done', 'Done'],
  ['decisions', 'Design decisions'],
  ['tests', 'Tests'],
  ['review', 'Review'],
  ['next', 'Next step'],
]);

const oneLine = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();

// The same return always gets the same id, so a retry after a half-finished run writes no second note.
export function builderReturnId({ session, note, branch, tip, train }) {
  const facts = [
    oneLine(session),
    ...BUILDER_RETURN_FIELDS.map(([key]) => oneLine(note?.[key])),
    branch ?? '',
    tip ?? '',
    train ?? '',
  ];
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 12);
}

export function hasBuilderReturn(content, id) {
  const text = String(content ?? '');
  return (
    readFrontmatterScalar(text, CLOUD_BUILDER_KEY) === 'opus' &&
    text.includes(`- **Return id:** \`${id}\``)
  );
}

// The plan text of a return: the override, the train line when there is one, and a dated note at
// the end. `train` is formatBuilderTrain's line, already including this plan.
export function applyBuilderReturn(content, { at, session, note, branch, tip, train = null }) {
  const missing = BUILDER_RETURN_FIELDS.filter(([key]) => !oneLine(note?.[key])).map(([k]) => k);
  if (missing.length)
    throw new Error(`cloud-land-lib: the return note lacks ${missing.join(', ')}`);
  if (Boolean(branch) !== Boolean(tip))
    throw new Error('cloud-land-lib: a returned branch and its tip are given together');
  const id = builderReturnId({ session, note, branch, tip, train });
  const text = String(content ?? '');
  if (hasBuilderReturn(text, id)) return text;
  let out = upsertFrontmatterKey(text, CLOUD_BUILDER_KEY, 'opus');
  out = train
    ? upsertFrontmatterKey(out, CLOUD_BUILDER_TRAIN_KEY, train)
    : removeFrontmatterKey(out, CLOUD_BUILDER_TRAIN_KEY);
  const lines = [
    `${CLOUD_BUILDER_RETURN_HEADING} ${oneLine(at)}`,
    '',
    ...BUILDER_RETURN_FIELDS.map(([key, label]) => `- **${label}:** ${oneLine(note[key])}`),
    `- **Branch:** ${branch ? `\`${branch}\` at \`${tip}\`` : 'none pushed'}`,
    ...(train ? [`- **Shared with the whole train:** \`${train}\`. Take it up together.`] : []),
    `- **Session:** ${oneLine(session)}`,
    `- **Return id:** \`${id}\``,
  ];
  const eol = out.includes('\r\n') ? '\r\n' : '\n';
  return `${out.trimEnd()}${eol}${eol}${lines.join(eol)}${eol}`;
}

// plan 5282 (review e4618e): the AUTOMATIC writer of the flip cloudWontLand reads. Its only earlier
// automatic writer was the retired bounce counter, so a cloud hand-off whose branch conflicts with
// origin/master was re-admitted by every cloud drain pass and hit LAND_BLOCKED again, forever. Now
// a CLOUD land of a complete hand-off that halts on a merge conflict (the pre-queue merge test, or
// the merge at the queue head) flips the carrier to `landCloudExec: false`: the cloud oracle then
// excludes the plan, and the board lists it as land-only with its adoptBranch, for a local session
// to merge origin/master in, resolve and land. A LOCAL land never stamps (its author is right
// there), and a plan that is not a complete hand-off is left exactly as it is.
//
// Returns the edit-plan.mjs `--find`/`--replace` pair that flips the frontmatter line, or null when
// there is nothing to flip. Edit-plan reapplies the literal against the fresh tip on each retry.
// Default to a line-delimited find so concurrent frontmatter edits elsewhere do not break
// edit-plan's re-apply on the fresh tip. Use the prefix only when a body line duplicates the carrier.
export function cloudWontLandEdit(content) {
  const text = String(content ?? '');
  if (!isLandHandoff(text, readFrontmatterScalar(text, 'adoptBranch') || null)) return null;
  const lines = text.split(/(?<=\n)/);
  const end = frontmatterEnd(lines);
  if (end === -1) return null;
  const fieldLine = lines.findIndex(
    (line, i) => i > 0 && i < end && line.startsWith(`${LAND_CLOUD_EXEC_KEY}:`),
  );
  if (fieldLine === -1) return null;

  const before = lines[fieldLine - 1].endsWith('\r\n') ? '\r\n' : '\n';
  const lineEnding = lines[fieldLine].endsWith('\r\n') ? '\r\n' : '\n';
  const replacementLine = `${LAND_CLOUD_EXEC_KEY}: false${lineEnding}`;
  const lineFind = before + lines[fieldLine];
  let count = 0;
  for (
    let start = text.indexOf(lineFind);
    start !== -1;
    start = text.indexOf(lineFind, start + 1)
  ) {
    count++;
  }
  if (count === 1) return { find: lineFind, replace: before + replacementLine };

  const fieldStart = lines.slice(0, fieldLine).reduce((length, line) => length + line.length, 0);
  const find = text.slice(0, fieldStart + lines[fieldLine].length);
  if (text.indexOf(find, 1) !== -1) return null;
  const replace = find.slice(0, fieldStart) + replacementLine;
  return { find, replace };
}

// The stamp itself, every IO injected so the order and the never-throw contract are testable
// without git:
//   cloud           is this a cloud land (done-worktree-lib's isCloudLand)? false: nothing is read
//                   or written
//   planIds         the plans the land carries (the plan, or a batch's members)
//   readPlan(id)    the plan's content on origin/master (may throw)
//   editPlan(id, e) the edit-plan.mjs find/replace write (may throw)
// NEVER throws: the caller is about to halt LAND_BLOCKED, and a failed stamp must not turn that
// clean halt into a crash. Returns { stamped, skipped, failed } for the caller's report line.
export function stampCloudWontLandOnConflict({ cloud, planIds = [], readPlan, editPlan }) {
  const out = { stamped: [], skipped: [], failed: [] };
  if (!cloud) return out;
  for (const id of planIds) {
    try {
      const edit = cloudWontLandEdit(readPlan(id));
      if (!edit) {
        out.skipped.push(id);
        continue;
      }
      editPlan(id, edit);
      out.stamped.push(id);
    } catch (e) {
      out.failed.push({ id, error: String(e?.message ?? e) });
    }
  }
  return out;
}

export function countCloudLandHandoffs(content) {
  return (String(content ?? '').match(NOTE_HEADING_RX) || []).length;
}

export function hasCloudLandNote(content) {
  return countCloudLandHandoffs(content) > 0;
}

export function hasCloudLandBounceNote(content) {
  return new RegExp(`^${CLOUD_LAND_BOUNCE_HEADING}\\b`, 'm').test(String(content ?? ''));
}

// The frontmatter reads, normalized the way every other stamp on this record is.
export function readLandStamps(content) {
  const exec = (readFrontmatterScalar(content, LAND_CLOUD_EXEC_KEY) || '').toLowerCase() || null;
  return { landCloudExec: exec };
}

// A COMPLETE land hand-off: all three parts present. `adoptBranch` is passed in (the oracle has
// already parsed it) rather than re-read, so the two can never disagree about the stamp.
export function isLandHandoff(content, adoptBranch) {
  return (
    readLandStamps(content).landCloudExec === 'true' &&
    Boolean(adoptBranch) &&
    hasCloudLandNote(content)
  );
}

// What an INCOMPLETE hand-off is missing, for the oracle's exclude reason. Empty when complete or
// when the carrier is not stamped at all (then there is no hand-off to be incomplete).
export function missingHandoffParts(content, adoptBranch) {
  if (readLandStamps(content).landCloudExec !== 'true') return [];
  const missing = [];
  if (!adoptBranch) missing.push('adoptBranch');
  if (!hasCloudLandNote(content)) missing.push(`the "${CLOUD_LAND_NOTE_HEADING}" note`);
  return missing;
}

// The refusals, each naming its rubric item. `changedPaths` is the branch diff vs its merge-base
// with origin/master. plan 5282: the S2 local-host/key rubric and the fit verdict are gone — the land
// runs no gate that could read a local-only host or key, and no land overruns a cloud round. Added:
// a `priority: high` plan lands LOCALLY (design rule 13: it must not wait for a drain).
export function judgeLandRefusals({ changedPaths = [], planContent = '', slug = '<slug>' }) {
  const refusals = [];
  if (isHighPriorityTier(planContent))
    refusals.push({
      rubric: 'priority',
      reason:
        'the plan is stamped priority: high, and a priority: high plan lands LOCALLY — it must not wait ' +
        `for a cloud drain (plan 5282 rule 13). Land it now: \`node scripts/done-worktree.mjs ${slug}\`` +
        ' (it arms its own deadline, plan 5397).',
    });
  const touching = (rx) => changedPaths.filter((p) => rx.test(p));
  const claude = touching(/^\.claude\//);
  if (claude.length)
    refusals.push({
      rubric: '#7',
      reason:
        `the branch writes under .claude/** (${claude.slice(0, 3).join(', ')}${claude.length > 3 ? ', …' : ''}) — ` +
        'whether merely merging those files trips the cloud classifier is untested, so this land stays local',
    });
  const husky = touching(/^\.husky\//);
  if (husky.length)
    refusals.push({
      rubric: '#8',
      reason:
        `the branch writes under .husky/** (${husky.slice(0, 3).join(', ')}${husky.length > 3 ? ', …' : ''}) — ` +
        'a classifier-denied path for a cloud session, so this land stays local',
    });
  const wiki = touching(/^wiki\//);
  if (wiki.length)
    refusals.push({
      rubric: 'wiki',
      reason:
        `the branch carries wiki/ changes (${wiki.slice(0, 3).join(', ')}) — wiki pages land via ` +
        'wiki-commit.mjs, never on a worktree branch; the land preflight would refuse it anywhere',
    });
  return refusals;
}

// The hand-off note appended to the plan body. The drain reads it as the "BUILT and PUSHED, only
// the land remains" statement plan 3248's hand-back also writes.
export function renderHandoffNote({
  iso,
  branch,
  headSha,
  verdict,
  handoffNumber,
  sessionId = null,
}) {
  const lines = [
    `${CLOUD_LAND_NOTE_HEADING} ${iso}`,
    '',
    `- **Branch:** \`${branch}\` at \`${headSha}\` — BUILT, REVIEWED and PUSHED; only the land remains.`,
    `- **Review:** ${verdict} recorded for this HEAD; findings dispositioned.`,
    `- **Land env:** full (\`${LAND_CLOUD_EXEC_KEY}: true\`).`,
    `- **Hand-off:** ${handoffNumber} of at most ${MAX_CLOUD_LAND_HANDOFFS}.` +
      // Plan 4828: a repeat hand-off alone does not prove why the earlier one did not land.
      (handoffNumber > 1
        ? ' A previous hand-off in this cycle did not land; see the note above.'
        : ''),
  ];
  if (sessionId) lines.push(`- **Handed off by session:** ${sessionId}`);
  lines.push(
    '',
    'Taker: claim, `node scripts/cut-worktree.mjs <slug> --adopt=<branch>`, then ' +
      '`node scripts/done-worktree.mjs <slug>`. Re-review only if the land halts REVIEW_NEEDED: the review ' +
      'record is keyed by the patch-id of the branch’s reviewable changes, which a clean merge of origin/master ' +
      'leaves unchanged. Do NOT re-execute the plan. The land runs no tests (plan 5282): it merges the branch ' +
      'as pushed. A merge conflict halts LAND_BLOCKED before the queue or at its head. To recover, never rebase. In the worktree, run ' +
      '`node scripts/cut-worktree.mjs --update --dir <worktree>` to fetch, merge origin/master and refresh the sparse cone. ' +
      'Resolve and commit the merge, rerun the same command, then push once and re-run the land.',
  );
  return lines.join('\n');
}

// The new plan content: carrier stamped, note appended. Idempotent on a note already present
// for this exact HEAD sha (a re-run after a later step failed must not write a second note, which
// would also count as a bounce).
export function applyHandoff(content, { note, headSha }) {
  const out = upsertFrontmatterKey(content, LAND_CLOUD_EXEC_KEY, 'true');
  if (tailNoteForSha(out, headSha)) return out;
  const eol = out.includes('\r\n') ? '\r\n' : '\n';
  return `${out.replace(/\s*$/, '')}${eol}${eol}${note.split('\n').join(eol)}${eol}`;
}

// Is the plan body's LAST level-2 section a hand-off note for this HEAD sha? That is the shape a
// re-run of the SAME hand-off sees (idempotence). Once a cloud drain bounces the land, its
// hand-back note follows ours, so a later hand-off of the same sha is a NEW hand-off — it writes its
// own note and counts toward the bounce cap (review r4 5172df).
export function tailNoteForSha(content, headSha) {
  if (!headSha) return false;
  const sections = String(content ?? '').split(/^(?=## )/m);
  const last = sections[sections.length - 1];
  return last.startsWith(CLOUD_LAND_NOTE_HEADING) && last.includes(headSha);
}

// Is there a hand-off note naming this HEAD sha anywhere in the body?
export function noteForSha(content, headSha) {
  if (!headSha) return false;
  // Split at every level-2 heading; a section is a note when it opens with the note heading.
  return String(content ?? '')
    .split(/^(?=## )/m)
    .some((section) => section.startsWith(CLOUD_LAND_NOTE_HEADING) && section.includes(headSha));
}

// ── The hand-off itself (T1) ─────────────────────────────────────────────────────────────────
//
// `judgeHandoff(facts)` decides, from facts the CLI gathered, whether the hand-off may run;
// `runHandoff(facts, ops)` then performs the steps in order through injected `ops`, so the
// order, the idempotence and the "a failed step leaves the plan claimed" contract are all testable
// without git. Plan 6527 (S2) replaced plan 4255 E5's literal order on the common path and kept
// every one of its reasons:
//
//   1. commit   — ONE plans-store commit through move-plan's own code: the note and the
//                 landCloudExec carrier (applyHandoff), the move to ready/ with every lane gate,
//                 and the adoptBranch stamp, which must name our branch or nothing is published
//                 (S7). The claim is still ours, so no rival can take the plan before the stamp
//                 exists. A lane refusal here is thrown before anything is written (S8: exit 2).
//   2. dequeue  — free any landing-queue slot this session holds for the slug (none: no write)
//   3. release  — only now release the claim, on the tip the hand-off's own event left
//
// A plan already in ready/ when the hand-off starts (a re-run after a failed dequeue or release,
// or a plan moved by someone else) takes the older path instead: note (only if missing), dequeue,
// verify (re-stamp adoptBranch from MAIN and read it back, plan 5485), release. A batch keeps
// plan 4255's order (note, dequeue, move, verify, release): batch hand-offs cannot pass verify
// today (infra-debt `cloud-land-batch-verify-unreachable-pointer`) and are not this plan's fix.
//
// Every step before `release` leaves the claim held on failure; the report names the step.

export const HANDOFF_STEPS = ['commit', 'dequeue', 'release'];
export const READY_HANDOFF_STEPS = ['note', 'dequeue', 'verify', 'release'];
export const BATCH_HANDOFF_STEPS = ['note', 'dequeue', 'move', 'verify', 'release'];

// facts: {
//   planId, slug, branch, headSha, originSha, dirtyPaths[], changedPaths[],
//   planContent, planFolder ('in-progress' | 'ready' | …), adoptBranch (stamp on master),
//   claim: { held, youAreHolder },
//   review: { verdict, patchId, tipPatchId, current } | null  (plan 5742 B1: the review record; it
//     counts only when `current` — its reviewable-path patch-id key matches HEAD's),
//   findingsOpen: string | null
// }
// Returns { done: true } when a previous run already finished everything for this HEAD, else
// { refusals: [{ rubric|code, reason }], handoffNumber }.
export function judgeHandoff(facts) {
  if (facts.memberPlans) {
    const judged = facts.memberPlans.map((member) =>
      judgeHandoff({ ...facts, ...member, memberPlans: undefined }),
    );
    if (judged.every((j) => j.done)) return { done: true };
    return {
      refusals: judged.flatMap((j) => j.refusals ?? []),
      handoffNumber: Math.max(...judged.map((j) => j.handoffNumber ?? 1)),
    };
  }

  const {
    headSha,
    originSha,
    dirtyPaths = [],
    changedPaths = [],
    planContent = '',
    planFolder,
    adoptBranch,
    branch,
    claim = {},
    review = null,
    findingsOpen = null,
  } = facts;
  const stamps = readLandStamps(planContent);
  const noteHere = tailNoteForSha(planContent, headSha);
  if (
    noteHere &&
    stamps.landCloudExec === 'true' &&
    planFolder === 'ready' &&
    adoptBranch === branch &&
    !(claim.held && claim.youAreHolder)
  )
    return { done: true };

  const refusals = [];
  if (!claim.held || !claim.youAreHolder)
    refusals.push({
      code: 'NOT_CLAIMED',
      reason: claim.held
        ? 'the plan is claimed by ANOTHER session — only the claim holder hands its branch off'
        : 'this session does not hold the plan claim — claim it (pickup-plan) before handing it off',
    });
  if (dirtyPaths.length)
    refusals.push({
      code: 'DIRTY',
      reason: `the worktree has uncommitted changes (${dirtyPaths.slice(0, 5).join(', ')}) — commit and push first`,
    });
  if (!originSha || originSha !== headSha)
    refusals.push({
      code: 'PUSH_UNCONFIRMED',
      reason: originSha
        ? `origin's ${branch} is at ${originSha.slice(0, 10)}, local HEAD is ${String(headSha).slice(0, 10)} — push (and verify with push-queue-status.mjs) first`
        : `${branch} is not on origin — push it first`,
    });
  if (!review || review.current !== true)
    refusals.push({
      code: 'NO_REVIEW',
      reason: review
        ? `the recorded review (${review.verdict} @ patch-id ${String(review.patchId).slice(0, 9)}) is not for HEAD ` +
          `(HEAD's patch-id is ${review.tipPatchId ? String(review.tipPatchId).slice(0, 9) : 'uncomputable'}) — ` +
          're-review the delta (/gpt-review records its verdict), then re-run this hand-off'
        : 'no review is recorded for this plan — run /gpt-review (it records the verdict), or record a ' +
          'tier with no runner via node scripts/record-review.mjs, then re-run this hand-off',
    });
  if (findingsOpen) refusals.push({ code: 'FINDINGS_OPEN', reason: findingsOpen });
  const prior = countCloudLandHandoffs(planContent) - (noteHere ? 1 : 0);
  if (prior >= MAX_CLOUD_LAND_HANDOFFS)
    refusals.push({
      code: 'BOUNCE_LIMIT',
      reason:
        `the plan was already handed to the cloud ${prior} times — a second bounce is a design question, ` +
        'not a third hand-off; land it locally or park it with what broke',
    });
  refusals.push(...judgeLandRefusals({ changedPaths, planContent, slug: facts.slug }));
  return { refusals, handoffNumber: prior + 1 };
}

// ops: { commit(transform), writePlan(content), writePlans(updates), dequeue(), moveReady(members),
// readAdoptBranch(), release() } — each may throw; a step whose op returns false did nothing and is
// left out of `ran`. Returns { ok: true, ran: [...] } or
// { ok: false, ran, failedStep, error, claimHeld, refused }. `refused` is true only for a gate
// refusal (a `fatal` error) thrown by the commit step, before anything was written (S8).
// `log` gets one `[cloud-land] step=<name> ms=<n>` line per step that ran (plan 6527 task 4).
export function runHandoff(
  facts,
  ops,
  { iso = new Date().toISOString(), now = Date.now, log = () => {} } = {},
) {
  const ran = [];
  const step = (name, fn) => {
    const t0 = now();
    try {
      const r = fn();
      log(`[cloud-land] step=${name} ms=${now() - t0}`);
      if (r !== false) ran.push(name);
      return null;
    } catch (e) {
      log(`[cloud-land] step=${name} ms=${now() - t0} FAILED`);
      return {
        ok: false,
        ran,
        failedStep: name,
        error: String(e?.message ?? e),
        // A failed release wrote no tombstone: the claim is still held (by us, or by whoever
        // the lease refused for). A batch release that freed some members says so in `error`.
        claimHeld: true,
        refused: name === 'commit' && e?.fatal === true,
      };
    }
  };
  const judged = judgeHandoff(facts);
  if (judged.refusals?.length) return { ok: false, ran, refusals: judged.refusals };
  // Rendered once per run: its timestamp is the clock start for a cloud land's duration (5282).
  const note = renderHandoffNote({
    iso,
    branch: facts.branch,
    headSha: facts.headSha,
    verdict: facts.review?.verdict ?? 'unknown',
    handoffNumber: judged.handoffNumber ?? 1,
    sessionId: facts.sessionId ?? null,
  });
  const transform = (content) => applyHandoff(content, { note, headSha: facts.headSha });
  const noteDone = (content) =>
    tailNoteForSha(content, facts.headSha) && readLandStamps(content).landCloudExec === 'true';
  const verify = () => {
    const stamped = ops.readAdoptBranch();
    if (stamped !== facts.branch)
      throw new Error(
        `adoptBranch on master is ${JSON.stringify(stamped)}, expected ${facts.branch} — run ` +
          `node scripts/plan-adopt-branch.mjs ${facts.planId} and re-run; the claim is still held`,
      );
  };
  const release = () => ops.release();

  if (!facts.memberPlans && facts.planFolder !== 'ready') {
    const failed =
      step('commit', () => ops.commit(transform)) ||
      step('dequeue', () => ops.dequeue()) ||
      step('release', release);
    return failed || { ok: true, ran };
  }
  if (!facts.memberPlans) {
    const failed =
      step('note', () =>
        noteDone(facts.planContent) ? false : ops.writePlan(transform(facts.planContent)),
      ) ||
      step('dequeue', () => ops.dequeue()) ||
      step('verify', verify) ||
      step('release', release);
    return failed || { ok: true, ran };
  }
  const failed =
    step('note', () => {
      const updates = facts.memberPlans
        .map((member) => ({ ...facts, ...member }))
        .filter((member) => !noteDone(member.planContent))
        .map((member) => ({ ...member, content: transform(member.planContent) }));
      if (!updates.length) return false;
      ops.writePlans(updates);
    }) ||
    step('dequeue', () => ops.dequeue()) ||
    step('move', () => {
      const remaining = facts.memberPlans.filter((p) => p.planFolder !== 'ready');
      return remaining.length ? ops.moveReady(remaining) : false;
    }) ||
    step('verify', verify) ||
    step('release', release);
  return failed || { ok: true, ran };
}
