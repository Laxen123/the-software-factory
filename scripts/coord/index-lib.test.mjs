import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGeneratedBullet, readArchiveIndex } from './index-lib.mjs';

test('historical bullet parser preserves marker, category, summary and basename', () => {
  assert.deepEqual(parseGeneratedBullet('- ⚡🟩 Some `code` → `ready/infra/100-Coord-test.md`'), {
    marker: '⚡🟩',
    summary: 'Some `code`',
    status: 'ready',
    category: 'infra',
    basename: '100-Coord-test.md',
  });
  assert.equal(parseGeneratedBullet('unrelated prose'), null);
});

test('archive reader prefers frozen ledger, falls back only for a missing ledger', () => {
  assert.deepEqual(
    readArchiveIndex((rel) => rel),
    { relPath: 'docs/PLANS-INDEX.md', content: 'docs/PLANS-INDEX.md' },
  );
  assert.deepEqual(
    readArchiveIndex((rel) => {
      if (rel === 'docs/PLANS-INDEX.md') throw Object.assign(new Error(), { code: 'ENOENT' });
      return 'legacy';
    }),
    { relPath: 'docs/INDEX.md', content: 'legacy' },
  );
  assert.throws(
    () =>
      readArchiveIndex(() => {
        throw new Error('unreadable');
      }),
    /unreadable/,
  );
});
