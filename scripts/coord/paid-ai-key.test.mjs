// New test file justification: name-paired coverage of the paid AI key decision (plan 8995).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubGitRepoSelectors } from './child-env.mjs';
import { fixture, imported } from '../test-helpers/plan-store-ref-fixtures.mjs';
import { checkRun, finishRun, main, scopeOfArgs, startRun, TOKEN_ENV } from './paid-ai-key.mjs';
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

test('two machines start at once on a real remote: exactly one gets the approval', async () => {
  const f = fixture({ [planPath('in-progress')]: withGrant(GRANT) });
  try {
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
      `try { startRun(${JSON.stringify(ask())}, { token, main: () => dir, now: () => ${NOW},` +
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
