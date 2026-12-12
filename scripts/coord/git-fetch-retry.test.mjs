// Justification (writing-tests.md): the name-pair of the new module git-fetch-retry.mjs (plan 6545).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchRetryingRefClash } from './git-fetch-retry.mjs';

const clash = (ref = 'refs/remotes/origin/master') =>
  Object.assign(new Error('Command failed: git fetch'), {
    status: 1,
    stderr: `error: cannot lock ref '${ref}': is at aaa but expected bbb\n`,
  });

function harness(...outcomes) {
  const state = { calls: 0, sleeps: [], retried: [] };
  const run = () => {
    const o = outcomes[state.calls++];
    if (o instanceof Error) throw o;
    return o;
  };
  const opts = {
    waitMs: 7,
    sleep: (ms) => state.sleeps.push(ms),
    onRetry: (e) => state.retried.push(e),
  };
  return { state, run, opts };
}

test('success first time: one call, no sleep', () => {
  const h = harness('ok');
  assert.equal(fetchRetryingRefClash(h.run, h.opts), 'ok');
  assert.equal(h.state.calls, 1);
  assert.deepEqual(h.state.sleeps, []);
  assert.deepEqual(h.state.retried, []);
});

test('ref-lock clash once then success: two calls, one wait, onRetry with the first error', () => {
  const first = clash();
  const h = harness(first, 'second');
  assert.equal(fetchRetryingRefClash(h.run, h.opts), 'second');
  assert.equal(h.state.calls, 2);
  assert.deepEqual(h.state.sleeps, [7]);
  assert.equal(h.state.retried.length, 1);
  assert.equal(h.state.retried[0], first);
});

test('the clash twice: two calls, the SECOND error object is thrown', () => {
  const second = clash();
  const h = harness(clash(), second, 'never');
  assert.throws(
    () => fetchRetryingRefClash(h.run, h.opts),
    (e) => e === second,
  );
  assert.equal(h.state.calls, 2);
  assert.deepEqual(h.state.sleeps, [7]);
});

test('the same wording on another ref is retried', () => {
  const h = harness(clash('refs/remotes/origin/coord/plans'), 'ok');
  assert.equal(fetchRetryingRefClash(h.run, h.opts), 'ok');
  assert.equal(h.state.calls, 2);
});

test("git's other wording (incorrect old value provided) is retried", () => {
  const e = Object.assign(new Error('x'), {
    stderr: 'error: fetching ref refs/remotes/origin/master failed: incorrect old value provided\n',
  });
  const h = harness(e, 'ok');
  assert.equal(fetchRetryingRefClash(h.run, h.opts), 'ok');
  assert.equal(h.state.calls, 2);
});

test('any other error: one call, thrown unchanged, no sleep', () => {
  for (const other of [
    Object.assign(new Error('fatal: unable to access'), { status: 128 }),
    Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
  ]) {
    const h = harness(other, 'never');
    assert.throws(
      () => fetchRetryingRefClash(h.run, h.opts),
      (e) => e === other,
    );
    assert.equal(h.state.calls, 1);
    assert.deepEqual(h.state.sleeps, []);
  }
});
