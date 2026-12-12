// scripts/coord/junction-guard.test.mjs — the name-pair of scripts/coord/junction-guard.mjs.
// NEW-FILE JUSTIFICATION (plan 6579): the module had no name-paired test, so a push that changed
// it ran none of its cases; the three cases that lived in done-worktree.test.mjs moved here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { disarmWorktreeLinks } from './junction-guard.mjs';

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'junction-guard-'));
  const victim = join(base, 'victim');
  mkdirSync(join(victim, 'sub'), { recursive: true });
  writeFileSync(join(victim, 'package.json'), '{}');
  writeFileSync(join(victim, 'sub', 'f.txt'), 'x');
  const wt = join(base, 'wt');
  mkdirSync(wt);
  return { base, victim, wt };
}
const intact = (victim) =>
  existsSync(join(victim, 'package.json')) && existsSync(join(victim, 'sub', 'f.txt'));
const withFx = (fn) => () => {
  const fx = fixture();
  try {
    fn(fx);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
};
const errWith = (code) => () => {
  const e = new Error(String(code));
  e.code = code;
  throw e;
};

test(
  'a root node_modules link is removed and the target survives',
  withFx(({ victim, wt }) => {
    symlinkSync(victim, join(wt, 'node_modules'), 'junction');
    assert.equal(disarmWorktreeLinks(wt), 'removed');
    assert.equal(existsSync(join(wt, 'node_modules')), false);
    assert.equal(intact(victim), true);
  }),
);

test(
  'a shared/node_modules link is removed and the target survives',
  withFx(({ victim, wt }) => {
    mkdirSync(join(wt, 'shared'));
    symlinkSync(victim, join(wt, 'shared', 'node_modules'), 'junction');
    assert.equal(disarmWorktreeLinks(wt), 'removed');
    assert.equal(existsSync(join(wt, 'shared', 'node_modules')), false);
    assert.equal(intact(victim), true);
  }),
);

test(
  'a second-level link not named node_modules is removed and the target survives',
  withFx(({ victim, wt }) => {
    mkdirSync(join(wt, 'pkg'));
    symlinkSync(victim, join(wt, 'pkg', 'other-link'), 'junction');
    assert.equal(disarmWorktreeLinks(wt), 'removed');
    assert.equal(existsSync(join(wt, 'pkg', 'other-link')), false);
    assert.equal(intact(victim), true);
  }),
);

test(
  'a real node_modules folder holding a link is left alone, link included',
  withFx(({ victim, wt }) => {
    mkdirSync(join(wt, 'node_modules'));
    writeFileSync(join(wt, 'node_modules', 'keep.txt'), 'x');
    symlinkSync(victim, join(wt, 'node_modules', 'pkg'), 'junction');
    assert.equal(disarmWorktreeLinks(wt), 'none');
    assert.equal(existsSync(join(wt, 'node_modules', 'keep.txt')), true);
    assert.equal(existsSync(join(wt, 'node_modules', 'pkg')), true, 'the inner link stays');
    assert.equal(intact(victim), true);
  }),
);

test(
  'a link at the third level is left alone',
  withFx(({ victim, wt }) => {
    mkdirSync(join(wt, 'a', 'b'), { recursive: true });
    symlinkSync(victim, join(wt, 'a', 'b', 'deep'), 'junction');
    assert.equal(disarmWorktreeLinks(wt), 'none');
    assert.equal(existsSync(join(wt, 'a', 'b', 'deep')), true);
  }),
);

test(
  'real files and folders are never touched',
  withFx(({ wt }) => {
    mkdirSync(join(wt, 'shared', 'empty'), { recursive: true });
    writeFileSync(join(wt, 'shared', 'index.ts'), 'x');
    assert.equal(disarmWorktreeLinks(wt), 'none');
    assert.equal(existsSync(join(wt, 'shared', 'empty')), true);
    assert.equal(existsSync(join(wt, 'shared', 'index.ts')), true);
  }),
);

test(
  'an absent folder reads none',
  withFx(({ base }) => {
    assert.equal(disarmWorktreeLinks(join(base, 'no-such-dir')), 'none');
  }),
);

test('a read error other than ENOENT/ENOTDIR reads failed, at either level and on lstat', () => {
  for (const code of ['EPERM', 'EBUSY', 'EIO', 'EACCES']) {
    assert.equal(
      disarmWorktreeLinks('/x', { _readdir: errWith(code) }),
      'failed',
      `readdir ${code}`,
    );
    const lst = { isSymbolicLink: () => false, isDirectory: () => false };
    assert.equal(
      disarmWorktreeLinks('/x', { _readdir: () => ['a'], _lstat: errWith(code) }),
      'failed',
      `lstat ${code}`,
    );
    assert.equal(
      disarmWorktreeLinks('/x', {
        _readdir: (p) => {
          if (p === '/x') return ['a'];
          throw Object.assign(new Error(code), { code });
        },
        _lstat: () => ({ ...lst, isDirectory: () => true }),
      }),
      'failed',
      `inner readdir ${code}`,
    );
  }
  assert.equal(disarmWorktreeLinks('/x', { _readdir: errWith('ENOENT') }), 'none');
  assert.equal(disarmWorktreeLinks('/x', { _readdir: errWith('ENOTDIR') }), 'none');
});

test('a link that cannot be unlinked reads failed', () => {
  const deps = {
    _readdir: () => ['node_modules'],
    _lstat: () => ({ isSymbolicLink: () => true, isDirectory: () => false }),
    _rmdir: errWith('EPERM'),
    _unlink: errWith('EPERM'),
  };
  assert.equal(disarmWorktreeLinks('/x', deps), 'failed');
});

test('the call never throws, whatever a seam does', () => {
  assert.equal(
    disarmWorktreeLinks('/x', {
      _readdir: () => {
        throw 'not an error object';
      },
    }),
    'failed',
  );
  assert.equal(disarmWorktreeLinks('/x', { _readdir: () => null }), 'failed');
  assert.equal(disarmWorktreeLinks(undefined, null), 'failed');
});
