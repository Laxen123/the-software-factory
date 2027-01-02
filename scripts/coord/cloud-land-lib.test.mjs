// Tests for scripts/coord/cloud-land-lib.mjs (plan 4255) — name-paired test file of a new module.
import { stampLocalLeg } from './cloud-exec-banner.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_LAND_NOTE_HEADING,
  MAX_CLOUD_LAND_HANDOFFS,
  applyHandoff,
  countCloudLandHandoffs,
  isLandHandoff,
  judgeLandRefusals,
  missingHandoffParts,
  noteForSha,
  readLandStamps,
  renderHandoffNote,
  judgeHandoff,
  runHandoff,
  HANDOFF_STEPS,
  READY_HANDOFF_STEPS,
  CLOUD_LAND_BOUNCE_HEADING,
  cloudWontLand,
  cloudWontLandEdit,
  resetCloudLandState,
  BUILDER_RETURN_FIELDS,
  applyBuilderReturn,
  stampCloudWontLandOnConflict,
} from './cloud-land-lib.mjs';
import { applyFindReplace } from './edit-plan.mjs';
import { readFrontmatterScalar } from './build-index-lib.mjs';

const SHA = 'a'.repeat(40);

function planText({ cloudExec = 'false', extraFm = [], body = '' } = {}) {
  return [
    '---',
    'summary: t',
    `cloudExec: ${cloudExec}`,
    ...extraFm,
    '---',
    '',
    '# T',
    '',
    body,
    '',
  ].join('\n');
}

function note(sha = SHA, n = 1) {
  return renderHandoffNote({
    iso: '2026-09-26T22:00:00Z',
    branch: 'worktree-9999-X',
    headSha: sha,
    verdict: 'PASS',
    handoffNumber: n,
  });
}

test('applyHandoff stamps the land-phase carrier and appends the note', () => {
  const out = applyHandoff(planText(), { note: note(), headSha: SHA });
  assert.equal(readFrontmatterScalar(out, 'landCloudExec'), 'true');
  assert.equal(
    readFrontmatterScalar(out, 'cloudExec'),
    'false',
    'cloudExec keeps its meaning (S1)',
  );
  assert.equal(countCloudLandHandoffs(out), 1);
  assert.ok(out.includes(`${CLOUD_LAND_NOTE_HEADING} 2026-09-26T22:00:00Z`));
});

// plan 5282: the land runs no tests, so the taker has no master-red route and no bounce verb to
// learn; the note says the land merges as pushed and names the conflict recovery (merge, never
// rebase).
test('renderHandoffNote (plan 5282): the land merges as pushed; a conflict is merged, never rebased', () => {
  const n = note();
  assert.ok(n.includes('The land runs no tests'));
  assert.ok(n.includes('node scripts/cut-worktree.mjs --update --dir <worktree>'));
  assert.ok(n.includes('never rebase'));
  assert.ok(!n.includes('test-skip-log.json'), 'no skip-log route');
  assert.ok(!n.includes('cloud-land.mjs bounce'), 'no bounce verb');
});

test('applyHandoff is idempotent for the same HEAD sha — a re-run never adds a second note', () => {
  const once = applyHandoff(planText(), { note: note(), headSha: SHA });
  const twice = applyHandoff(once, { note: note(), headSha: SHA });
  assert.equal(twice, once);
  assert.equal(countCloudLandHandoffs(twice), 1);
});

test('applyHandoff at a NEW sha appends a second note (the one allowed bounce)', () => {
  const once = applyHandoff(planText(), { note: note(), headSha: SHA });
  const sha2 = 'b'.repeat(40);
  const twice = applyHandoff(once, { note: note(sha2, 2), headSha: sha2 });
  assert.equal(countCloudLandHandoffs(twice), MAX_CLOUD_LAND_HANDOFFS);
  assert.ok(noteForSha(twice, SHA) && noteForSha(twice, sha2));
});

test('applyHandoff preserves CRLF line endings', () => {
  const crlf = planText().replace(/\n/g, '\r\n');
  const out = applyHandoff(crlf, { note: note(), headSha: SHA });
  assert.ok(!/[^\r]\n/.test(out), 'no bare LF introduced');
});

test('noteForSha ignores a sha that appears only outside a hand-off note', () => {
  const text = planText({ body: `## Evidence\n\ncommit ${SHA}\n` });
  assert.equal(noteForSha(text, SHA), false);
});

test('isLandHandoff needs all three parts: carrier, adoptBranch, note', () => {
  const full = applyHandoff(planText(), { note: note(), headSha: SHA });
  assert.equal(isLandHandoff(full, 'worktree-9999-X'), true);
  assert.equal(isLandHandoff(full, null), false, 'no adoptBranch');
  const noNote = planText({ extraFm: ['landCloudExec: true'] });
  assert.equal(isLandHandoff(noNote, 'worktree-9999-X'), false, 'no note');
  const noCarrier = planText({ body: note() });
  assert.equal(isLandHandoff(noCarrier, 'worktree-9999-X'), false, 'no carrier');
});

test('missingHandoffParts names what an incomplete hand-off lacks, and nothing when unstamped', () => {
  assert.deepEqual(missingHandoffParts(planText(), null), []);
  const noNote = planText({ extraFm: ['landCloudExec: true'] });
  assert.equal(missingHandoffParts(noNote, null).length, 2);
  assert.deepEqual(missingHandoffParts(noNote, 'b'), [`the "${CLOUD_LAND_NOTE_HEADING}" note`]);
});

test('readLandStamps normalizes case and absence', () => {
  assert.deepEqual(readLandStamps(planText()), { landCloudExec: null });
  assert.deepEqual(readLandStamps(planText({ extraFm: ['landCloudExec: TRUE'] })), {
    landCloudExec: 'true',
  });
});

test('judgeLandRefusals: .claude/** is rubric #7, .husky/** is #8, wiki/ refuses', () => {
  const r = judgeLandRefusals({
    changedPaths: ['.claude/commands/x.md', '.husky/pre-push', 'wiki/a.md', 'scripts/x.mjs'],
    planContent: planText({ cloudExec: 'true' }),
  });
  assert.deepEqual(
    r.map((x) => x.rubric),
    ['#7', '#8', 'wiki'],
  );
});

test('judgeLandRefusals: a clean scripts diff is admitted', () => {
  assert.deepEqual(
    judgeLandRefusals({
      changedPaths: ['scripts/x.mjs', 'frontend/src/a.tsx'],
      planContent: planText(),
    }),
    [],
  );
});

// plan 5282 (design rule 13): a priority: high plan lands LOCALLY — it must not wait for a cloud
// drain — so /cloud-land refuses it, naming the one land command to run instead. The S2
// local-host/key rubric (#2/#3), its --gates-cloud-safe waiver and the fit verdict are retired:
// the land runs no gate that could read a local-only host or key.
test('judgeLandRefusals (plan 5282): a priority: high plan is refused and told to land locally', () => {
  const r = judgeLandRefusals({
    changedPaths: ['scripts/x.mjs'],
    planContent: planText({ extraFm: ['priority: high'] }),
    slug: '9999-X',
  });
  assert.deepEqual(
    r.map((x) => x.rubric),
    ['priority'],
  );
  assert.ok(r[0].reason.includes('`node scripts/done-worktree.mjs 9999-X`'));
  assert.ok(!r[0].reason.includes('timeout 1800'), 'plan 5397: the land arms its own deadline');
  assert.deepEqual(
    judgeLandRefusals({
      changedPaths: [],
      planContent: planText({ extraFm: ['priority: medium'] }),
    }),
    [],
  );
});

test('judgeLandRefusals (plan 5282): a cloudExec:false reason naming a key or host no longer refuses', () => {
  const body = '> ☁️ **cloudExec: false** — needs CLOUDFLARE_API_TOKEN (rubric #3)';
  assert.deepEqual(judgeLandRefusals({ changedPaths: [], planContent: planText({ body }) }), []);
});

test('judgeHandoff (plan 5282): a priority: high plan is refused before anything is written', () => {
  const j = judgeHandoff(facts({ planContent: planText({ extraFm: ['priority: high'] }) }));
  assert.deepEqual(
    j.refusals.map((r) => r.rubric),
    ['priority'],
  );
  const { ops, calls } = fakeOps();
  const r = runHandoff(facts({ planContent: planText({ extraFm: ['priority: high'] }) }), ops);
  assert.equal(r.ok, false);
  assert.deepEqual(calls, [], 'nothing written, dequeued, moved or released');
});

// --- judgeHandoff / runHandoff (T1) -------------------------------------------------------------

function facts(over = {}) {
  return {
    planId: '9999',
    slug: '9999-X',
    branch: 'worktree-9999-X',
    headSha: SHA,
    originSha: SHA,
    dirtyPaths: [],
    changedPaths: ['scripts/x.mjs'],
    planContent: planText(),
    planFolder: 'in-progress',
    adoptBranch: null,
    claim: { held: true, youAreHolder: true },
    // plan 5742 B1: the review record, current for HEAD's reviewable-path patch-id.
    review: { verdict: 'PASS', patchId: 'p1', tipPatchId: 'p1', current: true },
    findingsOpen: null,
    ...over,
  };
}

function fakeOps({ failAt = null, adopt = 'worktree-9999-X' } = {}) {
  const calls = [];
  const op = (name, ret) => () => {
    calls.push(name);
    if (failAt === name) throw new Error(`${name} boom`);
    return ret;
  };
  const ops = {
    // plan 6527: the one commit gets the body transform and applies it the way move-plan does.
    commit: (transform) => {
      calls.push('commit');
      if (failAt === 'commit') throw new Error('commit boom');
      if (failAt === 'commit-refused')
        throw Object.assign(new Error('move-plan: refused'), { fatal: true });
      ops.written = transform(planText());
    },
    writePlan: (c) => {
      calls.push('writePlan');
      ops.written = c;
      if (failAt === 'writePlan') throw new Error('write boom');
    },
    dequeue: op('dequeue'),
    moveReady: op('moveReady'),
    readAdoptBranch: op('readAdoptBranch', adopt),
    release: op('release'),
  };
  return { ops, calls };
}

test('judgeHandoff: a clean, claimed, pushed, reviewed branch has no refusals', () => {
  const j = judgeHandoff(facts());
  assert.deepEqual(j.refusals, []);
  assert.equal(j.handoffNumber, 1);
  assert.deepEqual(
    judgeHandoff(facts({ changedPaths: ['frontend/src/components/Prices.tsx'] })).refusals,
    [],
  );
});

test('judgeHandoff: each preflight failure is its own named refusal', () => {
  const j = judgeHandoff(
    facts({
      claim: { held: false },
      dirtyPaths: ['a.mjs'],
      originSha: 'c'.repeat(40),
      review: { verdict: 'PASS', patchId: 'p0', tipPatchId: 'p1', current: false },
      findingsOpen: '1 finding open',
    }),
  );
  assert.deepEqual(
    j.refusals.map((r) => r.code),
    ['NOT_CLAIMED', 'DIRTY', 'PUSH_UNCONFIRMED', 'NO_REVIEW', 'FINDINGS_OPEN'],
  );
});

test('judgeHandoff: a branch not on origin at all is PUSH_UNCONFIRMED', () => {
  const j = judgeHandoff(facts({ originSha: null }));
  assert.deepEqual(
    j.refusals.map((r) => r.code),
    ['PUSH_UNCONFIRMED'],
  );
});

test('judgeHandoff (S3): the second bounce refuses; a re-run at the same sha does not count itself', () => {
  const one = applyHandoff(planText(), {
    note: note('e'.repeat(40)),
    headSha: 'e'.repeat(40),
  });
  assert.deepEqual(
    judgeHandoff(facts({ planContent: one })).refusals,
    [],
    'one prior hand-off: allowed',
  );
  assert.equal(judgeHandoff(facts({ planContent: one })).handoffNumber, 2);
  const two = applyHandoff(one, {
    note: note('f'.repeat(40), 2),
    headSha: 'f'.repeat(40),
  });
  assert.deepEqual(
    judgeHandoff(facts({ planContent: two })).refusals.map((r) => r.code),
    ['BOUNCE_LIMIT'],
  );
  const rerun = applyHandoff(one, { note: note(SHA, 2), headSha: SHA });
  assert.deepEqual(
    judgeHandoff(facts({ planContent: rerun })).refusals,
    [],
    'our own note is not a bounce',
  );
});

test('judgeHandoff: a finished hand-off (ready, stamped, released) reports done, not NOT_CLAIMED', () => {
  const content = applyHandoff(planText(), { note: note(), headSha: SHA });
  const j = judgeHandoff(
    facts({
      planContent: content,
      planFolder: 'ready',
      adoptBranch: 'worktree-9999-X',
      claim: { held: false },
    }),
  );
  assert.deepEqual(j, { done: true });
});

test('runHandoff runs the steps in the load-bearing order: commit → dequeue → release (plan 6527 S2)', () => {
  const { ops, calls } = fakeOps();
  const lines = [];
  const r = runHandoff(facts(), ops, { iso: '2026-09-26T22:00:00Z', log: (l) => lines.push(l) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.ran, HANDOFF_STEPS);
  assert.deepEqual(calls, ['commit', 'dequeue', 'release']);
  assert.equal(readFrontmatterScalar(ops.written, 'landCloudExec'), 'true');
  assert.ok(ops.written.includes('## Cloud-land hand-off 2026-09-26T22:00:00Z'));
  assert.deepEqual(
    lines.map((l) => l.replace(/ms=\d+/, 'ms=N')),
    HANDOFF_STEPS.map((name) => `[cloud-land] step=${name} ms=N`),
  );
});

test('runHandoff: a dequeue with no slot did nothing and is left out of ran', () => {
  const { ops } = fakeOps();
  ops.dequeue = () => false;
  const r = runHandoff(facts(), ops);
  assert.deepEqual(r.ran, ['commit', 'release']);
});

test('runHandoff: a failure before release leaves the claim held and names the step', () => {
  for (const failAt of ['commit', 'dequeue']) {
    const { ops, calls } = fakeOps({ failAt });
    const r = runHandoff(facts(), ops);
    assert.equal(r.ok, false);
    assert.equal(r.failedStep, failAt);
    assert.equal(r.claimHeld, true);
    assert.equal(r.refused, false);
    assert.ok(!calls.includes('release'), `${failAt}: release never ran`);
  }
});

test('runHandoff (S8): a gate refusal at the commit is refused — nothing dequeued or released', () => {
  const { ops, calls } = fakeOps({ failAt: 'commit-refused' });
  const r = runHandoff(facts(), ops);
  assert.equal(r.refused, true);
  assert.deepEqual(calls, ['commit']);
});

test('runHandoff: a failed release reports the claim held', () => {
  const { ops } = fakeOps({ failAt: 'release' });
  const r = runHandoff(facts(), ops);
  assert.equal(r.failedStep, 'release');
  assert.equal(r.claimHeld, true);
});

test('runHandoff: a plan already in ready/ writes its missing note, verifies, then releases', () => {
  const { ops, calls } = fakeOps();
  const r = runHandoff(facts({ planFolder: 'ready' }), ops);
  assert.equal(r.ok, true);
  assert.deepEqual(r.ran, READY_HANDOFF_STEPS);
  assert.deepEqual(calls, ['writePlan', 'dequeue', 'readAdoptBranch', 'release']);
});

test('runHandoff: a wrong adoptBranch stamp stops before release', () => {
  const { ops, calls } = fakeOps({ adopt: 'worktree-9999-OTHER' });
  const r = runHandoff(facts({ planFolder: 'ready' }), ops);
  assert.equal(r.failedStep, 'verify');
  assert.equal(r.claimHeld, true);
  assert.ok(!calls.includes('release'));
});

test('runHandoff is idempotent: a re-run after a failed move skips the note and the move already done', () => {
  const content = applyHandoff(planText(), { note: note(), headSha: SHA });
  const { ops, calls } = fakeOps();
  const r = runHandoff(facts({ planContent: content, planFolder: 'ready' }), ops);
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ['dequeue', 'readAdoptBranch', 'release']);
  assert.deepEqual(r.ran, ['dequeue', 'verify', 'release']);
});

test('judgeHandoff (S3, review r4 5172df): re-handing the SAME HEAD after a bounce counts as a bounce', () => {
  // The first hand-off at SHA, then a cloud drain bounced it with a plan-3248 hand-back note.
  const handed = applyHandoff(planText(), { note: note(), headSha: SHA });
  const bounced = `${handed}\n## Cloud drain handoff 2026-09-27T01:00:00Z\n\n- cloud-only flake; handed back.\n`;
  const j = judgeHandoff(facts({ planContent: bounced }));
  assert.deepEqual(j.refusals, [], 'one bounce: a second hand-off is allowed');
  assert.equal(j.handoffNumber, 2);
  const second = applyHandoff(bounced, { note: note(SHA, 2), headSha: SHA });
  assert.equal(
    countCloudLandHandoffs(second),
    2,
    'the second hand-off writes its own note even at the same sha',
  );
  const bouncedAgain = `${second}\n## Cloud drain handoff 2026-09-27T02:00:00Z\n\n- flaked again.\n`;
  assert.deepEqual(
    judgeHandoff(facts({ planContent: bouncedAgain })).refusals.map((r) => r.code),
    ['BOUNCE_LIMIT'],
  );
});

test('applyHandoff (review r4 5172df): a re-run whose own note is still the LAST section stays idempotent', () => {
  const once = applyHandoff(planText(), { note: note(), headSha: SHA });
  assert.equal(applyHandoff(once, { note: note(), headSha: SHA }), once);
});

const handedOff = () => applyHandoff(planText(), { note: note(), headSha: SHA });

test('plan 4398 (review ee9610): cloudWontLand needs a flipped COMPLETED hand-off (plan 5282: the bounce cap is gone)', () => {
  const flip = (t) => t.replace('---\n', '---\nlandCloudExec: false\n');
  assert.equal(cloudWontLand(flip(planText())), false, 'a bare flip with no hand-off note');
  const flipped = handedOff().replace('landCloudExec: true', 'landCloudExec: false');
  // review e5d450/0d4acb: a flipped hand-off with NO adoptBranch stamp is not "waiting for a local
  // land" — no local drain could land it — so the cloud must not exclude it either.
  assert.equal(readFrontmatterScalar(flipped, 'adoptBranch'), '');
  assert.equal(cloudWontLand(flipped), false);
  assert.equal(
    cloudWontLand(flipped.replace('---\n', '---\nadoptBranch: worktree-4255-built\n')),
    true,
  );
  // plan 5282: a stale bounce count no longer keeps a plan off the cloud.
  assert.equal(cloudWontLand(handedOff().replace('---\n', '---\nlandBounces: 2\n')), false);
});

// Plan 4828: heartbeat history must not consume a new cycle's hand-offs or bounces.
test('resetCloudLandState removes stamps and demotes all notes without changing other bytes', () => {
  const original = planText({
    extraFm: ['landCloudExec: true', 'adoptBranch: worktree-old', 'landBounces: 2'],
    body: '## Cloud-land hand-off 2026-10-03\n\nFirst note.\n## Cloud-land bounce 2026-10-04\nBounce text.\n## Cloud-land hand-off 2026-10-12\nSecond note.',
  });
  for (const input of [
    original,
    original.replaceAll('\n', '\r\n'),
    original.replace('summary: t\n', 'summary: t\r\n'),
  ]) {
    const expected = input
      .replace(/^landCloudExec: true\r?\n/m, '')
      .replace(/^adoptBranch: worktree-old\r?\n/m, '')
      .replace(/^landBounces: 2\r?\n/m, '')
      .replaceAll('## Cloud-land hand-off', '## Past cloud-land hand-off')
      .replaceAll('## Cloud-land bounce', '## Past cloud-land bounce');
    const reset = resetCloudLandState(input);
    assert.equal(reset, expected);
    assert.equal(resetCloudLandState(reset), reset);
    assert.equal(countCloudLandHandoffs(reset), 0);
    assert.equal(isLandHandoff(reset, 'worktree-old'), false);
    const judged = judgeHandoff(facts({ planContent: reset }));
    assert.equal(judged.handoffNumber, 1);
    assert.deepEqual(judged.refusals, []);
  }
  assert.equal(resetCloudLandState(planText()), planText());
});

test('resetCloudLandState removes duplicated stamps (plan 4828, finding 78d0f9)', () => {
  const input = planText({
    extraFm: [
      'landCloudExec: true',
      'adoptBranch: worktree-old',
      'landBounces: 2',
      'landCloudExec: false',
      'adoptBranch: worktree-duplicate',
      'landBounces: 3',
    ],
    body: '## Cloud-land hand-off 2026-10-12\nOld hand-off.\n## Cloud-land bounce 2026-10-13\nOld bounce.',
  });
  const reset = resetCloudLandState(input);
  for (const key of ['landCloudExec', 'adoptBranch', 'landBounces']) {
    assert.doesNotMatch(reset, new RegExp(`^${key}:`, 'm'));
  }
  assert.equal(countCloudLandHandoffs(reset), 0);
  assert.equal(resetCloudLandState(reset), reset);
});

for (const { name, flag = true, adopt = true, heading = CLOUD_LAND_BOUNCE_HEADING, expected } of [
  { name: 'bounce plus flip and branch', expected: true },
  { name: 'bounce plus flip without branch', adopt: false, expected: false },
  { name: 'bare flip and branch', heading: '', expected: false },
  { name: 'one bounce without flip', flag: false, expected: false },
  { name: 'completed hand-off behaviour', heading: CLOUD_LAND_NOTE_HEADING, expected: true },
  { name: 'past bounce is history', heading: '## Past cloud-land bounce', expected: false },
]) {
  test(`plan 4864: cloudWontLand ${name}`, () => {
    const content = planText({
      extraFm: [
        'landBounces: 1',
        ...(flag ? ['landCloudExec: false'] : []),
        ...(adopt ? ['adoptBranch: worktree-9999-X'] : []),
      ],
      body: heading ? `${heading} 2026-10-14\nBuilt and pushed.` : '',
    });
    assert.equal(cloudWontLand(content), expected);
    if (heading === CLOUD_LAND_BOUNCE_HEADING) assert.equal(countCloudLandHandoffs(content), 0);
  });
}

test('R4 partial batch move retries only remaining members', () => {
  const memberPlans = ['9999', '9998'].map((planId) => ({ ...facts(), planId }));
  const f = facts({ memberPlans });
  const moved = [];
  let fail = true;
  const { ops } = fakeOps();
  ops.writePlans = () => {};
  ops.moveReady = (members = memberPlans) => {
    for (const member of members) {
      if (member.planFolder === 'ready') throw new Error('already ready');
      if (member.planId === '9998' && fail) throw new Error('partial failure');
      moved.push(member.planId);
      member.planFolder = 'ready';
    }
  };
  assert.equal(runHandoff(f, ops).failedStep, 'move');
  assert.deepEqual(moved, ['9999']);
  fail = false;
  moved.length = 0;
  assert.equal(runHandoff(f, ops).ok, true);
  assert.deepEqual(moved, ['9998']);
});

// plan 5282 (review e4618e): a cloud land of a hand-off that halts on a merge conflict flips the
// carrier, so cloudWontLand turns true and the cloud drains stop re-admitting it.
const completeHandoff = () => handedOff().replace('---\n', '---\nadoptBranch: worktree-9999-X\n');

test('cloudWontLandEdit reapplies after an earlier frontmatter line changes', () => {
  const edit = cloudWontLandEdit(completeHandoff());
  const fresh = completeHandoff().replace('summary: t\n', 'summary: t changed\n');
  const summaryLine = fresh.indexOf('\nsummary: t changed\n');
  const carrierLine = fresh.indexOf('\nlandCloudExec: true\n');
  assert.ok(summaryLine >= 0 && summaryLine < carrierLine);
  const after = applyFindReplace(fresh, edit.find, edit.replace, false);
  assert.equal(after, fresh.replace('\nlandCloudExec: true\n', '\nlandCloudExec: false\n'));
  assert.equal(readFrontmatterScalar(after, 'landCloudExec'), 'false');
  assert.ok(after.includes('(`landCloudExec: true`)'));
});

test('cloudWontLandEdit preserves a fenced frontmatter quote in the body', () => {
  const quote = '\n```yaml\n---\nlandCloudExec: true\n---\n```\n';
  const plan = completeHandoff() + quote;
  const edit = cloudWontLandEdit(plan);
  assert.notEqual(edit, null);
  assert.ok(edit.find.startsWith('---'), 'a body duplicate falls back to the frontmatter prefix');
  const after = applyFindReplace(plan, edit.find, edit.replace, false);
  assert.equal(readFrontmatterScalar(after, 'landCloudExec'), 'false');
  assert.equal(cloudWontLand(after), true);
  assert.ok(after.endsWith(quote));
  assert.equal(cloudWontLandEdit(after), null);
});

test('review e4618e: cloudWontLandEdit flips a complete hand-off to cloudWontLand, via edit-plan', () => {
  const plan = completeHandoff();
  assert.equal(cloudWontLand(plan), false, 'a live hand-off is not land-only yet');
  const edit = cloudWontLandEdit(plan);
  assert.deepEqual(edit, {
    find: '\nlandCloudExec: true\n',
    replace: '\nlandCloudExec: false\n',
  });
  // Applied exactly as edit-plan.mjs applies a --find/--replace.
  const after = applyFindReplace(plan, edit.find, edit.replace, false);
  assert.equal(readFrontmatterScalar(after, 'landCloudExec'), 'false');
  assert.equal(cloudWontLand(after), true, 'the board and the oracle now read it land-only');
  assert.ok(
    after.includes('(`landCloudExec: true`)'),
    'the hand-off note in the body is history and keeps its text',
  );
  assert.equal(cloudWontLandEdit(after), null, 'idempotent: an already-flipped plan has no edit');
});

test('review e4618e: cloudWontLandEdit leaves anything that is not a complete hand-off alone', () => {
  assert.equal(cloudWontLandEdit(planText()), null, 'no carrier');
  assert.equal(cloudWontLandEdit(handedOff()), null, 'no adoptBranch: not a complete hand-off');
  assert.equal(cloudWontLandEdit(''), null);
  assert.equal(cloudWontLandEdit(null), null);
});

test('cloudWontLandEdit preserves a duplicate body line and ignores inline quotes', () => {
  const handoff = completeHandoff();
  const bodyLine = '\nlandCloudExec: true\n';
  const plan = handoff + bodyLine;
  const edit = cloudWontLandEdit(plan);
  assert.notEqual(edit, null);
  assert.ok(edit.find.startsWith('---'), 'a body duplicate falls back to the frontmatter prefix');
  const after = applyFindReplace(plan, edit.find, edit.replace, false);
  assert.equal(after, handoff.replace(bodyLine, '\nlandCloudExec: false\n') + bodyLine);
  assert.ok(
    cloudWontLandEdit(handoff.replace('summary: t', 'summary: was landCloudExec: true once')),
  );

  const trailingSpace = completeHandoff().replace(
    'landCloudExec: true\n',
    'landCloudExec: true \n',
  );
  const trailingSpaceEdit = cloudWontLandEdit(trailingSpace);
  const trailingSpaceAfter = applyFindReplace(
    trailingSpace,
    trailingSpaceEdit.find,
    trailingSpaceEdit.replace,
    false,
  );
  assert.equal(readFrontmatterScalar(trailingSpaceAfter, 'landCloudExec'), 'false');
});

test('review e4618e: cloudWontLandEdit keeps a CRLF plan working', () => {
  const crlf = completeHandoff().replace(/\n/g, '\r\n');
  const edit = cloudWontLandEdit(crlf);
  assert.deepEqual(edit, {
    find: '\r\nlandCloudExec: true\r\n',
    replace: '\r\nlandCloudExec: false\r\n',
  });
  const after = applyFindReplace(crlf, edit.find, edit.replace, false);
  assert.equal(after, crlf.replace(edit.find, edit.replace));
  assert.equal(cloudWontLand(after), true);
  assert.equal(cloudWontLandEdit(after), null);
});

test('review e4618e: stampCloudWontLandOnConflict stamps a cloud hand-off; a LOCAL land reads and writes nothing', () => {
  const edits = [];
  const reads = [];
  const io = {
    readPlan: (id) => {
      reads.push(id);
      return id === '9999' ? completeHandoff() : planText();
    },
    editPlan: (id, e) => edits.push([id, e.find, e.replace]),
  };
  const local = stampCloudWontLandOnConflict({ cloud: false, planIds: ['9999'], ...io });
  assert.deepEqual(local, { stamped: [], skipped: [], failed: [] });
  assert.deepEqual([reads, edits], [[], []], 'a local conflict touches no plan');

  const cloud = stampCloudWontLandOnConflict({ cloud: true, planIds: ['9999', '9998'], ...io });
  assert.deepEqual(cloud, { stamped: ['9999'], skipped: ['9998'], failed: [] });
  assert.equal(edits.length, 1);
  const [[id, find, replace]] = edits;
  assert.equal(id, '9999');
  const plan = completeHandoff();
  assert.equal(
    applyFindReplace(plan, find, replace, false),
    plan.replace('\nlandCloudExec: true\n', '\nlandCloudExec: false\n'),
  );
});

test('review e4618e: stampCloudWontLandOnConflict never throws: a failed read or write is reported', () => {
  const r = stampCloudWontLandOnConflict({
    cloud: true,
    planIds: ['1', '2'],
    readPlan: (id) => {
      if (id === '1') throw new Error('show failed');
      return completeHandoff();
    },
    editPlan: () => {
      throw new Error('claimed by another session');
    },
  });
  assert.deepEqual(r.stamped, []);
  assert.deepEqual(
    r.failed.map((f) => [f.id, f.error]),
    [
      ['1', 'show failed'],
      ['2', 'claimed by another session'],
    ],
  );
});

import {
  readCloudHandbacks,
  cloudHandbacksExhausted,
  lastCloudHandbackReason,
  recordCloudHandback,
  resetCloudHandbacks,
} from './cloud-land-lib.mjs';

test('cloud hand-backs count separately, retain history, and stop at section boundaries', () => {
  for (const raw of ['', 'garbage', '-1', '1.5', '2x', '9007199254740992']) {
    assert.equal(
      readCloudHandbacks(planText({ extraFm: [`cloudHandbacks: ${raw}`, 'landBounces: 5'] })),
      0,
    );
  }
  const original = planText({ extraFm: ['landBounces: 5'] });
  assert.equal(cloudHandbacksExhausted(original), false);
  assert.equal(resetCloudHandbacks(original), original);
  assert.equal(lastCloudHandbackReason(original), null);
  const first = recordCloudHandback(original, {
    at: '2026-10-30T01:00:00.000Z',
    session: 'cloud-1',
    destination: 'ready/',
    reason: 'needs\nlocal work',
  });
  assert.equal(readCloudHandbacks(first), 1);
  assert.equal(cloudHandbacksExhausted(first), false);
  assert.equal(lastCloudHandbackReason(first), 'needs local work');
  const second = recordCloudHandback(first + '\n## Later\n- unrelated — not the reason\n', {
    at: '2026-10-30T02:00:00.000Z',
    session: 'cloud-2',
    destination: 'waiting-blocked/',
    reason: 'plan 123 landing — then retry',
  });
  assert.equal(readCloudHandbacks(second), 2);
  assert.equal(cloudHandbacksExhausted(second), true);
  assert.equal(lastCloudHandbackReason(second), 'plan 123 landing — then retry');
  assert.match(second, /cloud-2 waiting-blocked\/ — plan 123 landing/);
  assert.match(second, /landBounces: 5/);
  const reset = resetCloudHandbacks(second);
  assert.equal(readCloudHandbacks(reset), 0);
  assert.equal(lastCloudHandbackReason(reset), 'plan 123 landing — then retry');
  assert.equal(resetCloudHandbacks(reset), reset);
  const windows = recordCloudHandback((first + '\n## Later\nBody.\n').replace(/\n/g, '\r\n'), {
    at: 'now',
    session: 's',
    destination: 'ready/',
    reason: 'why',
  });
  assert.equal(lastCloudHandbackReason(windows), 'why');
  assert.equal(windows.replace(/\r\n/g, '').includes('\n'), false);
});

test('5529: fenced hand-back example is ignored for reading and appending', () => {
  const example = '```md\n## Cloud hand-backs\n- example — fake reason\n```\n';
  const body =
    planText({}) +
    '\n' +
    example +
    '\n## Cloud hand-backs\n\n- earlier cloud ready/ — real reason\n\n## Later\nUnchanged.\n';
  assert.equal(lastCloudHandbackReason(body), 'real reason');
  const updated = recordCloudHandback(body, {
    at: 'now',
    session: 'cloud',
    destination: 'ready/',
    reason: 'new real reason',
  });
  assert.ok(updated.includes(example));
  assert.match(updated, /real reason\n- now cloud ready\/ — new real reason\n\n## Later/);
  assert.equal(lastCloudHandbackReason(updated), 'new real reason');
});

// plan 6244 T2: the local-leg door's stamp and the per-cycle reset are inverses.
test('6244: resetCloudLandState undoes the local-leg stamp and only that', () => {
  const base = planText({ cloudExec: 'true', extraFm: ['cloudEnv: trusted'], body: 'work' });
  const stamped = stampLocalLeg(base, 'finish on the operator machine');
  assert.match(stamped, /^cloudExec: false$/m);
  assert.match(stamped, /^cloudExecRestore: true$/m);
  assert.equal(resetCloudLandState(stamped), base);
  const plainFalse = planText({ extraFm: ['cloudEnv: trusted'] });
  assert.equal(resetCloudLandState(plainFalse), plainFalse);
});

// plan 6713: a data pass's proven-progress hand-back to ready/ leaves the count unchanged; the
// proof is an injected git reader and fails closed on every missing fact or error.
import { cloudHandbackProgress } from './cloud-land-lib.mjs';

// The prior tip a hand-back would compare against, read through the progress front door.
const lastCloudHandbackTip = (content, branch) =>
  cloudHandbackProgress({ content, branch }).priorTip;

const TIP_A = 'a'.repeat(40);
const TIP_B = 'b'.repeat(40);
const BR = 'worktree-9999-x';
const fakeGit = ({ hasCommit = true, isAncestor = true, ownChange = true } = {}) => {
  const calls = [];
  const answer = (v, name, args) => {
    calls.push([name, ...args]);
    if (v instanceof Error) throw v;
    return typeof v === 'function' ? v(...args) : v;
  };
  return {
    calls,
    hasCommit: (...a) => answer(hasCommit, 'hasCommit', a),
    isAncestor: (...a) => answer(isAncestor, 'isAncestor', a),
    ownChange: (...a) => answer(ownChange, 'ownChange', a),
  };
};
const dataPass = (extra = '') => planText({ extraFm: ['spendClass: data-pass'] }) + extra;

test('6713: the old four-key recordCloudHandback call is byte-identical', () => {
  const body = planText({}) + '\n## Cloud hand-backs\n\n- a b ready/ — x\n\n## Later\ny\n';
  const args = { at: 't', session: 's', destination: 'ready/', reason: 'r' };
  const out = recordCloudHandback(body, args);
  // the pre-6713 shape: count +1, one `- <at> <session> <destination> — <reason>` line appended
  assert.equal(readCloudHandbacks(out), 1);
  assert.equal(
    out.replace(/^cloudHandbacks: 1\n/m, ''),
    body.replace('- a b ready/ — x\n', '- a b ready/ — x\n- t s ready/ — r\n'),
  );
  assert.equal(
    recordCloudHandback(body, {
      ...args,
      branch: undefined,
      tip: undefined,
      priorTip: undefined,
      progress: undefined,
    }),
    out,
  );
  // without both a branch and a tip no token is written, whatever else is passed
  assert.equal(recordCloudHandback(body, { ...args, branch: 'worktree-1-x' }), out);
  assert.equal(recordCloudHandback(body, { ...args, tip: TIP_A, priorTip: TIP_B }), out);
});

test('6713: tip and progress line shapes, and the prior tip reads them back', () => {
  const counted = recordCloudHandback(dataPass(), {
    at: 't1',
    session: 's1',
    destination: 'ready/',
    reason: 'handed back',
    branch: BR,
    tip: TIP_A,
  });
  assert.equal(readCloudHandbacks(counted), 1);
  assert.match(counted, new RegExp(`- t1 s1 ready/ ${BR}@${TIP_A} — handed back`));
  assert.equal(lastCloudHandbackTip(counted, BR), TIP_A);
  assert.equal(lastCloudHandbackTip(counted, 'worktree-9999'), null);
  assert.equal(lastCloudHandbackReason(counted), 'handed back');
  const progress = recordCloudHandback(counted, {
    at: 't2',
    session: 's2',
    destination: 'ready/',
    reason: 'more cloud work — remains',
    branch: BR,
    tip: TIP_B,
    priorTip: TIP_A,
    progress: true,
  });
  assert.equal(readCloudHandbacks(progress), 1);
  assert.match(progress, new RegExp(`- t2 s2 ready/ ${BR}@${TIP_B} progress from ${TIP_A} — more`));
  assert.equal(lastCloudHandbackTip(progress, BR), TIP_B);
  assert.equal(lastCloudHandbackReason(progress), 'more cloud work — remains');
  const first = recordCloudHandback(dataPass(), {
    at: 't',
    session: 's',
    destination: 'ready/',
    reason: 'r',
    branch: BR,
    tip: TIP_A,
    progress: true,
  });
  assert.equal(readCloudHandbacks(first), 0);
  assert.match(first, new RegExp(`${BR}@${TIP_A} progress from origin/master — r`));
  // progress without a tip cannot be recorded against anything, so it counts
  const noTip = recordCloudHandback(dataPass(), {
    at: 't',
    session: 's',
    destination: 'ready/',
    reason: 'r',
    progress: true,
  });
  assert.equal(readCloudHandbacks(noTip), 1);
  assert.match(noTip, /- t s ready\/ — r\n$/);
  // a reason-looking sha after ` — ` is never read as a tip
  const tricky = dataPass(`\n## Cloud hand-backs\n\n- t s ready/ — see ${BR}@${TIP_B}\n`);
  assert.equal(lastCloudHandbackTip(tricky, BR), null);
});

test('6713 / 8457 D4: cloudHandbackProgress — the passing arms', () => {
  const g1 = fakeGit();
  assert.deepEqual(
    cloudHandbackProgress({
      content: dataPass(),
      target: 'ready',
      branch: BR,
      tip: TIP_A,
      git: g1,
    }),
    { progress: true, priorTip: null },
  );
  assert.deepEqual(g1.calls.at(-1), ['ownChange', TIP_A, null]);
  const withPrior = dataPass(`\n## Cloud hand-backs\n\n- t s ready/ ${BR}@${TIP_A} — r\n`);
  const g2 = fakeGit();
  assert.deepEqual(
    cloudHandbackProgress({ content: withPrior, target: 'ready', branch: BR, tip: TIP_B, git: g2 }),
    { progress: true, priorTip: TIP_A },
  );
  assert.deepEqual(g2.calls.slice(1), [
    ['isAncestor', TIP_A, TIP_B],
    ['ownChange', TIP_B, TIP_A],
  ]);
  // plan 8457 D2: the proof no longer asks for a data pass. D4: earlier lines that recorded no tip
  // for this branch no longer spoil it; the hand-back is measured from origin/master.
  for (const content of [
    planText({ extraFm: ['spendClass: code-change'] }),
    planText({}),
    dataPass('\n## Cloud hand-backs\n\n- t s ready/ — r\n'),
    dataPass(`\n## Cloud hand-backs\n\n- t s ready/ worktree-1-y@${TIP_A} — r\n`),
  ]) {
    const g = fakeGit();
    assert.deepEqual(
      cloudHandbackProgress({ content, target: 'ready', branch: BR, tip: TIP_B, git: g }),
      { progress: true, priorTip: null },
    );
    assert.deepEqual(g.calls.at(-1), ['ownChange', TIP_B, null]);
  }
});

test('6713: cloudHandbackProgress fails closed on every arm', () => {
  const withPrior = dataPass(`\n## Cloud hand-backs\n\n- t s ready/ ${BR}@${TIP_A} — r\n`);
  const base = { content: dataPass(), target: 'ready', branch: BR, tip: TIP_B };
  const cases = [
    ['waiting target', { target: 'waiting-blocked' }, fakeGit()],
    ['local leg', { localLeg: 'finish locally' }, fakeGit()],
    ['no branch', { branch: null }, fakeGit()],
    ['no tip', { tip: null }, fakeGit()],
    ['no git reader', {}, null],
    ['tip object missing', {}, fakeGit({ hasCommit: false })],
    ['unchanged tip', { content: withPrior, tip: TIP_A }, fakeGit()],
    ['not a descendant', { content: withPrior }, fakeGit({ isAncestor: false })],
    ['no own change', {}, fakeGit({ ownChange: false })],
    ['git throws', {}, fakeGit({ ownChange: new Error('boom') })],
    ['ancestry throws', { content: withPrior }, fakeGit({ isAncestor: new Error('boom') })],
    ['truthy non-boolean', {}, fakeGit({ ownChange: 'yes' })],
  ];
  for (const [name, over, git] of cases) {
    const r = cloudHandbackProgress({ ...base, git, ...over });
    assert.equal(r.progress, false, name);
  }
  assert.equal(
    cloudHandbackProgress({ ...base, content: withPrior, git: fakeGit({ isAncestor: false }) })
      .priorTip,
    TIP_A,
  );
});

// plan 8457: one function decides whether a cloud hand-back counts (D1, D2), and both writers ask it.
import { judgeCloudHandback, MAX_UNCOUNTED_PROGRESS_HANDBACKS } from './cloud-land-lib.mjs';

const handBack = (content, args, line = {}) => {
  const verdict = judgeCloudHandback({ content, ...args });
  return recordCloudHandback(content, {
    at: 't',
    session: 's',
    destination: `${args.target}/`,
    reason: 'r',
    branch: args.branch,
    tip: args.tip,
    ...verdict,
    ...line,
  });
};

test('8457 D1: a move to any waiting folder and a local leg write their line and leave the count', () => {
  for (const base of [dataPass(), planText({ extraFm: ['cloudHandbacks: 1'] })]) {
    const before = readCloudHandbacks(base);
    for (const target of [
      'waiting-date',
      'waiting-blocked',
      'waiting-operator',
      'waiting-grill',
      'waiting-trip',
    ]) {
      const out = handBack(base, { target });
      assert.equal(readCloudHandbacks(out), before, target);
      assert.match(out, new RegExp(`- t s ${target}/ — r`));
    }
    const leg = handBack(base, {
      target: 'ready',
      localLeg: 'read the walled pages',
      branch: BR,
      tip: TIP_A,
      git: fakeGit({ ownChange: false }),
    });
    assert.equal(readCloudHandbacks(leg), before);
    assert.match(leg, new RegExp(`- t s ready/ ${BR}@${TIP_A} — r`));
  }
});

test('8457 D1: a move to ready/ with nothing new counts, and every failed proof counts', () => {
  const ready = { target: 'ready', branch: BR, tip: TIP_A };
  for (const args of [
    { ...ready, git: fakeGit({ ownChange: false }) },
    { ...ready, git: fakeGit({ ownChange: new Error('boom') }) },
    { ...ready, git: fakeGit({ hasCommit: false }) },
    { target: 'ready', branch: null, tip: null, git: fakeGit() },
    ready,
  ])
    assert.deepEqual(judgeCloudHandback({ content: dataPass(), ...args }), {
      counts: true,
      progress: false,
      priorTip: null,
    });
});

test('8457 D2: only a plan that is not a data pass runs out of uncounted progress hand-backs', () => {
  assert.equal(MAX_UNCOUNTED_PROGRESS_HANDBACKS, 3);
  const sha = (n) => String(n).repeat(40);
  const run = (content, times) => {
    let out = content;
    const counts = [];
    for (let n = 1; n <= times; n++) {
      out = handBack(out, { target: 'ready', branch: BR, tip: sha(n), git: fakeGit() });
      counts.push(readCloudHandbacks(out));
    }
    return { out, counts };
  };
  const codeChange = planText({ extraFm: ['spendClass: code-change'] });
  const { out, counts } = run(codeChange, 5);
  assert.deepEqual(counts, [0, 0, 0, 1, 2]);
  assert.equal(cloudHandbacksExhausted(out), true);
  // the counted ones still say what they were measured from, so the next proof has its anchor
  assert.match(out, new RegExp(`${BR}@${sha(4)} progress from ${sha(3)} — r`));
  assert.deepEqual(run(planText({}), 5).counts, [0, 0, 0, 1, 2], 'no spendClass');
  assert.deepEqual(run(dataPass(), 5).counts, [0, 0, 0, 0, 0]);
  // a reason that merely says "progress from" is no progress line, nor is one from a past cycle
  const words =
    codeChange + '\n## Cloud hand-backs\n\n' + '- t s ready/ — progress from x\n'.repeat(4);
  assert.deepEqual(run(words, 1).counts, [0]);
  assert.deepEqual(run(resetCloudLandState(out), 4).counts, [0, 0, 0, 1]);
});

test('8457 D1: the two waits that closed plan 5912 to the cloud give a count of 0', () => {
  let body = dataPass();
  body = handBack(body, { target: 'waiting-grill' }, { at: '2026-12-13T05:00:00Z' });
  body = handBack(body, { target: 'waiting-blocked' }, { at: '2026-12-20T05:00:00Z' });
  assert.equal(readCloudHandbacks(body), 0);
  assert.equal(cloudHandbacksExhausted(body), false);
  assert.equal((body.match(/^- 2026-12-/gm) ?? []).length, 2);
});

test('8457 D3: a new cycle starts at zero and measures from origin/master again', () => {
  const week = handBack(
    planText({ extraFm: ['heartbeat: 7', 'cloudHandbacks: 1', 'spendClass: data-pass'] }),
    { target: 'ready', branch: BR, tip: TIP_A, git: fakeGit({ ownChange: false }) },
  );
  assert.equal(readCloudHandbacks(week), 2);
  const countOfOne = week.replace('cloudHandbacks: 2', 'cloudHandbacks: 1');
  assert.equal(readCloudHandbacks(countOfOne), 1);
  for (const input of [week, countOfOne, week.replaceAll('\n', '\r\n')]) {
    const reset = resetCloudLandState(input);
    assert.doesNotMatch(reset, /^cloudHandbacks:/m);
    assert.match(reset, /^## Past cloud hand-backs\r?$/m);
    assert.doesNotMatch(reset, /^## Cloud hand-backs/m);
    assert.equal(resetCloudLandState(reset), reset);
    assert.equal(lastCloudHandbackTip(reset, BR), null);
    assert.equal(lastCloudHandbackReason(reset), null);
  }
});

// plan 9608: the return note itself; how a drain hands a plan back is in cloud-builder.test.mjs.
test('applyBuilderReturn stamps the override once, keeps line endings, and refuses a half-named branch', () => {
  const note = Object.fromEntries(BUILDER_RETURN_FIELDS.map(([key]) => [key, `text ${key}`]));
  const input = '---\r\nstage: specced\r\n---\r\n\r\n# P\r\n';
  const facts = { at: '2027-01-01T00:00:00Z', session: 's', note };
  const out = applyBuilderReturn(input, facts);
  assert.doesNotMatch(out, /[^\r]\n/, 'CRLF stays CRLF');
  assert.equal(readFrontmatterScalar(out, 'cloudBuilder'), 'opus');
  assert.match(out, /none pushed/);
  assert.equal(applyBuilderReturn(out, { ...facts, at: 'later' }), out, 'a retry adds nothing');
  const again = applyBuilderReturn(out, { ...facts, note: { ...note, next: 'other' } });
  assert.equal(
    again.match(/^## Cloud builder hand-back/gm).length,
    2,
    'a new return is a new note',
  );
  assert.throws(() => applyBuilderReturn(input, { ...facts, branch: 'b' }), /given together/);
});
