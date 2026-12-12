import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { previousGrillPark } from './move-plan.mjs';
import { seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
import { readPlanSnapshot } from './plan-store-ref.mjs';
// New test file justification: per-file cloud chunk budget (plan 4567)
// Waiting-grill questions and axis tags.
import { test } from 'node:test';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  AXIS_TAGS,
  AXIS_TAGS_BY_UNBLOCK,
  AXIS_TAGS_BY_UNBLOCK_LEAF,
  AXIS_TAGS_LEAF,
  GRILL_ANSWERED_MARKERS,
  GRILL_AXIS_TAGS,
  GRILL_AXIS_TAGS_LEAF,
  GRILL_PARKED_BODY,
  GRILL_PLAN_BODY,
  QUESTIONS,
  assert,
  assertBlockedByAxisTagOk,
  assertGrillExitOk,
  assertGrillQuestionAxisTagsOk,
  assertGrillQuestionsNotStaleOk,
  assertGrillQuestionsOk,
  assertGrillQuestionsStructureOk,
  createMovePlanTestSupport,
  existsSync,
  join,
  readFileSync,
  writeFileSync,
} from './move-plan-test-support.mjs';
const { makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

// ── plan 2034: waiting-grill/ — the batched operator-grilling lane ───────────

// Entry guard (R3a): presence + substance of `## Grill questions`, never a
// machine-parse of question structure.
test('assertGrillQuestionsOk: refuses waiting-grill without a Grill questions section', () => {
  assert.throws(() => assertGrillQuestionsOk('waiting-grill', '# T\n\nBody.\n'), /Grill questions/);
});

test('assertGrillQuestionsOk: refuses an EMPTY Grill questions section (heading, no content)', () => {
  const emptyThenNext = '# T\n\n## Grill questions\n\n## Next section\n\ncontent\n';
  assert.throws(() => assertGrillQuestionsOk('waiting-grill', emptyThenNext), /Grill questions/);
  const emptyAtEof = '# T\n\n## Grill questions\n\n';
  assert.throws(() => assertGrillQuestionsOk('waiting-grill', emptyAtEof), /Grill questions/);
});

test('assertGrillQuestionsOk: passes a non-empty Grill questions section; no-op for other targets', () => {
  const ok = '# T\n\n## Grill questions\n\n1. Which default applies? Recommend: X.\n';
  assert.doesNotThrow(() => assertGrillQuestionsOk('waiting-grill', ok));
  // other targets are out of scope — a questionless body is fine there
  assert.doesNotThrow(() => assertGrillQuestionsOk('waiting-operator', '# T\n\nBody.\n'));
  assert.doesNotThrow(() => assertGrillQuestionsOk('ready', '# T\n\nBody.\n'));
});

// Exit guard (R4b): keyed on plan CONTENT, not the origin folder.

test('assertGrillExitOk: refuses a ready/ promotion whose questions are unanswered', () => {
  assert.throws(() => assertGrillExitOk('ready', `# T\n\n${QUESTIONS}`), /Operator rulings/);
});

test('assertGrillExitOk: passes with rulings — incl. the one-line dissolution ruling', () => {
  assert.doesNotThrow(() =>
    assertGrillExitOk('ready', `# T\n\n${QUESTIONS}\n## Operator rulings\n\n- R1: pick X.\n`),
  );
  assert.doesNotThrow(() =>
    assertGrillExitOk(
      'ready',
      `# T\n\n${QUESTIONS}\n## Operator rulings\n\ndissolved: superseded by plan 2100\n`,
    ),
  );
});

test('assertGrillExitOk: a body with no grill questions at all is unaffected', () => {
  assert.doesNotThrow(() => assertGrillExitOk('ready', '# T\n\nAn ordinary plan body.\n'));
});

test('assertGrillExitOk: every non-ready exit stays unguarded', () => {
  const unanswered = `# T\n\n${QUESTIONS}`;
  const targets = [
    'pending-approval',
    'waiting-operator',
    'waiting-blocked',
    'waiting-grill',
    'parked',
    'archive',
  ];
  for (const target of targets) {
    assert.doesNotThrow(() => assertGrillExitOk(target, unanswered), target);
  }
});

// 2034 review, finding [1] — the intermediate-hop bypass. The guard used to key on
// (fromStatus === 'waiting-grill' && target === 'ready'), so parking in waiting-grill/,
// hopping to a deliberately-unguarded lane, then promoting from THERE slipped an
// unanswered plan into ready/ and thence to the drain. Content-keyed, the origin folder
// is irrelevant and every hop is closed.
test('assertGrillExitOk: an intermediate hop cannot launder unanswered questions into ready/', () => {
  const unanswered = `# T\n\n${QUESTIONS}`;
  // whatever lane the plan hopped through, the promotion is still refused
  assert.throws(() => assertGrillExitOk('ready', unanswered), /Operator rulings/);
});

// R3b e2e: --blocked-by is optional for waiting-grill — an omitted flag is filled with
// the standard reason (never refused), and the entry guard admits the questions-bearing
// body. Runs the COPIED tool tree end-to-end like the waiting-trip happy path above.

// plan 6032 D3 retired plan 2034 R3b's default reason: a waiting-grill/ park states its reason.
test('move-plan: waiting-grill without --blocked-by is refused (plan 6032 D3)', () => {
  const repo = makeIsolatedRepo({ body: GRILL_PLAN_BODY });
  try {
    seedPlanStore(repo.dir);
    const res = runMovePlan(repo.dir, ['050', 'waiting-grill'], repo.movePlan);
    assert.notEqual(res.code, 0, `expected a refusal\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /requires --blocked-by/);
    assert.equal(readPlanSnapshot(repo.dir).readPlan('050').statusFolder, 'ready');
  } finally {
    repo.cleanup();
  }
});

test('move-plan: an explicit --blocked-by into waiting-grill is written as the reason', () => {
  const repo = makeIsolatedRepo({ body: GRILL_PLAN_BODY });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'needs the pricing-taxonomy ruling'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const committed = repo.g(
      'show',
      `origin/master:docs/superpowers/plans/waiting-grill/${repo.basename}`,
    );
    assert.match(committed, /\*\*Blocked-by:\*\* needs the pricing-taxonomy ruling/);
  } finally {
    repo.cleanup();
  }
});

// ── plan 4069: axis tags on both park moves ──────────────────────────────────

test('AXIS_TAGS_BY_UNBLOCK: decision admits every axis but manual; manual admits only manual|access', () => {
  assert.deepEqual(AXIS_TAGS_BY_UNBLOCK.decision, [
    'product',
    'policy',
    'money',
    'access',
    'data-ruling',
    'hold',
  ]);
  assert.deepEqual(AXIS_TAGS_BY_UNBLOCK.manual, ['manual', 'access']);
  for (const tag of AXIS_TAGS_BY_UNBLOCK.decision) assert.ok(AXIS_TAGS.includes(tag));
  for (const tag of AXIS_TAGS_BY_UNBLOCK.manual) assert.ok(AXIS_TAGS.includes(tag));
});

// Review round 2 (R2-9, key 79 efficiency): the axis vocabulary was extracted into the
// zero-import leaf module scripts/axis-tags.mjs; move-plan.mjs imports and RE-EXPORTS it under
// the same names so every existing consumer keeps working unchanged. Prove the re-export
// actually resolves to the SAME bindings the leaf module exports (identity, not just equal
// shape) — a re-export that silently forked into a second copy would defeat the whole point.
test('R2-9: move-plan.mjs re-exports the axis vocabulary from the new axis-tags.mjs leaf, unchanged', () => {
  assert.strictEqual(AXIS_TAGS, AXIS_TAGS_LEAF);
  assert.strictEqual(AXIS_TAGS_BY_UNBLOCK, AXIS_TAGS_BY_UNBLOCK_LEAF);
  assert.strictEqual(GRILL_AXIS_TAGS, GRILL_AXIS_TAGS_LEAF);
});

test('assertGrillQuestionAxisTagsOk: refuses an untagged or unrecognised-tag question; passes a tagged one', () => {
  const untagged = '# T\n\n## Grill questions\n\n1. Which default applies?\n';
  assert.throws(() => assertGrillQuestionAxisTagsOk('waiting-grill', untagged), /\[axis: <tag>\]/);
  const badTag = '# T\n\n## Grill questions\n\n1. `[axis: bogus]` Which default applies?\n';
  assert.throws(() => assertGrillQuestionAxisTagsOk('waiting-grill', badTag), /\[axis: <tag>\]/);
  const ok = '# T\n\n## Grill questions\n\n1. `[axis: product]` Which default applies?\n';
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('waiting-grill', ok));
  // no-op for every other target
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('waiting-operator', untagged));
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('ready', untagged));
});

test('assertGrillQuestionAxisTagsOk: accepts the tag with or without backticks; a second untagged question still refuses', () => {
  const noBackticks = '# T\n\n## Grill questions\n\n1. [axis: policy] Which default applies?\n';
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('waiting-grill', noBackticks));
  const twoQuestions = '# T\n\n## Grill questions\n\n1. `[axis: money]` One?\n2. Two, untagged?\n';
  assert.throws(
    () => assertGrillQuestionAxisTagsOk('waiting-grill', twoQuestions),
    /Two, untagged\?/,
  );
});

test('assertGrillQuestionAxisTagsOk: an indented sub-bullet needs no tag of its own — only the top-level item does', () => {
  const withContext = [
    '# T',
    '',
    '## Grill questions',
    '',
    '1. `[axis: policy]` **Fork: tombstone or keep?**',
    '   - (a) tombstone — no online presence.',
    '   - (b) keep — still listed elsewhere.',
    '',
  ].join('\n');
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('waiting-grill', withContext));
});

test('fix round 1 (finding A): waiting-grill refuses hold/manual — those axes are operator-lane-only', () => {
  const hold = '# T\n\n## Grill questions\n\n1. `[axis: hold]` Blanket hold on X?\n';
  assert.throws(() => assertGrillQuestionAxisTagsOk('waiting-grill', hold), /\[axis: <tag>\]/);
  const manual = '# T\n\n## Grill questions\n\n1. `[axis: manual]` Rotate the API key?\n';
  assert.throws(() => assertGrillQuestionAxisTagsOk('waiting-grill', manual), /\[axis: <tag>\]/);
  // every genuinely grill-shaped axis still passes
  const ok = '# T\n\n## Grill questions\n\n1. `[axis: data-ruling]` Which row wins?\n';
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('waiting-grill', ok));
});

// ── plan 4069 session decision S1 ─────────────────────────────────────────────
// Structured, numbered-list-only contract — replaces the deleted prose-inference
// (ENTRY_OPENER_RX/ENTRY_MARKER_RX/STALE_GRILL_ITEM_RX) the fix-round-1/round-3 tests above used
// to exercise. The fix-round tests that asserted the DELETED behaviour (round 1 findings B/C,
// round 3 items 8/9/10/13) are removed rather than left stale — their scenarios are re-tested
// below under the new contract, several with the OPPOSITE verdict (S1's whole point: prose is no
// longer read for structure or status).

test('assertGrillQuestionsStructureOk: refuses a bold-prose line, a sub-heading, bare unindented prose, a bullet item, and an unindented fence delimiter', () => {
  const bold = '# T\n\n## Grill questions\n\n**Q1. What happens to it?**\n';
  assert.throws(() => assertGrillQuestionsStructureOk('waiting-grill', bold), /What happens to it/);
  const heading = '# T\n\n## Grill questions\n\n### 1. Which default applies?\n';
  assert.throws(
    () => assertGrillQuestionsStructureOk('waiting-grill', heading),
    /Which default applies\?/,
  );
  const prose = '# T\n\n## Grill questions\n\nWhich default applies?\n';
  assert.throws(
    () => assertGrillQuestionsStructureOk('waiting-grill', prose),
    /Which default applies\?/,
  );
  const bullet = '# T\n\n## Grill questions\n\n- Tombstone or keep?\n';
  assert.throws(
    () => assertGrillQuestionsStructureOk('waiting-grill', bullet),
    /Tombstone or keep\?/,
  );
  const fence = [
    '# T',
    '',
    '## Grill questions',
    '',
    '1. `[axis: policy]` What list format should sub-items use?',
    '',
    '```md',
    '1. Example sub-item',
    '```',
    '',
  ].join('\n');
  // The fence delimiter itself, and the line inside it, are both unindented and not a numbered
  // item — under S1 no fence-tracking is needed at all, they are refused like any other offender.
  assert.throws(() => assertGrillQuestionsStructureOk('waiting-grill', fence), /```md/);
  // a well-formed numbered item is never itself an offender
  const ok = '# T\n\n## Grill questions\n\n1. `[axis: policy]` Which default applies?\n';
  assert.doesNotThrow(() => assertGrillQuestionsStructureOk('waiting-grill', ok));
  // no-op for every other target
  assert.doesNotThrow(() => assertGrillQuestionsStructureOk('waiting-operator', bold));
  assert.doesNotThrow(() => assertGrillQuestionsStructureOk('ready', bold));
});

test('assertGrillQuestionsStructureOk: an indented continuation line and an indented sub-bullet are accepted; an indented line with no item open is refused', () => {
  const withContinuations = [
    '# T',
    '',
    '## Grill questions',
    '',
    '1. `[axis: policy]` Tombstone or keep?',
    '   Recommend: tombstone — no online presence, matches the last three closures.',
    '   - (a) tombstone — no online presence.',
    '   - (b) keep — still listed elsewhere.',
    '',
  ].join('\n');
  assert.doesNotThrow(() => assertGrillQuestionsStructureOk('waiting-grill', withContinuations));
  const orphanIndent = '# T\n\n## Grill questions\n\n   Recommend: tombstone.\n';
  assert.throws(
    () => assertGrillQuestionsStructureOk('waiting-grill', orphanIndent),
    /Recommend: tombstone\./,
  );
});

test('a well-formed numbered item with indented continuations passes all three grill gates', () => {
  const body = [
    '# T',
    '',
    '## Grill questions',
    '',
    '1. `[axis: policy]` Tombstone or keep?',
    '   Recommend: tombstone — no online presence, matches the last three closures.',
    '   → RULED, see R1 below.',
    '',
  ].join('\n');
  assert.doesNotThrow(() => assertGrillQuestionsOk('waiting-grill', body));
  assert.doesNotThrow(() => assertGrillQuestionsStructureOk('waiting-grill', body));
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('waiting-grill', body));
  assert.doesNotThrow(() => assertGrillQuestionsNotStaleOk('waiting-grill', body));
});

test('assertGrillQuestionAxisTagsOk: the tag must OPEN the item text — with or without backticks; untagged/unknown-tag still refuses', () => {
  const backtickTag = '# T\n\n## Grill questions\n\n1. `[axis: product]` Q1. What happens?\n';
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('waiting-grill', backtickTag));
  const noBackticks = '# T\n\n## Grill questions\n\n1. [axis: policy] Which default applies?\n';
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('waiting-grill', noBackticks));
  const untagged = '# T\n\n## Grill questions\n\n1. Which default applies?\n';
  assert.throws(() => assertGrillQuestionAxisTagsOk('waiting-grill', untagged), /\[axis: <tag>\]/);
  const unknown = '# T\n\n## Grill questions\n\n1. `[axis: bogus]` Which default applies?\n';
  assert.throws(() => assertGrillQuestionAxisTagsOk('waiting-grill', unknown), /\[axis: <tag>\]/);
});

test('assertGrillQuestionsNotStaleOk: [RESOLVED]/[RULED]/[ANSWERED] immediately after the axis tag refuses — backtick-wrapped and lowercase too — and the accepted-token list appears in the message', () => {
  for (const marker of GRILL_ANSWERED_MARKERS) {
    for (const wrap of [(m) => `[${m}]`, (m) => `\`[${m}]\``, (m) => `[${m.toLowerCase()}]`]) {
      const body = `# T\n\n## Grill questions\n\n1. \`[axis: policy]\` ${wrap(marker)} Old question?\n`;
      assert.throws(
        () => assertGrillQuestionsNotStaleOk('waiting-grill', body),
        (err) => {
          assert.match(err.message, /Operator rulings.*Session decisions/s);
          for (const m of GRILL_ANSWERED_MARKERS) assert.ok(err.message.includes(m));
          return true;
        },
        `${marker} via ${wrap(marker)}`,
      );
    }
  }
  const fresh = '# T\n\n## Grill questions\n\n1. `[axis: policy]` A live question?\n';
  assert.doesNotThrow(() => assertGrillQuestionsNotStaleOk('waiting-grill', fresh));
  // no-op for every other target
  assert.doesNotThrow(() =>
    assertGrillQuestionsNotStaleOk('waiting-operator', '1. [axis: policy] [RESOLVED] Old?'),
  );
});

test('assertGrillQuestionsNotStaleOk: prose that merely MENTIONS a status now PASSES — the writer declares, the script no longer infers', () => {
  const arrowInProse =
    '# T\n\n## Grill questions\n\n1. `[axis: money]` What is the ceiling?\n   Recommended: $50. → RULED, see R1–R3 below.\n';
  assert.doesNotThrow(() => assertGrillQuestionsNotStaleOk('waiting-grill', arrowInProse));
  const statusOnContinuation = [
    '# T',
    '',
    '## Grill questions',
    '',
    '1. `[axis: policy]` Which default applies?',
    '   Status: RESOLVED, see R1.',
    '',
  ].join('\n');
  assert.doesNotThrow(() => assertGrillQuestionsNotStaleOk('waiting-grill', statusOnContinuation));
  const notYetAnswered = [
    '# T',
    '',
    '## Grill questions',
    '',
    '1. `[axis: policy]` This is not yet answered — which default applies?',
    '',
  ].join('\n');
  assert.doesNotThrow(() => assertGrillQuestionsNotStaleOk('waiting-grill', notYetAnswered));
});

test("plan 4069's own real ## Grill questions section passes all three grill gates", () => {
  const body = [
    '# 4069',
    '',
    '## Grill questions',
    '',
    '1. `[axis: money]` **What is the spend ceiling under which a session never asks about cash inside an',
    '   already approved plan?** Recommended: $50 per plan; the audit’s individually-grilled amounts were',
    '   $15–$90 and every one was approved. → RULED, see R1–R3 below.',
    '',
  ].join('\n');
  assert.doesNotThrow(() => assertGrillQuestionsOk('waiting-grill', body));
  assert.doesNotThrow(() => assertGrillQuestionsStructureOk('waiting-grill', body));
  assert.doesNotThrow(() => assertGrillQuestionAxisTagsOk('waiting-grill', body));
  assert.doesNotThrow(() => assertGrillQuestionsNotStaleOk('waiting-grill', body));
});

test('assertBlockedByAxisTagOk: waiting-operator/decision requires an axis tag from the decision subset', () => {
  assert.throws(
    () => assertBlockedByAxisTagOk('waiting-operator', 'no tag here', 'decision'),
    /\[axis: <tag>\]/,
  );
  assert.throws(
    () => assertBlockedByAxisTagOk('waiting-operator', '[axis: manual] plain text', 'decision'),
    /not valid for unblock: decision/,
  );
  assert.doesNotThrow(() =>
    assertBlockedByAxisTagOk('waiting-operator', '[axis: money] over budget', 'decision'),
  );
  // no-op for every non-waiting-operator target
  assert.doesNotThrow(() => assertBlockedByAxisTagOk('waiting-blocked', 'no tag', 'decision'));
});

test('assertBlockedByAxisTagOk: waiting-operator/manual admits only manual|access', () => {
  assert.doesNotThrow(() =>
    assertBlockedByAxisTagOk('waiting-operator', '[axis: manual] post the comment', 'manual'),
  );
  assert.doesNotThrow(() =>
    assertBlockedByAxisTagOk('waiting-operator', '[axis: access] get the dashboard key', 'manual'),
  );
  assert.throws(
    () => assertBlockedByAxisTagOk('waiting-operator', '[axis: product] wording', 'manual'),
    /not valid for unblock: manual/,
  );
});

// e2e: a question with no [axis: …] marker refuses the waiting-grill/ entry, clean tree.
test('move-plan: waiting-grill with an untagged question is refused (plan 4069 task 1)', () => {
  const untaggedBody = GRILL_PLAN_BODY.replace(
    '1. `[axis: product]` Tombstone or keep? Recommend: tombstone (no online presence).',
    '1. Tombstone or keep? Recommend: tombstone (no online presence).',
  );
  const repo = makeIsolatedRepo({ body: untaggedBody });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
      repo.movePlan,
    );
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /\[axis: <tag>\]/);
    assert.equal(repo.g('status', '--porcelain', '--untracked-files=no').trim(), '');
    assert.ok(existsSync(join(repo.dir, repo.readyRel)), 'plan should remain in ready/');
  } finally {
    repo.cleanup();
  }
});

// e2e: plan 4069 session decision S1 — a structurally malformed (non-numbered-list) "## Grill
// questions" section refuses the waiting-grill/ entry via the real CLI, clean tree.
test('move-plan: waiting-grill with a structurally malformed (bulleted, not numbered) question section is refused (plan 4069 session decision S1)', () => {
  const malformedBody = GRILL_PLAN_BODY.replace(
    '1. `[axis: product]` Tombstone or keep? Recommend: tombstone (no online presence).',
    '- `[axis: product]` Tombstone or keep? Recommend: tombstone (no online presence).',
  );
  const repo = makeIsolatedRepo({ body: malformedBody });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
      repo.movePlan,
    );
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /NUMBERED LIST ONLY/);
    assert.equal(repo.g('status', '--porcelain', '--untracked-files=no').trim(), '');
    assert.ok(existsSync(join(repo.dir, repo.readyRel)), 'plan should remain in ready/');
  } finally {
    repo.cleanup();
  }
});

// e2e: waiting-operator/ --blocked-by without an axis tag is refused.
test('move-plan: waiting-operator with an untagged --blocked-by is refused (plan 4069 task 1)', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-operator', '--blocked-by', 'no axis here', '--unblock', 'decision'],
      repo.movePlan,
    );
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /\[axis: <tag>\]/);
    assert.ok(existsSync(join(repo.dir, repo.readyRel)), 'plan should remain in ready/');
  } finally {
    repo.cleanup();
  }
});

// e2e: a duplicate re-park (identical questions section, whitespace aside) is refused and
// names the previous park's commit.
test('move-plan: an identical re-park into waiting-grill is refused, naming the previous park commit (plan 4069 task 2)', () => {
  const repo = makeIsolatedRepo({ body: GRILL_PLAN_BODY });
  try {
    const first = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
      repo.movePlan,
    );
    assert.equal(
      first.code,
      0,
      `first park failed\nstdout:${first.stdout}\nstderr:${first.stderr}`,
    );
    repo.g('fetch', '-q', 'origin', 'master');
    const prevSha = repo.g('rev-parse', 'origin/master').trim();

    // Hop out through an UNGUARDED exit (pending-approval/), keeping the SAME questions
    // section byte-for-byte, then attempt to re-park with the identical text.
    const hopOut = runMovePlan(repo.dir, ['050', 'pending-approval'], repo.movePlan);
    assert.equal(
      hopOut.code,
      0,
      `hop-out failed\nstdout:${hopOut.stdout}\nstderr:${hopOut.stderr}`,
    );

    const repark = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
      repo.movePlan,
    );
    assert.notEqual(
      repark.code,
      0,
      `expected non-zero\nstdout:${repark.stdout}\nstderr:${repark.stderr}`,
    );
    assert.match(`${repark.stderr}${repark.stdout}`, /byte-identical/);
    assert.ok(repark.stderr.includes(prevSha) || repark.stdout.includes(prevSha), prevSha);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /pending-approval\/050-Infra-foo\.md/,
      'a refused re-park must leave the plan wherever it already sat',
    );
  } finally {
    repo.cleanup();
  }
});

// plan 5728 review (finding ebb0e9): on a plans-store repo the plan's history lives in
// records/<id>.json on the plans ref, never at a lane path, so the duplicate-park walk must read
// the record history too — or the gate silently admits an identical re-park.
test('move-plan: an identical re-park into waiting-grill is refused on a plans-store repo (plan 5728)', () => {
  const repo = makeIsolatedRepo({ body: GRILL_PLAN_BODY });
  try {
    seedPlanStore(repo.dir);
    const first = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
      repo.movePlan,
    );
    assert.equal(
      first.code,
      0,
      `first park failed\nstdout:${first.stdout}\nstderr:${first.stderr}`,
    );
    const hopOut = runMovePlan(repo.dir, ['050', 'pending-approval'], repo.movePlan);
    assert.equal(
      hopOut.code,
      0,
      `hop-out failed\nstdout:${hopOut.stdout}\nstderr:${hopOut.stderr}`,
    );
    const repark = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
      repo.movePlan,
    );
    assert.notEqual(
      repark.code,
      0,
      `expected non-zero\nstdout:${repark.stdout}\nstderr:${repark.stderr}`,
    );
    assert.match(`${repark.stderr}${repark.stdout}`, /byte-identical/);
    const paths = readPlanSnapshot(repo.dir)
      .listPlans()
      .map((plan) => plan.path)
      .join('\n');
    assert.match(
      paths,
      /pending-approval\/050-Infra-foo\.md/,
      'the refused re-park leaves the plan where it sat',
    );
  } finally {
    repo.cleanup();
  }
});

// plan 5728 review (findings ec07df/aaff05/b717da): a store record is keyed by its bare id only
// when that id is unique; a shared id or an id-less legacy basename is keyed `legacy-<hash>`, and
// a key sticks across later moves. The record walk finds the key by the record's own basename,
// so those plans' previous parks are seen too. A hand-built two-commit history, no tool run.
test('previousGrillPark finds the previous park of a legacy-keyed store record (plan 5728)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grillpark-'));
  try {
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    g('init', '-q');
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    mkdirSync(join(dir, 'records'));
    const P = 'docs/superpowers/plans/';
    // `compact` writes one record without the store's indentation, so the lookup cannot lean on
    // one serialisation (review ad78ad).
    const write = (key, path, statusFolder, text, compact = false) =>
      writeFileSync(
        join(dir, 'records', `${key}.json`),
        JSON.stringify(
          { key, path, basename: path.split('/').pop(), statusFolder, text },
          null,
          compact ? 0 : 2,
        ),
      );
    // Plan A owns the bare id file; plan B shares id 0123 and is legacy-keyed (review 6adc51).
    // Plan D carries the same basename as B in another folder (review 1b7050).
    write('0123', `${P}ready/0123-Infra-other.md`, 'waiting-grill', 'OTHER PLAN');
    write('legacy-aaa', `${P}waiting-grill/0123-Infra-shared.md`, 'waiting-grill', 'PARKED A');
    write('legacy-ddd', `${P}archive/0123-Infra-shared.md`, 'waiting-grill', 'ARCHIVED TWIN');
    write('legacy-bbb', `${P}waiting-grill/Legacy-no-id.md`, 'waiting-grill', 'PARKED B', true);
    g('add', '-A');
    g('commit', '-qm', 'park');
    write('legacy-aaa', `${P}pending-approval/0123-Infra-shared.md`, 'pending-approval', 'LATER A');
    write(
      'legacy-bbb',
      `${P}pending-approval/Legacy-no-id.md`,
      'pending-approval',
      'LATER B',
      true,
    );
    g('add', '-A');
    g('commit', '-qm', 'hop out');
    const park = g('rev-parse', 'HEAD~1').trim();
    const rev = g('rev-parse', 'HEAD').trim();
    for (const [basename, text] of [
      ['0123-Infra-shared.md', 'PARKED A'],
      ['Legacy-no-id.md', 'PARKED B'],
    ]) {
      const prev = previousGrillPark(dir, `${P}pending-approval/${basename}`, { rev });
      assert.deepEqual(prev, { sha: park, content: text }, basename);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A CHANGED questions section, by contrast, parks normally even on a repeat visit.
test('move-plan: a re-park with a CHANGED questions section is not treated as a duplicate (plan 4069 task 2)', () => {
  const repo = makeIsolatedRepo({ body: GRILL_PLAN_BODY });
  try {
    const first = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
      repo.movePlan,
    );
    assert.equal(
      first.code,
      0,
      `first park failed\nstdout:${first.stdout}\nstderr:${first.stderr}`,
    );
    const hopOut = runMovePlan(repo.dir, ['050', 'pending-approval'], repo.movePlan);
    assert.equal(
      hopOut.code,
      0,
      `hop-out failed\nstdout:${hopOut.stdout}\nstderr:${hopOut.stderr}`,
    );

    // move-plan mutates via a disposable coord-checkout, not repo.dir's own working tree — sync
    // repo.dir to origin/master before editing the file locally (mirrors the fetch every other
    // test in this suite does before reading post-move state via `git show`).
    repo.g('fetch', '-q', 'origin', 'master');
    repo.g('reset', '-q', '--hard', 'origin/master');

    // Change the questions section before re-parking.
    const planPath = join(repo.dir, 'docs/superpowers/plans/pending-approval/050-Infra-foo.md');
    const changed = readFileSync(planPath, 'utf8').replace(
      '1. `[axis: product]` Tombstone or keep? Recommend: tombstone (no online presence).',
      '1. `[axis: product]` Tombstone or keep? Recommend: keep — a new lead surfaced.',
    );
    writeFileSync(planPath, changed);
    // Stage the plan file alone (never `-A`) — a move-plan run leaves a disposable
    // `.claude/coord-worktree` checkout behind, and a blanket add would pick it up as a
    // stray embedded-repo gitlink.
    repo.g('add', 'docs/superpowers/plans/pending-approval/050-Infra-foo.md');
    repo.g('commit', '-qm', 'edit-plan: sharpen the fork');
    repo.g('push', '-q', 'origin', 'master');

    const repark = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
      repo.movePlan,
    );
    assert.equal(
      repark.code,
      0,
      `expected exit 0\nstdout:${repark.stdout}\nstderr:${repark.stderr}`,
    );
  } finally {
    repo.cleanup();
  }
});

// R3a e2e: a questionless body is refused BEFORE any filesystem mutation — same
// clean-tree guarantee as the blocked-by fail-fast (plan 486 discipline).
test('move-plan: waiting-grill without a Grill questions section exits non-zero AND leaves a clean tree', () => {
  const repo = makeIsolatedRepo(); // DEFAULT_PLAN_BODY has no Grill questions section
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
      repo.movePlan,
    );
    assert.notEqual(
      res.code,
      0,
      `expected non-zero exit\nstdout:${res.stdout}\nstderr:${res.stderr}`,
    );
    assert.match(`${res.stderr}${res.stdout}`, /Grill questions/);
    const status = repo.g('status', '--porcelain', '--untracked-files=no').trim();
    assert.equal(status, '', `expected a clean tree, got:\n${status}`);
    assert.ok(existsSync(join(repo.dir, repo.readyRel)), 'plan should remain in ready/');
  } finally {
    repo.cleanup();
  }
});

// R4b e2e: the exit guard blocks waiting-grill → ready until rulings exist; the
// unguarded exits (e.g. → pending-approval) pass without them.

test('move-plan: waiting-grill → ready is refused without Operator rulings; allowed with them (plan 2034 R4b)', () => {
  const noRulings = makeIsolatedRepo({ startFolder: 'waiting-grill', body: GRILL_PARKED_BODY });
  try {
    const res = runMovePlan(noRulings.dir, ['050', 'ready'], noRulings.movePlan);
    assert.notEqual(
      res.code,
      0,
      `expected non-zero exit\nstdout:${res.stdout}\nstderr:${res.stderr}`,
    );
    assert.match(`${res.stderr}${res.stdout}`, /Operator rulings/);
  } finally {
    noRulings.cleanup();
  }
  const withRulings = makeIsolatedRepo({
    startFolder: 'waiting-grill',
    body: `${GRILL_PARKED_BODY}\n## Operator rulings\n\n- R1: tombstone it.\n`,
  });
  try {
    const res = runMovePlan(withRulings.dir, ['050', 'ready'], withRulings.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    withRulings.g('fetch', '-q', 'origin', 'master');
    const tree = withRulings.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan should be in ready/ on origin');
  } finally {
    withRulings.cleanup();
  }
});

test('move-plan: waiting-grill → pending-approval stays unguarded (no rulings needed)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'waiting-grill', body: GRILL_PARKED_BODY });
  try {
    const res = runMovePlan(repo.dir, ['050', 'pending-approval'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /pending-approval\/050-Infra-foo\.md/);
  } finally {
    repo.cleanup();
  }
});

// 2034 review finding [1], end-to-end: a plan that LEFT waiting-grill/ through an
// unguarded exit still cannot be promoted to ready/ with its questions unanswered.
// Seeded directly in waiting-blocked/ — the folder the hop lands in — so the CLI
// exercises exactly the post-hop promotion the folder-pair guard used to wave through.
test('move-plan: a post-hop ready/ promotion with unanswered questions is refused (plan 2034 review)', () => {
  const hopped = makeIsolatedRepo({
    startFolder: 'waiting-blocked',
    body: GRILL_PARKED_BODY, // has ## Grill questions, no ## Operator rulings
  });
  try {
    const res = runMovePlan(hopped.dir, ['050', 'ready'], hopped.movePlan);
    assert.notEqual(
      res.code,
      0,
      `expected non-zero exit\nstdout:${res.stdout}\nstderr:${res.stderr}`,
    );
    assert.match(`${res.stderr}${res.stdout}`, /Operator rulings/);
    hopped.g('fetch', '-q', 'origin', 'master');
    assert.doesNotMatch(
      hopped.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /ready\/050-Infra-foo\.md/,
      'an unanswered plan must not reach ready/ via an intermediate lane',
    );
  } finally {
    hopped.cleanup();
  }
});

// The same hop, once the rulings exist, promotes normally — the guard gates on the
// answers, never on which folder the plan happens to sit in.
test('move-plan: a post-hop ready/ promotion WITH rulings succeeds (plan 2034 review)', () => {
  const hopped = makeIsolatedRepo({
    startFolder: 'waiting-blocked',
    body: `${GRILL_PARKED_BODY}\n## Operator rulings\n\n- R1: tombstone it.\n`,
  });
  try {
    const res = runMovePlan(hopped.dir, ['050', 'ready'], hopped.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    hopped.g('fetch', '-q', 'origin', 'master');
    assert.match(
      hopped.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /ready\/050-Infra-foo\.md/,
    );
  } finally {
    hopped.cleanup();
  }
});

// --- plan 2082: board-row path sync + claim-holder guard ---------------------
