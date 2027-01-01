// New test file justification: name-paired coverage of the paid AI key decision (plan 8995).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCoordConfig } from './coord-config.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { scrubGitRepoSelectors } from './child-env.mjs';
import { fixture, imported } from '../test-helpers/plan-store-ref-fixtures.mjs';
import {
  checkRun,
  costOfRun,
  DRAIN_WORKER_ENV,
  finishRun,
  main,
  scopeOfArgs,
  startRun,
  TOKEN_ENV,
} from './paid-ai-key.mjs';
import { withPaidAiKeyYes } from './plan-cost-banner.mjs';
import { planStoreWrite, readPlanSnapshot } from './plan-store-ref.mjs';

scrubGitRepoSelectors();

const TOOL = 'backend/scripts/bill-check/score.ts bills';
const KEY = 'anthropic:ANTHROPIC_API_KEY_Z';
const OTHER_KEY = 'openai:OPENAI_API_KEY';
const SCOPE = scopeOfArgs(['bills', '--market', 'SE']);
const NOW = Date.parse('2026-12-26T12:00:00Z');
const UNTIL = Object.freeze({
  text: '2026-12-26T18:00:00Z[Europe/Stockholm]',
  utc: '2026-12-26T18:00:00Z',
  zone: 'Europe/Stockholm',
});
const GRANT = Object.freeze({
  id: '7001-00112233445566aa',
  on: '2026-12-26T09:00:00Z',
  names: [KEY],
  tool: TOOL,
  source: 'the operator, typed in a terminal',
  run: SCOPE,
  until: null,
});
const WINDOW = Object.freeze({ ...GRANT, run: null, until: UNTIL });
const PLAIN = '---\nstage: specced\n---\n# A paid test\n';
const withGrant = (grant) => withPaidAiKeyYes(PLAIN, grant);
const planPath = (lane) => `docs/superpowers/plans/${lane}/7001-Infra-paid.md`;
const token = (letter) => letter.repeat(64);
const ME = { youAreHolder: true, holder: { sessionUuid: 'session-one' } };
const OTHER = { youAreHolder: true, holder: { sessionUuid: 'session-two' } };
const NOT_MINE = { youAreHolder: false, holder: { sessionUuid: 'session-two' } };

/** A plan store in memory: receipts are create-only, exactly as planStoreWrite keeps them. */
function memory({ text = withGrant(GRANT), lane = 'in-progress' } = {}) {
  const state = { text, lane, receipts: {}, claim: ME, now: NOW, tip: 0, publishes: 0 };
  const snapshot = () => {
    const { text: body, lane: folder } = state;
    return {
      source: 'plans',
      sha: `tip-${state.tip}`,
      manifest: { receipts: { ...state.receipts } },
      readPlan: (id) =>
        id === '7001' && body !== null ? { text: body, statusFolder: folder } : null,
    };
  };
  const deps = {
    main: () => '/nowhere',
    now: () => state.now,
    claimStatus: () => state.claim,
    readSnapshot: snapshot,
    publish(_dir, { receipt, mutate }) {
      state.publishes++;
      state.beforePublish?.();
      if (receipt.key in state.receipts)
        throw Object.assign(new Error('differs'), { code: 'receipt-conflict' });
      mutate({ tip: `tip-${state.tip}` });
      state.receipts[receipt.key] = receipt.value;
      state.tip++;
      state.afterPublish?.();
    },
  };
  return { state, deps };
}
const ask = (more = {}) => ({ plan: '7001', tool: TOOL, scope: SCOPE, keys: KEY, ...more });
const start = (m, more, t = token('a')) => startRun(ask(more), { token: t, ...m.deps });
const check = (m, run, t = token('a'), keys = KEY) =>
  checkRun({ plan: '7001', run, keys }, { token: t, ...m.deps });
const refuses = (step, pattern) =>
  assert.throws(step, (e) => {
    assert.equal(e.refusal, true, e.stack);
    assert.match(e.message, pattern);
    return true;
  });

test('one approval starts one run, which may make many calls until it is finished', () => {
  const m = memory();
  const { run, continued } = start(m);
  assert.equal(run, GRANT.id);
  assert.equal(continued, false);
  for (let i = 0; i < 3; i++) assert.equal(check(m, run).ok, true);
  finishRun({ plan: '7001', run }, { token: token('a'), ...m.deps });
  refuses(() => check(m, run), /finished/);
  refuses(() => start(m, {}, token('b')), /that run is finished/);
  refuses(() => start(m, { continues: true }), /that run is finished/);
  assert.ok(!JSON.stringify(m.state.receipts).includes(token('a')), 'only a digest is kept');
});

for (const [what, asked, pattern] of [
  ['another tool', { tool: 'backend/scripts/bill-check/score.ts lines' }, /another tool/],
  ['another run', { scope: scopeOfArgs(['bills', '--market', 'NO']) }, /another run/],
  ['another key', { keys: 'anthropic:ANTHROPIC_API_KEY_HOME' }, /does not name anthropic:/],
  [
    "another vendor's name for a key",
    { keys: 'openai:ANTHROPIC_API_KEY_Z' },
    /not named as vendor/,
  ],
  ['one allowed key and one other', { keys: `${KEY},${OTHER_KEY}` }, /does not name openai:/],
  ['a plan that is not there', { plan: '7002' }, /no plan 7002/],
  ['no plan', { plan: undefined }, /number of the plan/],
  ['an unknown vendor', { keys: 'acme:ACME_KEY' }, /not named as vendor/],
  [
    'a name that does not say it is a key',
    { keys: 'anthropic:ANTHROPIC_WORK' },
    /such as anthropic:ANTHROPIC_API_KEY_HOME/,
  ],
  ['a key value in place of a name', { keys: 'anthropic:sk-ant-secret' }, /not named as vendor/],
  ['no scope', { scope: undefined }, /no readable scope/],
])
  test(`a start with ${what} is refused and writes nothing`, () => {
    const m = memory();
    refuses(() => start(m, asked), pattern);
    assert.equal(m.state.publishes, 0);
  });

for (const [what, change, pattern] of [
  ['no approval', { text: PLAIN }, /carries no approval/],
  ['only an amount', { text: PLAIN.replace('stage', 'paidRunYesUsd: 60\nstage') }, /no approval/],
  [
    'an approval copied from another plan',
    { text: withGrant({ ...GRANT, id: '8001-00112233445566aa' }) },
    /another plan/,
  ],
  [
    'an approval dated later',
    { text: withGrant({ ...GRANT, on: '2026-12-26T12:00:01Z' }) },
    /in the future/,
  ],
  ['an archived plan', { lane: 'archive' }, /closed or parked/],
  ['a parked plan', { lane: 'parked' }, /closed or parked/],
  ['no claim', { claim: { held: false } }, /not claimed/],
  ["another session's claim", { claim: NOT_MINE }, /not claimed/],
  ['a plan still in ready', { lane: 'ready', claim: { held: false } }, /not claimed/],
])
  test(`a plan with ${what} allows nothing`, () => {
    const m = memory();
    Object.assign(m.state, change);
    refuses(() => start(m), pattern);
    assert.equal(m.state.publishes, 0);
  });

test('only the API worker launcher may start before the claim, and it goes on after it', () => {
  const tool = 'scripts/project/pickup-plan-api.mjs';
  const m = memory({ text: withGrant({ ...GRANT, tool }), lane: 'ready' });
  m.state.claim = { held: false };
  const { run } = start(m, { tool });
  assert.equal(check(m, run).ok, true);
  // It moves the plan itself; the claim is taken later, by the worker it starts.
  m.state.lane = 'in-progress';
  assert.equal(check(m, run).ok, true);
  refuses(() => check(m, run, token('b')), /another process/);
  m.state.claim = { held: true, ...NOT_MINE };
  refuses(() => check(m, run), /not claimed/);
});

test('a time window allows repeated runs and ends exactly at the named moment', () => {
  const m = memory({ text: withGrant(WINDOW) });
  const runs = ['a', 'b', 'c'].map((t) => start(m, {}, token(t)).run);
  assert.equal(new Set(runs).size, 3);
  const end = Date.parse(UNTIL.utc);
  m.state.now = end - 1;
  assert.equal(check(m, runs[0]).ok, true);
  assert.equal(start(m, {}, token('d')).ok, true);
  m.state.now = end;
  refuses(() => check(m, runs[0]), /ended at/);
  refuses(() => start(m, {}, token('e')), /ended at/);
});

test('a revoked, replaced or damaged approval stops a run at its next call', () => {
  const m = memory();
  const { run } = start(m);
  m.state.text = PLAIN;
  refuses(() => check(m, run), /carries no approval/);
  m.state.text = withGrant({ ...GRANT, id: '7001-ffffffffffffffff' });
  refuses(() => check(m, run), /replaced/);
  m.state.text = withGrant(GRANT).replace(
    'paidAiKeyYesRun',
    'paidAiKeyYesTool: "x"\npaidAiKeyYesRun',
  );
  refuses(() => check(m, run), /not readable/);
});

test('a run cannot use a key it was not started with, even one the approval names', () => {
  const m = memory({ text: withGrant({ ...GRANT, names: [KEY, OTHER_KEY] }) });
  const { run } = start(m);
  refuses(() => check(m, run, token('a'), OTHER_KEY), /without that key/);
});

test('going on with a run takes its state, and its session or its token', () => {
  const m = memory();
  const { run } = start(m);
  // The same command again, by the same session, from a tool that keeps no unfinished run.
  refuses(() => start(m, {}, token('b')), /another process has used it/);
  // A copied command with the resume flag, in a session that holds the claim but did not start it.
  m.state.claim = OTHER;
  refuses(() => start(m, { continues: true }, token('b')), /another process has used it/);
  refuses(() => check(m, run, token('b')), /belongs to another process/);
  // The session that started it goes on, with the same inputs and keys only.
  m.state.claim = ME;
  assert.deepEqual(start(m, { continues: true }, token('b')).continued, true);
  refuses(
    () => start(m, { continues: true, scope: scopeOfArgs(['x']) }, token('b')),
    /another run/,
  );
});

test('a failed or unclear write leaves the approval used and never says yes', () => {
  const lost = memory();
  lost.state.beforePublish = () => {
    throw new Error('push rejected');
  };
  refuses(() => start(lost), /counts as used/);
  // The write went through and the answer was lost.
  const unclear = memory();
  unclear.state.afterPublish = () => {
    throw new Error('connection reset');
  };
  refuses(() => start(unclear), /counts as used/);
  unclear.state.afterPublish = undefined;
  refuses(() => start(unclear, {}, token('b')), /another process has used it/);
});

test('an approval revoked while the start is being written is not used', () => {
  const m = memory();
  m.state.beforePublish = () => {
    m.state.text = PLAIN;
    m.state.tip++;
  };
  refuses(() => start(m), /carries no approval/);
  assert.deepEqual(m.state.receipts, {});
});

test('what cannot be read from origin is a no', () => {
  const m = memory();
  const { run } = start(m);
  const down = { ...m.deps, readSnapshot: () => assert.fail('offline') };
  refuses(() => startRun(ask(), { token: token('a'), ...down }), /cannot be read/);
  refuses(
    () => checkRun({ plan: '7001', run, keys: KEY }, { token: token('a'), ...down }),
    /cannot be read/,
  );
  const noClaims = { ...m.deps, claimStatus: () => assert.fail('offline') };
  refuses(
    () => startRun(ask(), { token: token('a'), ...noClaims }),
    /claim of plan 7001 cannot be read/,
  );
  const legacy = { ...m.deps, readSnapshot: () => ({ source: 'legacy', readPlan: () => null }) };
  refuses(() => startRun(ask(), { token: token('a'), ...legacy }), /plan store cannot be read/);
});

test('the scope keeps what the run does and leaves out what picks or continues it', () => {
  const leave = ['--key-plan', '--resume!'];
  const base = scopeOfArgs(['run', '--out', 'x']);
  assert.equal(scopeOfArgs(['run', '--key-plan', '9', '--out', 'x', '--resume'], leave), base);
  assert.equal(scopeOfArgs(['run', '--key-plan=9', '--out', 'x'], leave), base);
  assert.notEqual(scopeOfArgs(['run', '--out', 'y'], leave), base);
  assert.notEqual(scopeOfArgs(['run --out', 'x'], leave), base);
});

test('the command answers in one JSON line and never shows the token', () => {
  const m = memory();
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try {
    const args = ['--plan', '7001', '--keys', KEY];
    const env = { [TOKEN_ENV]: token('a') };
    const run = (cmd, ...more) => main([cmd, ...args, ...more], { env, ...m.deps });
    assert.equal(run('start', '--tool', TOOL, '--scope', SCOPE), 0);
    assert.equal(run('check', '--run', GRANT.id), 0);
    assert.equal(run('start', '--tool', TOOL, '--scope', SCOPE), 3);
  } finally {
    console.log = log;
  }
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).ok),
    [true, true, false],
  );
  assert.ok(!lines.join('').includes(token('a')));
});

/** The same start from two clones of one remote at the same moment. `small` replaces the box's own
 *  environment and line. */
async function twoMachines(f, asked, small = null) {
  imported(f);
  const second = join(f.root, 'second');
  execFileSync('git', ['clone', '-q', f.origin, second]);
  for (const [key, value] of [
    ['user.name', 'F'],
    ['user.email', 'f@example.invalid'],
  ])
    execFileSync('git', ['-C', second, 'config', key, value]);
  const here = fileURLToPath(new URL('./paid-ai-key.mjs', import.meta.url));
  const script =
    `import { startRun } from ${JSON.stringify(`file://${here}`)};` +
    `const [dir, token, session] = process.argv.slice(1);` +
    `try { startRun(${JSON.stringify(asked)}, { token, main: () => dir, now: () => ${NOW},` +
    (small
      ? ` env: ${JSON.stringify(small.env)}, rules: () => (${JSON.stringify(small.rules)}),`
      : '') +
    ` claimStatus: () => ({ youAreHolder: true, holder: { sessionUuid: session } }) });` +
    ` console.log('won'); } catch (e) { console.log(e.refusal ? 'refused: ' + e.message : e.stack); }`;
  const go = (dir, letter) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', script, dir, token(letter), `session-${letter}`],
        { env: { ...process.env, HUSKY: '0' } },
      );
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', () => resolve(out));
    });
  const answers = await Promise.all([go(f.dir, 'a'), go(second, 'b')]);
  return { answers, second };
}

test('two machines start at once on a real remote: exactly one gets the approval', async () => {
  const f = fixture({ [planPath('in-progress')]: withGrant(GRANT) });
  try {
    const { answers, second } = await twoMachines(f, ask());
    assert.equal(answers.filter((a) => /^won$/m.test(a)).length, 1, answers.join('\n---\n'));
    assert.equal(
      answers.filter((a) => /refused: .*used/.test(a)).length,
      1,
      answers.join('\n---\n'),
    );

    // Both checkouts read the same one receipt, and a revocation on one stops the other.
    const receipts = readPlanSnapshot(second).manifest.receipts;
    assert.equal(Object.keys(receipts).filter((k) => k.startsWith('paid-ai-key:')).length, 1);
    planStoreWrite(second, {
      tool: 'test',
      message: 'revoke',
      refresh: false,
      mutate: () => ({ [planPath('in-progress')]: PLAIN }),
    });
    const winner = answers[0].includes('won') ? 'a' : 'b';
    const deps = { main: () => f.dir, now: () => NOW, claimStatus: () => ME, token: token(winner) };
    refuses(
      () => checkRun({ plan: '7001', run: GRANT.id, keys: KEY }, deps),
      /carries no approval/,
    );
  } finally {
    f.cleanup();
  }
});

// --- Small jobs (plan 9583) ---------------------------------------------------------------------

const RULES = Object.freeze({
  askAboveUsd: 10,
  websiteKeys: ['ANTHROPIC_API_KEY_SITES'],
  smallJobTools: [TOOL, 'backend/scripts/x.py'],
});
const SITES = 'anthropic:ANTHROPIC_API_KEY_SITES';
/** A plan with no approval. The environment is the test's own: a cloud box sets CLAUDE_CODE_REMOTE. */
function smallJobs({ text = PLAIN, env = {}, rules = RULES } = {}) {
  const m = memory({ text });
  Object.assign(m.deps, { env, rules: () => rules });
  return m;
}
const small = (m, more = {}, t = token('a')) => start(m, { maxUsd: '5', ...more }, t);
const finish = (m, run, more = {}, t = token('a')) =>
  finishRun({ plan: '7001', run, ...more }, { token: t, ...m.deps });
const cost = (m, run, usd) => costOfRun({ plan: '7001', run, usd }, { ...m.deps });
const startsOf = (m) => Object.keys(m.state.receipts).filter((k) => k.startsWith('paid-ai-key:'));

const projectRules = loadCoordConfig(repoRootFrom(fileURLToPath(import.meta.url))).paidAiKey;
const allowedTool = 'backend/scripts/price-question-model-test.mjs';
test('the project allows the listed tool at $5 but refuses it at $10.01', () => {
  const m = smallJobs({ rules: projectRules });
  refuses(() => small(m, { tool: allowedTool, maxUsd: '10.01' }), /\$10\.01 stated .*\$10\.00/);
  assert.equal(m.state.publishes, 0);
  assert.equal(small(m, { tool: allowedTool }).maxUsd, 5);
});

const pipelineDir = 'backend/scripts/price-pipeline'; // project-word-ok: these names must match the tools' exact paid-key requests
const claimsDir = 'backend/scripts/clinic-claims'; // project-word-ok: the decision compares the full script path and subcommand
for (const tool of [
  'backend/scripts/page-reader/read-clinic-batch.py', // project-word-ok: the exact name sent by the batch reader
  `${pipelineDir}/listing-reader.py`,
  `${pipelineDir}/run-pass.py start`,
  `${pipelineDir}/run-pass.py rerun`,
  `${pipelineDir}/thin/prove-prompt-change.py`,
  `${pipelineDir}/thin/repeat-extract.py`,
  `${pipelineDir}/thin/run-thin.py`,
  'backend/scripts/triage-google-ratings.py',
  TOOL,
  'backend/scripts/bill-check/score.ts lines',
  `${claimsDir}/closed-place-test.ts`,
  `${claimsDir}/picture-check-test.ts`,
  `${claimsDir}/polish-test.ts run`,
  `${claimsDir}/polish-test.ts check`,
  'scripts/project/pickup-plan-api.mjs',
]) {
  test(`the project requires a recorded yes for ${tool} even at $5`, () => {
    const m = smallJobs({ rules: projectRules });
    assert.throws(
      () => small(m, { tool }),
      (e) => e.refusal && e.message.endsWith(`this project has no small jobs for ${tool}`),
    );
    assert.deepEqual([m.state.publishes, m.state.receipts], [0, {}]);
    m.state.text = withGrant({ ...GRANT, tool });
    assert.equal(small(m, { tool }).grant, GRANT.id);
  });
}

test('removing a tool closes its next check and an empty list closes new starts', () => {
  const m = smallJobs({ rules: projectRules });
  const { run } = small(m, { tool: allowedTool });
  m.deps.rules = () => ({ ...projectRules, smallJobTools: [TOOL] });
  refuses(() => check(m, run), /no small jobs for backend\/scripts\/price-question-model-test/);
  for (const smallJobTools of [[], undefined]) {
    const closed = smallJobs({ rules: { ...projectRules, smallJobTools } });
    refuses(() => small(closed, { tool: allowedTool }), /no small jobs for/);
    assert.equal(closed.state.publishes, 0);
  }
});

test('a job within the line starts without a yes, and its receipt says what it may cost', () => {
  for (const maxUsd of ['10', '10.00', '0.01', '5']) {
    const m = smallJobs();
    const answer = small(m, { maxUsd });
    assert.match(answer.run, /^7001-small\.[0-9a-f]{12}$/);
    assert.equal(answer.grant, null);
    assert.equal(answer.maxUsd, Number(maxUsd));
    const record = m.state.receipts[`paid-ai-key:${answer.run}`];
    assert.equal(record.maxUsd, Number(maxUsd));
    assert.equal(record.limited, false);
    assert.ok(!('grant' in record));
    assert.equal(check(m, answer.run).ok, true);
    assert.ok(!JSON.stringify([m.state.receipts, answer]).includes(token('a')));
  }
});

const UNREADABLE = withGrant(GRANT).replace(
  'paidAiKeyYesRun',
  'paidAiKeyYesTool: "x"\npaidAiKeyYesRun',
);
for (const [what, asked, change, pattern] of [
  ['a stated cost above the line', { maxUsd: '10.01' }, {}, /\$10\.01 stated .*\$10\.00/],
  ['no stated cost', { maxUsd: undefined }, {}, /^plan 7001 carries no approval[^,]*$/],
  ['a cost of nothing', { maxUsd: '0' }, {}, /not a plain dollar amount/],
  ['a cost that is no plain number', { maxUsd: '1e1' }, {}, /not a plain dollar amount/],
  ['a negative cost', { maxUsd: '-5' }, {}, /not a plain dollar amount/],
  ['an approval that cannot be read', {}, { text: UNREADABLE }, /not readable/],
  ['an archived plan', {}, { lane: 'archive' }, /closed or parked/],
  ['a parked plan', {}, { lane: 'parked' }, /closed or parked/],
  ['no claim', {}, { claim: { held: false } }, /not claimed/],
  ["another session's claim", {}, { claim: NOT_MINE }, /not claimed/],
  ['no plan number', { plan: undefined }, {}, /number of the plan/],
  ["the websites' key", { keys: SITES }, {}, /live websites run on/],
  ["the websites' key beside another", { keys: `${KEY},${SITES}` }, {}, /live websites run on/],
])
  test(`a small job with ${what} is refused and writes nothing`, () => {
    const m = smallJobs();
    Object.assign(m.state, change);
    refuses(() => small(m, asked), pattern);
    assert.deepEqual([m.state.publishes, m.state.receipts], [0, {}]);
  });

for (const [what, env] of [
  ['a Claude cloud session', { CLAUDE_CODE_REMOTE: 'true' }],
  ['a Codex cloud session', { VETAPP_CODEX_CLOUD: 'vetapp-v2' }],
  ['a drain worker', { [DRAIN_WORKER_ENV]: '1' }],
])
  test(`${what} starts no small job, and a recorded yes works there as before`, () => {
    const m = smallJobs({ env });
    refuses(() => small(m), /(cloud session|drain worker) starts no small job/);
    assert.equal(m.state.publishes, 0);
    assert.equal(small(smallJobs({ env, text: withGrant(GRANT) })).grant, GRANT.id);
  });

test('a missing line closes the small route, also for a run under way', () => {
  const closed = { askAboveUsd: 0, websiteKeys: [] };
  refuses(() => small(smallJobs({ rules: closed })), /no small-job line/);
  const m = smallJobs();
  const { run } = small(m);
  m.deps.rules = () => closed;
  refuses(() => check(m, run), /no small-job line/);
  m.deps.rules = () => assert.fail('unreadable');
  refuses(() => check(m, run), /no small-job line/);
});

test('all runs of a plan count together, whatever the tool, the arguments and the key', () => {
  const four = { maxUsd: '4', limited: true };
  const m = smallJobs();
  small(m, four);
  const other = { tool: 'backend/scripts/x.py', scope: scopeOfArgs(['y']), keys: OTHER_KEY };
  small(m, { ...four, ...other }, token('b'));
  refuses(
    () => small(m, { ...four, scope: scopeOfArgs(['z']) }, token('c')),
    /\$8\.00 counted on plan 7001 and \$4\.00 stated .*\$10\.00/,
  );
  // The same command again is a new run and counts again.
  const again = smallJobs();
  small(again, four);
  small(again, four, token('b'));
  refuses(() => small(again, four, token('c')), /\$8\.00 counted/);
  assert.equal(startsOf(again).length, 2);
});

test('a yes that does not cover the run, or is used up, leaves the small route open', () => {
  const m = smallJobs({ text: withGrant(GRANT) });
  const granted = small(m);
  assert.deepEqual([granted.run, granted.maxUsd], [GRANT.id, null]);
  finish(m, granted.run, { costUsd: '3' });
  assert.match(small(m, {}, token('b')).run, /-small\./);
  const other = smallJobs({ text: withGrant({ ...GRANT, tool: 'backend/scripts/other.ts' }) });
  assert.match(small(other).run, /-small\./);
  // A yes taken back does not close a small run that is under way.
  const back = smallJobs({ text: withGrant({ ...GRANT, run: scopeOfArgs(['other']) }) });
  const { run } = small(back);
  back.state.text = PLAIN;
  assert.equal(check(back, run).ok, true);
});

/** The largest whole dollar a next small start on the same receipts may state, or 'unknown'. */
function roomLeft(m) {
  for (let usd = 10; usd > 0; usd--) {
    const copy = smallJobs();
    copy.state.receipts = { ...m.state.receipts };
    try {
      small(copy, { maxUsd: String(usd) }, token('f'));
      return usd;
    } catch (e) {
      if (/is not recorded/.test(e.message)) return 'unknown';
    }
  }
  return 0;
}

test('how each kind of run counts', () => {
  const recorded = smallJobs();
  finish(recorded, small(recorded, { maxUsd: '9' }).run, { costUsd: '2' });
  assert.equal(roomLeft(recorded), 8, 'the recorded cost');
  const more = smallJobs();
  finish(more, small(more, { maxUsd: '1' }).run, { costUsd: '6' });
  assert.equal(roomLeft(more), 4, 'also when it is more than was stated');
  const limited = smallJobs();
  finish(limited, small(limited, { maxUsd: '3', limited: true }).run);
  assert.equal(roomLeft(limited), 7, 'the stated cost of a tool that stops itself');
  const unlimited = smallJobs();
  const { run } = small(unlimited, { maxUsd: '3' });
  assert.equal(roomLeft(unlimited), 'unknown');
  cost(unlimited, run, '1');
  assert.equal(roomLeft(unlimited), 9);

  const yes = smallJobs({ text: withGrant(GRANT) });
  const granted = start(yes).run;
  assert.equal(roomLeft(yes), 'unknown', 'a run on a yes with no cost recorded');
  refuses(
    () => small(yes, {}, token('b')),
    /cost of run (7001-\w+) is not recorded.*paid-ai-key\.mjs cost --plan 7001 --run \1 --usd/,
  );
  cost(yes, granted, '4.001');
  assert.equal(roomLeft(yes), 5, 'its recorded cost, rounded up to a cent');
});

test('a real cost above the line stops the plan: the next start and the next check', () => {
  const m = smallJobs();
  const first = small(m, { maxUsd: '4', limited: true });
  const second = small(m, { maxUsd: '4', limited: true }, token('b'));
  const ended = finish(m, first.run, { costUsd: '12.5' });
  assert.match(ended.note, /\$12\.50 of the \$4\.00 stated/);
  assert.match(ended.note, /\$16\.50 .*above the line.*[Tt]ell the operator/);
  refuses(() => check(m, second.run, token('b')), /\$16\.50, above the line of \$10\.00/);
  refuses(() => small(m, { maxUsd: '0.01' }, token('c')), /\$16\.50 counted/);
});

test('the cost of an earlier run is recorded once, by the session that holds the claim', () => {
  const m = smallJobs();
  const { run } = small(m);
  m.state.claim = NOT_MINE;
  refuses(() => cost(m, run, '1'), /not claimed/);
  // Another session that took the plan over records it, and that closes a run still open.
  m.state.claim = OTHER;
  refuses(() => cost(m, run, 'much'), /not a dollar amount/);
  refuses(() => cost(m, '7001-small.000000000000', '1'), /no such run/);
  const said = cost(m, run, '0');
  assert.match(said.note, /\$0\.00 of the \$5\.00 stated.*\$0\.00 of the \$10\.00/);
  m.state.claim = ME;
  refuses(() => check(m, run), /finished/);
  refuses(() => cost(m, run, '2'), /already recorded.*\$0\.00/);
  refuses(() => finish(m, run, { costUsd: '2' }), /already recorded.*\$0\.00/);
  assert.equal(finish(m, run).ok, true);
  assert.equal(m.state.receipts[`paid-ai-key-cost:${run}`].usd, 0);
});

test('going on with a small run adds nothing, and only its own caller can', () => {
  const m = smallJobs();
  const { run } = small(m, { maxUsd: '8' });
  const on = small(m, { maxUsd: '9', continues: true }, token('b'));
  assert.deepEqual([on.run, on.continued, on.maxUsd], [run, true, 8]);
  // A lower cost stated now holds from now on; the receipt and the sum stay as they were.
  assert.equal(small(m, { maxUsd: '2', continues: true }, token('b')).maxUsd, 2);
  for (const other of [{ scope: scopeOfArgs(['x']) }, { tool: 'backend/scripts/x.py' }])
    refuses(() => small(m, { continues: true, ...other }), /is not recorded/);
  refuses(() => small(m, { continues: true, keys: OTHER_KEY }), /other keys/);
  m.state.claim = OTHER;
  refuses(() => small(m, { continues: true }, token('b')), /is not recorded/);
  assert.equal(startsOf(m).length, 1);
});

test("the websites' key works with a yes that names it", () => {
  const m = smallJobs({ text: withGrant({ ...GRANT, names: [SITES] }) });
  const { run } = small(m, { keys: SITES });
  assert.equal(run, GRANT.id);
  assert.equal(check(m, run, token('a'), SITES).ok, true);
});

test('the command takes the amounts and shows no token', () => {
  const m = smallJobs();
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try {
    const env = { [TOKEN_ENV]: token('a') };
    const deps = { ...m.deps };
    delete deps.env; // the command hands its own on
    const go = (...argv) => main([...argv, '--plan', '7001'], { env, ...deps });
    const starting = ['start', '--tool', TOOL, '--scope', SCOPE, '--keys', KEY, '--max-usd', '5'];
    assert.equal(go(...starting, '--limited'), 0);
    const { run } = JSON.parse(lines[0]);
    assert.equal(m.state.receipts[`paid-ai-key:${run}`].limited, true);
    assert.equal(go('finish', '--run', run, '--cost-usd', '1.25'), 0);
    assert.equal(go('cost', '--run', run, '--usd', '1'), 3);
    env.CLAUDE_CODE_REMOTE = 'true';
    assert.equal(go(...starting), 3);
  } finally {
    console.log = log;
  }
  assert.match(lines[1], /\$1\.25 of the \$5\.00 stated/);
  assert.match(lines[3], /cloud session/);
  assert.ok(!lines.join('').includes(token('a')));
});

test('two machines start a small job at once on a real remote: the line holds', async () => {
  const f = fixture({ [planPath('in-progress')]: PLAIN });
  try {
    const { answers, second } = await twoMachines(f, ask({ maxUsd: '6', limited: true }), {
      env: {},
      rules: RULES,
    });
    assert.equal(answers.filter((a) => /^won$/m.test(a)).length, 1, answers.join('\n---\n'));
    assert.equal(
      answers.filter((a) => /refused: .*\$6\.00 counted/.test(a)).length,
      1,
      answers.join('\n---\n'),
    );
    const { receipts } = readPlanSnapshot(second).manifest;
    assert.equal(Object.keys(receipts).filter((k) => k.startsWith('paid-ai-key:')).length, 1);
  } finally {
    f.cleanup();
  }
});
