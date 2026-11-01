// Name-paired test of the genuinely new git-blob-batch module (writing-tests.md § File location and naming).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GIT_MAXBUFFER } from './child-env.mjs';
import { readBlobBuffers } from './git-blob-batch.mjs';

function response(shas, contents) {
  return Buffer.concat(
    shas.map((sha) => {
      const bytes = contents[sha];
      return bytes == null
        ? Buffer.from(`${sha} missing\n`)
        : Buffer.concat([Buffer.from(`${sha} blob ${bytes.length}\n`), bytes, Buffer.from('\n')]);
    }),
  );
}

test('reads ordered raw buffers and missing records in bounded chunks through injected stdin', () => {
  const contents = { a: Buffer.from([255, 0, 10, 128]), b: Buffer.alloc(0), c: Buffer.from('å\n') };
  const calls = [];
  const git = (args, opts) => {
    assert.deepEqual(args, ['cat-file', '--batch']);
    assert.equal(opts.encoding, 'buffer');
    assert.equal(opts.maxBuffer, GIT_MAXBUFFER);
    calls.push(opts.input.toString());
    return response(opts.input.toString().trim().split('\n'), contents);
  };
  assert.deepEqual(readBlobBuffers(git, ['a', 'missing', 'b', 'c', 'a'], { chunk: 2 }), [
    contents.a,
    null,
    contents.b,
    contents.c,
    contents.a,
  ]);
  assert.deepEqual(calls, ['a\nmissing\n', 'b\nc\n', 'a\n']);
  assert.deepEqual(
    readBlobBuffers(() => assert.fail('empty input must not run git'), []),
    [],
  );
});

test('defaults to chunks of 256 blobs', () => {
  const counts = [];
  const shas = Array.from({ length: 513 }, (_, i) => `sha${i}`);
  const result = readBlobBuffers((_args, { input }) => {
    const batch = input.toString().trim().split('\n');
    counts.push(batch.length);
    return response(batch, {});
  }, shas);
  assert.deepEqual(counts, [256, 256, 1]);
  assert.deepEqual(result, Array(513).fill(null));
});

test('halves overflowing chunks and retries without losing or duplicating blobs', () => {
  const calls = [];
  const contents = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((s) => [s, Buffer.from(s)]));
  const git = (_args, { input }) => {
    const shas = input.toString().trim().split('\n');
    calls.push(shas);
    if (shas.length > 1) throw Object.assign(new Error('full'), { code: 'ENOBUFS' });
    return response(shas, contents);
  };
  assert.deepEqual(
    readBlobBuffers(git, Object.keys(contents), { chunk: 5 }),
    Object.values(contents),
  );
  assert.deepEqual(calls, [
    ['a', 'b', 'c', 'd', 'e'],
    ['a', 'b'],
    ['a'],
    ['b'],
    ['c'],
    ['d'],
    ['e'],
  ]);
});

test('single-blob overflow names the sha and other runner errors propagate', () => {
  const overflow = Object.assign(new Error('full'), { code: 'ENOBUFS' });
  assert.throws(
    () =>
      readBlobBuffers(() => {
        throw overflow;
      }, ['large-sha']),
    (error) => /large-sha/.test(error.message) && error.cause === overflow,
  );
  const failure = new Error('git failed');
  assert.throws(
    () =>
      readBlobBuffers(() => {
        throw failure;
      }, ['a']),
    (error) => error === failure,
  );
});

test('rejects truncated or malformed records instead of returning partial bytes', () => {
  for (const output of ['a blob 4\nabc', 'a tree 0\n\n', 'a blob 0', 'a blob 0\n\nextra']) {
    assert.throws(() => readBlobBuffers(() => Buffer.from(output), ['a']), /git blob batch/);
  }
});
