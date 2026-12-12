// Name-paired test of the genuinely new git-blob-batch module (writing-tests.md § File location and naming).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GIT_MAXBUFFER } from './child-env.mjs';
import { listTreeEntries, readBlobBuffers } from './git-blob-batch.mjs';

test('lists tree entries in argv slices that fit the path budget', () => {
  const paths = Array.from({ length: 1000 }, (_, i) => `path-${i.toString().padStart(35, '0')}`);
  const calls = [];
  const sha = 'a'.repeat(40);
  const git = (args) => {
    calls.push(args);
    return args
      .slice(4)
      .map((path) => `100644 blob ${sha}\t${path}\0`)
      .join('');
  };
  assert.deepStrictEqual(
    listTreeEntries(git, 'tree', paths),
    paths.map((path) => ({ path, mode: '100644', type: 'blob', sha })),
  );
  assert.ok(calls.length > 1);
  for (const args of calls) {
    assert.deepEqual(args.slice(0, 4), ['ls-tree', '-z', 'tree', '--']);
    assert.ok(args.slice(4).reduce((cost, path) => cost + path.length + 3, 0) <= 16000);
  }
});

test('lists the top level in one call when there are no path arguments', () => {
  const calls = [];
  const sha = 'b'.repeat(40);
  const git = (args) => {
    calls.push(args);
    return Buffer.from(`040000 tree ${sha}\tfolder\0`);
  };
  assert.deepStrictEqual(listTreeEntries(git, 'tree', []), [
    { path: 'folder', mode: '040000', type: 'tree', sha },
  ]);
  assert.deepStrictEqual(calls, [['ls-tree', '-z', 'tree', '--']]);
});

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
