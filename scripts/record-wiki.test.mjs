import './done-worktree.mjs';
// The family writer's public CLI and remote record contract (plan 5787).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeReviewStoreRepo } from './test-helpers/record-review-test-helpers.mjs';
import {
  readReviewRecord,
  familyKeyPatchId,
  reviewRecordCurrent,
} from './coord/review-record-store.mjs';
const CLI = fileURLToPath(new URL('./record-wiki.mjs', import.meta.url));
const run = (cwd, args) =>
  spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, COORD_MAIN_DIR: '' },
  });

test('CLI preserves verdict/detail validation before any git', () => {
  assert.equal(run(undefined, ['PASS']).status, 2);
  assert.equal(run(undefined, ['SKIP']).status, 2);
});

test('CLI refuses MAIN even with an explicit slug', () => {
  const r = makeReviewStoreRepo('5787-wiki');
  try {
    const result = run(r.mainDir, ['SKIP', 'no durable learning', '--slug', '5787-wiki']);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /worktree-5787-wiki/);
    assert.equal(r.reviewsTip(), '');
  } finally {
    r.cleanup();
  }
});

test('CLI writes a decision record without touching master or requiring a session entry', () => {
  const r = makeReviewStoreRepo('5787-wiki');
  try {
    const master = r.g(r.mainDir, 'rev-parse', 'origin/master');
    const args = ['SKIP', 'no durable learning'];
    const preview = run(r.wtDir, [...args, '--dry']);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).detail, 'no durable learning');
    assert.equal(r.reviewsTip(), '');
    const result = run(r.wtDir, args);
    assert.equal(result.status, 0, result.stderr);
    const record = readReviewRecord(r.mainDir, '5787', 'wiki').record;
    assert.equal(record.verdict, 'SKIP');
    assert.equal(record.detail, 'no durable learning');
    assert.equal(record.writer.kind, 'self-attested');
    assert.equal(r.g(r.mainDir, 'rev-parse', 'origin/master'), master);
    assert.equal(r.g(r.wtDir, 'status', '--porcelain'), '');
    assert.equal(reviewRecordCurrent(record, familyKeyPatchId(r.wtDir, 'HEAD', 'wiki')), true);
    r.commitWt({ 'docs/note.md': 'note\n', 'scripts/feature.test.mjs': '// test\n' });
    assert.equal(reviewRecordCurrent(record, familyKeyPatchId(r.wtDir, 'HEAD', 'wiki')), true);
    r.commitWt({ 'scripts/feature.mjs': 'export const feature = 2;\n' });
    assert.equal(reviewRecordCurrent(record, familyKeyPatchId(r.wtDir, 'HEAD', 'wiki')), false);
  } finally {
    r.cleanup();
  }
});

import { currentFamilyRecord } from './coord/land/preflight.mjs';
import { loadCoordConfigAtOrigin } from './coord/coord-config.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('wiki writer and land reader agree on master-only subject policy', () => {
  const r = makeReviewStoreRepo('5787-wiki', {
    mainFiles: { 'coord.config.json': JSON.stringify({ wikiSubjectPatterns: [] }) },
    worktreeFiles: { 'subjects/note.md': 'changed subject\n' },
  });
  try {
    writeFileSync(
      join(r.mainDir, 'coord.config.json'),
      JSON.stringify({ wikiSubjectPatterns: ['^subjects/'] }),
    );
    r.g(r.mainDir, 'commit', '-qam', 'master adds subject policy');
    r.g(r.mainDir, 'push', '-q', 'origin', 'master');
    const masterTip = r.g(r.mainDir, 'rev-parse', 'origin/master');
    const result = run(r.wtDir, ['SKIP', 'no durable learning']);
    assert.equal(result.status, 0, result.stderr);
    const rr = currentFamilyRecord(r.mainDir, '5787-wiki', r.wtDir, 'wiki', {
      snapshot: {
        branchSha: r.g(r.wtDir, 'rev-parse', 'HEAD'),
        masterTip,
        base: { sha: r.g(r.wtDir, 'merge-base', 'HEAD', masterTip) },
        policy: loadCoordConfigAtOrigin(r.mainDir, masterTip),
      },
    });
    assert.equal(
      rr.record.patchId,
      rr.patchId,
      'writer key must equal land key for master-only pattern',
    );
    assert.equal(rr.current, true);
  } finally {
    r.cleanup();
  }
});

import { readCurrentReviewRecord } from './coord/land/preflight.mjs';

test('key predicate faults remain faults while plain uncomputable keys remain stale', () => {
  const options = { tip: 'tip', read: () => ({ record: { patchId: 'old' } }) };
  const stale = readCurrentReviewRecord('.', '5787', { ...options, key: () => null });
  assert.equal(stale.patchId, null);
  assert.equal(stale.fault, null);
  assert.equal(stale.current, false);
  const fault = readCurrentReviewRecord('.', '5787', {
    ...options,
    key: () => {
      throw new Error('invalid wikiSubjectPatterns regex');
    },
  });
  assert.equal(fault.fault?.kind, 'key');
  assert.match(fault.fault.message, /invalid wikiSubjectPatterns regex/);
});

test('CLI reports a predicate fault in one controlled line without writing', () => {
  const r = makeReviewStoreRepo('5787-wiki');
  try {
    r.commitWt({ 'coord.config.json': JSON.stringify({ wikiSubjectPatterns: ['['] }) });
    writeFileSync(join(r.wtDir, 'coord.config.json'), '{}');
    const result = run(r.wtDir, ['SKIP', 'no durable learning', '--no-fetch']);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /^record-wiki: record key is uncomputable: .*Invalid regular expression[^\n]*\n$/,
    );
    assert.equal(r.reviewsTip(), '');
  } finally {
    r.cleanup();
  }
});
