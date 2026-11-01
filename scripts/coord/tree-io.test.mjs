import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/tree-io.test.mjs — name-pair of tree-io.mjs (plan 5400 Phase 2 step A): the disk
// io and the commit io agree over the same tree; the overlay layers pending changes correctly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { treeReaderAt } from './coord-git.mjs';
import { ioFromDir, ioFromReader, overlayIo, asIo, isIo } from './tree-io.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'tree-io-'));
  const dir = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'master', dir]);
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 't');
  g('config', 'core.autocrlf', 'false');
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  g('add', '-A');
  g('commit', '-qm', 'tree');
  return {
    dir,
    g,
    sha: g('rev-parse', 'HEAD').trim(),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const FILES = {
  'coord.config.json': JSON.stringify({ coordCheckoutExcludedTopLevel: ['backend'] }),
  'docs/a.md': 'alpha\n',
  'docs/sub/b.md': 'beta\n',
  'docs/sub/deep/c.md': 'gamma\n',
  'top.txt': 'top\n',
};

test('a plans-only reader obtains config from an independent pinned policy reader', () => {
  const policy = repo(FILES);
  const plans = repo({ 'records/001.json': '{}' });
  try {
    const io = ioFromReader(treeReaderAt(plans.dir, plans.sha), {
      policyReader: treeReaderAt(policy.dir, policy.sha),
    });
    assert.deepEqual(io.config().coordCheckoutExcludedTopLevel, ['backend']);
    assert.equal(io.read('coord.config.json'), null);
    assert.equal(io.head().config(), io.config());
  } finally {
    policy.cleanup();
    plans.cleanup();
  }
});

test('ioFromDir and ioFromReader agree on list, read, exists and config over one commit', () => {
  const r = repo(FILES);
  try {
    const disk = ioFromDir(r.dir);
    const tree = ioFromReader(treeReaderAt(r.dir, r.sha));
    for (const [d, opts] of [
      ['docs', {}],
      ['docs', { recursive: true }],
      ['docs/sub/', { recursive: true }],
      ['', {}],
      ['absent', { recursive: true }],
    ]) {
      assert.deepEqual(
        tree.list(d, opts),
        disk.list(d, opts),
        `list(${d}, ${JSON.stringify(opts)})`,
      );
    }
    assert.deepEqual(disk.list('docs', { recursive: true }), [
      'docs/a.md',
      'docs/sub/b.md',
      'docs/sub/deep/c.md',
    ]);
    for (const p of ['docs/a.md', 'docs/sub/deep/c.md', 'docs/missing.md']) {
      assert.equal(tree.read(p), disk.read(p), `read(${p})`);
      assert.equal(tree.exists(p), disk.exists(p), `exists(${p})`);
    }
    assert.equal(disk.read('docs/missing.md'), null);
    assert.deepEqual(tree.config(), disk.config());
    assert.deepEqual(tree.config().coordCheckoutExcludedTopLevel, ['backend']);
  } finally {
    r.cleanup();
  }
});

test('ioFromDir lists TRACKED files only; its head() is HEAD; a tree io is its own pre-image', () => {
  const r = repo(FILES);
  try {
    writeFileSync(join(r.dir, 'docs/untracked.md'), 'dirt\n');
    writeFileSync(join(r.dir, 'docs/a.md'), 'edited on disk\n');
    const disk = ioFromDir(r.dir);
    assert.ok(!disk.list('docs').includes('docs/untracked.md'));
    assert.equal(disk.read('docs/a.md'), 'edited on disk\n', 'content is the working tree');
    assert.equal(disk.head().read('docs/a.md'), 'alpha\n', 'pre-image is HEAD');
    const tree = ioFromReader(treeReaderAt(r.dir, r.sha));
    assert.equal(tree.head(), tree);
    assert.equal(tree.sha, r.sha);
  } finally {
    r.cleanup();
  }
});

test('overlayIo layers creates, edits and deletes over the base, in git path order', () => {
  const r = repo(FILES);
  try {
    const base = ioFromReader(treeReaderAt(r.dir, r.sha));
    const o = overlayIo(base, {
      'docs/a.md': null,
      'docs/sub/b.md': Buffer.from('beta2\n'),
      'docs/0-new.md': 'new\n',
      'docs/sub/z.md': 'z\n',
    });
    assert.deepEqual(o.list('docs'), ['docs/0-new.md']);
    assert.deepEqual(o.list('docs', { recursive: true }), [
      'docs/0-new.md',
      'docs/sub/b.md',
      'docs/sub/deep/c.md',
      'docs/sub/z.md',
    ]);
    assert.equal(o.read('docs/a.md'), null);
    assert.equal(o.exists('docs/a.md'), false);
    assert.equal(o.read('docs/sub/b.md'), 'beta2\n');
    assert.equal(o.read('docs/sub/deep/c.md'), 'gamma\n', 'untouched paths read through');
    assert.equal(o.exists('docs/0-new.md'), true);
    assert.equal(o.head(), base, 'the pre-image stays the base');
    assert.deepEqual(o.config(), base.config());
    assert.equal(base.read('docs/a.md'), 'alpha\n', 'the base is not mutated');
  } finally {
    r.cleanup();
  }
});

test('asIo / isIo: a dir string becomes ioFromDir, an io passes through', () => {
  const r = repo(FILES);
  try {
    const io = ioFromReader(treeReaderAt(r.dir, r.sha));
    assert.equal(asIo(io), io);
    assert.equal(isIo(r.dir), false);
    const d = asIo(r.dir);
    assert.equal(d.kind, 'dir');
    assert.equal(d.read('top.txt'), 'top\n');
  } finally {
    r.cleanup();
  }
});
