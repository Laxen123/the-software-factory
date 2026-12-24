// plan 6673: the ONE routing decision for a plan released from a waiting lane
// (waiting-blocked/ by a landed blocker, waiting-date/ by a date reached).
//
// Lifted verbatim from `promoteWaitingBlocked` (scripts/coord/land/close-out.mjs) so the land's
// close-out and `scripts/coord/date-status.mjs --promote` cannot drift: not specced →
// pending-approval/; specced but a ready/ gate fails → waiting-operator/ with an axis-tagged
// park text and an `unblock:` value; clean → ready/.
//
// PURE LEAF: it reads no file and no config. The evidence-gated category list and the spend
// hold come in as thunks the caller owns (close-out keeps its lazy ceiling read and its
// reads through the land container, so its stored traces stay byte-identical); warnings go to
// the caller's `warn` sink in the order close-out has always printed them. Imports only
// scripts/coord/ modules.
import {
  admissionBlockers,
  isOperatorYesOnly,
  parkAxisTagged,
  ADMISSION_GATE_ORDER,
  firstOpenGrillItem,
  allGrillItemsAnswered,
} from './plan-record.mjs';
import { READY_FOLDER } from './build-index-lib.mjs';

/**
 * @param {object} planRecord  readPlanRecord(body, { basename })
 * @param {object} o
 * @param {string} o.baseName         plan file name (messages only)
 * @param {() => string[]} o.getEvidenceGated  called inside the evidence try (a throw is a warning)
 * @param {() => ({ spendHold: { text: string }, ceiling: unknown } | null)} o.getSpendHold
 *        called only when the cost banner is present; null = no hold
 * @param {() => string} o.releasedNote  the "why now" fragment of the spend park text (lazy)
 * @param {(line: string) => void} [o.warn]  stderr-style sink, one call per line (no newline)
 * @param {string} [o.label]          evidence-floor label
 * @param {string} [o.fromLane]       lane the plan leaves, for the warning text
 * @param {string} [o.warnPrefix]
 * @returns {{to:'pending-approval'}|{to:'ready'}|{to:'waiting-operator',gateText:string,unblock:'manual'|'decision',spendHeld:boolean,why:{yours:string,youDo:string,then:string}}}
 */
export function routeReleasedPlan(
  planRecord,
  {
    baseName,
    getEvidenceGated,
    getSpendHold,
    releasedNote,
    warn = () => {},
    label = 'done-worktree',
    fromLane = 'waiting-blocked',
    warnPrefix = 'done-worktree',
  },
) {
  const askGate = (code, extra) =>
    admissionBlockers(planRecord, {
      to: READY_FOLDER,
      skip: ADMISSION_GATE_ORDER.filter((c) => c !== code),
      ...extra,
    })[0]?.message ?? null;
  // Not specced: a spec-pass or the operator's approval is the exit (plan 1371 D7).
  if (askGate('spec-review')) return { to: 'pending-approval' };

  const bannerErr = askGate('cost-banner', {
    costBannerIntro:
      `${warnPrefix}: WARNING — NOT auto-promoting ${baseName} from ${fromLane}/ to ready/: ` +
      `its last plan-blocker archived, but it carries no parseable 💰 Cost forecast banner.`,
  });
  // Evaluated UNCONDITIONALLY (never behind !bannerErr) so a plan failing both gates names both.
  let evidenceErr = null;
  try {
    evidenceErr = askGate('evidence-floor', { evidenceGated: getEvidenceGated(), label });
  } catch (e) {
    evidenceErr = e.message || String(e);
  }
  const grillOpen = Boolean(askGate('grill-exit'));
  // A hand-typed unknown cloudExecRubric value never matches; say so, so the typo is seen.
  for (const p of planRecord.problems)
    if (p.field === 'cloudExecRubric') warn(`${warnPrefix}: WARNING — ${baseName}: ${p.detail}`);
  const yesHold = isOperatorYesOnly(planRecord);
  let spendHold = null;
  let ceiling;
  if (!bannerErr) {
    const got = getSpendHold();
    if (got) {
      spendHold = got.spendHold;
      ceiling = got.ceiling;
    }
  }
  if (!(bannerErr || evidenceErr || spendHold || grillOpen || yesHold)) return { to: 'ready' };

  if (bannerErr) warn(bannerErr);
  if (evidenceErr)
    warn(
      `${warnPrefix}: WARNING — NOT auto-promoting ${baseName} from ${fromLane}/ to ` +
        `ready/: ${evidenceErr}`,
    );
  const gateParts = [];
  if (bannerErr) gateParts.push('missing a parseable 💰 Cost forecast banner');
  if (evidenceErr) gateParts.push('evidence: latent (evidence-floor gate)');
  if (spendHold)
    gateParts.unshift(
      `[axis: money] cloud-executable plan forecast over the $${ceiling} spend ceiling (${spendHold.text}); ${releasedNote()} — operator go for the spend`,
    );
  if (grillOpen) {
    const open = firstOpenGrillItem(planRecord);
    if (open)
      gateParts.unshift(
        `[axis: ${open.tag}] open "## Grill questions" with no "## Operator rulings": ` +
          open.question.slice(0, 200),
      );
    else {
      const tagPrefix = evidenceErr || spendHold || yesHold ? '' : '[axis: manual] ';
      gateParts.push(
        tagPrefix +
          (allGrillItemsAnswered(planRecord)
            ? 'every "## Grill questions" item is marked answered but there is no ' +
              '"## Operator rulings" section; record the rulings'
            : '"## Grill questions" has content but no "## Operator rulings" and no tagged ' +
              'open question to name; reshape it as a numbered, axis-tagged list'),
      );
    }
    warn(
      `${warnPrefix}: WARNING — NOT auto-promoting ${baseName}: its "## Grill questions" are ` +
        'still open (grill-exit gate).',
    );
  }
  if (yesHold)
    gateParts.unshift(
      `[axis: hold] waits for the operator's yes (cloudExec: false, rubric 6-yes)` +
        (planRecord.cloudExecReason ? `: ${planRecord.cloudExecReason}` : ''),
    );
  const grillDecision = grillOpen && Boolean(firstOpenGrillItem(planRecord));
  const unblock = evidenceErr || spendHold || grillDecision || yesHold ? 'decision' : 'manual';
  const mends = [];
  if (bannerErr) mends.push('its cost line cannot be read');
  if (evidenceErr) mends.push('the evidence behind it is too weak for the build queue');
  const question = grillOpen
    ? (firstOpenGrillItem(planRecord)?.question.slice(0, 200) ?? null)
    : null;
  if (grillOpen && !question) mends.push('its written questions and answers need tidying');
  return {
    to: 'waiting-operator',
    gateText: parkAxisTagged(gateParts.join(' AND '), unblock),
    unblock,
    spendHeld: Boolean(spendHold),
    why: releasedParkWhy({
      mends,
      spend: spendHold ? { ceiling, text: spendHold.text } : null,
      yes: yesHold ? (planRecord.cloudExecReason ?? '') : null,
      question,
    }),
  };
}

// plan 8627: the three plain lines a park for the operator carries, from what holds the plan. A
// cost line that cannot be read or weak evidence alone is a session's to mend (S9).
function releasedParkWhy({ mends, spend, yes, question }) {
  const reasons = [];
  const acts = [];
  if (yes !== null) {
    reasons.push(`It waits for your own yes before it may start${yes ? `: ${yes}` : ''}.`);
    acts.push('Say yes or no to starting it.');
  }
  if (spend) {
    reasons.push(
      `It may spend more than the $${spend.ceiling} a plan may spend without asking you ` +
        `(${spend.text}).`,
    );
    acts.push('Say yes or no to that spend.');
  }
  if (question) {
    reasons.push('It has a question for you that nobody has answered yet.');
    acts.push(`Answer this: ${question}`);
  }
  if (!acts.length)
    return {
      yours:
        `Nothing here needs your decision: ${mends.join(' and ')}, and only your list takes a ` +
        'reviewed plan that needs mending.',
      youDo: 'Nothing. A session mends it.',
      then: 'Once it is mended a session puts it back in the build queue.',
    };
  if (mends.length) reasons.push(`A session also has to mend it: ${mends.join(' and ')}.`);
  return {
    yours: reasons.join(' '),
    youDo: acts.join(' '),
    then: mends.length
      ? 'A session writes down your answer, mends the rest and then puts it in the build queue.'
      : 'A session writes down your answer; on a yes it goes to the build queue.',
  };
}
