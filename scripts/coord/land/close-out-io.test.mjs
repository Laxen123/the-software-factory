import { scrubGitRepoSelectors } from '../child-env.mjs';
scrubGitRepoSelectors();
// Name-paired coverage for the new close-out tree IO module: real object/index isolation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { treeReaderAt } from '../coord-git.mjs';
import {
  withCloseOutTree,
  closeOutGit,
  closeOutRun,
  readFileSync as readOverlay,
  writeFileSync as writeOverlay,
} from './close-out-io.mjs';

test('sealed close-out builds archive and dependent edits without moving HEAD, index or disk', () => {
  const root = mkdtempSync(join(tmpdir(), 'closeout-tree-test-'));
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '0' },
    }).trim();
  try {
    git('init', '-q');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.test');
    mkdirSync(join(root, 'docs/plans/in-progress'), { recursive: true });
    writeFileSync(join(root, 'docs/plans/in-progress/plan.md'), 'active\n');
    writeFileSync(join(root, 'untouched.txt'), 'keep\n');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    const head = git('rev-parse', 'HEAD');
    const tree = git('rev-parse', 'HEAD^{tree}');
    const index = git('write-tree');
    const sealed = withCloseOutTree(root, tree, () => {
      closeOutGit(root, ['mv', 'docs/plans/in-progress/plan.md', 'docs/plans/archive/plan.md']);
      writeOverlay(join(root, 'docs/plans/archive/plan.md'), 'completed\n');
      assert.equal(readOverlay(join(root, 'docs/plans/archive/plan.md'), 'utf8'), 'completed\n');
      assert.equal(
        closeOutRun('git', ['-C', root, 'ls-files', 'docs/plans']),
        'docs/plans/archive/plan.md',
      );
    });
    assert.notEqual(sealed, tree);
    assert.equal(git('show', `${sealed}:docs/plans/archive/plan.md`), 'completed');
    assert.equal(git('show', `${sealed}:untouched.txt`), 'keep');
    assert.equal(git('ls-tree', '-r', '--name-only', sealed).includes('in-progress'), false);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('write-tree'), index);
    const policy = treeReaderAt(root, tree);
    const virtual = {
      ...policy,
      read: (p) => (p === 'docs/plans/in-progress/plan.md' ? 'authoritative\n' : policy.read(p)),
    };
    const masterOnly = withCloseOutTree(
      root,
      tree,
      () => {
        assert.equal(readOverlay(join(root, 'docs/plans/in-progress/plan.md')), 'authoritative\n');
        closeOutGit(root, ['mv', 'docs/plans/in-progress/plan.md', 'docs/plans/archive/plan.md']);
        writeOverlay(join(root, 'session.md'), 'completed session\n');
      },
      { reader: virtual, includePath: (p) => !p.startsWith('docs/plans/') },
    );
    assert.equal(
      git('show', `${masterOnly}:docs/plans/in-progress/plan.md`),
      'active',
      'master keeps frozen projection',
    );
    assert.equal(git('show', `${masterOnly}:session.md`), 'completed session');
    assert.equal(
      git('ls-tree', '-r', '--name-only', masterOnly).includes('archive/plan.md'),
      false,
    );
    assert.equal(git('write-tree'), index);
    assert.equal(readFileSync(join(root, 'docs/plans/in-progress/plan.md'), 'utf8'), 'active\n');
    assert.equal(git('status', '--porcelain'), '');
    assert.throws(
      () =>
        withCloseOutTree(root, tree, () => {
          writeOverlay(join(root, 'untouched.txt'), 'never published');
          throw new Error('abort candidate');
        }),
      /abort candidate/,
    );
    assert.equal(git('write-tree'), index);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
