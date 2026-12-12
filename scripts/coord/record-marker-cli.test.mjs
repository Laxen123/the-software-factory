// scripts/coord/record-marker-cli.test.mjs (plan 3586)
// Justification: record-marker-cli.mjs needs an isolated test of its exported git helper's env precedence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { git } from './record-marker-cli.mjs';
import { makeIsolatedRepo } from '../test-helpers/isolated-plan-repo.mjs';

// plan 5400: the routed (default) record flow reads the origin tip through a tree, builds the write
// as a change map and publishes it with coordWrite. A scratch repo with a real origin stands in
// for MAIN; the hooks are the minimal prepare/mutate pair every family implements.

test('git preserves an explicit caller-supplied env', () => {
  const key = 'plan3586.caller-env';
  const value = 'caller-wins';
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: value,
  };

  assert.equal(git(['config', '--get', key], { env }).trim(), value);
});
