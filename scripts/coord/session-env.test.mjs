// plan 5364 Finding 2 / S1: the one cloud-session marker contract, pinned as a table.
import test from 'node:test';
import assert from 'node:assert/strict';

import { isCloudSession } from './session-env.mjs';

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
  try {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    assert.equal(isCloudSession(), true);
    delete process.env.CLAUDE_CODE_REMOTE;
    assert.equal(isCloudSession(), false);
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_CODE_REMOTE;
    else process.env.CLAUDE_CODE_REMOTE = prior;
  }
});
