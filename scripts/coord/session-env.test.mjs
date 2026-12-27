// plan 5364 Finding 2 / S1: the one cloud-session marker contract, pinned as a table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { isCloudSession, isCodexCloudSession } from './session-env.mjs';
import { isCloudLand } from './done-worktree-lib.mjs';
import { pushTriggerEnv } from './land/rebase-sync.mjs';
import { buildRunLog } from './run-log.mjs';

test("isCloudSession: only the literal string 'true' is a cloud session", () => {
  const table = [
    ['true', true],
    ['1', false],
    ['false', false],
    ['0', false],
    ['', false],
    [' true ', false],
    [undefined, false],
  ];
  for (const [value, expected] of table) {
    const env = value === undefined ? {} : { CLAUDE_CODE_REMOTE: value };
    assert.equal(isCloudSession(env), expected, `CLAUDE_CODE_REMOTE=${JSON.stringify(value)}`);
  }
});

test('isCloudSession: defaults to process.env', () => {
  const prior = process.env.CLAUDE_CODE_REMOTE;
  const marker = process.env.VETAPP_CODEX_CLOUD;
  try {
    delete process.env.VETAPP_CODEX_CLOUD;
    process.env.CLAUDE_CODE_REMOTE = 'true';
    assert.equal(isCloudSession(), true);
    delete process.env.CLAUDE_CODE_REMOTE;
    assert.equal(isCloudSession(), false);
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_CODE_REMOTE;
    else process.env.CLAUDE_CODE_REMOTE = prior;
    if (marker === undefined) delete process.env.VETAPP_CODEX_CLOUD;
    else process.env.VETAPP_CODEX_CLOUD = marker;
  }
});

test('only the configured marker adds cloud protections, never a local Codex identity', () => {
  for (const value of [undefined, '', 'true', 'vetapp', 'vetapp-v2 ', 'VETAPP-V2']) {
    const env = { CODEX_THREAD_ID: 'local', VETAPP_CODEX_CLOUD: value };
    assert.equal(isCloudSession(env), false);
    assert.equal(isCloudLand(env), false);
    assert.equal(pushTriggerEnv('session', env).PREPUSH_TRIGGER, 'session');
  }
  const env = { VETAPP_CODEX_CLOUD: 'vetapp-v2' };
  assert.equal(isCodexCloudSession(env), true);
  assert.equal(isCloudLand(env), true);
  assert.equal(pushTriggerEnv('session', env).PREPUSH_TRIGGER, 'cloud');
  assert.equal(isCloudSession({ ...env, CLAUDE_CODE_REMOTE: 'false' }), true);
  assert.equal(isCodexCloudSession({ CLAUDE_CODE_REMOTE: 'true' }), false);
  const { record } = buildRunLog(
    { routine: 'manual', subject: 'test' },
    { ...env, CODEX_THREAD_ID: 'native', CODEX_SESSION_ID: 'shared' },
  );
  assert.equal(record.sessionId, 'native');
});

test('foreground child inherits the restriction and cannot record an approval', () => {
  const env = { ...process.env, VETAPP_CODEX_CLOUD: 'vetapp-v2' };
  delete env.CLAUDE_CODE_REMOTE;
  delete env.CODEX_THREAD_ID;
  const result = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { isCloudSession } from './session-env.mjs';
    import { main } from './approval-gate.mjs';
    import assert from 'node:assert/strict';
    assert.equal(isCloudSession(), true);
    await assert.rejects(main(['record','1000','--gate','probe','--approve-recommended'],
      { run: () => assert.fail('attempted git operation') }), /REMOTE_RECORD_REFUSED/);
    console.log('restricted');
  `,
    ],
    { env, cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8' },
  );
  assert.equal(result.trim(), 'restricted');
});
