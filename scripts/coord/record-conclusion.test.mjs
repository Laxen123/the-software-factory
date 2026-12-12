import '../done-worktree.mjs';
// The family writer's public CLI and remote record contract (plan 5787).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeReviewStoreRepo } from '../test-helpers/record-review-test-helpers.mjs';
import { readReviewRecord, familyKeyPatchId, reviewRecordCurrent } from './review-record-store.mjs';
const CLI = fileURLToPath(new URL('./record-conclusion.mjs', import.meta.url));
const run = (cwd, args) =>
  spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, COORD_MAIN_DIR: '' },
  });

test('CLI preserves verdict/detail validation before any git', () => {
  assert.equal(run(undefined, ['PASS']).status, 2);
  assert.equal(run(undefined, ['UPHELD']).status, 2);
});

test('CLI refuses MAIN even with an explicit slug', () => {
  const r = makeReviewStoreRepo('5787-conclusion');
  try {
    const result = run(r.mainDir, [
      'UPHELD',
      'refuter found no contradicting source',
      '--slug',
      '5787-conclusion',
    ]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /worktree-5787-conclusion/);
    assert.equal(r.reviewsTip(), '');
  } finally {
    r.cleanup();
  }
});

test('CLI writes a decision record without touching master or requiring a session entry', () => {
  const r = makeReviewStoreRepo('5787-conclusion');
  try {
    const master = r.g(r.mainDir, 'rev-parse', 'origin/master');
    const args = ['UPHELD', 'refuter found no contradicting source'];
    const preview = run(r.wtDir, [...args, '--dry']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).detail, 'refuter found no contradicting source');
    assert.equal(r.reviewsTip(), '');
    const result = run(r.wtDir, args);
    assert.equal(result.status, 0, result.stderr);
    const record = readReviewRecord(r.mainDir, '5787', 'conclusion').record;
    assert.equal(record.verdict, 'UPHELD');
    assert.equal(record.detail, 'refuter found no contradicting source');
    assert.equal(record.writer.kind, 'self-attested');
    assert.equal(r.g(r.mainDir, 'rev-parse', 'origin/master'), master);
    assert.equal(r.g(r.wtDir, 'status', '--porcelain'), '');
    assert.equal(
      reviewRecordCurrent(record, familyKeyPatchId(r.wtDir, 'HEAD', 'conclusion')),
      true,
    );
    r.commitWt({ 'docs/note.md': 'note\n', 'scripts/feature.test.mjs': '// test\n' });
    assert.equal(
      reviewRecordCurrent(record, familyKeyPatchId(r.wtDir, 'HEAD', 'conclusion')),
      true,
    );
    r.commitWt({ 'scripts/feature.mjs': 'export const feature = 2;\n' });
    assert.equal(
      reviewRecordCurrent(record, familyKeyPatchId(r.wtDir, 'HEAD', 'conclusion')),
      false,
    );
  } finally {
    r.cleanup();
  }
});

import { currentFamilyRecord } from './land/preflight.mjs';

test('conclusion land reader invalidates UPHELD on seed changes but carries docs', () => {
  const r = makeReviewStoreRepo('5787-conclusion', {
    mainFiles: {
      'coord.config.json': JSON.stringify({
        seedShardDir: 'data/shards',
        seedLaneFile: 'data/lane.json',
      }),
    },
    worktreeFiles: { 'data/shards/a.json': '{"claim":1}\n' },
  });
  try {
    const result = run(r.wtDir, ['UPHELD', 'checked claim']);
    assert.equal(result.status, 0, result.stderr);
    const read = () => currentFamilyRecord(r.mainDir, '5787-conclusion', r.wtDir, 'conclusion');
    assert.equal(read().current, true);
    r.commitWt({ 'docs/note.md': 'note\n' });
    assert.equal(read().current, true, 'docs-only changes carry');
    r.commitWt({ 'data/shards/a.json': '{"claim":2}\n' });
    assert.equal(read().current, false, 'seed change must stale UPHELD');
  } finally {
    r.cleanup();
  }
});
