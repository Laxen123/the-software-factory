// scripts/coord/cloud-builder.test.mjs — name-pair of cloud-builder.mjs (plan 9608): which cloud
// drain builds a plan, who may claim it, and how a Sonnet drain hands it back.
import { scrubGitRepoSelectors } from './child-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COORD_SPINE_PATHS } from './claude-lane-dispatch.mjs';
import { MUTATION_BANNER_LABEL } from './build-index-lib.mjs';
import {
  applyBuilderReturn,
  cloudHandbacksExhausted,
  dropFromBuilderTrain,
  formatBuilderTrain,
  readBuilderTrain,
  resetCloudLandState,
} from './cloud-land-lib.mjs';
import {
  CLOUD_BUILDER_POLICY_REL,
  NO_BUILDER_POLICY,
  builderClaimRefusal,
  builderEnforced,
  builderOfModel,
  decideCloudBuilder,
  parseCloudBuilderPolicy,
  readCloudBuilderPolicyAt,
  returnedTrainRefusal,
  runBuilderReturn,
  trainBuilder,
} from './cloud-builder.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

scrubGitRepoSelectors();
const mkdtempSync = trackedMkdtempSync();

const NOTES = '## Execution notes for the drain\n\n- E1. Do the thing.';
const OFF = { configured: true, split: false, opusCategories: ['DQ'] };
const ON = { ...OFF, split: true };
const TIP = 'a'.repeat(40);

function plan({ fm = [], seed = 'NO', body = NOTES } = {}) {
  const banner = seed ? `> 🟩 **${MUTATION_BANNER_LABEL}: ${seed}** — test.` : '';
  const spend = fm.some((l) => l.startsWith('spendClass:')) ? [] : ['spendClass: code-change'];
  return [
    '---',
    'stage: specced',
    ...spend,
    ...fm,
    '---',
    '',
    '# A plan',
    '',
    banner,
    '',
    body,
    '',
  ].join('\n');
}
const decide = (o, basename = '9001-Infra-x.md', policy = ON) =>
  decideCloudBuilder({ content: plan(o), basename, policy });

// ─── the decision ───────────────────────────────────────────────────────────

test('a plan with execution notes and a NO banner goes to Sonnet, whatever legacy lane name it has', () => {
  assert.equal(decide({}).builder, 'sonnet');
  assert.equal(decide({ fm: ['execModel: claude'] }).builder, 'sonnet');
});

test('everything else stays with Opus, and says why', () => {
  const cases = [
    [{ body: 'No notes.' }, 'orchestrator-held'],
    [{ seed: 'YES' }, 'protected-data'],
    [{ seed: 'MAYBE' }, 'protected-data'],
    [{ seed: '' }, 'protected-data'],
    [{ fm: ['spendClass: data-pass'] }, 'protected-data'],
    // Every spec pass stamps it, so a plan that does not say is not one whose calls are settled.
    [{ fm: ['spendClass:'] }, 'protected-data'],
    [{ fm: ['execModel: sol'] }, 'other-lane'],
    [{ fm: ['execModel: gpt-typo'] }, 'lane-unreadable'],
    [{ fm: ['cloudBuilder: opus'] }, 'returned'],
    [{ fm: ['cloudBuilder: sonet'] }, 'override-unreadable'],
    // The key can only keep a plan with Opus. It never makes a Sonnet plan.
    [{ fm: ['cloudBuilder: sonnet'] }, 'override-unreadable'],
    ...COORD_SPINE_PATHS.map((p) => [{ body: `${NOTES}\n- edits \`${p}\`` }, 'orchestrator-held']),
  ];
  for (const [o, code] of cases) {
    const got = decide(o);
    assert.deepEqual([got.builder, got.code], ['opus', code], JSON.stringify(o));
    assert.ok(got.reason.length > 5);
  }
});

test('a category the project calls protected data stays with Opus; without that policy it does not', () => {
  assert.equal(decide({}, '9001-DQ-x.md').code, 'protected-data');
  assert.equal(decide({}, '9001-FABLE-DQ-x.md').code, 'protected-data');
  assert.equal(decide({}, '9001-DQ-x.md', NO_BUILDER_POLICY).builder, 'sonnet');
});

test('a complete land-only hand-off goes to Opus; the carrier alone does not change the answer', () => {
  const fm = ['landCloudExec: true', 'adoptBranch: worktree-9001-Infra-x'];
  assert.equal(decide({ fm, body: `${NOTES}\n\n## Cloud-land hand-off 2027` }).code, 'land-only');
  assert.equal(decide({ fm }).builder, 'sonnet');
});

// ─── the policy and the switch ──────────────────────────────────────────────

test('no table, or a table without the switch, routes nothing; a broken one throws', () => {
  assert.equal(parseCloudBuilderPolicy(null), NO_BUILDER_POLICY);
  assert.equal(parseCloudBuilderPolicy('{"roles":{}}'), NO_BUILDER_POLICY);
  assert.deepEqual(parseCloudBuilderPolicy('{"cloudBuilderSplit":true}'), {
    configured: true,
    split: true,
    opusCategories: [],
  });
  for (const bad of [
    '{',
    '{"cloudBuilderSplit":"true"}',
    '{"cloudBuilderSplit":false,"cloudBuilderOpusCategories":"DQ"}',
  ])
    assert.throws(() => parseCloudBuilderPolicy(bad), /cloud-builder: scripts\/routine-master/);
});

test('the policy is read at the named commit, not from the working tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'builder-policy-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  g('commit', '-q', '--allow-empty', '-m', 'empty');
  const before = g('rev-parse', 'HEAD');
  mkdirSync(join(dir, 'scripts'));
  const write = (split) =>
    writeFileSync(
      join(dir, CLOUD_BUILDER_POLICY_REL),
      JSON.stringify({ cloudBuilderSplit: split }),
    );
  write(true);
  g('add', '-A');
  g('commit', '-q', '-m', 'on');
  write(false);
  assert.equal(readCloudBuilderPolicyAt(dir, before), NO_BUILDER_POLICY);
  assert.equal(readCloudBuilderPolicyAt(dir, 'HEAD').split, true);
  assert.throws(() => readCloudBuilderPolicyAt(dir, 'f'.repeat(40)));
});

test('the Sonnet selector always filters, the Opus one only when the switch is on', () => {
  assert.equal(builderEnforced('opus', OFF), false);
  assert.equal(builderEnforced('opus', ON), true);
  assert.equal(builderEnforced('sonnet', OFF), true);
  assert.equal(builderEnforced(null, ON), false);
  assert.throws(() => builderEnforced('haiku', ON), /unknown builder/);
  assert.equal(trainBuilder(['sonnet', 'sonnet']), 'sonnet');
  assert.equal(trainBuilder(['sonnet', 'opus']), 'mixed');
});

// ─── the claim ──────────────────────────────────────────────────────────────

const SONNET_PLAN = { id: '9001', content: plan(), basename: '9001-Infra-x.md' };
const OPUS_PLAN = { id: '9002', content: plan({ body: 'x' }), basename: '9002-Infra-y.md' };
const claim = (o) =>
  builderClaimRefusal({
    cmd: 'acquire',
    dispatchMode: 'cloud-drain',
    modelId: 'claude-opus-5-6',
    policy: ON,
    plans: [OPUS_PLAN],
    codexCloud: false,
    ...o,
  });

test('builderOfModel reads the family from a model id and nothing else', () => {
  assert.equal(builderOfModel('claude-opus-5-6'), 'opus');
  assert.equal(builderOfModel('claude-sonnet-5-6[1m]'), 'sonnet');
  assert.equal(builderOfModel('anthropic.claude-sonnet-5-6'), 'sonnet');
  assert.equal(builderOfModel('Claude Sonnet 5.6'), 'sonnet', 'the flag is free text');
  assert.equal(builderOfModel('opus'), 'opus');
  for (const other of [
    'claude-fable-5-2',
    'gpt-6.3-astra',
    'unlabeled',
    'opus or sonnet',
    undefined,
  ])
    assert.equal(builderOfModel(other), null, String(other));
});

test('with the switch on, each cloud drain claims only its own plans', () => {
  assert.equal(claim(), null);
  assert.equal(claim({ modelId: 'claude-sonnet-5-6', plans: [SONNET_PLAN] }), null);
  assert.match(claim({ plans: [SONNET_PLAN] }), /plan 9001 is built by the Sonnet drains/);
  assert.match(claim({ modelId: 'claude-sonnet-5-6' }), /plan 9002 is built by the Opus drains/);
  assert.match(claim({ modelId: 'unlabeled' }), /names neither an Opus nor a Sonnet model/);
});

test('with the switch off, Opus claims everything and a Sonnet trial only its own', () => {
  assert.equal(claim({ policy: OFF, plans: [SONNET_PLAN] }), null);
  assert.equal(claim({ policy: OFF, modelId: 'unlabeled' }), null);
  assert.match(claim({ policy: OFF, modelId: 'claude-sonnet-5-6' }), /Opus drains/);
});

test('local claims, the Codex Cloud pilot and a project without builders are not judged', () => {
  const plans = [SONNET_PLAN];
  for (const dispatchMode of ['interactive', 'local-drain-inline', 'orchestrate-worker'])
    assert.equal(claim({ dispatchMode, plans }), null);
  // The pilot is known by its marker alone. Without it the pilot does not start (verifyHost), so
  // another session that names such a model is an unknown model.
  assert.equal(claim({ codexCloud: true, modelId: 'gpt-6.3-astra', plans }), null);
  assert.match(claim({ modelId: 'gpt-6.3-astra', plans }), /names neither an Opus nor a Sonnet/);
  assert.equal(claim({ policy: NO_BUILDER_POLICY, plans }), null);
});

test('a train that spans both builders is refused with its slug, its members and the board pass', () => {
  const text = claim({ cmd: 'batch', slug: 'batch-x', plans: [SONNET_PLAN, OPUS_PLAN] });
  assert.match(text, /train batch-x spans both/);
  assert.match(text, /9001 Sonnet, 9002 Opus/);
  assert.match(text, /board pass/);
});

// ─── the return ─────────────────────────────────────────────────────────────

const NOTE = {
  reason: 'The notes name no column for it.',
  done: 'E1',
  decisions: 'none',
  tests: 'x.test.mjs green',
  review: 'not started',
  next: 'choose the column',
};

test('the returned-train line round-trips, and a line that cannot be read holds the plan', () => {
  const unit = { slug: 'batch-a', members: ['9001', '9002'], branch: 'worktree-batch-a', tip: TIP };
  const raw = formatBuilderTrain(unit);
  assert.deepEqual(readBuilderTrain(plan({ fm: [`cloudBuilderTrain: ${raw}`] })), { raw, ...unit });
  assert.equal(readBuilderTrain(plan({ fm: ['cloudBuilderTrain: junk'] })).invalid, true);
  for (const empty of ['cloudBuilderTrain:', "cloudBuilderTrain: ''"])
    assert.equal(readBuilderTrain(plan({ fm: [empty] })).invalid, true, empty);
  assert.equal(readBuilderTrain(plan()), null);
  assert.throws(() => formatBuilderTrain({ ...unit, members: ['9001'] }), /two member ids/);
});

test('a returned train is claimed whole, under its slug, or not at all', () => {
  const raw = `batch-a 9001,9002 worktree-batch-a@${TIP}`;
  const member = (id, line = raw) => ({
    id,
    content: plan({ fm: [`cloudBuilderTrain: ${line}`] }),
  });
  const both = [member('9001'), member('9002')];
  const batch = (o) => returnedTrainRefusal({ cmd: 'batch', slug: 'batch-a', plans: both, ...o });
  assert.equal(batch(), null);
  assert.equal(returnedTrainRefusal({ cmd: 'acquire', plans: [SONNET_PLAN] }), null);
  assert.match(
    returnedTrainRefusal({ cmd: 'acquire', plans: [member('9001')] }),
    /batch 9001 9002 --slug batch-a/,
  );
  assert.match(batch({ plans: [member('9001')] }), /whole or not at all/);
  assert.match(batch({ slug: 'batch-b' }), /whole or not at all/);
  assert.match(batch({ plans: [...both, SONNET_PLAN] }), /whole or not at all/);
  const stale = member('9002', `batch-a 9001,9002 worktree-batch-a@${'b'.repeat(40)}`);
  assert.match(batch({ plans: [member('9001'), stale] }), /whole or not at all/);
  assert.match(batch({ plans: [member('9001', 'junk'), member('9002')] }), /cannot be read/);
});

test('a derailed member leaves the line of the others, and a last member has none', () => {
  const text = (ids) => plan({ fm: [`cloudBuilderTrain: batch-a ${ids} worktree-batch-a@${TIP}`] });
  const left = dropFromBuilderTrain(text('1001,1002,1003'), '1002', '1001');
  assert.deepEqual(readBuilderTrain(left).members, ['1001', '1003']);
  assert.equal(
    readBuilderTrain(dropFromBuilderTrain(text('1001,1002,1003'), '1002', '1002')),
    null,
  );
  assert.equal(readBuilderTrain(dropFromBuilderTrain(text('1001,1002'), '1002', '1001')), null);
});

// A store, its claims and origin, in memory. `fail` names one op call to break once.
function world({ ids = ['9001'], tips = {}, adopt = true } = {}) {
  const plans = Object.fromEntries(
    ids.map((id) => [id, { text: plan(), folder: 'in-progress', rev: 0 }]),
  );
  const claims = Object.fromEntries(ids.map((id) => [id, { held: true, me: true, sha: `c${id}` }]));
  const calls = [];
  const w = { plans, claims, calls, fail: null };
  const op = (name, fn) => {
    calls.push(name);
    if (w.fail === name) {
      w.fail = null;
      throw new Error(`broken ${name}`);
    }
    return fn();
  };
  w.ops = {
    status: (id) => ({
      held: claims[id].held,
      youAreHolder: claims[id].held && claims[id].me,
      sha: claims[id].sha,
    }),
    read: (id) => ({ text: plans[id].text, folder: plans[id].folder, baseSha: plans[id].rev }),
    write: (id, text, base) =>
      op(`write ${id}`, () => {
        assert.equal(base, plans[id].rev, 'the edit names the base it was written from');
        Object.assign(plans[id], { text, rev: plans[id].rev + 1 });
      }),
    move: (id, to) =>
      op(`move ${id}`, () => {
        plans[id].folder = to;
        claims[id].sha += '-moved';
        if (adopt && tips[`worktree-${id}-x`])
          plans[id].text = plans[id].text.replace(
            'stage: specced',
            `stage: specced\nadoptBranch: worktree-${id}-x`,
          );
      }),
    remoteTip: (branch) => tips[branch] ?? null,
    release: (id, sha) =>
      op(`release ${id}`, () => {
        assert.equal(sha, claims[id].sha, 'the release names the claim as it is now');
        claims[id].held = false;
      }),
    derail: (id) => op(`derail ${id}`, () => (claims[id].held = false)),
  };
  return w;
}
const ask = (w, o = {}) =>
  runBuilderReturn({ ids: Object.keys(w.plans), session: 's1', at: 'T', note: NOTE, ...o }, w.ops);
const builderOf = (w, id) =>
  decideCloudBuilder({ content: w.plans[id].text, basename: `${id}-Infra-x.md`, policy: ON });

test('a return before any commit writes, moves, checks and releases, in that order', () => {
  const w = world();
  assert.equal(builderOf(w, '9001').builder, 'sonnet');
  const r = ask(w);
  assert.deepEqual(r.ran, ['write 9001', 'move 9001', 'verify 9001', 'release 9001']);
  assert.equal(w.plans['9001'].folder, 'ready');
  assert.equal(builderOf(w, '9001').code, 'returned');
  for (const text of Object.values(NOTE)) assert.ok(w.plans['9001'].text.includes(text));
  assert.ok(w.plans['9001'].text.includes(NOTES), 'the original notes stay');
});

test('a return with pushed work needs the branch at its tip and the adoption pointer', () => {
  const branch = 'worktree-9001-x';
  const good = world({ tips: { [branch]: TIP } });
  assert.equal(ask(good, { branch, tip: TIP }).ok, true);
  assert.match(good.plans['9001'].text, /adoptBranch: worktree-9001-x/);

  const unpushed = world();
  assert.match(ask(unpushed, { branch, tip: TIP }).error, /at nothing/);
  assert.deepEqual(unpushed.calls, [], 'nothing was written');

  const noPointer = world({ tips: { [branch]: TIP }, adopt: false });
  const r = ask(noPointer, { branch, tip: TIP });
  assert.equal(r.failedStep, 'verify 9001');
  assert.equal(noPointer.claims['9001'].held, true, 'the claim is kept until the pointer is right');
});

test('a return on a review finding hands Opus the finding, the branch and the work, and a later one adds its own note', () => {
  const branch = 'worktree-9001-x';
  const tips = { [branch]: TIP };
  const w = world({ tips });
  const review = 'round 2, one open: key ab12cd, x.mjs:10 needs a new column, outside the notes';
  const note = { ...NOTE, done: 'all tasks built and pushed', review };
  assert.equal(ask(w, { branch, tip: TIP, note }).ok, true);
  const { text } = w.plans['9001'];
  assert.ok(text.includes(`- **Review:** ${review}`));
  assert.ok(text.includes(`\`${branch}\` at \`${TIP}\``));
  assert.match(text, /adoptBranch: worktree-9001-x/);
  const claimBy = (modelId) =>
    claim({ modelId, plans: [{ id: '9001', content: text, basename: '9001-Infra-x.md' }] });
  assert.equal(claimBy('claude-opus-5-6'), null);
  assert.match(claimBy('claude-sonnet-5-6'), /a Sonnet drain handed it back/);

  // The same plan, handed back again after more work: the first note stays as history.
  Object.assign(w.claims['9001'], { held: true, me: true });
  w.plans['9001'].folder = 'in-progress';
  tips[branch] = 'b'.repeat(40);
  assert.equal(
    ask(w, { branch, tip: tips[branch], note: { ...note, review: 'round 3' } }).ok,
    true,
  );
  const both = w.plans['9001'].text;
  assert.ok(both.includes(review) && both.includes('- **Review:** round 3'));
});

test('a failed step keeps the claim, and the same call finishes without doing anything twice', () => {
  for (const fail of ['write 9001', 'move 9001', 'release 9001']) {
    const w = world();
    w.fail = fail;
    const first = ask(w);
    assert.deepEqual([first.ok, first.failedStep], [false, fail]);
    assert.equal(w.claims['9001'].held, true);
    assert.equal(ask(w).ok, true, fail);
    assert.equal(w.claims['9001'].held, false);
    assert.equal(w.plans['9001'].text.match(/## Cloud builder hand-back/g).length, 1);
    const done = w.calls.length;
    assert.deepEqual(ask(w), { ok: true, ran: [] });
    assert.equal(w.calls.length, done, 'a third call does nothing');
  }
});

test('a claim of another session is never touched', () => {
  const w = world();
  w.claims['9001'].me = false;
  assert.match(ask(w).error, /claimed by another session/);
  w.claims['9001'].held = false;
  assert.match(ask(w).error, /does not hold/);
  assert.deepEqual(w.calls, []);
  // After our own return the receiver may already hold it: that is done, not a fault.
  const taken = world();
  ask(taken);
  Object.assign(taken.claims['9001'], { held: true, me: false });
  assert.deepEqual(ask(taken), { ok: true, ran: [] });
});

test('an inseparable train goes back as one unit, and nothing is released before all are written', () => {
  const branch = 'worktree-batch-a';
  const o = { trainSlug: 'batch-a', branch, tip: TIP };
  const w = world({ ids: ['9001', '9002'], tips: { [branch]: TIP } });
  w.fail = 'move 9002';
  assert.equal(ask(w, o).failedStep, 'move 9002');
  assert.ok(w.claims['9001'].held && w.claims['9002'].held);
  assert.equal(ask(w, o).ok, true);
  for (const id of ['9001', '9002'])
    assert.deepEqual(readBuilderTrain(w.plans[id].text).members, ['9001', '9002']);
  assert.match(ask(world({ ids: ['9001', '9002'] })).error, /only as a train/);
  assert.match(ask(world(), o).error, /two members/);
});

test('an isolated member leaves the train through derail alone, once', () => {
  const branch = 'worktree-9001-x';
  const w = world({ tips: { [branch]: TIP } });
  const r = ask(w, { branch, tip: TIP, derail: true });
  assert.equal(r.ok, true);
  assert.deepEqual(
    w.calls.filter((c) => /derail|release/.test(c)),
    ['derail 9001'],
  );
});

test('a question for the operator is not a return', () => {
  for (const to of ['waiting-operator', 'waiting-grill', 'archive'])
    assert.match(ask(world(), { to }).error, /not a return lane/);
});

test('a new cycle clears the return and keeps its note as history; two empty hand-backs still go local', () => {
  const train = `batch-a 9001,9002 worktree-batch-a@${TIP}`;
  const back = applyBuilderReturn(plan(), {
    at: 'T',
    session: 's',
    note: NOTE,
    branch: 'worktree-batch-a',
    tip: TIP,
    train,
  });
  const next = resetCloudLandState(back);
  assert.doesNotMatch(next, /^cloudBuilder/m);
  assert.match(next, /^## Past cloud builder hand-back T$/m);
  assert.equal(decideCloudBuilder({ content: next, policy: ON }).builder, 'sonnet');
  const counted = back.replace('stage: specced', 'stage: specced\ncloudHandbacks: 2');
  assert.equal(cloudHandbacksExhausted(counted), true);
});

test('a note without all six texts is refused before anything is written', () => {
  const w = world();
  assert.match(ask(w, { note: { ...NOTE, decisions: ' ' } }).error, /lacks decisions/);
  assert.deepEqual(w.calls, []);
});
