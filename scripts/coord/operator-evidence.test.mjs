// New test file justification: name-paired coverage of the proof that the operator asked (plan 8995).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { operatorEvidence } from './operator-evidence.mjs';

const temp = trackedMkdtempSync();
const SESSION = 'session-1';
const SAID = 'use the home key for plan 1000';
const LOCAL = Object.freeze({ CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SESSION_ID: SESSION });
const TYPED = Object.freeze({
  type: 'user',
  promptSource: 'typed',
  sessionId: SESSION,
  isSidechain: false,
  entrypoint: 'cli',
  timestamp: '2026-12-26T10:00:00.000Z',
  uuid: 'abcdef12-0000',
  message: { role: 'user', content: `Yes, please ${SAID}, today only.` },
});
const NO_TERMINAL = { stdin: {}, stdout: {} };

function homeWith(rows, session = SESSION) {
  const home = temp(join(tmpdir(), 'operator-evidence-'));
  const dir = join(home, '.claude', 'projects', '-some-project');
  mkdirSync(dir, { recursive: true });
  const lines = rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row)));
  writeFileSync(join(dir, `${session}.jsonl`), lines.join('\n'));
  return home;
}
const evidence = ({ said = SAID, env = LOCAL, rows = [TYPED], ...more } = {}) =>
  operatorEvidence(
    { said, plan: '1000', names: ['anthropic:ANTHROPIC_API_KEY_HOME'] },
    { env, home: homeWith(rows), ...NO_TERMINAL, ...more },
  );

test("the operator's own typed words are the proof, and the record says where they are", async () => {
  const source = await evidence({ rows: ['not json', { type: 'assistant' }, TYPED] });
  assert.match(
    source,
    /^the operator 2026-12-26T10:00:00\.000Z, message abcdef12: use the home key/,
  );
  const parts = { ...TYPED, message: { content: [{ type: 'text', text: SAID }] } };
  assert.match(await evidence({ rows: [parts] }), /message abcdef12/);
  const quoted = 'the "home" key \\ now';
  const row = { ...TYPED, message: { content: quoted } };
  assert.doesNotMatch(await evidence({ rows: [row], said: quoted }), /["\\]/);
});

for (const [what, change] of [
  ['a headless prompt', { promptSource: 'sdk', entrypoint: 'sdk-cli' }],
  ['a scheduled prompt', { promptSource: 'system', origin: { kind: 'task-notification' } }],
  ['a typed mark with a machine origin', { origin: { kind: 'task-notification' } }],
  ['a message with no mark at all', { promptSource: undefined }],
  ["a helper's prompt", { isSidechain: true }],
  ['a note the tool added', { isMeta: true }],
  ['an entry point nobody listed', { entrypoint: 'remote_trigger' }],
  ["another session's message", { sessionId: 'session-2' }],
  ['a tool result', { message: { content: [{ type: 'tool_result', content: SAID }] } }],
  ["the assistant's own words", { type: 'assistant' }],
])
  test(`${what} is no proof`, async () => {
    await assert.rejects(
      evidence({ rows: [{ ...TYPED, ...change }] }),
      /no message that the operator typed/,
    );
  });

for (const [what, asked, pattern] of [
  ['a cloud session', { env: { ...LOCAL, CLAUDE_CODE_REMOTE: 'true' } }, /never in a cloud/],
  ['an odd cloud marker', { env: { ...LOCAL, CLAUDE_CODE_REMOTE: '1' } }, /never in a cloud/],
  [
    'a cloud session id alone',
    { env: { ...LOCAL, CLAUDE_CODE_REMOTE_SESSION_ID: 'x' } },
    /never in a cloud/,
  ],
  ['a build machine', { env: { ...LOCAL, CI: 'true' } }, /never in a cloud/],
  ['a headless session', { env: { ...LOCAL, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' } }, /nothing shows/],
  ['a session that says nothing about itself', { env: {} }, /nothing shows/],
  [
    'a session id that is a path',
    { env: { ...LOCAL, CLAUDE_CODE_SESSION_ID: '../x' } },
    /nothing shows/,
  ],
  [
    'a session with no transcript',
    { env: { ...LOCAL, CLAUDE_CODE_SESSION_ID: 'gone' } },
    /no message/,
  ],
  ['words the operator never wrote', { said: 'use the prod key' }, /no message/],
  ['a bare yes', { said: 'Yes, please' }, /name no key/],
  ['words that hold a key', { said: 'the key is sk-ant-api03-abcdefghijkl' }, /looks like a key/],
  ['no words and no terminal', { said: undefined, env: LOCAL }, /nothing here shows/],
])
  test(`${what} is refused`, async () => {
    const more = 'said' in asked && asked.said === undefined ? { said: undefined } : {};
    const call = operatorEvidence(
      { said: 'said' in asked ? asked.said : SAID, plan: '1000', names: ['anthropic:K'], ...more },
      { env: asked.env ?? LOCAL, home: homeWith([TYPED]), ...NO_TERMINAL },
    );
    await assert.rejects(call, pattern);
  });

test('at a real terminal the operator types the plan number back', async () => {
  const tty = { stdin: { isTTY: true }, stdout: { isTTY: true } };
  const asked = [];
  const answer = (text) => ({
    ...tty,
    env: {},
    ask: async (question) => {
      asked.push(question);
      return text;
    },
  });
  const request = { plan: '1000', names: ['anthropic:ANTHROPIC_API_KEY_HOME'] };
  assert.match(await operatorEvidence(request, answer('1000 ')), /typed in a terminal/);
  assert.match(asked[0], /ANTHROPIC_API_KEY_HOME.*plan 1000/);
  await assert.rejects(operatorEvidence(request, answer('yes')), /no yes was given/);
  await assert.rejects(
    operatorEvidence(request, { ...answer('1000'), stdout: {} }),
    /nothing here shows/,
    'half a terminal is not one',
  );
});
