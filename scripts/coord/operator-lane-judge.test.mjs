// New test file justification: operator-lane-judge.mjs is a new module (plan 6032); its parse,
// fail-open, memo and stamp rules have no existing test file to join.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalGateParkLine, readPlanRecord } from './plan-record.mjs';
import { AXIS_TAGS } from './axis-tags.mjs';
import {
  judgePark,
  judgeInstructions,
  judgeRunnerFromEnv,
  isJudgedPark,
  instructionsFingerprint,
  isStampCurrent,
  laneNote,
  laneQuestions,
  makeLaneVerdictMemo,
  readVerdictStamp,
  sessionItems,
  stampVerdict,
} from './operator-lane-judge.mjs';
import { buildNoToolArgs, runNoToolClaudeSync } from './headless-claude.mjs';

const BODY = [
  '---',
  "summary: 'Decide what the emergency list shows.'",
  '---',
  '',
  '# 9000-UI-emergency-rows',
  '',
  '## Grill questions',
  '',
  '1. [axis: product] Keep such rows with "Ring för tider", or drop them?',
  '   Recommend: keep.',
  '2. [axis: policy] Which module holds the helper?',
  '',
].join('\n');
const record = (text = BODY) => readPlanRecord(text, { basename: '9000-UI-emergency-rows.md' });
const reply = (items) => () => ({ ok: true, text: JSON.stringify({ items }) });
const NOW = new Date('2026-11-12T10:00:00Z');

test('laneQuestions: the Blocked-by line for waiting-operator, each grill item with its context', () => {
  const op = laneQuestions(record(), {
    to: 'waiting-operator',
    blockedBy: '[axis: money] spend $300?',
  });
  assert.deepEqual(
    op.map((q) => [q.n, q.axis, q.text]),
    [[1, 'money', 'spend $300?']],
  );
  const grill = laneQuestions(record(), { to: 'waiting-grill' });
  assert.equal(grill.length, 2);
  assert.equal(grill[0].axis, 'product');
  assert.match(grill[0].text, /Ring för tider[\s\S]*Recommend: keep\./);
  assert.deepEqual(laneQuestions(record(), { to: 'waiting-blocked', blockedBy: 'x' }), []);
});

test('judgePark: a parsed reply becomes a judged verdict, one item per question', () => {
  const v = judgePark(record(), {
    to: 'waiting-grill',
    runner: reply([
      { n: 1, verdict: 'operator', reason: 'what users see' },
      { n: 2, verdict: 'SESSION', reason: 'a code-layout fork', option: 'the leaf module' },
    ]),
    model: 'sonnet',
    now: NOW,
  });
  assert.equal(v.status, 'judged');
  assert.equal(v.date, '2026-11-12');
  assert.deepEqual(
    v.items.map((i) => [i.n, i.verdict, i.option]),
    [
      [1, 'operator', null],
      [2, 'session', 'the leaf module'],
    ],
  );
  assert.deepEqual(
    sessionItems(v).map((i) => i.n),
    [2],
  );
});

test('judgePark fails open: no runner, a failed runner, a throw, or an unparseable reply is unjudged', () => {
  const cases = [
    [null, /no judge runner/],
    [() => ({ ok: false, error: 'timed out after 60000ms' }), /timed out/],
    [
      () => {
        throw new Error('spawn ENOENT');
      },
      /spawn ENOENT/,
    ],
    [() => ({ ok: true, text: 'I think it is the operator.' }), /unparseable/],
    [reply([{ n: 1, verdict: 'operator', reason: 'x' }]), /no verdict for question 2/],
    [
      reply([
        { n: 1, verdict: 'maybe' },
        { n: 2, verdict: 'operator' },
      ]),
      /neither operator nor session/,
    ],
  ];
  for (const [runner, rx] of cases) {
    const v = judgePark(record(), { to: 'waiting-grill', runner, now: NOW });
    assert.equal(v.status, 'unjudged');
    assert.match(v.error, rx);
    assert.deepEqual(v.items, []);
  }
});

test('the judge reads the prompt file as its system prompt; the prompt names every axis', () => {
  let seen;
  judgePark(record(), {
    to: 'waiting-operator',
    blockedBy: '[axis: hold] paused',
    runner: (prompt, { systemPrompt }) => {
      seen = { prompt, systemPrompt };
      return { ok: true, text: '{"items":[{"n":1,"verdict":"operator","reason":"r"}]}' };
    },
  });
  assert.equal(seen.systemPrompt, judgeInstructions());
  assert.match(seen.prompt, /^Plan: 9000-UI-emergency-rows$/m);
  assert.match(seen.prompt, /^Summary: Decide what the emergency list shows\.$/m);
  assert.match(seen.prompt, /^1\. \[axis: hold\] paused$/m);
  for (const tag of AXIS_TAGS) assert.match(judgeInstructions(), new RegExp(`- ${tag}:`));
});

test('makeLaneVerdictMemo: one runner call per question set, none after freeze', () => {
  let calls = 0;
  const memo = makeLaneVerdictMemo({
    runner: () => {
      calls++;
      return { ok: true, text: '{"items":[{"n":1,"verdict":"operator","reason":"r"}]}' };
    },
  });
  const opts = { to: 'waiting-operator', blockedBy: '[axis: product] keep?' };
  memo(record(), opts);
  memo(record(), opts);
  assert.equal(calls, 1);
  assert.equal(memo.last.status, 'judged');
  memo.freeze();
  memo(record(), opts);
  assert.equal(calls, 1, 'a cached verdict is reused after freeze');
  memo(record(), { ...opts, blockedBy: '[axis: product] a changed question?' });
  assert.equal(calls, 1, 'a frozen memo never calls the runner again');
  assert.equal(memo.last.status, 'unjudged');
});

test('makeLaneVerdictMemo skips non-operator lanes', () => {
  const memo = makeLaneVerdictMemo({ runner: () => assert.fail('must not be called') });
  assert.equal(memo(record(), { to: 'waiting-blocked', blockedBy: 'plan 1 lands' }), null);
});

// plan 6563: on a plan that declares a gate, only the gate tool's own card park is skipped.
const GATED = [
  BODY.replace('---\n\n#', 'approvalGates: [prices]\n---\n\n#'),
  '## Approval gate prices',
  '',
  'Branch: worktree-9000-UI-emergency-rows',
  'Items: 1',
  '',
].join('\n');
const CARD = approvalGateParkLine('prices', 'worktree-9000-UI-emergency-rows');

test('isJudgedPark: a grill park on a gated plan is judged (the runner is called)', () => {
  let calls = 0;
  const memo = makeLaneVerdictMemo({
    runner: () => {
      calls++;
      return { ok: true, text: '{"items":[{"n":1,"verdict":"operator","reason":"r"}]}' };
    },
  });
  assert.equal(isJudgedPark(record(GATED), 'waiting-grill'), true);
  assert.notEqual(memo(record(GATED), { to: 'waiting-grill' }), null);
  assert.equal(calls, 1);
});

test('isJudgedPark: a waiting-operator park carrying the gate tool line is skipped', () => {
  const memo = makeLaneVerdictMemo({ runner: () => assert.fail('must not be called') });
  assert.equal(isJudgedPark(record(GATED), 'waiting-operator', { blockedBy: CARD }), false);
  assert.equal(memo(record(GATED), { to: 'waiting-operator', blockedBy: CARD }), null);
  // The same line for a gate or branch the body does not name is not the card.
  const other = approvalGateParkLine('prices', 'worktree-other');
  assert.equal(isJudgedPark(record(GATED), 'waiting-operator', { blockedBy: other }), true);
});

test('isJudgedPark: a waiting-operator park with any other question on a gated plan is judged', () => {
  let calls = 0;
  const memo = makeLaneVerdictMemo({
    runner: () => {
      calls++;
      return { ok: true, text: '{"items":[{"n":1,"verdict":"operator","reason":"r"}]}' };
    },
  });
  const opts = { to: 'waiting-operator', blockedBy: '[axis: data-ruling] land the two closures?' };
  assert.equal(isJudgedPark(record(GATED), opts.to, { blockedBy: opts.blockedBy }), true);
  assert.notEqual(memo(record(GATED), opts), null);
  assert.equal(calls, 1);
});

test('isJudgedPark: a resting gated plan (no blockedBy passed) is tested on its stored line', () => {
  const resting = (line) => record(GATED.replace('# 9000', `**Blocked-by:** ${line}\n\n# 9000`));
  assert.equal(isJudgedPark(resting(CARD), 'waiting-operator'), false);
  assert.equal(isJudgedPark(resting('[axis: policy] which rule?'), 'waiting-operator'), true);
  assert.equal(isJudgedPark(resting(CARD), 'waiting-grill'), true);
});

test('stampVerdict writes one section, replaces it on a re-park, and readVerdictStamp reads it back', () => {
  const v = judgePark(record(), {
    to: 'waiting-grill',
    runner: reply([
      { n: 1, verdict: 'operator', reason: 'users' },
      { n: 2, verdict: 'session', reason: 'layout', option: 'leaf' },
    ]),
    model: 'sonnet',
    now: NOW,
  });
  const once = stampVerdict(`${BODY}\n## Later section\n\ntext\n`, v, { mode: 'stamp' });
  assert.match(
    once,
    /## Operator-lane judge\n\n- Verdict: judged — model sonnet, 2026-11-12, mode stamp, lane waiting-grill\//,
  );
  assert.match(once, /- Q2 \[axis: policy\] session — layout \(would pick: leaf\)/);
  assert.match(once, /## Later section\n\ntext/);
  // The two fingerprints and the per-question items have tests of their own below.
  const counts = (body) => {
    const { status, questions, sessionCount, override } = readVerdictStamp(body);
    return { status, questions, sessionCount, override };
  };
  assert.deepEqual(counts(once), {
    status: 'judged',
    questions: 2,
    sessionCount: 1,
    override: false,
  });
  const unjudged = judgePark(record(), { to: 'waiting-grill', runner: null, now: NOW });
  const twice = stampVerdict(once, unjudged, { operatorPark: 'operator said so' });
  assert.equal(twice.match(/## Operator-lane judge/g).length, 1);
  assert.deepEqual(counts(twice), {
    status: 'unjudged',
    questions: 0,
    sessionCount: 0,
    override: true,
  });
  assert.match(twice, /## Later section/);
  assert.equal(readVerdictStamp(BODY), null);
});

test('judgeRunnerFromEnv: off mode or the none seam builds no runner', () => {
  assert.equal(judgeRunnerFromEnv({ mode: 'off' }, {}), null);
  assert.equal(
    judgeRunnerFromEnv({ mode: 'stamp' }, { COORD_OPERATOR_LANE_JUDGE_CMD: 'none' }),
    null,
  );
  assert.equal(
    typeof judgeRunnerFromEnv({ mode: 'stamp', model: 'sonnet', timeoutMs: 1000 }, {}),
    'function',
  );
});

test('buildNoToolArgs: a no-tool one-shot with the system prompt and model, never a permission bypass', () => {
  const args = buildNoToolArgs({ systemPrompt: 'sys', model: 'sonnet' });
  assert.deepEqual(args.slice(0, 5), ['-p', '--output-format', 'json', '--tools', '']);
  assert.ok(args.includes('--no-session-persistence'));
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), [
    '--model',
    'sonnet',
  ]);
  assert.deepEqual(args.slice(-2), ['--system-prompt', 'sys']);
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('--advisor'));
});

test('runNoToolClaudeSync: reads the envelope; a non-zero exit, a timeout or junk output is not ok', () => {
  const dir = mkdtempSync(join(tmpdir(), 'headless-claude-'));
  try {
    const script = (name, src) => {
      const p = join(dir, name);
      writeFileSync(p, src);
      return p;
    };
    const ok = script(
      'ok.mjs',
      'process.stdout.write(JSON.stringify({result:"hi",total_cost_usd:0.01}))',
    );
    assert.deepEqual(runNoToolClaudeSync('q', { command: ok, timeoutMs: 20000 }), {
      ok: true,
      text: 'hi',
      costUsd: 0.01,
    });
    const bad = script('bad.mjs', 'process.stderr.write("nope"); process.exit(4)');
    assert.match(
      runNoToolClaudeSync('q', { command: bad, timeoutMs: 20000 }).error,
      /exit 4: nope/,
    );
    const junk = script('junk.mjs', 'process.stdout.write("not json")');
    assert.match(
      runNoToolClaudeSync('q', { command: junk, timeoutMs: 20000 }).error,
      /not a JSON envelope/,
    );
    const slow = script('slow.mjs', 'setTimeout(() => {}, 10000)');
    assert.match(
      runNoToolClaudeSync('q', { command: slow, timeoutMs: 300 }).error,
      /timed out after 300ms/,
    );
    // A failed call that still prints its envelope (an auth refusal does) reports its text.
    const refused = script(
      'refused.mjs',
      'process.stderr.write("warning only"); process.stdout.write(JSON.stringify({is_error:true,result:"Invalid API key · Fix external API key"})); process.exit(1)',
    );
    assert.match(
      runNoToolClaudeSync('q', { command: refused, timeoutMs: 20000 }).error,
      /^exit 1: Invalid API key/,
    );
    const missing = runNoToolClaudeSync('q', {
      command: join(dir, 'no-such-binary'),
      timeoutMs: 2000,
    });
    assert.equal(missing.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runNoToolClaudeSync (plan 8286): the prompt travels on stdin, and a child that never reads it keeps its own error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'headless-claude-stdin-'));
  try {
    const echo = join(dir, 'echo.mjs');
    writeFileSync(
      echo,
      "import { readFileSync } from 'node:fs';\n" +
        "const result = JSON.stringify({ stdin: readFileSync(0, 'utf8'), argv: process.argv.slice(2) });\n" +
        'process.stdout.write(JSON.stringify({ result }));\n',
    );
    const prompt = 'long prompt '.repeat(4000).slice(0, 40000);
    const r = runNoToolClaudeSync(prompt, { command: echo, timeoutMs: 20000 });
    assert.equal(r.ok, true, r.error);
    const seen = JSON.parse(r.text);
    assert.equal(seen.stdin, prompt);
    assert.ok(!seen.argv.some((arg) => arg.includes('long prompt')));

    const refused = join(dir, 'refused.mjs');
    writeFileSync(
      refused,
      'process.stdout.write(JSON.stringify({ is_error: true, result: "Failed to authenticate" }));\n' +
        'process.exit(1);\n',
    );
    assert.equal(
      runNoToolClaudeSync('x'.repeat(1_000_000), { command: refused, timeoutMs: 20000 }).error,
      'exit 1: Failed to authenticate',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('review 6bcee8/1531b0: a judged stamp is current only while the parked questions are unchanged', () => {
  const v = judgePark(record(), {
    to: 'waiting-grill',
    runner: reply([
      { n: 1, verdict: 'operator', reason: 'users' },
      { n: 2, verdict: 'operator', reason: 'rule' },
    ]),
    now: NOW,
  });
  const stamped = stampVerdict(BODY, v, { mode: 'stamp' });
  assert.equal(isStampCurrent(stamped, { to: 'waiting-grill' }), true);
  const edited = stamped.replace(
    'Which module holds the helper?',
    'Which default applies to every chain?',
  );
  assert.equal(isStampCurrent(edited, { to: 'waiting-grill' }), false);
  assert.equal(isStampCurrent(BODY, { to: 'waiting-grill' }), false);
});

test('review 47a20a: backstop refuses a --limit that is not a positive integer', async () => {
  const { backstop } = await import('./operator-lane-judge.mjs');
  for (const bad of ['-1', '0', 'x']) {
    await assert.rejects(() => backstop(['--limit', bad], { root: tmpdir() }), /--limit/);
  }
});

// plan 6244 A4: a local-machine remainder is the session's to route, not an access question.
test('6244: the judge prompt sends a local-session-only remainder to `session` via --local-leg', () => {
  const text = judgeInstructions().replace(/\s+/g, ' ');
  assert.match(
    text,
    /a remainder that needs only a session on the operator's machine, with no step by the operator in person/,
  );
  assert.match(text, /move-plan <id> ready --local-leg/);
  assert.match(
    text,
    /Work that only needs a session running on the operator's machine is not access\./,
  );
});

// ── plan 8304: which login the judge runs on ───────────────────────────────────────────────────

/** Run `fn(command)` with a stub judge script that is removed afterwards. */
function withStubJudge(source, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'judge-login-'));
  try {
    const command = join(dir, 'judge.mjs');
    writeFileSync(command, source);
    return fn(command);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const LOGIN_HOME = join(tmpdir(), 'judge-home');
const LOGIN_CFG = { mode: 'refuse', model: 'sonnet', timeoutMs: 20000, loginFolder: '~/.claude-x' };

/** This process's environment with the judge stub and only the given CLAUDE_CONFIG_DIR. */
function judgeEnv(command, configDir) {
  const { CLAUDE_CONFIG_DIR: _ambient, ...env } = process.env;
  return {
    ...env,
    COORD_OPERATOR_LANE_JUDGE_CMD: command,
    ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
  };
}

test('judgeRunnerFromEnv: the configured login folder is used only when the caller set none and it exists', () => {
  const printsFolder =
    'process.stdout.write(JSON.stringify({ result: process.env.CLAUDE_CONFIG_DIR ?? "none" }))';
  withStubJudge(printsFolder, (command) => {
    const folderSeen = ({ configDir, exists = () => true, loginFolder = '~/.claude-x' }) => {
      const run = judgeRunnerFromEnv({ ...LOGIN_CFG, loginFolder }, judgeEnv(command, configDir), {
        home: LOGIN_HOME,
        exists,
      });
      const r = run('q');
      assert.equal(r.ok, true, r.error);
      return r.text;
    };
    assert.equal(folderSeen({}), join(LOGIN_HOME, '.claude-x'));
    assert.equal(folderSeen({ configDir: '/caller/own' }), '/caller/own');
    assert.equal(folderSeen({ exists: () => false }), 'none');
    assert.equal(folderSeen({ loginFolder: null }), 'none');
  });
});

test('judgeRunnerFromEnv: an expired login is stamped as a setup fault naming the folder, and never stops the move', () => {
  const expired =
    'process.stderr.write("Failed to authenticate: this login reached its time limit and cannot be renewed"); process.exit(1)';
  withStubJudge(expired, (command) => {
    const stampFor = ({ configDir, exists = () => true } = {}) => {
      const runner = judgeRunnerFromEnv(LOGIN_CFG, judgeEnv(command, configDir), {
        home: LOGIN_HOME,
        exists,
      });
      const verdict = judgePark(record(), { to: 'waiting-grill', runner, now: NOW });
      assert.deepEqual(sessionItems(verdict), [], 'an unjudged park hands nothing back');
      const body = stampVerdict(BODY, verdict, { mode: 'refuse' });
      assert.equal(readVerdictStamp(body).status, 'unjudged');
      return body;
    };
    const configured = stampFor();
    assert.match(
      configured,
      /setup fault: the login in ~\/\.claude-x cannot be used: exit 1: Failed/,
    );
    assert.ok(!configured.includes(LOGIN_HOME), 'the full home path is never stamped');
    assert.match(stampFor({ exists: () => false }), /login in ~\/\.claude \(the default folder\)/);
    assert.match(
      stampFor({ configDir: join(LOGIN_HOME, '.claude-own') }),
      /login in ~\/\.claude-own cannot/,
    );
  });
  withStubJudge('process.stderr.write("rate limited"); process.exit(1)', (command) => {
    const run = judgeRunnerFromEnv(LOGIN_CFG, judgeEnv(command), {
      home: LOGIN_HOME,
      exists: () => true,
    });
    const { error } = run('q');
    assert.match(error, /^exit 1: rate limited/);
    assert.doesNotMatch(error, /setup fault/);
  });
});

// ── plan 8627: the instructions a verdict was made under, and which lane fits ──────────────────

const OPERATOR_BOTH = [
  { n: 1, verdict: 'operator', reason: 'a release' },
  { n: 2, verdict: 'operator', reason: 'a hand edit' },
];

test('8627: the project rules follow the general instructions, and change their fingerprint', () => {
  const general = judgeInstructions();
  const withRules = judgeInstructions({ rules: ['The spend line is 7 crowns.', 'Second rule.'] });
  assert.ok(withRules.startsWith(general.trimEnd()));
  assert.match(withRules, /^- The spend line is 7 crowns\.$/m);
  assert.match(withRules, /^- Second rule\.$/m);
  assert.equal(judgeInstructions({ rules: [] }), general);
  assert.match(instructionsFingerprint(general), /^[0-9a-f]{12}$/);
  assert.notEqual(instructionsFingerprint(general), instructionsFingerprint(withRules));
  // A checkout with Windows line ends holds the same instructions.
  assert.equal(
    instructionsFingerprint(general),
    instructionsFingerprint(general.replace(/\n/g, '\r\n')),
  );
});

test('8627: judgePark hands the judge the project rules and never the three lines of the park', () => {
  let seen;
  const rules = ['The spend line is 7 crowns.'];
  const body = BODY.replace(
    '# 9000-UI-emergency-rows\n',
    '# 9000-UI-emergency-rows\n\n## Why this waits for you\n\n**Why it is yours:** SECRET-ARGUMENT\n',
  );
  judgePark(record(body), {
    to: 'waiting-grill',
    rules,
    runner: (prompt, { systemPrompt }) => {
      seen = { prompt, systemPrompt };
      return { ok: true, text: JSON.stringify({ items: OPERATOR_BOTH }) };
    },
  });
  assert.equal(seen.systemPrompt, judgeInstructions({ rules }));
  assert.doesNotMatch(seen.prompt, /SECRET-ARGUMENT/);
});

test('8627: a stamp is current only under the instructions it was made under', () => {
  const rules = ['The spend line is 7 crowns.'];
  const v = judgePark(record(), {
    to: 'waiting-grill',
    rules,
    runner: reply(OPERATOR_BOTH),
    now: NOW,
  });
  const stamped = stampVerdict(BODY, v, { mode: 'refuse' });
  assert.match(stamped, /^- Verdict: judged .*, instructions [0-9a-f]{12}$/m);
  assert.equal(isStampCurrent(stamped, { to: 'waiting-grill', rules }), true);
  assert.equal(isStampCurrent(stamped, { to: 'waiting-grill', rules: ['Another rule.'] }), false);
  // A stamp from before this plan names no instructions: it counts as old.
  const old = stamped.replace(/, instructions [0-9a-f]{12}$/m, '');
  assert.equal(isStampCurrent(old, { to: 'waiting-grill', rules }), false);
});

test('8627: a stamp with an override stays current whatever changed since', () => {
  const v = judgePark(record(), { to: 'waiting-grill', runner: reply(OPERATOR_BOTH), now: NOW });
  const parked = stampVerdict(BODY, v, { mode: 'refuse', operatorPark: 'the operator said so' });
  assert.equal(isStampCurrent(parked, { to: 'waiting-grill', rules: ['A new rule.'] }), true);
  const edited = parked.replace('Which module holds the helper?', 'Which default applies?');
  assert.equal(isStampCurrent(edited, { to: 'waiting-grill' }), true);
  const unjudged = judgePark(record(), { to: 'waiting-grill', runner: null, now: NOW });
  const kept = stampVerdict(BODY, unjudged, { operatorPark: 'the operator said so' });
  assert.equal(isStampCurrent(kept, { to: 'waiting-grill' }), true);
});

test('8627: the lane answer is optional, and a note is given only when the other lane fits', () => {
  const judged = (extra) =>
    judgePark(record(), {
      to: 'waiting-grill',
      runner: () => ({ ok: true, text: JSON.stringify({ ...extra, items: OPERATOR_BOTH }) }),
      now: NOW,
    });
  for (const extra of [{}, { lane: 'somewhere' }, { lane: null }]) {
    const v = judged(extra);
    assert.equal(v.status, 'judged');
    assert.equal(v.fits, null);
    assert.equal(laneNote(v), null);
  }
  assert.equal(laneNote(judged({ lane: 'waiting-grill' })), null);
  assert.match(laneNote(judged({ lane: 'waiting-operator/' })), /waiting-operator\/ fits .*better/);
  assert.equal(laneNote(null), null);
});

test('8627: the acts that keep the operator yes stand before the spend line and the rest', () => {
  const text = judgeInstructions();
  const at = (needle) => {
    const i = text.indexOf(needle);
    assert.ok(i >= 0, needle);
    return i;
  };
  assert.ok(at('a hand edit of curated data') < at('it costs more than the spend line'));
  assert.ok(at('it costs more than the spend line') < at('**Step 3.'));
});
