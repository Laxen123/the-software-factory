import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from './index.mjs';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { makeIsolatedRepo, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('archive stamps the fresh plan on every coordWrite attempt and never edits either index', async (t) => {
  t.mock.method(console, 'log', () => {});
  const rel = 'docs/superpowers/plans/archive/100-Coord-example.md';
  const published = [];
  assert.equal(
    await main(
      [
        'archive',
        '100-Coord-example.md',
        '--note',
        'archived 2026-10-28 (session 3), merged `abc123`. Folded into other.',
      ],
      {
        _resolveMain: () => 'fixture',
        _coordWrite: (_dir, { relPaths, mutate }) => {
          assert.deepEqual(relPaths, [rel]);
          for (const summary of ['first', 'newest']) {
            published.push(
              mutate({
                read: (path) => (path === rel ? `---\nsummary: ${summary}\n---\n# Body\n` : null),
              }),
            );
          }
        },
      },
    ),
    0,
  );
  assert.equal(published.length, 2);
  const content = published[1][rel];
  assert.deepEqual(Object.keys(published[1]), [rel]);
  assert.match(content, /summary: newest/);
  assert.equal(readFrontmatterScalar(content, 'archivedAt'), '2026-10-28');
  assert.equal(readFrontmatterScalar(content, 'mergedSha'), 'abc123');
  assert.equal(readFrontmatterScalar(content, 'archiveNote'), 'Folded into other.');
});

test('manual archive preserves an existing merge sha, and missing archived record refuses', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const invoke = (body) =>
    main(['archive', '100-Coord-example.md', '--note', 'Superseded.'], {
      _resolveMain: () => 'fixture',
      now: () => new Date('2026-10-28T10:00:00Z'),
      _coordWrite: (_dir, { mutate }) => {
        const changed = mutate({ read: () => body });
        const content = Object.values(changed)[0];
        assert.equal(readFrontmatterScalar(content, 'mergedSha'), 'def456');
        assert.equal(readFrontmatterScalar(content, 'archivedAt'), '2026-10-28');
      },
    });
  assert.equal(await invoke('---\nmergedSha: def456\n---\n# Body'), 0);
  assert.equal(await invoke(null), 2);
});

test('get and list render current tracked plan records without an INDEX bullet', async (t) => {
  const repo = makeIsolatedRepo({
    prefix: 'index-record-view',
    basename: '100-Coord-example.md',
    body: '---\nsummary: Current record\n---\n# Body',
  });
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'error', () => {});
  try {
    const deps = {
      _resolveMain: () => repo.dir,
      _coordWrite: () => assert.fail('read command wrote'),
    };
    assert.equal(await main(['list'], deps), 0);
    assert.ok(lines.some((line) => /Current record.*100-Coord-example/.test(line)));
    lines.length = 0;
    assert.equal(await main(['get', '100-Coord-example.md'], deps), 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /Current record/);
    assert.equal(await main(['get', '101-Coord-missing.md'], deps), 1);
    const before = readFileSync(join(repo.dir, 'docs/INDEX.md'), 'utf8');
    const result = runTool(repo.dir, ['--print'], repo.toolPath('build-index.mjs'));
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Current record.*100-Coord-example/);
    assert.match(result.stdout, /## Archived plans/);
    assert.equal(readFileSync(join(repo.dir, 'docs/INDEX.md'), 'utf8'), before);
  } finally {
    repo.cleanup();
  }
});

test('retired mutations and malformed argv refuse before resolving repository or writing', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const argv of [
    ['add', 'bullet'],
    ['move', 'slug', 'ready'],
    ['remove', 'slug'],
    ['condense-archive'],
    [],
    ['typo'],
    ['archive', 'slug', '--note'],
    ['list', 'extra'],
  ]) {
    assert.equal(
      await main(argv, {
        _resolveMain: () => assert.fail('retired or invalid command resolved repo'),
      }),
      2,
    );
  }
});
