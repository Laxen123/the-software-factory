// Name-pair for the new shared archive metadata writer used by index and close-out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stampArchiveMetadata } from './plan-archive-meta.mjs';
import { readFrontmatterScalar } from './build-index-lib.mjs';

test('archive metadata round-trips quoted notes, preserves omitted provenance and body', () => {
  const source = '---\r\nsummary: existing\r\nmergedSha: abc123\r\n---\r\n\r\n# Body\r\n';
  const fields = { archivedAt: '2026-10-28', archiveNote: 'folded: "other" # note\nnext' };
  const next = stampArchiveMetadata(source, fields);
  assert.equal(readFrontmatterScalar(next, 'archivedAt'), fields.archivedAt);
  assert.equal(readFrontmatterScalar(next, 'archiveNote'), fields.archiveNote);
  assert.match(next, /mergedSha: abc123\r\n/);
  assert.ok(next.endsWith('---\r\n\r\n# Body\r\n'));
  assert.equal(stampArchiveMetadata(next, fields), next);
  assert.equal(
    readFrontmatterScalar(stampArchiveMetadata(next, { mergedSha: null }), 'mergedSha'),
    '',
  );
});
