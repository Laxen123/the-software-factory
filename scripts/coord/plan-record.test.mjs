// scripts/coord/plan-record.test.mjs — plan 5728: the typed plan record and the one lane-entry
// predicate. New file: plan-record.mjs is a new module with no existing test file to fold into.
//
// Front door only: readPlanRecord / admissionBlockers / admissionWarnings
// as production imports them. The whole-store case reads the current plans-ref snapshot and asserts rules
// every record must pass, never one plan's value.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  approvalGateParkLine,
  approvalGateSections,
  isApprovalGatePark,
  readPlanRecord,
  admissionBlockers,
  admissionWarnings,
  ADMISSION_GATE_ORDER,
  ADMISSION_GATES,
  residencyBlockers,
  lifecycleFieldChanges,
  LIFECYCLE_STAMP_OWNERS,
  isOperatorYesOnly,
  parkAxisTagged,
  epicKeyProblem,
} from './plan-record.mjs';
import { currentPlanIo, planEntries } from './plan-reader-io.mjs';
import { isFilledWhyText } from './plan-body-state.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASENAME = '9999-Coord-record-fixture.md';
const BANNER = '> 💰 **Cost forecast:** Cash $0 · Claude $0 — fixture.';

const plan = ({
  front = 'stage: specced\nspecReview: abc1234\nspecReviewBy: test/high',
  body = '',
} = {}) =>
  `---\n${front}\n---\n\n# Fixture\n\n> 🟩 **SEED-WRITE: NO** — fixture.\n\n${BANNER}\n\n${body}`;

test('readPlanRecord parses lifecycle keys and is frozen', () => {
  const r = readPlanRecord(
    plan({
      front:
        'stage: specced\nexecModel: claude\ncloudExec: true\nunblock: Decision\nepic: uk-pages',
    }),
    { basename: BASENAME, statusFolder: 'ready' },
  );
  assert.equal(r.stage, 'specced');
  assert.equal(r.execModel, 'claude');
  assert.equal(r.cloudExec, 'true');
  assert.equal(r.unblock, 'decision');
  assert.equal(r.cost.unknown, false);
  assert.equal(r.epic, 'uk-pages');
  assert.equal(r.statusFolder, 'ready');
  assert.ok(Object.isFrozen(r));
  assert.deepEqual(r.problems, []);
});

test('readPlanRecord reports malformed fields as problems, never throws', () => {
  const r = readPlanRecord('---\nunblock: whenever\n---\n# x\n', { basename: BASENAME });
  assert.deepEqual(
    r.problems.map((p) => p.field),
    ['cost', 'unblock'],
  );
});

test('admissionBlockers returns every refusal in gate order with typed codes', () => {
  const text = plan({
    front: 'stage: stub',
    body: '## Grill questions\n\n- not numbered\n',
  }).replace(BANNER, '');
  const codes = admissionBlockers(text, { basename: BASENAME, to: 'ready' }).map((b) => b.code);
  assert.deepEqual(codes, ['cost-banner', 'spec-review', 'grill-exit']);
  for (const b of admissionBlockers(text, { basename: BASENAME, to: 'waiting-grill' }))
    assert.ok(ADMISSION_GATE_ORDER.includes(b.code));
  assert.deepEqual(
    admissionBlockers(text, { basename: BASENAME, to: 'waiting-grill' }).map((b) => b.code),
    ['grill-structure'],
  );
});

test('admissionBlockers judges the transition payload: unblock and the Blocked-by axis tag', () => {
  const text = plan();
  const op = (payload) =>
    admissionBlockers(text, { basename: BASENAME, to: 'waiting-operator', ...payload }).map(
      (b) => b.code,
    );
  assert.deepEqual(op({}), ['unblock', 'blocked-by-axis-tag']);
  assert.deepEqual(op({ unblock: 'cost', blockedBy: '[axis: policy] x' }), ['unblock']);
  assert.deepEqual(op({ unblock: 'decision', blockedBy: '[axis: policy] x' }), []);
  assert.deepEqual(op({ unblock: 'manual', blockedBy: '[axis: policy] x' }), [
    'blocked-by-axis-tag',
  ]);
});

test('the spend hold applies only to a cloud plan released from waiting-blocked to ready', () => {
  const text = plan({
    front: 'stage: specced\nspecReview: abc1234\nspecReviewBy: t/h\ncloudExec: true',
  }).replace(BANNER, '> 💰 **Cost forecast:** Cash $500 · Claude $0 — fixture.');
  const codes = (from) =>
    admissionBlockers(text, {
      basename: BASENAME,
      from,
      to: 'ready',
      spendCeilingUsd: () => 100,
    }).map((b) => b.code);
  assert.deepEqual(codes('waiting-blocked'), ['spend-hold']);
  assert.deepEqual(codes('pending-approval'), []);
});

test('the duplicate-park gate consults the caller history only for waiting-grill', () => {
  const body = '## Grill questions\n\n1. [axis: product] Which one?\n';
  const text = plan({ body });
  let calls = 0;
  const duplicatePark = () => {
    calls += 1;
    return { sha: 'deadbee', content: `# old\n\n${body}` };
  };
  assert.deepEqual(
    admissionBlockers(text, { basename: BASENAME, to: 'waiting-grill', duplicatePark }).map(
      (b) => b.code,
    ),
    ['grill-duplicate'],
  );
  admissionBlockers(text, { basename: BASENAME, to: 'ready', duplicatePark });
  assert.equal(calls, 1);
});

test('the duplicate-park history walk is skipped once an earlier gate already refuses (review dd8094)', () => {
  let calls = 0;
  const duplicatePark = () => {
    calls += 1;
    return null;
  };
  const malformed = plan({ body: '## Grill questions\n\n- [axis: product] a bullet\n' });
  const codes = admissionBlockers(malformed, {
    basename: BASENAME,
    to: 'waiting-grill',
    duplicatePark,
  }).map((b) => b.code);
  assert.deepEqual(codes, ['grill-structure']);
  assert.equal(calls, 0);
});

test('the evidence floor refusal is a typed blocker carrying the caller label (review 71bbb8)', () => {
  const latent = plan({
    front: 'stage: specced\nspecReview: abc1234\nspecReviewBy: t/h\nevidence: latent',
  });
  const [b] = admissionBlockers(latent, {
    basename: '9999-Pipe-record-fixture.md',
    to: 'ready',
    evidenceGated: ['Pipe'],
    label: 'stamp-exec-model',
  });
  assert.equal(b?.code, 'evidence-floor');
  assert.match(b.message, /^stamp-exec-model: cannot promote to ready\/ — .*evidence: latent/);
});

test('a non-refusal error inside the evidence floor propagates, never reads as a refusal (review 12a48b)', () => {
  assert.throws(
    () =>
      admissionBlockers(plan(), {
        basename: '9999-Pipe-record-fixture.md',
        to: 'ready',
        evidenceGated: null,
      }),
    TypeError,
  );
});

test('residencyBlockers: ready/ keeps a parseable banner and a spec-review stamp; other lanes none (plan 5730)', () => {
  const bare = plan({ front: 'stage: stub' }).replace(BANNER, '');
  assert.deepEqual(
    residencyBlockers(bare, 'ready', { basename: BASENAME }).map((b) => b.code),
    ['cost-banner', 'spec-review'],
  );
  assert.deepEqual(residencyBlockers(bare, 'waiting-operator', { basename: BASENAME }), []);
  assert.deepEqual(residencyBlockers(plan(), 'ready', { basename: BASENAME }), []);
});

test('lifecycleFieldChanges reports an added, removed or changed stamp key with its owner (plan 5730)', () => {
  const before = readPlanRecord(
    plan({ front: 'stage: specced\nexecModel: claude\nevidence: latent' }),
  );
  const after = readPlanRecord(plan({ front: 'stage: stub\ncloudExec: true\nevidence: latent' }));
  assert.deepEqual(lifecycleFieldChanges(before, after), [
    { key: 'stage', before: 'specced', after: 'stub', owner: LIFECYCLE_STAMP_OWNERS.stage },
    { key: 'execModel', before: 'claude', after: null, owner: LIFECYCLE_STAMP_OWNERS.execModel },
    { key: 'cloudExec', before: null, after: 'true', owner: LIFECYCLE_STAMP_OWNERS.cloudExec },
  ]);
  assert.match(LIFECYCLE_STAMP_OWNERS.stage, /stamp-exec-model\.mjs/);
  assert.ok(Object.isFrozen(LIFECYCLE_STAMP_OWNERS));
});

test('lifecycleFieldChanges ignores prose and non-lifecycle keys; removing an empty key still counts (plan 5730)', () => {
  const before = plan({ front: 'stage: specced\nsummary: a\npriority: low', body: 'old' });
  const after = plan({ front: 'stage: specced\nsummary: b\npriority: high', body: 'new' });
  assert.deepEqual(lifecycleFieldChanges(before, after), []);
  assert.deepEqual(
    lifecycleFieldChanges(plan({ front: 'lane:' }), plan({ front: 'stage: x' })).map((c) => c.key),
    ['stage', 'lane'],
  );
});

test('lifecycleFieldChanges ignores a trailing-comment-only edit of a stamp line (plan 5730 review)', () => {
  const before = plan({ front: 'execModel: claude  # plan 1015 note' });
  assert.deepEqual(
    lifecycleFieldChanges(before, plan({ front: 'execModel: claude  # new note' })),
    [],
  );
  assert.deepEqual(
    lifecycleFieldChanges(before, plan({ front: 'execModel: sol  # plan 1015 note' })).map((c) => [
      c.key,
      c.before,
      c.after,
    ]),
    [['execModel', 'claude', 'sol']],
  );
});

test('admissionWarnings carries the cloudExec advisory for ready/ only', () => {
  assert.equal(admissionWarnings(plan(), { basename: BASENAME, to: 'ready' }).length, 1);
  assert.deepEqual(admissionWarnings(plan(), { basename: BASENAME, to: 'waiting-trip' }), []);
});

// ── plan 6673: the waiting-date/ lane-entry gate ─────────────────────────────────────────────

const dateCodes = (text, opts) =>
  admissionBlockers(text, { basename: BASENAME, to: 'waiting-date', ...opts }).map((b) => b.code);

test('6673: waiting-date-readable sits right after trip-condition and only judges waiting-date/', () => {
  const i = ADMISSION_GATE_ORDER.indexOf('trip-condition');
  assert.equal(ADMISSION_GATE_ORDER[i + 1], 'waiting-date-readable');
  assert.deepEqual(
    admissionBlockers(plan(), { basename: BASENAME, to: 'waiting-trip' })
      .map((b) => b.code)
      .filter((c) => c === 'waiting-date-readable'),
    [],
  );
});

test('6673: a move into waiting-date/ with no readable date is refused and names the line form', () => {
  const [b] = admissionBlockers(plan(), { basename: BASENAME, to: 'waiting-date' });
  assert.equal(b.code, 'waiting-date-readable');
  assert.match(b.message, /\*\*Trip-date:\*\* YYYY-MM-DD/);
  assert.match(b.message, /--blocked-by "YYYY-MM-DD: <why>"/);
  assert.deepEqual(dateCodes(plan(), { blockedBy: 'calendar, someday' }), [
    'waiting-date-readable',
  ]);
});

test('6673: a --blocked-by that starts with an ISO date, or a line-start Trip-date, passes', () => {
  assert.deepEqual(dateCodes(plan(), { blockedBy: '2026-12-05: monthly tick' }), []);
  assert.deepEqual(dateCodes(plan({ body: '**Trip-date:** 2026-12-05\n' })), []);
  assert.deepEqual(dateCodes(plan({ body: '**Blocked-by:** 2026-12-05 tick\n' })), []);
});

test('6673: a Trip-date inside prose does not count', () => {
  assert.deepEqual(dateCodes(plan({ body: '7. the **Trip-date:** 2026-12-05 line\n' })), [
    'waiting-date-readable',
  ]);
});

test('6673: a heartbeat body counts its Trip-date line only', () => {
  const hb = (body) => plan({ front: 'stage: specced\nheartbeat: 7', body });
  assert.deepEqual(dateCodes(hb('**Blocked-by:** 2026-12-05 tick\n')), ['waiting-date-readable']);
  assert.deepEqual(dateCodes(hb(''), { blockedBy: '2026-12-05: tick' }), ['waiting-date-readable']);
  assert.deepEqual(dateCodes(hb('**Trip-date:** 2026-12-05\n')), []);
});

// Review round 3 (plan 6673): a body Trip-date wins over a Blocked-by date in the lane reader,
// so a re-park whose --blocked-by names a different date than a stale Trip-date line would be
// promoted on the stale date; the gate refuses it and names the line to update.
test('6673: a --blocked-by date that disagrees with the body Trip-date is refused', () => {
  const body = '**Trip-date:** 2026-11-01\n';
  const [b] = admissionBlockers(plan({ body }), {
    basename: BASENAME,
    to: 'waiting-date',
    blockedBy: '2026-12-05: monthly tick',
  });
  assert.equal(b?.code, 'waiting-date-readable');
  assert.match(b.message, /2026-11-01/);
  assert.deepEqual(dateCodes(plan({ body }), { blockedBy: '2026-11-01: same day' }), []);
  assert.deepEqual(dateCodes(plan({ body }), { blockedBy: 'waiting on the tick' }), []);
});

test('ADMISSION_GATE_ORDER is the gate list own codes, one per gate', () => {
  assert.deepEqual(
    ADMISSION_GATE_ORDER,
    ADMISSION_GATES.map((g) => g.code),
  );
  assert.equal(new Set(ADMISSION_GATE_ORDER).size, ADMISSION_GATE_ORDER.length);
});

// Every current non-archive record of the plans-ref snapshot, judged for every lane-entry
// target: the predicate never throws, its blockers come in gate order, and each content gate
// fires exactly when the record's own parsed fact says it must. A gate whose fact no live record
// satisfies (the corpus may carry no grill section or no program child on a given day) is only
// shown not to misfire here; the fixture tests above are what show each gate firing. Skipped
// when the checkout carries no plans ref (a scaffold copy without the store).
const TARGETS = [
  'ready',
  'waiting-blocked',
  'waiting-operator',
  'waiting-grill',
  'waiting-date',
  'waiting-trip',
];

let entries = null;
try {
  entries = planEntries(currentPlanIo(REPO_ROOT)).filter((e) => !e.path.includes('/archive/'));
} catch {
  entries = null;
}

test(
  'whole store: every record is judged in gate order, each gate firing on its own fact',
  { skip: !entries?.length },
  () => {
    const offenders = [];
    for (const { path, content } of entries) {
      const basename = path.split('/').pop();
      for (const to of TARGETS) {
        const blockers = admissionBlockers(content, { basename, to, requireEpicKey: true });
        const idx = blockers.map((b) => ADMISSION_GATE_ORDER.indexOf(b.code));
        if (idx.some((i, k) => i < 0 || (k && i <= idx[k - 1])))
          offenders.push(`${basename} → ${to}: out-of-order ${blockers.map((b) => b.code)}`);
        const r = readPlanRecord(content, { basename });
        const expect = {
          'trip-condition': to === 'waiting-trip' && !r.tripCondition,
          'cost-banner': to === 'ready' && r.cost.unknown,
          'epic-key': to === 'ready' && (r.epic === null || epicKeyProblem(r.epic) !== null),
          'grill-questions': to === 'waiting-grill' && !r.grill.present,
          'grill-structure': to === 'waiting-grill' && r.grill.offenders.length > 0,
          'grill-exit': to === 'ready' && r.grill.present && !r.operatorRulings,
        };
        for (const [code, should] of Object.entries(expect)) {
          const fired = blockers.some((b) => b.code === code);
          if (fired !== should) offenders.push(`${basename} → ${to}: ${code} fired=${fired}`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  },
);

// ── plan 6032: the operator-lane door ───────────────────────────────────────────────────────

const opCodes = (text, opts) =>
  admissionBlockers(text, {
    basename: BASENAME,
    to: 'waiting-operator',
    unblock: 'decision',
    ...opts,
  }).map((b) => b.code);

test('6032 D2: a plain wait on another plan refuses either operator lane; a real question passes', () => {
  assert.deepEqual(opCodes(plan(), { blockedBy: '[axis: policy] waits on plan 4884 to land' }), [
    'prerequisite-wait',
  ]);
  assert.deepEqual(
    opCodes(plan(), { blockedBy: '[axis: policy] after plan 4884 lands, keep or drop the row?' }),
    [],
  );
  assert.deepEqual(opCodes(plan(), { blockedBy: '[axis: hold] paused until plan 4884 lands' }), []);
  const grill = plan({
    body: '## Grill questions\n\n1. [axis: product] Blocked until plan 5000 is merged\n',
  });
  assert.deepEqual(
    admissionBlockers(grill, { basename: BASENAME, to: 'waiting-grill', blockedBy: 'x' }).map(
      (b) => b.code,
    ),
    ['prerequisite-wait'],
  );
  // plan 6563: a plan that declares gates is checked like every other plan, except its card park.
  assert.deepEqual(
    opCodes(GATED, { blockedBy: '[axis: data-ruling] waits on plan 4884 to land' }),
    ['prerequisite-wait'],
  );
  assert.deepEqual(opCodes(GATED, { blockedBy: GATE_CARD }), []);
});

// plan 6563: a plan that declares a gate and carries the gate tool's section for it.
const GATED = plan({
  front: 'stage: specced\napprovalGates: [prices]',
  body: '## Approval gate prices\n\nBranch: worktree-9001-fixture\nItems: 1\n',
});
const GATE_CARD = approvalGateParkLine('prices', 'worktree-9001-fixture');

test('6032 D2: a re-park matching the previous park in EITHER lane is refused; only a gate-card park is exempt (plan 6563)', () => {
  const q = '[axis: product] Keep the row, or drop it?';
  const parks = [
    { lane: 'waiting-grill', sha: 'abc1234', content: `# old\n\n## Grill questions\n\n1. ${q}\n` },
  ];
  assert.deepEqual(opCodes(plan(), { blockedBy: ` ${q} `, previousParks: () => parks }), [
    'grill-duplicate',
  ]);
  const opPark = [
    { lane: 'waiting-operator', sha: 'def5678', content: `# old\n\n**Blocked-by:** ${q}\n` },
  ];
  assert.deepEqual(opCodes(plan(), { blockedBy: q, previousParks: () => opPark }), [
    'grill-duplicate',
  ]);
  assert.deepEqual(
    opCodes(plan(), { blockedBy: `${q} (new evidence)`, previousParks: () => opPark }),
    [],
  );
  assert.deepEqual(opCodes(GATED, { blockedBy: q, previousParks: () => opPark }), [
    'grill-duplicate',
  ]);
  const cardPark = [
    {
      lane: 'waiting-operator',
      sha: 'aaa1111',
      content: `# old\n\n**Blocked-by:** ${GATE_CARD}\n`,
    },
  ];
  assert.deepEqual(opCodes(GATED, { blockedBy: GATE_CARD, previousParks: () => cardPark }), []);
});

test('6563: isApprovalGatePark is true only for the gate tool line, into waiting-operator, naming a gate and branch the body carries', () => {
  const rec = (text) => readPlanRecord(text, { basename: BASENAME });
  assert.equal(
    isApprovalGatePark(rec(GATED), { to: 'waiting-operator', blockedBy: GATE_CARD }),
    true,
  );
  assert.equal(
    isApprovalGatePark(rec(GATED), { to: 'waiting-operator', blockedBy: ` ${GATE_CARD}  ` }),
    true,
  );
  assert.equal(
    isApprovalGatePark(rec(GATED), { to: 'waiting-grill', blockedBy: GATE_CARD }),
    false,
  );
  assert.equal(
    isApprovalGatePark(rec(GATED), {
      to: 'waiting-operator',
      blockedBy: approvalGateParkLine('other', 'worktree-9001-fixture'),
    }),
    false,
  );
  assert.equal(
    isApprovalGatePark(
      rec(plan({ body: '## Approval gate prices\n\nBranch: worktree-9001-fixture\n' })),
      {
        to: 'waiting-operator',
        blockedBy: GATE_CARD,
      },
    ),
    false,
    'no approvalGates frontmatter: not a gate plan',
  );
  assert.deepEqual(approvalGateSections(GATED), [
    { gateId: 'prices', branch: 'worktree-9001-fixture' },
  ]);
});

test('6032 D1: the judge gate reads the injected verdict; only refuse mode refuses, and the override passes', () => {
  const session = {
    status: 'judged',
    model: 'sonnet',
    items: [{ n: 1, question: 'q', verdict: 'session', reason: 'r', option: 'o' }],
  };
  let calls = 0;
  const verdict = () => {
    calls += 1;
    return session;
  };
  const q = '[axis: policy] extract or copy?';
  assert.deepEqual(
    opCodes(plan(), {
      blockedBy: q,
      operatorLaneVerdict: verdict,
      operatorLaneJudgeMode: 'refuse',
    }),
    ['operator-lane-judge'],
  );
  assert.deepEqual(
    opCodes(plan(), { blockedBy: q, operatorLaneVerdict: verdict, operatorLaneJudgeMode: 'stamp' }),
    [],
  );
  assert.equal(calls, 2, 'stamp mode still asks for the verdict, so the caller can stamp it');
  assert.deepEqual(
    opCodes(plan(), {
      blockedBy: q,
      operatorLaneVerdict: verdict,
      operatorLaneJudgeMode: 'refuse',
      operatorPark: 'operator said so',
    }),
    [],
  );
  assert.deepEqual(
    opCodes(plan(), { blockedBy: q, operatorLaneVerdict: verdict, operatorLaneJudgeMode: 'off' }),
    [],
  );
  assert.equal(calls, 3, 'off mode never asks');
  const unjudged = () => ({ status: 'unjudged', items: [] });
  assert.deepEqual(
    opCodes(plan(), {
      blockedBy: q,
      operatorLaneVerdict: unjudged,
      operatorLaneJudgeMode: 'refuse',
    }),
    [],
  );
});

test('review 6ee53a: a session refusal also points a dependency at waiting-blocked/', () => {
  const session = {
    status: 'judged',
    model: 'sonnet',
    items: [{ n: 1, question: 'q', verdict: 'session', reason: 'r', option: 'o' }],
  };
  const [b] = admissionBlockers(plan(), {
    basename: BASENAME,
    to: 'waiting-operator',
    unblock: 'decision',
    blockedBy: '[axis: policy] extract or copy?',
    operatorLaneVerdict: () => session,
    operatorLaneJudgeMode: 'refuse',
  });
  assert.match(b.message, /waiting-blocked/);
});

test('6032 S4: the judge gate runs last among the park gates and never once an earlier gate refused', () => {
  const order = ADMISSION_GATE_ORDER;
  assert.ok(order.indexOf('operator-lane-judge') > order.indexOf('grill-duplicate'));
  assert.ok(ADMISSION_GATES.find((g) => g.code === 'operator-lane-judge').onlyIfClean);
  let calls = 0;
  const codes = opCodes(plan(), {
    blockedBy: 'no axis tag here',
    operatorLaneVerdict: () => {
      calls += 1;
      return null;
    },
    operatorLaneJudgeMode: 'refuse',
  });
  assert.deepEqual(codes, ['blocked-by-axis-tag']);
  assert.equal(calls, 0, 'a park refused for form never pays for a model call');
});

test('review jycv45/4ps3ue: a real operator question that mentions a landing plan is not a plain wait; --operator-park bypasses the wait refusal', () => {
  for (const q of [
    '[axis: product] ship the new banner once plan 5000 lands',
    '[axis: money] spend $300 on the rerun after plan 5000 is merged',
    '[axis: access] set the Railway env var when plan 5000 ships',
  ])
    assert.deepEqual(opCodes(plan(), { blockedBy: q }), [], q);
  for (const q of [
    '[axis: policy] waits on plan 4884 to land',
    '[axis: product] blocked on plan 4884',
    '[axis: policy] plan 4884 lands first',
  ])
    assert.deepEqual(opCodes(plan(), { blockedBy: q }), ['prerequisite-wait'], q);
  assert.deepEqual(
    opCodes(plan(), {
      blockedBy: '[axis: policy] waits on plan 4884 to land',
      operatorPark: 'operator said so',
    }),
    [],
  );
});

test('review pdue38: a one-item grill park in the documented format matches the same question parked as a Blocked-by', () => {
  const q = '[axis: product] Keep the row, or drop it?';
  const grill = `# old\n\n## Grill questions\n\n1. \`[axis: product]\` **Keep the row, or drop it?**\n   Recommend: keep (context).\n`;
  assert.deepEqual(
    opCodes(plan(), {
      blockedBy: q,
      previousParks: () => [{ lane: 'waiting-grill', sha: 'abc1234', content: grill }],
    }),
    ['grill-duplicate'],
  );
});

// plan 8466 S1: `seedFields` stays legal on a plan and the record no longer reads it.
test('8466: a plan carrying seedFields has no record field and no problem for it', () => {
  const rec = readPlanRecord('---\nseedFields: [prices, 9lives]\n---\n\n# x\n');
  assert.equal('seedFields' in rec, false);
  assert.equal(
    rec.problems.some((p) => p.field === 'seedFields'),
    false,
  );
});

// plan 6197: the cloudExecRubric stamp on the record.
test('6197: readPlanRecord.cloudExecRubric keeps unknown tokens and names them in problems; absent is null', async () => {
  const { readPlanRecord } = await import('./plan-record.mjs');
  const rec = readPlanRecord(
    '---\ncloudExec: false\ncloudExecRubric: [6-yes, 6-acount]\n---\n\n# x\n',
  );
  assert.deepEqual([...rec.cloudExecRubric], ['6-yes', '6-acount']);
  assert.ok(rec.problems.some((p) => p.field === 'cloudExecRubric' && /6-acount/.test(p.detail)));
  assert.deepEqual(
    [...readPlanRecord('---\ncloudExecRubric: [#6-yes]\n---\n').cloudExecRubric],
    ['6-yes'],
  );
  assert.equal(readPlanRecord('---\ncloudExec: false\n---\n').cloudExecRubric, null);
});

test('6197: readPlanRecord.cloudExecReason reads the false banner', async () => {
  const { readPlanRecord } = await import('./plan-record.mjs');
  const rec = readPlanRecord(
    "---\ncloudExec: false\n---\n\n> ☁️ **cloudExec: false** — #6: the operator's yes\n",
  );
  assert.equal(rec.cloudExecReason, "#6: the operator's yes");
  assert.equal(readPlanRecord('---\n---\n# x\n').cloudExecReason, null);
});

// plan 6580 T1: the closed stamp-value lists, and the problems that name a value outside them.
test('6580: readPlanRecord.problems names an unknown spendClass, evidence or loop value', async () => {
  const { readPlanRecord, VALID_SPEND_CLASSES, VALID_EVIDENCE, VALID_LOOP } =
    await import('./plan-record.mjs');
  assert.deepEqual([...VALID_SPEND_CLASSES], ['code-change', 'data-pass']);
  assert.deepEqual([...VALID_LOOP], ['hitl', 'afk']);
  assert.ok(VALID_EVIDENCE.includes('operator') && VALID_EVIDENCE.includes('latent'));
  const rec = readPlanRecord(
    `---\nspendClass: data-only\nevidence: observed\nloop: attended\n---\n\n${BANNER}\n`,
    { basename: BASENAME },
  );
  assert.equal(rec.loop, 'attended');
  for (const [field, value] of [
    ['spendClass', 'data-only'],
    ['evidence', 'observed'],
    ['loop', 'attended'],
  ]) {
    const p = rec.problems.find((x) => x.field === field);
    assert.ok(p, `expected a ${field} problem`);
    assert.ok(p.detail.includes(value), `${field} detail names the value: ${p.detail}`);
  }
  assert.match(rec.problems.find((x) => x.field === 'spendClass').detail, /code-change.*data-pass/);
});

test('6580: known stamp values and absent optional keys give no problems', async () => {
  const { readPlanRecord } = await import('./plan-record.mjs');
  const ok = readPlanRecord(
    `---\nspendClass: code-change\nevidence: operator\nloop: afk\n---\n\n${BANNER}\n`,
    { basename: BASENAME },
  );
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.loop, 'afk');
  const bare = readPlanRecord(`---\nstage: stub\n---\n\n${BANNER}\n`, { basename: BASENAME });
  assert.deepEqual(bare.problems, []);
  assert.equal(bare.loop, null);
});

// plan 6858 task 2: the two epic keys are facts on the record, never a gate input.
test('6858: record.epic and record.epicStep read the keys; malformed values are problems only', async () => {
  const { EPIC_NONE, EPIC_SLUG_RX, epicKeyProblem, epicStepProblem } =
    await import('./plan-record.mjs');
  assert.equal(EPIC_NONE, 'none');
  assert.ok(EPIC_SLUG_RX.test('uk-pages') && !EPIC_SLUG_RX.test('Bad_Value'));
  assert.equal(epicKeyProblem('none'), null);
  assert.equal(epicKeyProblem('uk-pages'), null);
  assert.match(epicKeyProblem('Bad Value'), /Bad Value/);
  assert.match(epicKeyProblem(''), /empty/);
  assert.equal(epicStepProblem('2'), null);
  for (const bad of ['0', '-1', '1.5', 'two', ''])
    assert.match(epicStepProblem(bad), /positive whole number/);

  const rec = (front) => readPlanRecord(plan({ front }), { basename: BASENAME });
  const bare = rec('stage: stub');
  assert.equal(bare.epic, null);
  assert.equal(bare.epicStep, null);
  assert.deepEqual(bare.problems, []);
  const good = rec('epic: some-epic\nepicStep: 2');
  assert.equal(good.epic, 'some-epic');
  assert.equal(good.epicStep, 2);
  assert.deepEqual(good.problems, []);
  assert.deepEqual(rec('epic: none').problems, []);

  const fields = (r) => r.problems.map((p) => p.field);
  assert.deepEqual(fields(rec('epic: Bad Value')), ['epic']);
  const badStep = rec('epic: some-epic\nepicStep: 0');
  assert.deepEqual(fields(badStep), ['epicStep']);
  assert.equal(badStep.epicStep, null);
  assert.deepEqual(fields(rec('epicStep: 2')), ['epicStep']);
  assert.deepEqual(fields(rec('epic: none\nepicStep: 2')), ['epicStep']);
});

test('6858: with the plan 6860 switch off, no admission, residency or promotion gate reads the epic keys', async () => {
  const { findPromotionBlockers } = await import('./plan-promotable-lib.mjs');
  const variants = ['', '\nepic: some-epic\nepicStep: 2', '\nepic: none', '\nepic: Bad Value'];
  let sawBlocker = false;
  for (const lane of ['ready', 'waiting-blocked']) {
    const results = variants.map((extra) => {
      const text = plan({
        front: `stage: specced\nspecReview: abc1234\nspecReviewBy: test/high${extra}`,
      });
      return JSON.stringify({
        admission: admissionBlockers(text, { basename: BASENAME, from: lane, to: 'ready' }),
        residency: residencyBlockers(readPlanRecord(text, { basename: BASENAME }), 'ready'),
        promotion: findPromotionBlockers(BASENAME, text, { status: lane }),
      });
    });
    for (const r of results.slice(1))
      assert.equal(r, results[0], `${lane}: epic keys changed a gate`);
    sawBlocker ||= results[0] !== '{"admission":[],"residency":[],"promotion":[]}';
  }
  assert.ok(sawBlocker, 'fixture must exercise at least one real blocker, or the pin is vacuous');
});

// plan 6860: the epic-key gate, on its own fact.
test('plan 6860: epic-key refuses a keyless or malformed key only into ready/ from pending-approval/, parked/ or no lane, switch on', () => {
  const body = (extra) =>
    plan({ front: `stage: specced\nspecReview: abc1234\nspecReviewBy: test/high${extra}` });
  const codes = (text, opts) =>
    admissionBlockers(text, { basename: BASENAME, to: 'ready', ...opts }).map((b) => b.code);
  const on = { requireEpicKey: true };
  for (const from of ['pending-approval', 'parked', undefined]) {
    assert.ok(codes(body(''), { ...on, from }).includes('epic-key'), `keyless from ${from}`);
    assert.ok(
      codes(body('\nepic: two words'), { ...on, from }).includes('epic-key'),
      `bad from ${from}`,
    );
    assert.ok(codes(body('\nepic:'), { ...on, from }).includes('epic-key'), `empty from ${from}`);
    assert.ok(!codes(body('\nepic: none'), { ...on, from }).includes('epic-key'));
    assert.ok(!codes(body('\nepic: uk-pages'), { ...on, from }).includes('epic-key'));
    assert.ok(!codes(body(''), { from }).includes('epic-key'), 'switch absent');
    assert.ok(!codes(body(''), { requireEpicKey: false, from }).includes('epic-key'), 'switch off');
  }
  for (const from of [
    'in-progress',
    'waiting-blocked',
    'waiting-operator',
    'waiting-grill',
    'waiting-trip',
    'waiting-date',
  ])
    assert.ok(!codes(body(''), { ...on, from }).includes('epic-key'), `never judged from ${from}`);
  for (const to of ['waiting-blocked', 'pending-approval', 'parked'])
    assert.ok(
      !admissionBlockers(body(''), { basename: BASENAME, to, from: 'pending-approval', ...on })
        .map((b) => b.code)
        .includes('epic-key'),
      `never judged into ${to}`,
    );
  const msg = admissionBlockers(body(''), {
    basename: BASENAME,
    to: 'ready',
    from: 'pending-approval',
    ...on,
  }).find((b) => b.code === 'epic-key').message;
  assert.match(msg, /`epic:`/);
  assert.match(msg, /epic: none/);
  assert.match(msg, /a slug such as `uk-pages`/);
  assert.match(msg, /node scripts\/edit-plan\.mjs 9999 --set epic=<slug>/);
  assert.match(msg, /--set epic=none/);
});

// plan 6580 T7: a plan that waits only for the operator's yes never enters ready/ by a hand road.
const YES_ONLY =
  '---\nstage: specced\nspecReview: abc123def456\nspecReviewBy: fable-5-2/high\n' +
  'cloudExec: false\ncloudExecRubric: [6-yes]\n---\n\n' +
  '> 🟩 **SEED-WRITE: NO** — test.\n\n> 💰 **Cost forecast:** $0 — no LLM spend.\n\n# Yes-only plan\n';

test('plan 6580: the operator-yes gate refuses every road into ready/ but in-progress', () => {
  const record = readPlanRecord(YES_ONLY, { basename: '900-Infra-yes-only.md' });
  assert.equal(isOperatorYesOnly(record), true);
  const codes = (from) =>
    admissionBlockers(record, { to: 'ready', ...(from ? { from } : {}) }).map((b) => b.code);
  for (const from of ['pending-approval', 'waiting-blocked', 'waiting-date', undefined]) {
    assert.ok(codes(from).includes('operator-yes'), `refused from ${from ?? 'no folder'}`);
  }
  assert.ok(!codes('in-progress').includes('operator-yes'), 'admitted from in-progress');
  // plan 8457 D8: the yes was the only thing that kept it out of the cloud, so the stamp turns
  // before the plan leaves the lane where the yes is given.
  const given = admissionBlockers(record, { to: 'ready', from: 'waiting-operator' }).find(
    (b) => b.code === 'operator-yes',
  ).message;
  assert.match(given, /node scripts\/stamp-cloud-exec\.mjs 900 true --env </);
  assert.match(given, /node scripts\/move-plan\.mjs 900 ready/);
  const restamped = readPlanRecord(
    YES_ONLY.replace(
      'cloudExec: false\ncloudExecRubric: [6-yes]',
      'cloudExec: true\ncloudEnv: full',
    ),
    { basename: '900-Infra-yes-only.md' },
  );
  assert.ok(
    !admissionBlockers(restamped, { to: 'ready', from: 'waiting-operator' })
      .map((b) => b.code)
      .includes('operator-yes'),
    'admitted once stamped true',
  );
  const msg = admissionBlockers(record, { to: 'ready', from: 'pending-approval' }).find(
    (b) => b.code === 'operator-yes',
  ).message;
  assert.match(msg, /move-plan\.mjs 900 waiting-operator --blocked-by "\[axis: hold\]/);
  for (const flag of ['--why-yours ', '--why-you-do ', '--why-then '])
    assert.ok(msg.includes(flag));
  // The one line only a person can fill is a whole placeholder, so the gate refuses it unfilled.
  const yours = msg.match(/--why-yours '(.*?)' --why-you-do/)[1].replaceAll("'\\''", "'");
  assert.equal(isFilledWhyText(yours), false);
  assert.deepEqual(
    admissionBlockers(record, {
      to: 'waiting-operator',
      from: 'pending-approval',
      blockedBy: '[axis: hold] x',
      unblock: 'decision',
    })
      .map((b) => b.code)
      .filter((c) => c === 'operator-yes'),
    [],
    'the gate judges only moves into ready/',
  );
});

test('plan 6580: isOperatorYesOnly is an exact match on the stamp', () => {
  const rec = (fm) => readPlanRecord(`---\n${fm}\n---\n\n# x\n`, { basename: '901-Infra-x.md' });
  assert.equal(isOperatorYesOnly(rec('cloudExec: false\ncloudExecRubric: [6-yes, 5]')), false);
  assert.equal(
    isOperatorYesOnly(rec('cloudExec: false\ncloudExecRubric: [6-yes, 6-acount]')),
    false,
  );
  assert.equal(isOperatorYesOnly(rec('cloudExec: false')), false);
  assert.equal(isOperatorYesOnly(rec('cloudExec: true\ncloudExecRubric: [6-yes]')), false);
});

test('plan 6580: parkAxisTagged tags an untagged line once and leaves a tagged one alone', () => {
  assert.equal(parkAxisTagged('evidence: latent', 'decision'), '[axis: policy] evidence: latent');
  assert.equal(parkAxisTagged('missing a banner', 'manual'), '[axis: manual] missing a banner');
  const tagged = "[axis: hold] waits for the operator's yes AND evidence: latent";
  assert.equal(parkAxisTagged(tagged, 'decision'), tagged);
});

// review c78327: the carry-forward epic lines live once, in the leaf module.
test('6860: legalParentEpicLines copies only a legal parent epic', async () => {
  const { legalParentEpicLines } = await import('./plan-record.mjs');
  assert.deepEqual(legalParentEpicLines({ epic: 'some-epic', epicStep: 2 }), [
    'epic: some-epic',
    'epicStep: 2',
  ]);
  assert.deepEqual(legalParentEpicLines({ epic: 'none', epicStep: 2 }), ['epic: none']);
  assert.deepEqual(legalParentEpicLines({ epic: 'some-epic', epicStep: 'two' }), [
    'epic: some-epic',
  ]);
  assert.deepEqual(legalParentEpicLines({ epic: 'Bad Value', epicStep: 2 }), []);
  assert.deepEqual(legalParentEpicLines(null), []);
});

test('plan 8053: the delivery fact and its correction record are owned by --correct-delivery, never a generic edit', () => {
  const before = plan({ front: 'delivery: not-delivered' });
  const after = plan({ front: 'delivery: delivered\ndeliveryCorrected: "{}"' });
  assert.deepEqual(
    lifecycleFieldChanges(before, after).map(({ key, owner }) => [key, owner]),
    [
      ['delivery', 'node scripts/done-worktree.mjs --correct-delivery'],
      ['deliveryCorrected', 'node scripts/done-worktree.mjs --correct-delivery'],
    ],
  );
  assert.deepEqual(
    lifecycleFieldChanges(
      plan({ front: 'seedZeroSaveReport: a.md' }),
      plan({ front: 'seedZeroSaveReport: b.md' }),
    ),
    [],
  );
});

// plan 8131: the archive guard of the mail-request close-out phase, through the shared gate list.
test('plan 8131: admissionBlockers refuses archiving a mail-closeout plan unless verified', () => {
  const inPhase = '---\nstage: specced\nphase: mail-closeout\nmailRequests: m-1\n---\n# T\n';
  const plain = '---\nstage: specced\n---\n# T\n';
  const codes = (text, opts) =>
    admissionBlockers(readPlanRecord(text, { basename: '8131-x.md' }), opts).map((b) => b.code);
  assert.ok(ADMISSION_GATE_ORDER.includes('mail-closeout-archive'));
  assert.ok(codes(inPhase, { to: 'archive' }).includes('mail-closeout-archive'));
  assert.ok(
    !codes(inPhase, { to: 'archive', mailCloseoutVerified: true }).includes(
      'mail-closeout-archive',
    ),
  );
  assert.ok(
    codes(plain, { to: 'archive', mailCloseoutVerified: true }).includes('mail-closeout-archive'),
  );
  assert.ok(!codes(plain, { to: 'archive' }).includes('mail-closeout-archive'));
  assert.ok(!codes(inPhase, { to: 'ready' }).includes('mail-closeout-archive'));
  // Only the land's re-file stamps the phase and the receipt; edit-plan refuses a hand change.
  const changed = lifecycleFieldChanges(
    plain,
    inPhase.replace('mailRequests: m-1\n', "mergeReceipt: '{}'\n"),
  );
  assert.deepEqual(
    changed.map((c) => c.key),
    ['phase', 'mergeReceipt'],
  );
  assert.match(LIFECYCLE_STAMP_OWNERS.phase, /^node scripts\/done-worktree\.mjs/);
});

// ── plan 8627: a park for the operator carries the three lines ──────────────────────────
const WHY_BLOCK =
  '## Why this waits for you\n\n**Why it is yours:** legal risk\n\n**What you do:** say yes\n\n**What happens then:** it is built\n';
const whyPlan = (section = '') => plan({ body: `${section}\nBody.\n` });
const whyRefusal = (text, opts) =>
  admissionBlockers(text, { basename: BASENAME, requireWhySection: true, ...opts }).find(
    (b) => b.code === 'why-section',
  )?.message ?? null;

test('8627: both operator lanes refuse a plan without the lines, naming each and the flags', () => {
  for (const to of ['waiting-operator', 'waiting-grill']) {
    const msg = whyRefusal(whyPlan(), { to });
    for (const text of [
      'Why it is yours',
      'What you do',
      'What happens then',
      '--why-yours',
      '--why-you-do',
      '--why-then',
    ])
      assert.ok(msg.includes(text), `${to}: ${text}: ${msg}`);
    assert.equal(whyRefusal(whyPlan(WHY_BLOCK), { to }), null);
  }
  const partial = whyRefusal(whyPlan(WHY_BLOCK.replace('say yes', 'TBD')), {
    to: 'waiting-operator',
  });
  assert.match(partial, /Missing[^\n]*: What you do\./);
});

test('8627: the lines are asked only for the operator lanes, and only with the switch on', () => {
  for (const to of ['ready', 'waiting-blocked', 'waiting-date'])
    assert.equal(whyRefusal(whyPlan(), { to }), null, to);
  for (const requireWhySection of [false, undefined, 'true'])
    assert.equal(whyRefusal(whyPlan(), { to: 'waiting-operator', requireWhySection }), null);
  assert.ok(
    ADMISSION_GATE_ORDER.indexOf('why-section') < ADMISSION_GATE_ORDER.indexOf('grill-duplicate'),
  );
  // A park missing the lines costs no history walk and no judge call.
  let asked = 0;
  admissionBlockers(whyPlan(), {
    basename: BASENAME,
    to: 'waiting-operator',
    requireWhySection: true,
    previousParks: () => (asked++, []),
    operatorLaneVerdict: () => (asked++, null),
    operatorLaneJudgeMode: 'refuse',
    unblock: 'decision',
    blockedBy: '[axis: policy] which one',
  });
  assert.equal(asked, 0);
});

test('draft gates run first, including parked choices and reviewed entries', () => {
  const text = '## Still open with the operator\n- Color?\n* Name?';
  assert.deepEqual(readPlanRecord(text).openChoices, ['Color?', 'Name?']);
  const gate = (from, to, body = text) => admissionBlockers(body, { from, to })[0]?.code;
  for (const lane of [
    'ready',
    'in-progress',
    'waiting-blocked',
    'waiting-operator',
    'waiting-grill',
    'waiting-date',
    'waiting-trip',
  ]) {
    assert.equal(gate('drafts', lane), 'draft-exit');
    assert.equal(gate(lane, 'drafts'), 'draft-entry');
  }
  for (const from of ['drafts', 'parked']) {
    assert.equal(gate(from, 'pending-approval'), 'draft-exit');
    assert.equal(gate(from, 'pending-approval', ''), undefined);
  }
  for (const from of [null, 'pending-approval', 'parked']) {
    assert.equal(gate(from, 'drafts'), undefined);
    assert.equal(gate(from, 'drafts', ''), 'draft-entry');
    assert.equal(gate(from, 'drafts', '---\nstage: specced\n---\n' + text), 'draft-entry');
  }
  assert.equal(gate('drafts', 'parked'), undefined);
  assert.equal(gate('drafts', 'archive'), undefined);
});
