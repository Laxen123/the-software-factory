// scripts/coord/plan-record.mjs — the typed plan record and the ONE lane-admission predicate
// (plan 5728, guard-audit 2026-10-27 ranked fix #4).
//
// A plan's lifecycle facts live as frontmatter keys and body prose. Before this module every
// tool that routed a plan re-composed its own "may this plan enter that lane" list from those
// texts: move-plan's assertContentEntryGatesOk, stamp-lib's combined stamp+move preflight (which
// had drifted to skip five of move-plan's gates), next-plan-id --ready and the land close-out.
// This module is where that list is written down once:
//
//   readPlanRecord(text, { basename, statusFolder })  — a frozen, typed VIEW parsed from the
//       stored text (never a second copy of it; plans-ref storage is unchanged). Fields parse
//       lazily, so a caller asking for one fact does not pay for the rest.
//   admissionBlockers(record, { from, to, ... })       — every lane-entry gate, in the order
//       move-plan has always run them, as typed `{ code, message, fatal }` blockers. A thrower
//       raises the FIRST; a warn-mode caller prints them all.
//   residencyBlockers(record, lane)                    — the subset that must keep holding for
//       a record to STAY in a lane (ready/: a parseable cost banner and a spec-review stamp).
//       board-write-gate's `residency` kind (plan 5730).
//   LIFECYCLE_STAMP_OWNERS / lifecycleFieldChanges     — which frontmatter keys a stamp tool
//       owns, and which of them a before/after pair changes; the plan-body writers (edit-plan,
//       coord-edit) refuse such a change and point at the owner (plan 5730).
//
// Leaf contract (plan 5728 acceptance): this module never imports move-plan, board-write-gate,
// queue-drain or stamp-lib, so the writers, the drain, the lints and the land container can all
// import it without a cycle. Its imports are the pure parsers those modules already share.
// History-dependent checks (the duplicate grill park walks git log) and config-dependent inputs
// (evidence-gated categories, the spend ceiling, the tracked plan list) arrive through the
// options object, never through an import. Every message below is byte-identical to the text
// move-plan printed before the move: tests and operators match on it.
//
// Generic coord-kit core: no project vocabulary.

import {
  READY_FOLDER,
  DRAFTS_FOLDER,
  PENDING_APPROVAL_FOLDER,
  PARKED_FOLDER,
  IN_PROGRESS_FOLDER,
  WAITING_BLOCKED_FOLDER,
  WAITING_OPERATOR_FOLDER,
  WAITING_GRILL_FOLDER,
  WAITING_TRIP_FOLDER,
  WAITING_DATE_FOLDER,
  ARCHIVE_FOLDER,
  MAIL_CLOSEOUT_PHASE,
  isMailCloseoutPhase,
  assertEvidenceFloorOk,
  cloudExecUnstampedWarning,
  claimedIdOfBasename,
  hasFrontmatterKey,
  readCloudExecStamp,
  readFrontmatterScalar,
  readHeartbeatDays,
  specReviewGateError,
} from './build-index-lib.mjs';
import {
  hasTripCondition,
  hasGrillQuestions,
  hasOperatorRulings,
  grillQuestionsSection,
  readOpenChoices,
  getUnblock,
  readWaitingDate,
  missingWhyLines,
  shellArg,
  whyShellArgs,
  WHY_HEADING,
  VALID_UNBLOCK,
} from './plan-body-state.mjs';
import {
  readyCostBannerError,
  promotionSpendHold,
  readCostForecast,
  readSpendYes,
  PAID_AI_KEY_YES_KEYS,
  paidAiKeyLines,
} from './plan-cost-banner.mjs';
import {
  BLOCKED_BY_KEY,
  blockedByNamesPlan,
  blockedByText,
  makePlanBasenameResolver,
} from './blocked-by-lib.mjs';
import { parseFilesThisPlanChanges } from './plan-file-list.mjs';
import { AXIS_TAGS, AXIS_TAGS_BY_UNBLOCK, GRILL_AXIS_TAGS, AXIS_TAG_RX } from './axis-tags.mjs';
import { parseTokenList, validateTokenList } from './token-list-lib.mjs';

// ── The cloudExec rubric stamp (plan 6197 S2) ──────────────────────────────────────────────

// The closed list a `cloudExec: false` stamp may cite as `cloudExecRubric` — the numbered
// reasons of docs/coord/cloud-drains.md § The cloudExec stamping rubric, with #6 split in two:
// `6-yes` is a decision that needs the operator's yes, `6-account` work that needs the
// operator's own accounts or sign-ins. A bare `6` is not on the list: it cannot say which.
export const VALID_CLOUD_EXEC_RUBRIC = Object.freeze([
  '1',
  '2',
  '3',
  '4',
  '5',
  '6-yes',
  '6-account',
  '7',
  '8',
]);

// plan 6580 T1: the closed lists of the other stamp values a spec-review stamp judges, one list
// each beside the rubric list. `VALID_EVIDENCE` moved here from stamp-evidence.mjs (which
// re-exports it); `spendClass` is the drain's own two classes (drain-run.mjs classifyPlanSpend);
// `loop` is the two values the skill stamps. Values match exactly, in their canonical spelling.
export const VALID_SPEND_CLASSES = Object.freeze(['code-change', 'data-pass']);
export const VALID_LOOP = Object.freeze(['hitl', 'afk']);
// The five-value evidence-floor vocabulary (docs/coord/plan-lanes.md § The evidence floor).
// Order-preserved for usage/error messages; no ranking semantics.
export const VALID_EVIDENCE = Object.freeze([
  'observed-wave',
  'observed-live',
  'observed-measured',
  'operator',
  'latent',
]);

// plan 6858 S9: the legal values of the two epic keys, defined once. `epic:` is a slug or the
// word `none` (a stand-alone plan); `epicStep:` is a positive whole number and only means
// something beside a real epic slug. Each helper returns null (legal) or a one-line reason.
export const EPIC_NONE = 'none';
export const EPIC_SLUG_RX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function epicKeyProblem(value) {
  const v = String(value ?? '').trim();
  if (!v) return 'epic is empty (use an epic slug, or `none` for a stand-alone plan)';
  if (v === EPIC_NONE || EPIC_SLUG_RX.test(v)) return null;
  return `epic "${v}" is neither \`${EPIC_NONE}\` nor a lowercase slug (letters, digits and single hyphens)`;
}

export function epicStepProblem(value) {
  const v = String(value ?? '').trim();
  if (/^[1-9][0-9]*$/.test(v)) return null;
  return `epicStep "${v}" is not a positive whole number`;
}

// review 162dbd: the carry-forward copies a parent epic only when it is legal; a malformed `epic:`
// gives neither key (the follow-up's spec pass writes it), and `epicStep` rides only with a slug
// epic and only when itself legal. Pure: takes `{ epic, epicStep }`, returns the frontmatter lines.
export function legalParentEpicLines(parentEpic) {
  if (!parentEpic?.epic || epicKeyProblem(parentEpic.epic)) return [];
  const epic = String(parentEpic.epic).trim();
  const stepOk =
    epic !== 'none' && parentEpic.epicStep != null && !epicStepProblem(parentEpic.epicStep);
  return [`epic: ${epic}`, ...(stepOk ? [`epicStep: ${parentEpic.epicStep}`] : [])];
}

// The raw token list of a `cloudExecRubric` value (frontmatter `[6-yes, 5]`, or a CLI
// `--rubric "#6-yes,5"`): brackets and a leading `#` per token tolerated, order kept, deduped,
// UNKNOWN TOKENS KEPT. The record reads this form, so a hand-typed `[6-yes, 6-acount]` is never
// read as the exact `[6-yes]` the close-out yes park keys on (plan 6197 review l85i13).
export function cloudExecRubricTokens(raw) {
  const tokens = parseTokenList(String(raw ?? '').replace(/[[\]]/g, ' ')).map((t) =>
    t.replace(/^#/, ''),
  );
  return [...new Set(tokens)];
}

/**
 * Parse a `cloudExecRubric` value into its validated token list. `strict` throws on an unknown
 * token (the stamp tool's refusal); otherwise unknown tokens are dropped.
 */
export function parseCloudExecRubric(raw, { strict = false } = {}) {
  const tokens = cloudExecRubricTokens(raw);
  return validateTokenList(tokens, VALID_CLOUD_EXEC_RUBRIC, {
    strict,
    formatUnknownError: (t) =>
      `unknown cloudExec rubric value \`${t}\` — known values: ${VALID_CLOUD_EXEC_RUBRIC.join(', ')} ` +
      "(rubric #6 is split: 6-yes for a decision that needs the operator's yes, 6-account for " +
      "the operator's own accounts or sign-ins).",
  });
}

/** The frontmatter form of a rubric list: a YAML flow list, `[6-yes, 5]`. */
export function formatCloudExecRubric(tokens) {
  return `[${tokens.join(', ')}]`;
}

// The `false` reason banner stamp-cloud-exec writes (`> ☁️ **cloudExec: false** — <reason>`).
const CLOUD_EXEC_FALSE_REASON_RX = /^>[^\n]*\*\*cloudExec:\s*false\*\*\s*[—-]+\s*(.+?)\s*$/im;

/** The reason text of a plan's `cloudExec: false` banner, or null when it has none. */
export function readCloudExecFalseReason(text) {
  const m = String(text ?? '').match(CLOUD_EXEC_FALSE_REASON_RX);
  return m ? m[1] : null;
}

// ── The record ─────────────────────────────────────────────────────────────────────────────

// Define a memoised, enumerable getter: the record stays frozen while each field parses on
// first read only.
function lazy(target, key, compute) {
  let done = false;
  let value;
  Object.defineProperty(target, key, {
    enumerable: true,
    get() {
      if (!done) {
        value = compute();
        done = true;
      }
      return value;
    },
  });
}

const scalar = (text, key) => readFrontmatterScalar(text, key) || null;

/**
 * The typed view of one plan's lifecycle facts, parsed from its stored text.
 *
 * `text` is the stored body (frontmatter included); `basename` the plan's file name (gates key
 * messages and categories on it); `statusFolder` the lane it sits in, when known.
 *
 * `problems[]` lists malformed lifecycle fields (an unparseable cost banner, an `unblock:` value
 * outside the vocabulary, invalid `## Files this plan changes` entries) — facts, never refusals:
 * which of them refuses depends on the lane, and that is admissionBlockers' job.
 */
export function readPlanRecord(text, { basename = '', statusFolder = null } = {}) {
  const body = String(text ?? '');
  const record = { text: body, basename, statusFolder };
  lazy(record, 'stage', () => scalar(body, 'stage'));
  lazy(record, 'specReview', () => scalar(body, 'specReview'));
  lazy(record, 'specReviewBy', () => scalar(body, 'specReviewBy'));
  lazy(record, 'execModel', () => scalar(body, 'execModel'));
  lazy(record, 'cloudExec', () => readCloudExecStamp(body));
  // plan 6197 S2: `null` when the key is absent (today's route), else the raw token list with
  // any unknown token kept in it (and named in `problems`), so only a literal `[6-yes]` matches.
  lazy(record, 'cloudExecRubric', () =>
    hasFrontmatterKey(body, 'cloudExecRubric')
      ? Object.freeze(cloudExecRubricTokens(readFrontmatterScalar(body, 'cloudExecRubric')))
      : null,
  );
  lazy(record, 'cloudExecReason', () => readCloudExecFalseReason(body));
  lazy(record, 'evidence', () => scalar(body, 'evidence'));
  lazy(record, 'priority', () => scalar(body, 'priority'));
  lazy(record, 'priorityBy', () => scalar(body, 'priorityBy'));
  lazy(record, 'unblock', () => getUnblock(body));
  lazy(record, 'lane', () => scalar(body, 'lane'));
  lazy(record, 'spendClass', () => scalar(body, 'spendClass'));
  lazy(record, 'loop', () => scalar(body, 'loop'));
  // plan 6858: the epic keys. `epic` is the trimmed scalar (null when absent); `epicStep` the
  // positive integer (null when absent or malformed; a malformed one is named in `problems`).
  lazy(record, 'epic', () => scalar(body, 'epic')?.trim() || null);
  lazy(record, 'epicStep', () => {
    const raw = scalar(body, 'epicStep')?.trim();
    return raw && epicStepProblem(raw) === null ? Number(raw) : null;
  });
  lazy(record, 'blockedBy', () => ({
    // The readable source is the `**Blocked-by:**` header prose (plan 4324); the frontmatter
    // mirror is carried alongside so a reader can tell when the two disagree.
    text: blockedByText(body) || null,
    mirror: scalar(body, BLOCKED_BY_KEY),
  }));
  lazy(record, 'spendYes', () => readSpendYes(body));
  lazy(record, 'cost', () => readCostForecast(basename, body));
  lazy(record, 'tripCondition', () => hasTripCondition(body));
  lazy(record, 'openChoices', () => Object.freeze(readOpenChoices(body)));
  lazy(record, 'grill', () => {
    const { items, offenders } = grillQuestionEntries(body);
    return {
      present: hasGrillQuestions(body),
      section: grillQuestionsSection(body),
      items,
      offenders,
    };
  });
  lazy(record, 'operatorRulings', () => hasOperatorRulings(body));
  lazy(record, 'fileList', () => parseFilesThisPlanChanges(body));
  lazy(record, 'problems', () => {
    const problems = [];
    if (record.cost.unknown) problems.push({ field: 'cost', detail: 'no parseable Cost forecast' });
    if (record.unblock && !VALID_UNBLOCK.includes(record.unblock))
      problems.push({ field: 'unblock', detail: `unknown unblock value "${record.unblock}"` });
    for (const i of record.fileList.invalid ?? [])
      problems.push({ field: 'fileList', detail: `${i.line} (${i.reason})` });
    for (const t of record.cloudExecRubric ?? [])
      if (!VALID_CLOUD_EXEC_RUBRIC.includes(t))
        problems.push({
          field: 'cloudExecRubric',
          detail: `unknown cloudExecRubric value "${t}" (known: ${VALID_CLOUD_EXEC_RUBRIC.join(', ')})`,
        });
    for (const [field, list] of [
      ['spendClass', VALID_SPEND_CLASSES],
      ['evidence', VALID_EVIDENCE],
      ['loop', VALID_LOOP],
    ])
      if (record[field] && !list.includes(record[field]))
        problems.push({
          field,
          detail: `unknown ${field} value "${record[field]}" (known: ${list.join(', ')})`,
        });
    if (hasFrontmatterKey(body, 'epic')) {
      const reason = epicKeyProblem(readFrontmatterScalar(body, 'epic'));
      if (reason) problems.push({ field: 'epic', detail: reason });
    }
    if (hasFrontmatterKey(body, 'epicStep')) {
      const rawStep = readFrontmatterScalar(body, 'epicStep');
      const reason = epicStepProblem(rawStep);
      if (reason) problems.push({ field: 'epicStep', detail: reason });
      else if (!record.epic || record.epic === EPIC_NONE)
        problems.push({
          field: 'epicStep',
          detail: `epicStep ${rawStep} needs an \`epic:\` naming a real epic (found ${record.epic ? `\`${record.epic}\`` : 'none'})`,
        });
    }
    return Object.freeze(problems);
  });
  return Object.freeze(record);
}

// Accept a record or raw text, so the thin throwers in move-plan can pass what they hold.
function asRecord(recordOrText, basename) {
  if (recordOrText && typeof recordOrText === 'object' && 'text' in recordOrText)
    return recordOrText;
  return readPlanRecord(recordOrText, { basename });
}

// ── `## Grill questions` (plan 4069 session decision S1) ───────────────────────────────────

// The section is a NUMBERED LIST ONLY. Every item opens with `N. ` at column 0; an indented
// line under it is a continuation (its content is never scanned); anything else — a bullet, a
// bold line, a sub-heading, bare unindented prose — is an offender.
const GRILL_ITEM_RX = /^(\d+)\.[ \t]+(.*)$/;

// The ONE scan: `items` are well-formed numbered entries (`{ opener, text }`, `text` = the
// item's own opening-line text with the `N. ` marker stripped); `offenders` are raw lines that
// fit neither shape. A blank line is always ignored; an indented line with nothing open yet is
// itself an offender.
function grillQuestionEntries(content) {
  const items = [];
  const offenders = [];
  for (const rawLine of grillQuestionsSection(content).split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const opener = rawLine.match(GRILL_ITEM_RX);
    if (opener) {
      items.push({ opener: rawLine.trim(), text: opener[2], context: '' });
      continue;
    }
    if (/^\s/.test(rawLine)) {
      if (items.length) {
        // plan 6032: the indented context under an item, for the lane-door judge to read.
        const last = items[items.length - 1];
        last.context = last.context ? `${last.context}\n${rawLine.trim()}` : rawLine.trim();
        continue;
      }
      offenders.push(rawLine.trim());
      continue;
    }
    offenders.push(rawLine.trim());
  }
  return { items, offenders };
}

// The SAME `[axis: <tag>]` marker grammar as the Blocked-by axis gate, anchored to an item's own
// opening-line text rather than re-declared.
const LEADING_AXIS_TAG_RX = new RegExp(`^${AXIS_TAG_RX.source}`, AXIS_TAG_RX.flags);

// The accepted "already answered" vocabulary, as DATA: a literal bracket token immediately after
// the item's own axis marker (backticks optional either side, case-insensitive).
export const GRILL_ANSWERED_MARKERS = ['RESOLVED', 'RULED', 'ANSWERED'];
const GRILL_ANSWERED_RX = new RegExp(
  `^${AXIS_TAG_RX.source}\\s*\`?\\[(?:${GRILL_ANSWERED_MARKERS.join('|')})\\]\`?`,
  'i',
);

/**
 * The first grill item still open — tagged with a leading `[axis: <tag>]` and not marked
 * answered — as `{ tag, question }`, or null when none is (plan 6197: the close-out grill park
 * names this one, never a kept-for-history answered item).
 */
export function firstOpenGrillItem(record) {
  for (const item of record.grill.items) {
    const m = item.text.match(LEADING_AXIS_TAG_RX);
    if (!m || GRILL_ANSWERED_RX.test(item.text)) continue;
    // Only a tag a decision park may carry counts (an out-of-list tag would make a Blocked-by
    // line the axis gate refuses); such an item reads as untagged.
    const tag = m[1].toLowerCase();
    if (!AXIS_TAGS_BY_UNBLOCK.decision.includes(tag)) continue;
    return { tag, question: item.text.slice(m[0].length).replace(/\s+/g, ' ').trim() };
  }
  return null;
}

/** True when the grill section has numbered items and every one is marked answered. */
export function allGrillItemsAnswered(record) {
  const { items } = record.grill;
  return items.length > 0 && items.every((item) => GRILL_ANSWERED_RX.test(item.text));
}

// Collapse-whitespace-and-compare normalisation for the duplicate-re-park check: the same
// question text re-wrapped or re-indented at a later park still compares equal.
export function normalizeGrillSection(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

// ── The transition payload ─────────────────────────────────────────────────────────────────

// plan 6032 D3 retired plan 2034 R3b's waiting-grill/ default reason ("operator grilling — see
// ## Grill questions"): a park states its question, so --blocked-by is required for every
// waiting-*/ lane, waiting-grill/ included (move-plan's assertBlockedByOk).

// ── The gates ──────────────────────────────────────────────────────────────────────────────
//
// Each gate takes (record, opts) and returns a blocker or null. `opts`:
//   from, to            — the source and target status (target is the lane being entered)
//   blockedBy, unblock  — the transition payload (move-plan's --blocked-by / --unblock flags)
//   planRels            — the tracked plan list a Blocked-by id resolves against
//   evidenceGated       — the evidence-gated plan categories (coord config)
//   spendCeilingUsd     — the operator spend ceiling, a number or a thunk (read only when needed)
//   previousParks       — a thunk returning the plan's most recent park in each operator lane,
//                         `[{ lane, sha, content }]` (history-dependent, so the caller owns the
//                         git walk). `duplicatePark` is its older single-lane form: a thunk
//                         returning the previous waiting-grill park `{ sha, content }` or null.
//   operatorLaneVerdict — plan 6032: a thunk `(record, { to, blockedBy }) => verdict | null`
//                         (operator-lane-judge.mjs makeLaneVerdictMemo); the caller owns the
//                         model call, this module only reads its answer
//   operatorLaneJudgeMode — `off` | `stamp` | `refuse` (coord config operatorLaneJudge.mode)
//   operatorPark        — the --operator-park reason, which lets a park through a `session` verdict
//   label               — the tool name the evidence-floor message carries (default move-plan)

const blocker = (code, message) => Object.freeze({ code, message, fatal: true });

// The unblock values that are a GENUINE operator hold. `cost` is excluded (plan 1065): cost is
// never a blocker — spend is governed by the Cost-forecast banner and the drain's pause.
const OPERATOR_UNBLOCK = VALID_UNBLOCK.filter((u) => u !== 'cost');
const COST_NOT_OPERATOR =
  'move-plan: cost is not an operator hold — the drain gates spend (pause-on->$5), so a ' +
  'cost-gated plan is safe in ready/. Route it there: node scripts/move-plan.mjs <id> ready ' +
  '(cost is never a blocker, plan 1065).';

// Plan 4357: a waiting-blocked/ plan must name at least one real blocking PLAN, because the land
// step unblocks by plan id only. Only judged when the caller supplies the plan list.
export function blockedByNamesPlanBlocker(record, { to, blockedBy, planRels } = {}) {
  if (to !== WAITING_BLOCKED_FOLDER || !planRels) return null;
  const isPlanId = makePlanBasenameResolver(planRels).has;
  if (blockedByNamesPlan(blockedBy, isPlanId, claimedIdOfBasename(record.basename))) return null;
  return blocker(
    'blocked-by-names-plan',
    `move-plan: target waiting-blocked/ needs a Blocked-by that names a blocking PLAN by number ` +
      `(got "${blockedBy ?? ''}"). The land step unblocks by plan id only, so a condition with no ` +
      'plan id can never clear itself. Name the plan that fixes the condition, plus a short reason ' +
      '(e.g. --blocked-by "plan 4345 (fixes the red master) lands"); if no plan exists for it yet, ' +
      'mint one first with `node scripts/next-plan-id.mjs claim …` and name its number.',
  );
}

// A waiting-trip/ target needs a concrete revival trip-condition in the body.
export function tripConditionBlocker(record, { to } = {}) {
  if (to !== WAITING_TRIP_FOLDER || record.tripCondition) return null;
  return blocker(
    'trip-condition',
    'move-plan: target waiting-trip/ requires a trip-condition in the body ' +
      '(a "## Trip-condition" heading or a "Trip-condition:" line stating what revives the plan). ' +
      'Add one first:  node scripts/edit-plan.mjs <id> --find "<anchor>" --replace "<anchor>\\n\\n## Trip-condition\\n\\n<what revives it>"',
  );
}

// plan 6673: a waiting-date/ target must carry a date `date-status.mjs` can read, or the plan
// sits in the lane forever with nobody able to tell when it is due. Passes when the body has a
// line-start `**Trip-date:** YYYY-MM-DD`, or the move's --blocked-by text starts with an ISO date
// (that text becomes the Blocked-by line), or, with no --blocked-by, the body's own Blocked-by
// date reads. A `heartbeat:` body counts its Trip-date line only. A move-time check on the
// interactive coord tools; the land's heartbeat re-file never meets it.
export function waitingDateBlocker(record, { to, blockedBy } = {}) {
  if (to !== WAITING_DATE_FOLDER) return null;
  const own = readWaitingDate(record.text);
  const hasBlockedBy = typeof blockedBy === 'string' && blockedBy.trim() !== '';
  if (own?.label === 'Trip-date') {
    // The lane reader prefers the Trip-date line, so a --blocked-by naming another day would be
    // silently overridden by a possibly stale Trip-date (review round 3).
    const moveDate = hasBlockedBy
      ? readWaitingDate(`**Blocked-by:** ${blockedBy.trim()}\n`)?.date
      : null;
    if (!moveDate || moveDate === own.date) return null;
    return blocker(
      'waiting-date-readable',
      `move-plan: the body's \`**Trip-date:** ${own.date}\` is the date the waiting-date/ reader ` +
        `uses, and it disagrees with --blocked-by ${moveDate}. Update the Trip-date line first ` +
        `(node scripts/edit-plan.mjs <id> --find … --replace …), or pass a --blocked-by with the same date.`,
    );
  }
  if (readHeartbeatDays(record.text) === null) {
    if (hasBlockedBy ? readWaitingDate(`**Blocked-by:** ${blockedBy.trim()}\n`) : own) return null;
  }
  return blocker(
    'waiting-date-readable',
    `move-plan: target waiting-date/ requires a date the lane reader can read. Add a line-start ` +
      `\`**Trip-date:** YYYY-MM-DD\` to the body (a heartbeat plan needs that Trip-date line; a ` +
      `Blocked-by date does not count), or move with --blocked-by "YYYY-MM-DD: <why>". ` +
      `A date inside prose, a list item or a blockquote is not read.`,
  );
}

// A waiting-operator/ target needs `unblock: manual|decision` — from the payload when supplied
// (the writer then sets it), else the body's own field. `cost` is refused (plan 1065).
export function unblockBlocker(record, { to, unblock } = {}) {
  if (to !== WAITING_OPERATOR_FOLDER) return null;
  if (unblock !== undefined) {
    if (unblock === 'cost') return blocker('unblock', COST_NOT_OPERATOR);
    if (!OPERATOR_UNBLOCK.includes(unblock))
      return blocker(
        'unblock',
        `move-plan: --unblock must be one of ${OPERATOR_UNBLOCK.join('|')} for waiting-operator/ (got "${unblock}").`,
      );
    return null;
  }
  const existing = record.unblock;
  if (!existing)
    return blocker(
      'unblock',
      `move-plan: target waiting-operator/ requires an "unblock: ${OPERATOR_UNBLOCK.join('|')}" ` +
        'frontmatter field. Supply --unblock <manual|decision>, or add it first with edit-plan.mjs.',
    );
  if (existing === 'cost') return blocker('unblock', COST_NOT_OPERATOR);
  if (!OPERATOR_UNBLOCK.includes(existing))
    return blocker(
      'unblock',
      `move-plan: existing "unblock: ${existing}" is invalid for waiting-operator/ — must be one of ${OPERATOR_UNBLOCK.join('|')}.`,
    );
  return null;
}

// plan 4069: the waiting-operator/ Blocked-by must declare an axis from the fixed list, valid for
// the EFFECTIVE unblock value (payload first, else the body's field).
export function blockedByAxisTagBlocker(record, { to, blockedBy, unblock } = {}) {
  if (to !== WAITING_OPERATOR_FOLDER) return null;
  const unblockValue = String(unblock ?? record.unblock ?? '').toLowerCase();
  const allowed = AXIS_TAGS_BY_UNBLOCK[unblockValue] ?? AXIS_TAGS_BY_UNBLOCK.decision;
  const m = String(blockedBy ?? '').match(AXIS_TAG_RX);
  const tag = m ? m[1].toLowerCase() : null;
  if (!tag || !AXIS_TAGS.includes(tag))
    return blocker(
      'blocked-by-axis-tag',
      `move-plan: --blocked-by must carry an [axis: <tag>] marker from {${AXIS_TAGS.join('|')}} ` +
        `(got "${blockedBy ?? ''}"). A question that fits no axis is a session decision — write ` +
        'it under "## Session decisions" with the chosen option and proceed, rather than parking it.',
    );
  if (!allowed.includes(tag))
    return blocker(
      'blocked-by-axis-tag',
      `move-plan: --blocked-by axis "${tag}" is not valid for unblock: ${unblockValue} — allowed ` +
        `here: {${allowed.join('|')}}.`,
    );
  return null;
}

// plan 6580 T5: tag a park line that carries no axis tag at all, so the line the land's
// promoter writes passes the waiting-operator/ door it parks into. A `decision` park with no tag
// (only the evidence floor writes one) is a rule call, `[axis: policy]`; a `manual` park is
// `[axis: manual]`. A line that already carries any tag is returned byte-identical.
export function parkAxisTagged(text, unblockValue) {
  const line = String(text ?? '');
  if (AXIS_TAG_RX.test(line)) return line;
  return `${String(unblockValue).toLowerCase() === 'manual' ? '[axis: manual]' : '[axis: policy]'} ${line}`;
}

// plan 6197 / 6580 T7: a plan whose ONLY reason for `cloudExec: false` is rubric #6 for the
// operator's yes. Exact match, keyed on the stamp: any other list, or none, is not this plan.
export function isOperatorYesOnly(record) {
  const rubric = record?.cloudExecRubric;
  return (
    record?.cloudExec === 'false' &&
    Array.isArray(rubric) &&
    rubric.length === 1 &&
    rubric[0] === '6-yes'
  );
}

// plan 6580 T7 (operator ruling 2026-11-23, paraphrased): such a plan never enters ready/ by a
// hand route. Out of waiting-operator/ (where the yes is given) it goes once the stamp is `true`
// (plan 8457 D8: the yes was the only thing that kept it out of the cloud). The road that stays open
// is a hand-back from in-progress/: the yes came before the build, and no stamp tool writes there.
export function operatorYesBlocker(record, { from, to } = {}) {
  if (to !== READY_FOLDER || !isOperatorYesOnly(record)) return null;
  if (from === IN_PROGRESS_FOLDER) return null;
  const id = record.basename?.match(/^\d+/)?.[0] ?? '<id>';
  if (from === WAITING_OPERATOR_FOLDER)
    return blocker(
      'operator-yes',
      `move-plan: cannot promote ${record.basename} to ready/ yet — it is still stamped cloudExec: false ` +
        "for the operator's yes alone (cloudExecRubric [6-yes]). Once the yes is given nothing keeps it " +
        'out of the cloud, so turn the stamp first, then move it (plan 8457).\n' +
        `Run: node scripts/stamp-cloud-exec.mjs ${id} true --env <trusted|full|webkit|browser>\n` +
        `Then: node scripts/move-plan.mjs ${id} ready\n` +
        'If something else keeps it local, stamp that reason instead: ' +
        `node scripts/stamp-cloud-exec.mjs ${id} false --rubric <list> --reason "<why>"`,
    );
  return blocker(
    'operator-yes',
    `move-plan: cannot promote ${record.basename} to ready/ — it is stamped cloudExec: false with ` +
      "cloudExecRubric [6-yes]: it waits only for the operator's yes, which is given in " +
      'waiting-operator/ (operator ruling 2026-11-23, plan 6580).\n' +
      `Run: node scripts/move-plan.mjs ${id} waiting-operator --blocked-by "[axis: hold] waits for the operator's yes: <what>" --unblock decision ` +
      whyShellArgs({
        yours: "<why it needs the operator's own yes before it may start>",
        youDo: 'Say yes or no to starting it.',
        then: 'On a yes a session puts it in the build queue.',
      }),
  );
}

// A ready/ target must carry a parseable Cost forecast banner (plan 1260).
// `costBannerIntro` (optional) lets another writer (next-plan-id, the land close-out) keep its own
// operator-facing intro sentence; the default is move-plan's.
export function costBannerBlocker(record, { to, costBannerIntro } = {}) {
  if (to !== READY_FOLDER) return null;
  const msg = readyCostBannerError(
    record.basename,
    record.text,
    costBannerIntro ??
      `move-plan: cannot promote ${record.basename} to ready/ — it has no parseable 💰 Cost forecast ` +
        `banner. The autonomous drain PAUSES on it until it is fixed. Add one, then re-run the move:`,
  );
  return msg ? blocker('cost-banner', msg) : null;
}

// A ready/ target must have cleared spec-pass (plan 1292; provenance, plan 3943).
// `specReviewIntro` (optional): the calling writer's own intro, as for `costBannerIntro`.
export function specReviewBlocker(record, { to, specReviewIntro } = {}) {
  if (to !== READY_FOLDER) return null;
  const msg = specReviewGateError(
    record.basename,
    record.text,
    specReviewIntro ?? 'move-plan: cannot promote to ready/ —',
  );
  return msg ? blocker('spec-review', msg) : null;
}

// plan 4534: only a prerequisite release (waiting-blocked → ready) of a cloud-executable plan is
// held on the spend ceiling; other source folders carry their own go.
export function spendHoldBlocker(record, { from, to, spendCeilingUsd } = {}) {
  if (from !== WAITING_BLOCKED_FOLDER || to !== READY_FOLDER) return null;
  if (record.cloudExec !== 'true') return null;
  const ceilingUsd = typeof spendCeilingUsd === 'function' ? spendCeilingUsd() : spendCeilingUsd;
  const hold = promotionSpendHold(record.basename, record.text, ceilingUsd);
  if (!hold) return null;
  const id = record.basename.match(/^\d+/)?.[0];
  return blocker(
    'spend-hold',
    `move-plan: cannot promote ${record.basename} to ready/ — cloud forecast exceeds the $${ceilingUsd} spend ceiling (${hold.text}).\n` +
      `Run: node scripts/move-plan.mjs ${id} waiting-operator --blocked-by ` +
      shellArg(
        `[axis: money] cloud-executable plan forecast over the $${ceilingUsd} spend ceiling (${hold.text}); operator go for the spend`,
      ) +
      ' --unblock decision ' +
      whyShellArgs({
        yours: `It may spend more than the $${ceilingUsd} a plan may spend without asking you (${hold.text}).`,
        youDo: 'Say yes or no to that spend.',
        then: 'On a yes a session puts it in the build queue.',
      }),
  );
}

// The evidence floor (2026-08-06 ruling) — the rule itself stays in build-index-lib, which every
// mint path shares; this adapts its throw into a blocker.
export function evidenceFloorBlocker(record, { to, evidenceGated = [], label = 'move-plan' } = {}) {
  try {
    assertEvidenceFloorOk(to, record.text, record.basename, evidenceGated, label);
    return null;
  } catch (e) {
    // Only the rule's own refusal (a `fatal`-tagged Error) is a blocker; a program error (a bad
    // config value, say) propagates rather than reading as a policy refusal.
    if (!e?.fatal) throw e;
    return blocker('evidence-floor', e.message);
  }
}

function draftExitBlocker(record, { from, to }) {
  if (
    from === DRAFTS_FOLDER &&
    ![PENDING_APPROVAL_FOLDER, PARKED_FOLDER, ARCHIVE_FOLDER].includes(to)
  )
    return blocker(
      'draft-exit',
      'This plan is still being discussed. Settle the open choices and move it to ' +
        PENDING_APPROVAL_FOLDER +
        '/ first, or park or archive it.',
    );
  if (
    (from === DRAFTS_FOLDER || from === PARKED_FOLDER) &&
    to === PENDING_APPROVAL_FOLDER &&
    record.openChoices.length
  )
    return blocker(
      'draft-exit',
      'This plan is still being discussed. Settle these choices first:\n- ' +
        record.openChoices.join('\n- '),
    );
  return null;
}

function draftEntryBlocker(record, { from, to }) {
  if (to !== DRAFTS_FOLDER) return null;
  if (from != null && ![PENDING_APPROVAL_FOLDER, PARKED_FOLDER].includes(from))
    return blocker(
      'draft-entry',
      'Only a new plan or a plan in ' +
        PENDING_APPROVAL_FOLDER +
        '/ or ' +
        PARKED_FOLDER +
        '/ can enter ' +
        DRAFTS_FOLDER +
        '/.',
    );
  if ((record.stage && record.stage !== 'stub') || record.specReview)
    return blocker(
      'draft-entry',
      'This plan is already reviewed. Move it to ' +
        PENDING_APPROVAL_FOLDER +
        ' with --respec first.',
    );
  if (!record.openChoices.length)
    return blocker(
      'draft-entry',
      'Write one bullet per choice under "## Still open with the operator" or file without --draft.',
    );
  return null;
}

// plan 6860: a plan leaving pending-approval/ or parked/ for ready/ (or minted straight into it)
// names its epic or says `none`. Never judged on a move from in-progress/ or a waiting lane, so a
// reaper, a hand-back or a date promotion is never stopped by a missing key. Off unless the
// repo's switch (`requireEpicKey`, coord.config.json) arrives through the options object. Reads
// the plan only, never an epic file.
export function epicKeyBlocker(record, { from, to, requireEpicKey = false } = {}) {
  if (requireEpicKey !== true || to !== READY_FOLDER) return null;
  if (from != null && from !== PENDING_APPROVAL_FOLDER && from !== PARKED_FOLDER) return null;
  const reason = record.epic === null ? 'the plan has no `epic:` key' : epicKeyProblem(record.epic);
  if (!reason) return null;
  const id = record.basename?.match(/^\d+/)?.[0] ?? '<id>';
  return blocker(
    'epic-key',
    `move-plan: cannot promote ${record.basename} to ready/ — ${reason}. A plan entering ready/ ` +
      'names its epic with `epic:` (a slug such as `uk-pages`) or says `epic: none` for a ' +
      'stand-alone plan.\n' +
      `Run: node scripts/edit-plan.mjs ${id} --set epic=<slug>   (or --set epic=none)`,
  );
}

// plan 2034 (R3a): a waiting-grill/ target carries a non-empty `## Grill questions` section.
export function grillQuestionsBlocker(record, { to } = {}) {
  if (to !== WAITING_GRILL_FOLDER || record.grill.present) return null;
  return blocker(
    'grill-questions',
    'move-plan: target waiting-grill/ requires a non-empty "## Grill questions" section ' +
      'in the body (numbered questions, each with enough context to answer cold plus the ' +
      "parker's recommended answer). Add one first with edit-plan.mjs, then re-run the move.",
  );
}

// plan 4069 S1: the section is the numbered-list-only shape.
export function grillStructureBlocker(record, { to } = {}) {
  if (to !== WAITING_GRILL_FOLDER) return null;
  const { offenders } = record.grill;
  if (!offenders.length) return null;
  return blocker(
    'grill-structure',
    'move-plan: "## Grill questions" must be a NUMBERED LIST ONLY — every item opens with ' +
      '"N. " at column 0 and carries its own [axis: <tag>] marker; any context or ' +
      'recommendation prose for that item goes INDENTED underneath it, not as a separate ' +
      `unindented line. Offending line(s): ${offenders.map((o) => `"${o}"`).join(', ')}. ` +
      'Rewrite the section as a numbered list, re-indenting any context prose under its own ' +
      'item, then re-run the move.',
  );
}

// plan 4069: every grill item OPENS with an axis marker from the grill vocabulary.
export function grillAxisTagsBlocker(record, { to } = {}) {
  if (to !== WAITING_GRILL_FOLDER) return null;
  const offenders = [];
  for (const item of record.grill.items) {
    const leading = item.text.match(LEADING_AXIS_TAG_RX);
    if (!leading || !GRILL_AXIS_TAGS.includes(leading[1].toLowerCase()))
      offenders.push(item.opener);
  }
  if (!offenders.length) return null;
  return blocker(
    'grill-axis-tags',
    'move-plan: every question in "## Grill questions" must OPEN with an [axis: <tag>] marker ' +
      `from {${GRILL_AXIS_TAGS.join('|')}} — untagged/unrecognised: ${offenders.map((o) => `"${o}"`).join(', ')}. ` +
      'A question that fits no axis is a session decision — write it under "## Session decisions" ' +
      'with the chosen option and proceed, rather than parking it.',
  );
}

// plan 8627: a park for the operator opens with the three lines of "## Why this waits for you".
// They are checked for being there, never for their content (the lane-door judge reads the
// question). Off unless the repo's switch (`requireWhySection`, coord.config.json) arrives through
// the options object.
export function whySectionBlocker(record, { to, requireWhySection = false } = {}) {
  if (requireWhySection !== true || !OPERATOR_LANES.includes(to)) return null;
  const missing = missingWhyLines(record.text);
  if (!missing.length) return null;
  return blocker(
    'why-section',
    `move-plan: refusing to move ${record.basename || 'this plan'} to ${to}/ — a plan parked for ` +
      `the operator says why. Missing in "## ${WHY_HEADING}": ${missing.join(', ')}.\n` +
      'Write them in plain words with the move (all three together):\n' +
      '  --why-yours "<why it is the operator\'s>" --why-you-do "<the one question or act>" ' +
      '--why-then "<what starts, and what the plan waits for next>"',
  );
}

// plan 4069 (task 2): an item already declared answered is not re-parked.
export function grillNotStaleBlocker(record, { to } = {}) {
  if (to !== WAITING_GRILL_FOLDER) return null;
  const stale = record.grill.items
    .filter((i) => GRILL_ANSWERED_RX.test(i.text))
    .map((i) => i.opener);
  if (!stale.length) return null;
  return blocker(
    'grill-not-stale',
    'move-plan: "## Grill questions" carries an item already marked ' +
      `${GRILL_ANSWERED_MARKERS.map((m) => `[${m}]`).join('/')} immediately after its axis tag — ` +
      'move it to "## Operator rulings" or "## Session decisions" instead of re-parking it: ' +
      `${stale.map((o) => `"${o}"`).join(', ')}.`,
  );
}

// ── The operator-lane door (plan 6032) ────────────────────────────────────────────────────

const OPERATOR_LANES = [WAITING_OPERATOR_FOLDER, WAITING_GRILL_FOLDER];

// Approval-gate parks (plan 5250) are genuine by design — a dossier sign-off whose re-park after
// a stale proposal carries the same fixed text — so the door's operator-lane checks skip them.
// plan 6563: the skip is for the gate CARD park only, never for every park of a plan that
// declares gates. The card is told apart by the gate tool's own Blocked-by line, built here once
// (approval-gate.mjs parks with it), compared for equality against a gate id and branch the body's
// own `## Approval gate <gate id>` section names. The section alone is not a marker: it stays in
// the body after the card is recorded.

/** The Blocked-by line the gate tool parks a gate card with (plan 5250; one builder, plan 6563). */
export function approvalGateParkLine(gateId, branch) {
  return `[axis: data-ruling] Review approval gate ${gateId} on ${branch}; record the decisions.`;
}

/** Every `## Approval gate <gate id>` section in a body, with the branch its `Branch:` line names. */
export function approvalGateSections(text) {
  return [
    ...String(text ?? '').matchAll(
      /^## Approval gate ([^\r\n]+)\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/gm,
    ),
  ].map((m) => ({
    gateId: m[1].trim(),
    branch: m[2].match(/^Branch:\s*([^\s\r\n]+)\s*$/m)?.[1] ?? null,
  }));
}

/**
 * Whether this park is an approval-gate card park: into waiting-operator/, on a plan that declares
 * `approvalGates`, with a Blocked-by text (the flag, else the body's line) exactly equal to the
 * gate tool's line for a gate and branch the body names.
 */
export function isApprovalGatePark(record, { to, blockedBy } = {}) {
  if (to !== WAITING_OPERATOR_FOLDER) return false;
  if (!hasFrontmatterKey(String(record.text ?? ''), 'approvalGates')) return false;
  const text = String(blockedBy ?? record.blockedBy?.text ?? '').trim();
  if (!text) return false;
  return approvalGateSections(record.text).some(
    (s) => s.branch && approvalGateParkLine(s.gateId, s.branch) === text,
  );
}

// The question text a park carries, canonicalised for the re-park comparison: the grill section
// or the Blocked-by line, with whitespace, list numbering, backticks and any status line ignored,
// so the same question re-wrapped, re-numbered, or moved between the two lanes compares equal.
export function canonicalParkQuestion(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*\*\*Status:\*\*/.test(l))
    .map((l) => l.replace(/^\s*\d+\.\s+/, ''))
    .join(' ')
    .replace(/[`*]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parkQuestionOf(lane, content) {
  return lane === WAITING_GRILL_FOLDER ? grillQuestionsSection(content) : blockedByText(content);
}

// plan 4069 (task 2), widened by plan 6032 D2: the same question parked again teaches nothing new.
// Covers both operator lanes: a re-park whose question matches the plan's previous park in
// EITHER lane is refused, naming that park's commit. The history walk is the caller's
// (`previousParks`, or the older grill-only `duplicatePark`), never called for any other target,
// so a caller with no git history simply omits it.
export function grillDuplicateBlocker(
  record,
  { to, blockedBy, previousParks, duplicatePark } = {},
) {
  if (!OPERATOR_LANES.includes(to)) return null;
  let parks;
  if (typeof previousParks === 'function') parks = previousParks() ?? [];
  else if (typeof duplicatePark === 'function' && to === WAITING_GRILL_FOLDER) {
    const prev = duplicatePark();
    parks = prev ? [{ lane: WAITING_GRILL_FOLDER, ...prev }] : [];
  } else return null;
  // A gate-card park carries the gate tool's fixed line by design (see isApprovalGatePark).
  if (isApprovalGatePark(record, { to, blockedBy })) return null;
  // Same lane: the whole question text. Across lanes (review pdue38): a grill park's item lines
  // alone, without their indented context, so a one-item grill park and a Blocked-by carrying
  // the same question compare equal.
  const ownText = (crossLane) =>
    to === WAITING_GRILL_FOLDER
      ? crossLane
        ? record.grill.items.map((i) => i.text).join('\n')
        : record.grill.section
      : (blockedBy ?? '');
  const prevText = (p, crossLane) =>
    p.lane === WAITING_GRILL_FOLDER && crossLane
      ? readPlanRecord(p.content)
          .grill.items.map((i) => i.text)
          .join('\n')
      : parkQuestionOf(p.lane, p.content);
  if (!canonicalParkQuestion(ownText(false))) return null;
  const prev = parks.find((p) => {
    const cross = p.lane !== to;
    return canonicalParkQuestion(prevText(p, cross)) === canonicalParkQuestion(ownText(cross));
  });
  if (!prev) return null;
  return blocker(
    'grill-duplicate',
    `move-plan: the parked question is byte-identical (whitespace, numbering and the status line ` +
      `aside) to the one at the plan's previous ${prev.lane}/ park, commit ${prev.sha} — nothing ` +
      'changed, so parking again cannot help. Change the question, or, if it is actually ' +
      'answered or not the operator\'s, record "## Operator rulings" / "## Session decisions" ' +
      'and route elsewhere instead of re-parking (a wait on another plan goes to waiting-blocked/).',
  );
}

// plan 6032 D2: a park whose only content is waiting for another plan to land is a dependency,
// not a question — it belongs in waiting-blocked/, which the land step clears by plan id. Plain
// cases only (names a plan, says land/merge/ship/wait, offers no choice, asks nothing); the judge
// covers the fuzzy ones. An operator-imposed `hold` and approval-gate card parks are never this case.
const PLAN_REF_RX = /\bplans?\s+#?(\d{3,5})\b/i;
const WAIT_WORDS_RX =
  /\b(?:lands?|landed|landing|merges?|merged|ships?|shipped|completes?|completed|finish(?:es|ed)?|done|waits?|waiting|prerequisite|depends|blocked)\b/i;
const CHOICE_WORDS_RX =
  /\?|\b(?:or|whether|which|choose|chooses|chose|decide|decides|decision|approve|approves|approval|go|go-ahead|sign-?off|signs?|confirm|confirms|ruling|rule|pick|picks|prefer|should|keep|drop|accept|reject|spend|budget|credentials?|account|token|review|reviews|answer)\b/i;

// The text must also be SHAPED as a wait (review jycv45/4ps3ue): it opens with a wait word
// ("waits on plan 4884 …", "blocked on plan 4884"), or it is nothing but "plan <n> lands (first)".
// A real request that merely mentions a landing plan ("ship the banner once plan 5000 lands")
// is a question for the judge, never this refusal.
const WAIT_SHAPE_RX = new RegExp(
  '^(?:(?:waits?|waiting|blocked|depends|prerequisite)\\b[^?]*\\bplans?\\s+#?\\d{3,5}' +
    '|plans?\\s+#?\\d{3,5}\\b(?:\\s*\\([^)]*\\))?\\s+(?:lands?|merges?|ships?|is (?:done|landed|merged))' +
    '(?:\\s+first)?\\.?$)',
  'i',
);

export function isPlainPrerequisiteWait(text) {
  const t = String(text ?? '');
  if (!PLAN_REF_RX.test(t) || !WAIT_WORDS_RX.test(t)) return false;
  const tag = t.match(AXIS_TAG_RX)?.[1]?.toLowerCase();
  if (tag === 'hold') return false;
  const rest = t.replace(AXIS_TAG_RX, '').replace(/[`*]/g, '').trim();
  return WAIT_SHAPE_RX.test(rest) && !CHOICE_WORDS_RX.test(rest);
}

export function prerequisiteWaitBlocker(record, { to, blockedBy, operatorPark } = {}) {
  // --operator-park is the escape hatch for a park the operator asked for (review jycv45).
  if (!OPERATOR_LANES.includes(to) || isApprovalGatePark(record, { to, blockedBy }) || operatorPark)
    return null;
  const texts =
    to === WAITING_OPERATOR_FOLDER
      ? [String(blockedBy ?? '')]
      : record.grill.items.map((i) => [i.text, i.context].filter(Boolean).join(' '));
  const wait = texts.find(isPlainPrerequisiteWait);
  if (!wait) return null;
  const id = claimedIdOfBasename(record.basename) ?? '<id>';
  const planId = wait.match(PLAN_REF_RX)[1];
  return blocker(
    'prerequisite-wait',
    `move-plan: "${wait.trim()}" is a wait on plan ${planId}, not a question for the operator. ` +
      `Park it where the land step clears it: node scripts/move-plan.mjs ${id} waiting-blocked ` +
      `--blocked-by "plan ${planId} (<what it delivers>) lands". If there is also a real ` +
      'operator question, drop the wait from the park and state only that question; if the ' +
      `operator asked for this park, re-run with --operator-park "<reason>".`,
  );
}

// plan 6032 D1: the judge's verdict, read through the caller's thunk (the caller makes the model
// call, once, outside the store write — plan 6032 S4). The thunk is called in every mode but
// `off` so the caller can stamp the verdict; only `refuse` mode turns a `session` verdict into a
// refusal, and --operator-park lets it through. An `unjudged` verdict never refuses.
export function operatorLaneJudgeBlocker(
  record,
  { to, blockedBy, operatorLaneVerdict, operatorLaneJudgeMode = 'off', operatorPark } = {},
) {
  if (!OPERATOR_LANES.includes(to) || typeof operatorLaneVerdict !== 'function') return null;
  if (operatorLaneJudgeMode === 'off') return null;
  const verdict = operatorLaneVerdict(record, { to, blockedBy });
  if (operatorLaneJudgeMode !== 'refuse' || operatorPark || verdict?.status !== 'judged')
    return null;
  const session = verdict.items.filter((i) => i.verdict === 'session');
  if (!session.length) return null;
  const id = claimedIdOfBasename(record.basename) ?? '<id>';
  const lines = session.map(
    (i) =>
      `  Q${i.n} ${i.question}\n    judge: ${i.reason}${i.option ? ` — would pick: ${i.option}` : ''}`,
  );
  const keep = verdict.items.length - session.length;
  return blocker(
    'operator-lane-judge',
    `move-plan: the lane-door judge (${verdict.model ?? 'model'}) reads ${session.length} of ` +
      `${verdict.items.length} parked question(s) as the session's to decide, not the operator's:\n` +
      `${lines.join('\n')}\n` +
      'Next step: write each under "## Session decisions" (the option chosen, one line why) and ' +
      `move the plan to its working lane (node scripts/move-plan.mjs ${id} ready)` +
      (keep ? `, or re-park with only the ${keep} operator question(s) left in it` : '') +
      '. A question that is only a wait on another plan goes to waiting-blocked/ naming that plan instead' +
      '. If the operator said to park it, or you have a concrete reason the judge could not see, ' +
      `re-run it as node scripts/move-plan.mjs ${id} ${to} … --operator-park "<reason>" (the combined stamp-exec-model --move form has no override).`,
  );
}

// plan 2034 (R4b): keyed on CONTENT, not the folder pair — any promotion to ready/ is refused
// while the body has unanswered grill questions and no `## Operator rulings`.
export function grillExitBlocker(record, { to } = {}) {
  if (to !== READY_FOLDER) return null;
  if (!record.grill.present || record.operatorRulings) return null;
  return blocker(
    'grill-exit',
    'move-plan: cannot promote to ready/ — the body has a non-empty "## Grill questions" ' +
      'section and no "## Operator rulings", so the operator-judgment calls are still open ' +
      'and the drain must not execute it. Record rulings (a /grill-lane session, or a ' +
      'one-line "dissolved: …" ruling for questions gone moot), then re-run the move. ' +
      'Exits to pending-approval/, any waiting-*/, parked/, or archive/ are unguarded.',
  );
}

// plan 8131: the archive guard of the mail-request close-out phase. A delivered MAIL plan archives
// only through the project mail close-out command, which passes the verified payload
// (move-plan --mail-closeout-verified) after its terminal ledger check: every linked item live,
// the confirmation sent or the reply waived. Any other archive (a fold, an abandonment, a hand
// move) is never delivery proof, so every writer refuses it. The payload is no general override:
// it is refused on a plan not in the phase. waiting-operator/ and back to ready/ are allowed and
// keep `phase:` and `mergeReceipt:` as they are; every other lane is refused by
// mailCloseoutTargetBlocker below (it has no build left).
export function mailCloseoutArchiveBlocker(record, { to, mailCloseoutVerified = false } = {}) {
  const inPhase = isMailCloseoutPhase(record.text);
  if (to === ARCHIVE_FOLDER && inPhase && !mailCloseoutVerified)
    return blocker(
      'mail-closeout-archive',
      `move-plan: refusing to archive ${record.basename || 'this plan'} — it is in the ${MAIL_CLOSEOUT_PHASE} ` +
        'phase and its mail request is not proven closed. Archive it only through ' +
        'the project mail close-out command (it checks the ledger, then archives with ' +
        '--mail-closeout-verified).',
    );
  if (mailCloseoutVerified && !inPhase)
    return blocker(
      'mail-closeout-archive',
      `move-plan: --mail-closeout-verified applies only to a plan in the ${MAIL_CLOSEOUT_PHASE} phase.`,
    );
  return null;
}

// plan 8131: a plan in the close-out phase has no build left, so it may only sit in ready/ or
// waiting-operator/ or archive through the guarded door above; a move to in-progress/ or any
// other lane is refused by every writer.
const MAIL_CLOSEOUT_TARGETS = [READY_FOLDER, WAITING_OPERATOR_FOLDER, ARCHIVE_FOLDER];
export function mailCloseoutTargetBlocker(record, { to } = {}) {
  if (!isMailCloseoutPhase(record.text) || !to || MAIL_CLOSEOUT_TARGETS.includes(to)) return null;
  return blocker(
    'mail-closeout-target',
    `move-plan: refusing to move ${record.basename || 'this plan'} to ${to}/ — it is in the ${MAIL_CLOSEOUT_PHASE} ` +
      'phase (mail-request close-out only, no build left). Drive it with ' +
      'the project mail close-out command; it may only sit in ready/ or waiting-operator/ ' +
      'or archive through that script.',
  );
}

// THE lane-entry gate list, in the order the gates have always run (first refusal wins for a
// throwing caller). Adding a gate here adds it to every writer at once. `onlyIfClean` marks a
// gate that costs a history walk and runs only when every earlier gate passed — the order it
// always had inside the throwing composite, so a plan already refused never pays for the walk.
export const ADMISSION_GATES = Object.freeze(
  [
    ['draft-exit', draftExitBlocker],
    ['draft-entry', draftEntryBlocker],
    ['blocked-by-names-plan', blockedByNamesPlanBlocker],
    ['trip-condition', tripConditionBlocker],
    ['waiting-date-readable', waitingDateBlocker],
    ['unblock', unblockBlocker],
    ['blocked-by-axis-tag', blockedByAxisTagBlocker],
    ['prerequisite-wait', prerequisiteWaitBlocker],
    ['cost-banner', costBannerBlocker],
    ['spec-review', specReviewBlocker],
    ['spend-hold', spendHoldBlocker],
    ['operator-yes', operatorYesBlocker],
    ['evidence-floor', evidenceFloorBlocker],
    ['epic-key', epicKeyBlocker],
    ['grill-questions', grillQuestionsBlocker],
    ['grill-structure', grillStructureBlocker],
    ['grill-axis-tags', grillAxisTagsBlocker],
    ['grill-not-stale', grillNotStaleBlocker],
    ['why-section', whySectionBlocker],
    ['grill-duplicate', grillDuplicateBlocker, { onlyIfClean: true }],
    ['operator-lane-judge', operatorLaneJudgeBlocker, { onlyIfClean: true }],
    ['grill-exit', grillExitBlocker],
    ['mail-closeout-archive', mailCloseoutArchiveBlocker],
    ['mail-closeout-target', mailCloseoutTargetBlocker],
  ].map(([code, judge, flags = {}]) => Object.freeze({ code, judge, ...flags })),
);

// The gate codes in gate order, derived from the list (for a caller placing its own step
// relative to it).
export const ADMISSION_GATE_ORDER = Object.freeze(ADMISSION_GATES.map((g) => g.code));

/**
 * Every blocker that refuses `record` entering lane `to` (from lane `from`), in gate order.
 * `record` may be a readPlanRecord result or raw text (then `opts.basename` names it).
 * Never throws for a refusal; `opts.skip` (a set/array of codes) leaves gates out for a caller
 * that runs one of them at a different point of its own sequence.
 */
export function admissionBlockers(recordOrText, opts = {}) {
  const record = asRecord(recordOrText, opts.basename);
  const skip = new Set(opts.skip ?? []);
  const out = [];
  for (const gate of ADMISSION_GATES) {
    if (skip.has(gate.code) || (gate.onlyIfClean && out.length)) continue;
    const b = gate.judge(record, opts);
    if (b) out.push(b);
  }
  return out;
}

/** The non-refusing advisories for the same transition (plan 2973's cloudExec warn). */
export function admissionWarnings(recordOrText, { to, basename } = {}) {
  const record = asRecord(recordOrText, basename);
  if (to !== READY_FOLDER) return [];
  const w = cloudExecUnstampedWarning(record.basename, record.text);
  return w ? [w] : [];
}

/**
 * What must keep holding for a record to STAY in `lane` (as opposed to enter it): for ready/,
 * a parseable cost banner and a cleared spec-review stamp. Every other lane has no residency
 * rule yet. A write that leaves a ready/ record failing one of these de-stamps a plan the drain
 * is about to read. Restored from plan 5728's first cut (its review dropped it until a writer
 * called it); `costBannerIntro` / `specReviewIntro` let the calling writer word the intro.
 */
export function residencyBlockers(
  recordOrText,
  lane,
  { basename, costBannerIntro, specReviewIntro } = {},
) {
  const record = asRecord(recordOrText, basename);
  if (lane !== READY_FOLDER) return [];
  return [
    costBannerBlocker(record, { to: lane, costBannerIntro }),
    specReviewBlocker(record, { to: lane, specReviewIntro }),
  ].filter(Boolean);
}

// ── Lifecycle stamp ownership (plan 5730) ──────────────────────────────────────────────────

/**
 * Every frontmatter key a stamp tool in scripts/ owns, mapped to the command an operator runs
 * to change it. A plan-body writer (edit-plan, coord-edit) refuses an edit that changes one of
 * these and names the owner. A key with no stamp tool is not here: `priority`/`priorityBy` are
 * set through edit-plan itself, and the `blockedBy`/`blockedReason` mirror is re-derived from the
 * body's Blocked-by line by every writer (blocked-by-lib's syncBlockedByMirror), so neither has
 * an owner to send the caller to. The markers a MOVE sets (`unblock:`, the Blocked-by line) are not
 * stamps either: they stay editable here, and the lane-entry gates (admissionBlockers) judge them
 * at the plan's next move.
 */
export const LIFECYCLE_STAMP_OWNERS = Object.freeze({
  stage: 'node scripts/stamp-exec-model.mjs',
  specReview: 'node scripts/stamp-exec-model.mjs',
  specReviewBy: 'node scripts/stamp-exec-model.mjs',
  specCost: 'node scripts/stamp-exec-model.mjs',
  execModel: 'node scripts/stamp-exec-model.mjs',
  cloudExec: 'node scripts/stamp-cloud-exec.mjs',
  cloudEnv: 'node scripts/stamp-cloud-exec.mjs',
  cloudRepos: 'node scripts/stamp-cloud-exec.mjs',
  cloudExecRubric: 'node scripts/stamp-cloud-exec.mjs',
  evidence: 'node scripts/stamp-evidence.mjs',
  spendYesCash: 'node scripts/stamp-spend-yes.mjs',
  spendYesClaude: 'node scripts/stamp-spend-yes.mjs',
  spendYesOn: 'node scripts/stamp-spend-yes.mjs',
  paidRunYesUsd: 'node scripts/stamp-spend-yes.mjs',
  paidRunYesSek: 'node scripts/stamp-spend-yes.mjs',
  paidRunYesOn: 'node scripts/stamp-spend-yes.mjs',
  // plan 8995: the operator's yes for a paid AI key (plan-cost-banner.mjs PAID_AI_KEY_YES_KEYS).
  ...Object.fromEntries(
    PAID_AI_KEY_YES_KEYS.map((key) => [key, 'node scripts/stamp-spend-yes.mjs --paid-key']),
  ),
  lane: 'node scripts/stamp-lane.mjs',
  seedWrite: 'node scripts/stamp-plan-seedwrite.mjs',
  // plan 8053: the land records the delivery fact; only the proof-checked correction changes it.
  delivery: 'node scripts/done-worktree.mjs --correct-delivery',
  deliveryCorrected: 'node scripts/done-worktree.mjs --correct-delivery',
  // plan 8131: only the land's close-out re-file stamps the mail-request phase and its merge
  // receipt, so a hand edit can never fake delivery proof.
  phase: 'node scripts/done-worktree.mjs <slug> (the mail-request close-out re-file)',
  mergeReceipt: 'node scripts/done-worktree.mjs <slug> (the mail-request close-out re-file)',
});

/** Is this one of the fields of the operator's yes for a paid AI key? No flag waives those. */
export const isPaidAiKeyField = (key) => key.startsWith('paidAiKeyYes');

// The stamp's effective value (trailing `# comment` stripped, as every reader sees it), so a
// comment-only edit of a stamp line is not a lifecycle change (plan 5730 review). Absent → null;
// a present-but-empty key stays '' so removing it still counts.
const rawStamp = (text, key) =>
  hasFrontmatterKey(text, key) ? (readFrontmatterScalar(text, key) ?? '') : null;

/**
 * The lifecycle stamps that differ between two plan texts (records or raw text), in
 * LIFECYCLE_STAMP_OWNERS order: `[{ key, before, after, owner }]`, where `before`/`after` are the
 * frontmatter scalar as written (`null` when the key is absent). Added, removed and changed keys
 * all count; body prose never does.
 */
export function lifecycleFieldChanges(before, after) {
  const textOf = (r) => (r && typeof r === 'object' && 'text' in r ? r.text : String(r ?? ''));
  const a = textOf(before);
  const b = textOf(after);
  const out = [];
  for (const [key, owner] of Object.entries(LIFECYCLE_STAMP_OWNERS)) {
    const was = rawStamp(a, key);
    const now = rawStamp(b, key);
    if (was !== now) out.push({ key, before: was, after: now, owner });
  }
  // plan 8995: a scalar reader sees one line per key, so a second line, a comment or another spelling
  // of the paid key approval is caught on the lines themselves.
  const wasLines = paidAiKeyLines(a);
  const nowLines = paidAiKeyLines(b);
  if (wasLines !== nowLines && !out.some(({ key }) => isPaidAiKeyField(key)))
    out.push({
      key: 'paidAiKeyYes',
      before: wasLines || null,
      after: nowLines || null,
      owner: LIFECYCLE_STAMP_OWNERS.paidAiKeyYesId,
    });
  return out;
}

/** One refusal line per changed stamp, prefixed with the writer's name (plan 5730). */
export function lifecycleFieldRefusal(tool, changes, { override = true } = {}) {
  const shown = (v) => (v === null ? '(absent)' : v === '' ? '(empty)' : v);
  return changes
    .map(
      (c) =>
        `${tool}: refusing to change lifecycle field ${c.key} (${shown(c.before)} → ${shown(c.after)}) ` +
        `— it is owned by ${c.owner}; use that tool.` +
        (override ? ' Override with --allow-regress "<reason>".' : ''),
    )
    .join('\n');
}

/** Throw the first blocker as the fatal Error the move-plan family has always raised. */
export function throwFirstBlocker(blockers) {
  const [first] = blockers;
  if (first)
    throw Object.assign(new Error(first.message), { fatal: true, blockerCode: first.code });
}
