// Plan 5687: these cases are deliberately not push-paired because of their cost; they run in the daily full-suite pass.
// New test file justification: isolate slow fixture-repo cases that the paired file cannot host within its 60-second push budget.
import { scrubGitRepoSelectors } from './child-env.mjs';
// scripts/coord-git.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import {
  indexLockPath,
  gitWithLockRetry,
  coordWrite,
  coordErrorReason,
  COORD_TRAILER,
  git,
  readCoordOpJournal,
  worktreeAdminRoot,
  coordOpJournalPath,
  ensurePlanSparseCheckout,
  sparseConeDirs,
  planWorktreeIsSparse,
  widenPlanWorktree,
  narrowPlanWorktree,
  PLAN_SPARSE_MARKER,
  readSparseState,
  errText,
  publishToRef,
  publishToMaster,
} from './coord-git.mjs';
// plan 2465 review fix: shared with clear-stale-worktree-lock.test.mjs — one fixture, not two.
import { withEnvVar } from '../test-helpers/with-env-var.mjs';

import {
  COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
  PLAN_WORKTREE_EXCLUDED_PATHS,
  ageFile,
  makeRepo,
  makeBareOrigin,
  cloneOf,
  treeSnapshot,
  originTip,
  originShow,
  pubHeadOf,
  sibPush,
  commitFiles,
  makeConeRepo,
  CONE_MARKER,
  coneApply,
  coneWorktree,
  makeNestedConeRepo,
} from '../test-helpers/coord-git-fixtures.mjs';

scrubGitRepoSelectors();

// plan 338: this suite is wired into pre-push, and git exports GIT_DIR /
// GIT_WORK_TREE / GIT_INDEX_FILE into hook subprocesses — those OVERRIDE the
// `git -C <tmpdir>` repo selection below and redirect these temp-repo ops onto
// the REAL repo (shared user.name corruption + junk commits, proven 2026-06-04).
// Clear them so every git call in this throwaway test process honours -C <tmpdir>.
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

// plan 2493: worktreeAdminRoot/coordOpJournalPath used to resolve the common dir
// via the UNSCRUBBED git() helper (`isAbsolute(common) ? common : resolve(mainDir, common)`)
// instead of the shared resolveCommonDirPath (lock-path.mjs, plan 2478/2489) -- a poisoned
// GIT_DIR (a git hook exports it into every child, sometimes pointing at a worktree gitdir
// mid-operation) could redirect all three onto a FOREIGN repo's common dir. This pins the
// migration: each must resolve under mainDir's own common dir regardless of a poisoned GIT_DIR.
test('worktreeAdminRoot / coordOpJournalPath: a poisoned GIT_DIR is ignored', () => {
  const repo = makeRepo();
  const foreign = makeRepo();
  try {
    withEnvVar({ GIT_DIR: join(foreign.dir, '.git') }, () => {
      assert.equal(
        worktreeAdminRoot(repo.dir).replaceAll('\\', '/'),
        join(repo.dir, '.git', 'worktrees').replaceAll('\\', '/'),
      );
      assert.equal(
        coordOpJournalPath(repo.dir).replaceAll('\\', '/'),
        join(repo.dir, '.git', 'coord-op-journal.jsonl').replaceAll('\\', '/'),
      );
    });
  } finally {
    repo.cleanup();
    foreign.cleanup();
  }
});

test('indexLockPath resolves to <repo>/.git/index.lock', () => {
  const r = makeRepo();
  try {
    const p = indexLockPath(r.dir);
    assert.ok(p.endsWith('index.lock'), `expected …index.lock, got ${p}`);
    assert.ok(p.includes('.git'), 'should be inside .git');
  } finally {
    r.cleanup();
  }
});

// plan 2479 finding 3: successful resolutions are memoized per dir for the process lifetime.
test('indexLockPath caches a successful resolution — survives the repo becoming unresolvable', () => {
  const r = makeRepo();
  try {
    const first = indexLockPath(r.dir);
    // wipe .git so a FRESH probe would throw — proves the second call reused the cache
    rmSync(join(r.dir, '.git'), { recursive: true, force: true });
    const second = indexLockPath(r.dir);
    // path-assert-ok: BYTE-identity is the assertion — both values come from the same resolver on
    // the same host, so a normalizing compare would pass even if the cache had re-probed.
    assert.equal(second, first, 'cached path reused instead of re-probing the now-broken repo');
  } finally {
    r.cleanup();
  }
});

test('gitWithLockRetry proceeds after auto-clearing a stale ownerless lock', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, '');
    ageFile(lock, 60_000); // ownerless crash leftover
    writeFileSync(join(r.dir, 'f.txt'), 'two\n'); // make `git add` want the index
    // default staleMs (30s) → the 60s-idle lock is cleared and the add succeeds
    gitWithLockRetry(r.dir, ['add', 'f.txt'], { attempts: 4, delayMs: 20 });
    assert.match(r.g('status', '--porcelain'), /f\.txt/, 'the add went through');
    assert.equal(existsSync(lock), false);
  } finally {
    r.cleanup();
  }
});

test('gitWithLockRetry runs the git command when no lock contends', () => {
  const r = makeRepo();
  try {
    const out = gitWithLockRetry(r.dir, ['rev-parse', '--abbrev-ref', 'HEAD'], {
      attempts: 3,
      delayMs: 20,
    });
    assert.match(out.trim(), /^(master|main)$/);
  } finally {
    r.cleanup();
  }
});

// --- plan 1578: coordWrite verifies the push actually reached origin -----------
// A real bare origin + a real clone (makeBareOrigin), but the `push` verb itself is faked to
// report success WITHOUT actually contacting origin — everything else (commit, ls-remote,
// fetch, merge-base) runs through REAL git against the REAL bare origin, so
// assertPushReachedOrigin's own git calls observe the genuine (unpushed) state of origin, not a
// mock. This reproduces the plan-1384/1508 class this generalizes: a local `git push` that
// reports success while origin silently never received it.
function fakePushGit(realOrigin) {
  return (dir, args, opts) => {
    if (args[0] === 'push') return ''; // pretend success — never actually contacts origin
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', ...opts });
  };
}

test('coordWrite: throws (pushUnverified) when the push locally "succeeds" but never reached origin', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    assert.throws(
      () =>
        coordWrite(dir, {
          relPaths: ['f.txt'],
          mutate: () => ({ 'f.txt': 'hello\n' }),
          message: 'test: write f',
          tool: 'unit',
          _git: fakePushGit(origin),
        }),
      (e) => {
        assert.equal(e.pushUnverified, true, 'error must be tagged .pushUnverified');
        assert.match(e.message, /did NOT reach origin|does NOT contain it/i);
        return true;
      },
    );
    // origin genuinely never received the commit (the fake push never contacted it)
    const tree = execFileSync('git', ['-C', dir, 'ls-remote', origin, 'refs/heads/master'], {
      encoding: 'utf8',
    });
    const remoteSha = tree.split('\t')[0].trim();
    // plan 5400: no local commit is made any more, so the checkout stays on the base it read;
    // origin still sits on that same base — it never received a commit carrying f.txt.
    const localSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(remoteSha, localSha, 'origin is still at the base — the push was faked');
    assert.throws(
      () => execFileSync('git', ['--git-dir', origin, 'cat-file', '-e', 'master:f.txt']),
      'origin must NOT carry f.txt',
    );
  } finally {
    cleanup();
  }
});

// --- plan 5400 S14: foreign dirt no longer refuses a coordWrite --------------
// Pre-5400 (plan 487) a tracked edit outside the pathspec refused the write, because the write
// committed in the checkout and its freshen could fight the edit. coordWrite now publishes through
// publishToMaster, which never reads the working tree outside the attempt's own paths, so foreign
// dirt is simply left alone: the write lands and the edit survives byte for byte.
function seedTracked(dir, name, body) {
  writeFileSync(join(dir, name), body);
  execFileSync('git', ['-C', dir, 'add', name]);
  execFileSync('git', ['-C', dir, 'commit', '-qm', `add ${name}`]);
  execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master']);
}

for (const kind of ['write', 'empty', 'identical', 'expected-tip', 'conflict', 'throw']) {
  test(`publishToRef: journals one start and one terminal entry for ${kind}`, () => {
    const { dir, origin, cleanup } = makeBareOrigin();
    const tool = `unit-journal-${kind}`;
    try {
      const base = pubHeadOf(dir);
      const originalError = new Error('mutation failed');
      if (kind === 'conflict') sibPush(origin, 'base.txt', 'sibling\n');
      const opts = {
        repoDir: dir,
        ref: 'master',
        message: 'test: journal publish',
        tool,
        base,
        ...(kind === 'write' ? { changes: { 'new.txt': 'published\n' } } : {}),
        ...(kind === 'identical' ? { changes: { 'base.txt': 'base\n' } } : {}),
        ...(kind === 'empty' ? { mutate: () => ({}) } : {}),
        ...(kind === 'expected-tip' ? { expectedTip: null } : {}),
        ...(kind === 'conflict' ? { changes: { 'base.txt': 'ours\n' } } : {}),
        ...(kind === 'throw'
          ? {
              mutate: () => {
                throw originalError;
              },
            }
          : {}),
      };
      if (kind === 'throw') {
        assert.throws(
          () => publishToRef(opts),
          (err) => err === originalError,
        );
      } else {
        const res = publishToRef(opts);
        assert.equal(res.ok, !['expected-tip', 'conflict'].includes(kind));
        if (['empty', 'identical'].includes(kind)) assert.equal(res.noop, true);
        if (kind === 'expected-tip') assert.equal(res.refused, 'expected-tip');
        if (kind === 'conflict') assert.deepEqual(res.conflict, ['base.txt']);
      }
      const entries = readCoordOpJournal(dir).filter((entry) => entry.tool === tool);
      const failed = ['expected-tip', 'conflict', 'throw'].includes(kind);
      assert.deepEqual(
        entries.map((entry) => entry.phase),
        ['start', failed ? 'error' : 'done'],
      );
      for (const entry of entries) {
        assert.equal(entry.tool, tool);
        assert.equal(entry.ref, 'master');
        assert.equal('waitMs' in entry, false);
      }
      const terminal = entries[1];
      assert.equal(typeof terminal.attempts, 'number');
      assert.ok(terminal.attempts >= 1);
      assert.equal(typeof terminal.durationMs, 'number');
      assert.ok(terminal.durationMs >= 0);
      if (failed) assert.equal(terminal.errorClass, kind === 'throw' ? 'other' : kind);
    } finally {
      cleanup();
    }
  });
}

test('publishToRef: an unwritable journal never fails the publish', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    mkdirSync(coordOpJournalPath(dir));
    const res = publishToRef({
      repoDir: dir,
      ref: 'master',
      changes: { 'new.txt': 'published\n' },
      base: pubHeadOf(dir),
      message: 'test: unwritable journal',
      tool: 'unit-journal-unwritable',
    });
    assert.equal(res.ok, true);
    assert.equal(originShow(origin, 'new.txt'), 'published\n');
  } finally {
    cleanup();
  }
});

test('publishToMaster: clean write lands with the Coord-Write trailer; working tree and index untouched', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    writeFileSync(join(dir, 'dirty.txt'), 'untracked dirt\n');
    writeFileSync(join(dir, 'base.txt'), 'base\nlocal unstaged\n');
    const before = treeSnapshot(dir);
    const base = pubHeadOf(dir);
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'docs/new.md': 'hello\n' },
      base,
      message: 'test: publish',
      tool: 'unit-publish',
    });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 1);
    assert.deepEqual(res.merged, []);
    assert.deepEqual(res.formatted, []);
    assert.equal(originTip(origin), res.sha);
    assert.equal(originShow(origin, 'docs/new.md'), 'hello\n');
    assert.equal(originShow(origin, 'base.txt'), 'base\n', 'unstaged local edit never published');
    const body = execFileSync('git', ['--git-dir', origin, 'log', '-1', '--format=%B', 'master'], {
      encoding: 'utf8',
    });
    assert.match(body, /^test: publish/);
    assert.match(body, new RegExp(`^${COORD_TRAILER}: unit-publish$`, 'm'));
    const parent = execFileSync('git', ['--git-dir', origin, 'rev-parse', 'master^'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(parent, base, 'the commit sits directly on the tip it read');
    assert.deepEqual(treeSnapshot(dir), before, 'working tree, HEAD and index are untouched');
  } finally {
    cleanup();
  }
});

test('publishToMaster: clean 3-way merge when the tip moved a different region of the same file', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    seedTracked(dir, 'shared.md', lines.join('\n') + '\n');
    const base = pubHeadOf(dir);
    // a sibling edits the TOP of the file after our read
    const sib = cloneOf(origin);
    const theirs = [...lines];
    theirs[0] = 'line 1 SIBLING';
    writeFileSync(join(sib, 'shared.md'), theirs.join('\n') + '\n');
    execFileSync('git', ['-C', sib, 'commit', '-qam', 'sib top']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
    // we edit the BOTTOM, from the old base
    const ours = [...lines];
    ours[11] = 'line 12 OURS';
    const before = treeSnapshot(dir);
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'shared.md': ours.join('\n') + '\n' },
      base,
      message: 'test: merge',
      tool: 'unit-publish',
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.merged, ['shared.md']);
    const final = originShow(origin, 'shared.md');
    assert.match(final, /^line 1 SIBLING$/m);
    assert.match(final, /^line 12 OURS$/m);
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

// Review round 1, finding A: push-master's path mode hands publishToMaster raw disk bytes, which
// are CRLF on a Windows checkout. The merge must run on the repo-form (eol-converted) caller
// content, so a merged result never carries CRLF into the repo. autocrlf is pinned off so only
// .gitattributes converts, as on a Linux box.
test('publishToMaster: CRLF caller content merged over a moved tip publishes LF only', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    execFileSync('git', ['-C', dir, 'config', 'core.autocrlf', 'false']);
    seedTracked(dir, '.gitattributes', '* text=auto eol=lf\n');
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    seedTracked(dir, 'shared.md', lines.join('\n') + '\n');
    const base = pubHeadOf(dir);
    const theirs = [...lines];
    theirs[0] = 'line 1 SIBLING';
    sibPush(origin, 'shared.md', theirs.join('\n') + '\n');
    const ours = [...lines];
    ours[11] = 'line 12 OURS';
    const res = publishToMaster({
      repoDir: dir,
      changes: {
        'shared.md': Buffer.from(ours.join('\r\n') + '\r\n'),
        'docs/fresh.md': 'a\r\nb\r\n',
      },
      base,
      message: 'test: crlf merge',
      tool: 'unit-publish',
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.merged, ['shared.md']);
    const final = originShow(origin, 'shared.md');
    assert.ok(!final.includes('\r'), 'the merged blob is LF only');
    assert.match(final, /^line 1 SIBLING$/m);
    assert.match(final, /^line 12 OURS$/m);
    assert.equal(originShow(origin, 'docs/fresh.md'), 'a\nb\n', 'an unmerged path is LF too');
  } finally {
    cleanup();
  }
});

test('publishToMaster: a conflicting edit pushes nothing and leaves origin unchanged', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    seedTracked(dir, 'shared.md', 'one\ntwo\nthree\n');
    const base = pubHeadOf(dir);
    const sib = cloneOf(origin);
    writeFileSync(join(sib, 'shared.md'), 'one\nTWO-SIBLING\nthree\n');
    execFileSync('git', ['-C', sib, 'commit', '-qam', 'sib']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
    const tipBefore = originTip(origin);
    const before = treeSnapshot(dir);
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'shared.md': 'one\nTWO-OURS\nthree\n', 'other.md': 'clean\n' },
      base,
      message: 'test: conflict',
      tool: 'unit-publish',
    });
    assert.equal(res.ok, false);
    assert.deepEqual(res.conflict, ['shared.md']);
    assert.equal(originTip(origin), tipBefore, 'origin unchanged');
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

test('publishToMaster: a sibling push between fetch and push is a CAS reject, rebuilt on the new tip', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const base = pubHeadOf(dir);
    let pushes = 0;
    let sibTip;
    const racing = (d, args, opts) => {
      if (args[0] === 'push' && pushes++ === 0) sibTip = sibPush(origin, 'sib.txt', 'sib\n');
      return git(d, args, opts);
    };
    const before = treeSnapshot(dir);
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'ours.txt': 'ours\n' },
      base,
      message: 'test: cas',
      tool: 'unit-publish',
      _git: racing,
    });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2, 'one lease rejection, one rebuild');
    assert.equal(pushes, 2);
    assert.equal(originShow(origin, 'sib.txt'), 'sib\n', "the sibling's commit survives");
    assert.equal(originShow(origin, 'ours.txt'), 'ours\n');
    const parent = execFileSync('git', ['--git-dir', origin, 'rev-parse', 'master^'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(parent, sibTip, 'rebuilt directly on the sibling tip (fast-forward, no rewrite)');
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

test('publishToMaster: a CAS reject that never clears exhausts with .publishExhausted', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const tip = originTip(origin);
    const nonFf = (d, args, opts) => {
      if (args[0] === 'push') {
        const e = new Error('push rejected');
        e.stderr = '! [rejected]        master -> master (stale info)';
        throw e;
      }
      return git(d, args, opts);
    };
    assert.throws(
      () =>
        publishToMaster({
          repoDir: dir,
          changes: { 'x.txt': 'x\n' },
          base: tip,
          message: 'test: exhaust',
          tool: 'unit-publish',
          attempts: 2,
          _git: nonFf,
        }),
      (e) => e.publishExhausted === true && /stale info/.test(errText(e.cause)),
    );
    assert.equal(originTip(origin), tip);
  } finally {
    cleanup();
  }
});

test('publishToMaster: null deletes a path; a delete whose tip blob moved is a conflict', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    seedTracked(dir, 'gone.md', 'bye\n');
    seedTracked(dir, 'kept.md', 'v1\n');
    const base = pubHeadOf(dir);
    const before = treeSnapshot(dir);
    const ok = publishToMaster({
      repoDir: dir,
      changes: { 'gone.md': null },
      base,
      message: 'test: delete',
      tool: 'unit-publish',
    });
    assert.equal(ok.ok, true);
    const names = execFileSync('git', ['--git-dir', origin, 'ls-tree', '--name-only', 'master'], {
      encoding: 'utf8',
    });
    assert.doesNotMatch(names, /gone\.md/);
    assert.match(names, /kept\.md/);
    // a sibling edits kept.md; our delete of it from the old base must conflict
    sibPush(origin, 'kept.md', 'v2\n');
    const tip = originTip(origin);
    const bad = publishToMaster({
      repoDir: dir,
      changes: { 'kept.md': null },
      base,
      message: 'test: delete conflict',
      tool: 'unit-publish',
    });
    assert.deepEqual(bad.conflict, ['kept.md']);
    assert.equal(originTip(origin), tip);
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

test('publishToRef: mutate(treeReader) re-runs on every attempt against the tip being built', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    let pushes = 0;
    const racing = (d, args, opts) => {
      if (args[0] === 'push' && pushes++ === 0) sibPush(origin, 'sib.txt', 'sib\n');
      return git(d, args, opts);
    };
    const seen = [];
    const res = publishToRef({
      repoDir: dir,
      ref: 'master',
      mutate: (reader) => {
        seen.push(reader.tip);
        const names = ['base.txt', 'sib.txt'].filter((p) => reader.read(p) !== null);
        return { 'gen.txt': names.join(',') + '\n' };
      },
      message: 'test: generated',
      tool: 'unit-publish',
      _git: racing,
    });
    assert.equal(res.ok, true);
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0], seen[1]);
    assert.equal(originShow(origin, 'gen.txt'), 'base.txt,sib.txt\n', 'regenerated on the new tip');
  } finally {
    cleanup();
  }
});

test('coordWrite: a multi-file write with a delete lands as one commit', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    commitFiles(dir, { 'docs/old.md': 'old\n', 'docs/keep.md': 'keep\n' });
    const tip = originTip(origin);
    const res = coordWrite(dir, {
      mutate: (reader) => ({
        'docs/old.md': null,
        'docs/new.md': reader.read('docs/old.md'),
        'docs/keep.md': 'kept, edited\n',
      }),
      message: 'docs: rename + edit',
      tool: 'unit-coord-publish',
      relPaths: ['docs/old.md', 'docs/new.md', 'docs/keep.md'],
    });
    assert.equal(
      execFileSync('git', ['--git-dir', origin, 'rev-parse', 'master^'], {
        encoding: 'utf8',
      }).trim(),
      tip,
      'one commit on the tip',
    );
    const names = execFileSync(
      'git',
      ['--git-dir', origin, 'ls-tree', '-r', '--name-only', 'master'],
      { encoding: 'utf8' },
    );
    assert.doesNotMatch(names, /docs\/old\.md/);
    assert.equal(originShow(origin, 'docs/new.md'), 'old\n');
    assert.equal(originShow(origin, 'docs/keep.md'), 'kept, edited\n');
    assert.equal(res.sha, originTip(origin));
  } finally {
    cleanup();
  }
});

test('coordWrite: a sibling push between fetch and push re-runs mutate on the new tip (sees its content)', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    let pushes = 0;
    const racing = (d, args, opts) => {
      if (args[0] === 'push' && pushes++ === 0) sibPush(origin, 'sib.txt', 'sibling content\n');
      return git(d, args, opts);
    };
    const views = [];
    const res = coordWrite(dir, {
      mutate: (reader) => {
        views.push({ tip: reader.tip, sib: reader.read('sib.txt') });
        return { 'gen.md': `sib=${reader.read('sib.txt') ?? 'none\n'}` };
      },
      message: 'docs: generated',
      tool: 'unit-coord-publish',
      _git: racing,
    });
    assert.equal(res.attempts, 2);
    assert.equal(views.length, 2);
    assert.equal(views[0].sib, null);
    assert.equal(views[1].sib, 'sibling content\n', "the re-run sees the sibling's content");
    assert.notEqual(views[0].tip, views[1].tip);
    assert.equal(originShow(origin, 'gen.md'), 'sib=sibling content\n');
    assert.equal(originShow(origin, 'sib.txt'), 'sibling content\n', 'the sibling commit survives');
  } finally {
    cleanup();
  }
});

test('coordWrite: exhaustion is marked coordWriteExhausted and classifies as exhausted-nonff', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const tip = originTip(origin);
    const nonFf = (d, args, opts) => {
      if (args[0] === 'push') {
        const e = new Error('push rejected');
        e.stderr = '! [rejected]        master -> master (stale info)';
        throw e;
      }
      return git(d, args, opts);
    };
    let threw;
    try {
      coordWrite(dir, {
        mutate: () => ({ 'x.md': 'x\n' }),
        message: 'm',
        tool: 'unit-exhaust',
        attempts: 2,
        _git: nonFf,
      });
    } catch (e) {
      threw = e;
    }
    assert.ok(threw);
    assert.equal(threw.coordWriteExhausted, true);
    assert.match(threw.message, /kept advancing/);
    assert.equal(coordErrorReason(threw), 'exhausted-nonff');
    assert.equal(originTip(origin), tip);
  } finally {
    cleanup();
  }
});

test('coordWrite: a path outside the sparse cone is refused (relPaths up front, mutate output per attempt)', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    writeFileSync(
      join(dir, 'coord.config.json'),
      JSON.stringify({ coordCheckoutExcludedTopLevel: ['backend'] }),
    );
    const tip = originTip(origin);
    let ran = false;
    assert.throws(
      () =>
        coordWrite(dir, {
          relPaths: ['backend/x.json'],
          mutate: () => {
            ran = true;
            return {};
          },
          message: 'm',
          tool: 'unit-cone',
        }),
      /sparse cone/,
    );
    assert.equal(ran, false, 'refused before any fetch or mutate');
    assert.throws(
      () =>
        coordWrite(dir, {
          mutate: () => ({ 'docs/ok.md': 'ok\n', 'backend/x.json': '{}' }),
          message: 'm',
          tool: 'unit-cone',
        }),
      /sparse cone/,
    );
    assert.equal(originTip(origin), tip, 'nothing pushed');
  } finally {
    cleanup();
  }
});

// ── plan 5400 Step C: three primitive fixes ──────────────────────────────────────────────────
// (1) A PERMANENT push refusal throws at once with git's message, never retried as contention.
test('coordWrite: a pre-receive hook decline throws at once with git’s message, never as contention', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const hook = join(origin, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "refused by policy" >&2\nexit 1\n');
    try {
      execFileSync('chmod', ['+x', hook]);
    } catch {
      /* Windows: Git for Windows runs the hook through sh without the bit */
    }
    const tip = originTip(origin);
    let pushes = 0;
    const counting = (d, args, opts) => {
      if (args[0] === 'push') pushes++;
      return git(d, args, opts);
    };
    let threw;
    try {
      coordWrite(dir, {
        mutate: () => ({ 'x.md': 'x\n' }),
        message: 'm',
        tool: 'unit-refused',
        attempts: 5,
        _git: counting,
      });
    } catch (e) {
      threw = e;
    }
    assert.ok(threw, 'the publish must throw');
    assert.equal(threw.pushRefused, true, 'tagged as a permanent refusal');
    assert.equal(threw.coordWriteExhausted, undefined, 'never classified as contention');
    assert.doesNotMatch(threw.message, /kept advancing|transient contention/i);
    assert.match(threw.message, /pre-receive hook declined/, "git's own message is carried");
    assert.equal(pushes, 1, 'not retried');
    assert.equal(coordErrorReason(threw), 'push-refused');
    assert.equal(originTip(origin), tip, 'nothing landed');
  } finally {
    cleanup();
  }
});

// ── plan 8480: a push origin answers with a bare "failed" ─────────────────────────────────────
// `answers` scripts one entry per push: 'failed' (rejected, nothing arrived), 'arrived' (it reached
// origin and was answered "failed" all the same), 'race' (a lost lease), 'hook' (a real refusal),
// 'ok'. The last entry repeats. `before(n)` runs ahead of push n; `after(n)` runs behind it.
const BARE_FAILED =
  ' ! [remote rejected] 0123abc -> master (failed)\nerror: failed to push some refs';
function scriptedPush(answers, { before, after, fetchFails } = {}) {
  const seen = { pushes: 0, waits: [] };
  const reject = (stderr) => Object.assign(new Error('Command failed: git push'), { stderr });
  const _git = (d, args, opts) => {
    if (args[0] === 'fetch' && fetchFails?.(seen))
      throw reject('fatal: unable to access: Could not resolve host');
    if (args[0] !== 'push') return git(d, args, opts);
    const n = ++seen.pushes;
    before?.(n);
    const answer = answers[Math.min(n, answers.length) - 1];
    if (answer === 'ok') return git(d, args, opts);
    if (answer === 'arrived') git(d, args, opts);
    after?.(n);
    if (answer === 'race') throw reject(' ! [rejected]        master -> master (stale info)');
    if (answer === 'hook')
      throw reject(' ! [remote rejected] 0123abc -> master (pre-receive hook declined)');
    throw reject(BARE_FAILED);
  };
  return { _git, _sleep: (ms) => seen.waits.push(ms), seen };
}
// Runs `fn` with console.error and console.log captured: { value | error, lines, out }.
function captured(fn) {
  const lines = [];
  const out = [];
  const realError = console.error;
  const realLog = console.log;
  console.error = (...a) => lines.push(a.join(' '));
  console.log = (...a) => out.push(a.join(' '));
  try {
    return { value: fn(), lines, out };
  } catch (error) {
    return { error, lines, out };
  } finally {
    console.error = realError;
    console.log = realLog;
  }
}
const closingEntry = (dir, tool) =>
  readCoordOpJournal(dir)
    .filter((e) => e.tool === tool)
    .at(-1);
const appendLine = (runs) => (reader) => {
  runs.push(reader.tip);
  return { 'base.txt': `${reader.read('base.txt')}one more\n` };
};
const writeX = () => ({ 'x.txt': 'x\n' });

// The one case whose "failed" comes from git itself: a proc-receive hook that reports
// `ng <ref> failed` makes the client print the genuine line, so the classifier is held to what git
// really writes and not to BARE_FAILED above. The hook is switched off while the publish waits.
test('8480: a push answered "failed" once, then accepted, publishes with one stderr line and a journal count', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const hook = join(origin, 'hooks', 'proc-receive');
    writeFileSync(
      hook,
      "#!/bin/sh\nprintf '000eversion=1\\n0000'\n" +
        "printf '0020ng refs/heads/master failed\\n0000'\ncat >/dev/null\n",
    );
    try {
      execFileSync('chmod', ['+x', hook]);
    } catch {
      /* Windows: Git for Windows runs the hook through sh without the bit */
    }
    const hookFor = (...a) => execFileSync('git', ['--git-dir', origin, 'config', ...a]);
    hookFor('receive.procReceiveRefs', 'refs/heads/master');
    const seen = { pushes: 0, waits: [], answers: [] };
    const _git = (d, args, opts) => {
      if (args[0] !== 'push') return git(d, args, opts);
      seen.pushes++;
      try {
        return git(d, args, opts);
      } catch (e) {
        seen.answers.push(errText(e));
        throw e;
      }
    };
    const _sleep = (ms) => {
      seen.waits.push(ms);
      hookFor('--unset', 'receive.procReceiveRefs');
    };
    const tool = 'unit-8480-once';
    const { value, error, lines, out } = captured(() =>
      publishToRef({
        repoDir: dir,
        ref: 'master',
        mutate: writeX,
        message: 'm',
        tool,
        _git,
        _sleep,
      }),
    );
    assert.equal(error, undefined);
    assert.equal(value.ok, true);
    assert.equal(value.sha, originTip(origin));
    assert.equal(seen.pushes, 2);
    assert.equal(seen.answers.length, 1);
    assert.match(
      seen.answers[0],
      /! \[remote rejected\] \S+ -> master \(failed\)/,
      "git's own line",
    );
    assert.equal(seen.waits.length, 1, 'one wait, through the seam');
    assert.equal(lines.length, 1, lines.join('\n'));
    assert.match(lines[0], /failed/);
    assert.deepEqual(out, [], 'nothing on stdout');
    const done = closingEntry(dir, tool);
    assert.equal(done.phase, 'done');
    assert.equal(done.remoteFailed, 1);

    // a publish that met no "failed" writes no such key
    publishToRef({
      repoDir: dir,
      ref: 'master',
      mutate: () => ({ 'y.txt': 'y\n' }),
      message: 'm',
      tool: 'unit-8480-clean',
    });
    assert.equal('remoteFailed' in closingEntry(dir, 'unit-8480-clean'), false);
  } finally {
    cleanup();
  }
});

for (const shape of ['plain', 'expectedTip', 'sibling on top']) {
  test(`8480: a push that arrived but was answered "failed" is a success, written once (${shape})`, () => {
    const { dir, origin, cleanup } = makeBareOrigin();
    try {
      const tip = originTip(origin);
      const runs = [];
      let arrived;
      const { _git, _sleep, seen } = scriptedPush(['arrived', 'ok'], {
        after: () => {
          arrived = originTip(origin);
          if (shape === 'sibling on top') sibPush(origin, 'sib.txt', 'sib\n');
        },
      });
      const tool = 'unit-8480-arrived';
      const { value, error } = captured(() =>
        publishToRef({
          repoDir: dir,
          ref: 'master',
          mutate: appendLine(runs),
          ...(shape === 'expectedTip' ? { expectedTip: tip } : {}),
          message: 'm',
          tool,
          _git,
          _sleep,
        }),
      );
      assert.equal(error, undefined);
      assert.equal(value.ok, true);
      assert.equal(value.sha, arrived, 'the sha of the commit that arrived');
      assert.equal(value.noop, undefined);
      assert.deepEqual(value.merged, []);
      assert.equal(runs.length, 1, 'mutate ran once');
      assert.equal(seen.pushes, 1);
      assert.equal(originShow(origin, 'base.txt'), 'base\none more\n', 'the line is there once');
      const done = closingEntry(dir, tool);
      assert.equal(done.phase, 'done');
      assert.equal(done.remoteFailed, 1);
    } finally {
      cleanup();
    }
  });
}

for (const shape of ['straight', 'coordWrite', 'deadlineMs', 'more tries asked for']) {
  test(`8480: "failed" every time stops after 8 pushes with an honest error (${shape})`, () => {
    const { dir, origin, cleanup } = makeBareOrigin();
    try {
      const tip = originTip(origin);
      const { _git, _sleep, seen } = scriptedPush(['failed']);
      const tool = 'unit-8480-always';
      const opts = {
        mutate: writeX,
        message: 'm',
        tool,
        _git,
        _sleep,
        ...(shape === 'deadlineMs' ? { deadlineMs: 5 * 60 * 1000 } : {}),
        ...(shape === 'more tries asked for' ? { attempts: 20 } : {}),
      };
      const { error, lines } = captured(() =>
        shape === 'coordWrite'
          ? coordWrite(dir, opts)
          : publishToRef({ ...opts, repoDir: dir, ref: 'master' }),
      );
      assert.ok(error, 'the publish must throw');
      assert.equal(seen.pushes, 8);
      assert.equal(error.pushRefused, true);
      assert.equal(error.publishExhausted, undefined);
      assert.equal(error.coordWriteExhausted, undefined);
      assert.match(error.message, /"failed" 8 times over \d+ s/);
      assert.match(error.message, /\[remote rejected\] 0123abc -> master \(failed\)/);
      assert.doesNotMatch(error.message, /kept advancing|transient contention/i);
      assert.doesNotMatch(error.message, /could not be checked|lost to another session/);
      assert.equal(coordErrorReason(error), 'push-refused');
      assert.equal(lines.length, 7, 'one line per retry, none for the last answer');
      assert.equal(originTip(origin), tip);
      const end = closingEntry(dir, tool);
      assert.equal(end.phase, 'error');
      assert.equal(end.errorClass, 'pushRefused');
      assert.equal(end.remoteFailed, 8);
    } finally {
      cleanup();
    }
  });
}

test('8480: a caller that asks for fewer tries keeps its own number, with a time limit too', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    for (const deadlineMs of [0, 5 * 60 * 1000]) {
      const { _git, _sleep, seen } = scriptedPush(['failed']);
      const { error } = captured(() =>
        publishToRef({
          repoDir: dir,
          ref: 'master',
          mutate: writeX,
          message: 'm',
          tool: 'unit-8480-few',
          attempts: 2,
          deadlineMs,
          _git,
          _sleep,
        }),
      );
      assert.equal(error?.pushRefused, true);
      assert.equal(seen.pushes, 2, `deadlineMs=${deadlineMs}`);
    }
  } finally {
    cleanup();
  }
});

test('8480: lost races before a last "failed" are named in the error', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const { _git, _sleep } = scriptedPush(['race', 'race', 'failed']);
    const tool = 'unit-8480-races-first';
    const { error } = captured(() =>
      coordWrite(dir, { mutate: writeX, message: 'm', tool, attempts: 3, _git, _sleep }),
    );
    assert.equal(error?.pushRefused, true, 'the last answer decides the tag (plan 8480 design 6)');
    assert.match(error.message, /"failed" 1 time over \d+ s/);
    assert.match(error.message, /2 other tries lost to another session/);
  } finally {
    cleanup();
  }
});

test('8480: when the 8th push had arrived, the publish succeeds', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const { _git, _sleep, seen } = scriptedPush([...Array(7).fill('failed'), 'arrived']);
    const tool = 'unit-8480-last';
    const { value, error } = captured(() =>
      publishToRef({
        repoDir: dir,
        ref: 'master',
        mutate: appendLine([]),
        message: 'm',
        tool,
        _git,
        _sleep,
      }),
    );
    assert.equal(error, undefined);
    assert.equal(value.ok, true);
    assert.equal(value.sha, originTip(origin));
    assert.equal(value.noop, undefined);
    assert.equal(seen.pushes, 8);
    assert.equal(originShow(origin, 'base.txt'), 'base\none more\n');
    const done = closingEntry(dir, tool);
    assert.equal(done.phase, 'done');
    assert.equal(done.remoteFailed, 8);
  } finally {
    cleanup();
  }
});

for (const via of ['straight', 'coordWrite']) {
  const publish = (dir, opts) =>
    via === 'coordWrite'
      ? coordWrite(dir, opts)
      : publishToRef({ ...opts, repoDir: dir, ref: 'master' });

  test(`8480: "failed" answers followed by lost races end in today's message plus the count (${via})`, () => {
    const { dir, origin, cleanup } = makeBareOrigin();
    try {
      const tip = originTip(origin);
      const { _git, _sleep, seen } = scriptedPush(['failed', 'failed', 'race']);
      const tool = 'unit-8480-mixed';
      const { error } = captured(() =>
        publish(dir, { mutate: writeX, message: 'm', tool, attempts: 4, _git, _sleep }),
      );
      assert.ok(error);
      assert.equal(error[via === 'coordWrite' ? 'coordWriteExhausted' : 'publishExhausted'], true);
      assert.equal(error.pushRefused, undefined);
      assert.match(error.message, /kept advancing/);
      assert.match(error.message, /"failed" 2 times/);
      assert.equal(seen.pushes, 4);
      assert.equal(originTip(origin), tip);
      assert.equal(closingEntry(dir, tool).remoteFailed, 2);
    } finally {
      cleanup();
    }
  });

  test(`8480: when origin cannot be asked at the end, the error says so (${via})`, () => {
    const { dir, cleanup } = makeBareOrigin();
    try {
      // through coordWrite the last answer is a lost race, straight it is a "failed"
      const answers = via === 'coordWrite' ? ['failed', 'race'] : ['failed'];
      const { _git, _sleep } = scriptedPush(answers, { fetchFails: (seen) => seen.pushes >= 2 });
      const { error } = captured(() =>
        publish(dir, {
          mutate: writeX,
          message: 'm',
          tool: 'unit-8480-unchecked',
          attempts: 2,
          _git,
          _sleep,
        }),
      );
      assert.ok(error);
      assert.match(error.message, /could not be checked whether .* arrived/);
      assert.match(error.message, /Could not resolve host/);
    } finally {
      cleanup();
    }
  });
}

test('8480: giving up for any other reason still asks origin once whether a "failed" push arrived', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    // origin shows the first commit only when the second push is refused for a real reason
    let first;
    const { _git, _sleep } = scriptedPush(['failed', 'hook'], {
      before: (n) => {
        if (n === 2) git(dir, ['push', '-q', 'origin', `${first}:refs/heads/master`]);
      },
    });
    const spying = (d, args, opts) => {
      if (args[0] === 'push') first ??= args.at(-1).split(':')[0];
      return _git(d, args, opts);
    };
    const { value, error } = captured(() =>
      publishToRef({
        repoDir: dir,
        ref: 'master',
        mutate: writeX,
        message: 'm',
        tool: 'unit-8480-late',
        _git: spying,
        _sleep,
      }),
    );
    assert.equal(error, undefined);
    assert.equal(value.sha, first);
    assert.equal(originTip(origin), first);
  } finally {
    cleanup();
  }
});

// (2) The push is time-bounded; a killed push is ambiguous, so origin is asked.
test('coordWrite: a push that times out is checked against origin — landed is success, else a clear timeout error', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const timeout = () =>
      Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT', pid: 424242 });
    const reaped = [];
    // (a) the push hangs and is killed BEFORE reaching origin: a clear timeout error
    const tip = originTip(origin);
    const seenTimeouts = [];
    const neverLands = (d, args, opts) => {
      if (args[0] === 'push') {
        seenTimeouts.push(opts?.timeout);
        throw timeout();
      }
      return git(d, args, opts);
    };
    let threw;
    try {
      coordWrite(dir, {
        mutate: () => ({ 'a.md': 'a\n' }),
        message: 'm',
        tool: 'unit-timeout',
        attempts: 3,
        pushTimeoutMs: 4321,
        _killTree: (proc) => reaped.push(proc),
        _git: neverLands,
      });
    } catch (e) {
      threw = e;
    }
    assert.ok(threw, 'an unlanded timed-out push must throw');
    assert.equal(threw.pushTimeout, true);
    assert.match(threw.message, /did not finish within 4s/);
    assert.match(threw.message, /origin does not carry it/);
    assert.equal(coordErrorReason(threw), 'push-timeout');
    assert.deepEqual(seenTimeouts, [4321], 'the bound reaches the push, and it is not retried');
    assert.equal(originTip(origin), tip, 'nothing landed');
    assert.equal(reaped.length, 1, 'the hung push tree was reaped');

    // (b) the push reached origin, THEN the client was killed: the publish succeeded
    const landsThenTimesOut = (d, args, opts) => {
      if (args[0] === 'push') {
        git(d, args, { ...opts, timeout: undefined });
        throw timeout();
      }
      return git(d, args, opts);
    };
    const res = coordWrite(dir, {
      mutate: () => ({ 'b.md': 'b\n' }),
      message: 'm',
      tool: 'unit-timeout',
      _killTree: (proc) => reaped.push(proc),
      _git: landsThenTimesOut,
    });
    assert.ok(res.sha && !res.noop, 'success, with the published sha');
    assert.equal(originTip(origin), res.sha, 'origin carries the commit the killed push sent');
    assert.equal(
      execFileSync('git', ['--git-dir', origin, 'show', 'master:b.md'], { encoding: 'utf8' }),
      'b\n',
    );
  } finally {
    cleanup();
  }
});

// (3) coordWrite reads only the cone key from coord.config.json: an unrelated malformed field
// never blocks a write, an unreadable config or a malformed cone key refuses it (fail closed).
test('coordWrite: an unrelated malformed coord.config.json field does not abort the publish; a broken cone key refuses', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    writeFileSync(
      join(dir, 'coord.config.json'),
      JSON.stringify({
        coordCheckoutExcludedTopLevel: ['backend'],
        seedLane: 42,
        deployServices: 'x',
      }),
    );
    const res = coordWrite(dir, {
      mutate: () => ({ 'docs/ok.md': 'ok\n' }),
      message: 'm',
      tool: 'unit-config',
    });
    assert.equal(originTip(origin), res.sha, 'published despite the malformed unrelated fields');
    // the cone key itself still applies
    assert.throws(
      () =>
        coordWrite(dir, {
          relPaths: ['backend/x.json'],
          mutate: () => ({}),
          message: 'm',
          tool: 't',
        }),
      /sparse cone/,
    );
    // the cone is a safety check: an unparseable config, or a malformed cone key, refuses the
    // write (fail closed) and publishes nothing
    const write = (path) =>
      coordWrite(dir, {
        mutate: () => ({ [path]: path.endsWith('.json') ? '{}\n' : 'x\n' }),
        message: 'm',
        tool: 'unit-config',
      });
    for (const [body, why] of [
      ['{ not json', /cannot be read or parsed/],
      [JSON.stringify({ coordCheckoutExcludedTopLevel: 'backend' }), /not a list/],
      ['null', /not a JSON object/],
      ['[]', /not a JSON object/],
      ['7', /not a JSON object/],
      [JSON.stringify({ coordCheckoutExcludedTopLevel: ['backend', 7] }), /not a list/],
      [JSON.stringify({ coordCheckoutExcludedTopLevel: ['backend', ' '] }), /not a list/],
    ]) {
      writeFileSync(join(dir, 'coord.config.json'), body);
      const before = originTip(origin);
      assert.throws(() => write('backend/sneak.json'), why, body);
      assert.throws(() => write('docs/two.md'), why, body);
      assert.equal(originTip(origin), before, `nothing published under ${body}`);
    }
    // a config that exists but cannot be read (here: a directory, EISDIR) refuses too
    rmSync(join(dir, 'coord.config.json'));
    mkdirSync(join(dir, 'coord.config.json'));
    const beforeDir = originTip(origin);
    assert.throws(() => write('backend/sneak.json'), /refusing the write/);
    assert.equal(originTip(origin), beforeDir, 'nothing published under an unreadable config');
    rmSync(join(dir, 'coord.config.json'), { recursive: true });
    // a missing config, a config without the key, or a null key is the empty core default
    // (loadCoordConfig's `merged[key] ?? []`): no excludes
    const res2 = write('backend/no-config.json');
    assert.equal(originTip(origin), res2.sha, 'no config: nothing excluded');
    writeFileSync(join(dir, 'coord.config.json'), '{"seedLane": 42}');
    const res3 = write('backend/no-key.json');
    assert.equal(originTip(origin), res3.sha, 'no key: nothing excluded');
    writeFileSync(join(dir, 'coord.config.json'), '{"coordCheckoutExcludedTopLevel": null}');
    const res4 = write('backend/null-key.json');
    assert.equal(originTip(origin), res4.sha, 'null key: nothing excluded');
  } finally {
    cleanup();
  }
});

// Task 6 dogfood: the automated form of the manual two-terminal race. TWO real
// OS processes (coordWrite is synchronous, so genuine concurrency needs separate
// processes), each its OWN clone of one origin, both coordWrite an idempotent
// upsert into the SAME file at the same instant. Neither may throw; the loser's lease is
// rejected and its mutate re-runs on the new tip, so BOTH lines end up on origin.
test('coordWrite: two concurrent writers to the same file both land (lease retry re-runs mutate, no lost write)', async () => {
  const { origin, dir, cleanup } = makeBareOrigin(); // dir = writer A's clone
  try {
    const B = cloneOf(origin); // writer B's clone
    const root = dirname(origin);
    const modUrl = new URL('./coord-git.mjs', import.meta.url).href;
    const fixture = join(root, 'race-writer.mjs');
    writeFileSync(
      fixture,
      [
        'const { coordWrite } = await import(process.env.CW_MOD);',
        'const dir = process.env.CW_DIR, line = process.env.CW_LINE;',
        'coordWrite(dir, {',
        "  relPaths: ['shared.txt'],",
        '  mutate: (reader) => {',
        "    const cur = reader.read('shared.txt') || '';",
        "    const lines = cur.split('\\n').filter(Boolean);",
        '    if (!lines.includes(line)) lines.push(line);',
        '    lines.sort();',
        "    return { 'shared.txt': lines.join('\\n') + '\\n' };",
        '  },',
        "  message: 'race ' + line, tool: 'race', attempts: 25,",
        '});',
        '',
      ].join('\n'),
    );
    const run = (writerDir, line) =>
      new Promise((res) => {
        const cp = spawn(process.execPath, [fixture], {
          env: { ...process.env, CW_MOD: modUrl, CW_DIR: writerDir, CW_LINE: line },
        });
        let err = '';
        cp.stderr.on('data', (d) => (err += d));
        cp.on('close', (code) => res({ code, err }));
      });
    const [ra, rb] = await Promise.all([run(dir, 'AAA'), run(B, 'BBB')]);
    assert.equal(ra.code, 0, `writer A threw: ${ra.err}`);
    assert.equal(rb.code, 0, `writer B threw: ${rb.err}`);
    execFileSync('git', ['-C', dir, 'fetch', '-q', 'origin', 'master']);
    const final = execFileSync('git', ['-C', dir, 'show', 'origin/master:shared.txt'], {
      encoding: 'utf8',
    });
    assert.match(final, /AAA/, "writer A's line must survive on origin");
    assert.match(final, /BBB/, "writer B's line must survive on origin");
  } finally {
    cleanup();
  }
});

// plan 5400: coordWrite makes no local commit, so the plan-980 half-land commit tolerance has no
// coordWrite path left to test. The plan-983 ref-lock retry now matters on the PUSH, the one spawn
// that still updates refs.
test('plan 983/5400: coordWrite retries a ref-lock race on the push and the doc lands with correct content', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    let fired = false;
    // A ref-lock CAS failure aborts BEFORE the ref moves, so the seam throws WITHOUT running git
    // on the first push; gitWithLockRetry's ref-lock retry carries the publish through.
    const _git = (d, a, o) => {
      if (a[0] === 'push' && !fired) {
        fired = true;
        throw new Error(
          "error: cannot lock ref 'refs/remotes/origin/master': is at fc5b3e209 but expected 2d025363c",
        );
      }
      return git(d, a, o);
    };
    const res = coordWrite(dir, {
      relPaths: ['f.txt'],
      mutate: () => ({ 'f.txt': 'ref-lock-survivor\n' }),
      message: 'test: ref-lock race on push',
      tool: 'unit',
      _git,
    });
    assert.ok(res.attempts >= 1, 'coordWrite returned success, not a throw');
    assert.ok(fired, 'the ref-lock race was actually injected on the push');
    execFileSync('git', ['-C', dir, 'fetch', '-q', 'origin', 'master']);
    assert.equal(
      execFileSync('git', ['-C', dir, 'show', 'origin/master:f.txt'], { encoding: 'utf8' }),
      'ref-lock-survivor\n',
      'the doc landed on origin with the mutate content after the ref-lock retry',
    );
    const body = execFileSync('git', ['-C', dir, 'log', '-1', '--format=%B', 'origin/master'], {
      encoding: 'utf8',
    });
    assert.match(body, new RegExp(`${COORD_TRAILER}: unit`), 'the Coord-Write trailer survived');
  } finally {
    cleanup();
  }
});

test('ensureSparseCheckout (top-level cone): a NEW top-level directory is picked up, not frozen by the marker', () => {
  // The whole point of keying the cone off an EXCLUDE list is that a new coordination directory is
  // materialised automatically. A marker trusted by existence alone would freeze the first
  // computed list and silently leave the new directory out of the checkout.
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    assert.equal(
      coneApply(cdir, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL }),
      false,
      'steady state should be a no-op',
    );
    // a sibling lands a brand-new top-level coordination tree
    mkdirSync(join(repo.root, 'seed', 'newcoord'), { recursive: true });
    writeFileSync(join(repo.root, 'seed', 'newcoord', 'thing.md'), '# new\n');
    repo.g(join(repo.root, 'seed'), 'add', '-A');
    repo.g(join(repo.root, 'seed'), 'commit', '-qm', 'add newcoord');
    repo.g(join(repo.root, 'seed'), 'push', '-q', 'origin', 'master');
    const cdir2 = coneWorktree(repo);
    assert.ok(
      existsSync(join(cdir2, 'newcoord/thing.md')),
      'a new top-level dir must be materialised, not frozen out by the marker',
    );
    // and the excluded trees are still excluded
    assert.ok(!existsSync(join(cdir2, 'backend/data/f0.json')));
  } finally {
    repo.cleanup();
  }
});

test('forceCoordDense: a lock-contended `disable` is retried, not swallowed into a narrowed checkout', () => {
  // /gpt-review key 606a54. forceCoordDense runs inside the coord-write lock immediately after two
  // `set` attempts failed, so index-lock contention is the likeliest reason all three would fail
  // together -- and a bare `_git` swallowed that transient error, leaving the checkout narrowed,
  // which is exactly the state this function exists to prevent. Routing the disable through
  // gitWithLockRetry makes the fallback survive contention while keeping the swallow-on-real-
  // failure contract (a non-lock error is rethrown by the helper and caught here as before).
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    const admin = repo.g(cdir, 'rev-parse', '--absolute-git-dir').trim();
    rmSync(join(admin, CONE_MARKER));
    let disables = 0;
    const contended = (d, args, opts) => {
      // both cone attempts fail, driving execution into the dense fallback
      if (args[0] === 'sparse-checkout' && args[1] === 'set') throw new Error('set exploded');
      if (args[0] === 'sparse-checkout' && args[1] === 'disable' && disables++ === 0)
        throw new Error("fatal: Unable to create '.git/index.lock': File exists.");
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(
      coneApply(cdir, {
        excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
        _git: contended,
      }),
      false,
    );
    assert.ok(disables > 1, 'the contended disable must be retried, not swallowed after one try');
    // dense means dense: the coordination trees AND the excluded app trees are all back
    for (const kept of ['docs/handoff/board.md', 'wiki/index.md', 'output/reports/r.md'])
      assert.ok(existsSync(join(cdir, kept)), `${kept} must survive a contended dense fallback`);
    assert.ok(
      existsSync(join(cdir, 'backend/data/f0.json')),
      'a lock-contended disable must still reach DENSE, never leave the checkout narrowed',
    );
    assert.ok(!existsSync(join(admin, CONE_MARKER)));
  } finally {
    repo.cleanup();
  }
});

test('sparseConeDirs: a top-level exclude list is every top-level directory minus the excluded ones (the plan-3802 cone, unchanged)', () => {
  const repo = makeNestedConeRepo();
  try {
    const dirs = sparseConeDirs(repo.main, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL });
    const top = repo
      .g(repo.main, 'ls-tree', '--name-only', '-d', 'origin/master')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    assert.deepEqual(
      dirs,
      top.filter((d) => !COORD_CHECKOUT_EXCLUDED_TOP_LEVEL.includes(d)),
    );
    assert.ok(!dirs.some((d) => d.includes('/')), 'a top-level exclude never descends');
  } finally {
    repo.cleanup();
  }
});

test('sparseConeDirs: a NESTED exclude becomes the sibling set at every ancestor level', () => {
  const repo = makeNestedConeRepo();
  try {
    const dirs = sparseConeDirs(repo.main, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS });
    // Every non-ancestor top-level directory whole ...
    for (const whole of ['docs', 'frontend', 'wiki', 'output']) assert.ok(dirs.includes(whole));
    // ... the ancestors themselves NOT as a whole (that would drag the excluded path in) ...
    assert.ok(!dirs.includes('backend'));
    assert.ok(!dirs.includes('backend/data'));
    assert.ok(!dirs.includes('backend/data/data-pipeline'));
    for (const ex of PLAN_WORKTREE_EXCLUDED_PATHS) assert.ok(!dirs.includes(ex), ex);
    // ... and the siblings at each ancestor level instead.
    assert.ok(dirs.includes('backend/src'));
    assert.ok(dirs.includes('backend/data/other-study'));
    assert.ok(dirs.includes('backend/data/data-pipeline/observations'));
    // A trailing slash or a Windows separator on the exclude spells the same path.
    assert.deepEqual(
      sparseConeDirs(repo.main, {
        excludes: PLAN_WORKTREE_EXCLUDED_PATHS.map((p) => `${p.replace(/\//g, '\\')}/`),
      }),
      dirs,
    );
  } finally {
    repo.cleanup();
  }
});

test('sparseConeDirs: an EMPTY exclude list means DENSE (null), never a cone of every current top-level dir (plan 4071 review round 1, finding 31e460)', () => {
  const repo = makeNestedConeRepo();
  try {
    // Direct unit check: nothing to exclude -> no cone, not "every top-level dir happens to
    // be included".
    assert.equal(sparseConeDirs(repo.main, { excludes: [] }), null);
    // And the caller that actually cuts a worktree must never even ATTEMPT a
    // `sparse-checkout set` when handed an empty list -- a config-less repo's plan worktrees
    // stay fully dense, so a later rebase/merge adding a new top-level directory is never
    // silently left off an already-cut tree.
    const wt = join(repo.main, '.claude', 'worktrees', 'p-empty');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-empty',
      wt,
      'origin/master',
    );
    const calls = [];
    const spy = (d, args, opts) => {
      calls.push(args);
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: [], _git: spy }), false);
    assert.ok(
      !calls.some((a) => a[0] === 'sparse-checkout' && a[1] === 'set'),
      'an empty exclude list must never invoke sparse-checkout set',
    );
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] });
    // The worktree still populates fully -- dense, not stuck --no-checkout.
    repo.g(wt, 'checkout');
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
  } finally {
    repo.cleanup();
  }
});

test('ensurePlanSparseCheckout: an empty exclude list disables an ALREADY-sparse checkout back to dense (plan 4071 review round 2, keys 26b7de, 504c8b, 51f33d)', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-shrink');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-shrink',
      wt,
      'origin/master',
    );
    // Cut sparse first, as if the worktree config used to carry an exclusion list.
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true, 'precondition: the checkout starts sparse');
    // The exclusion list is now empty (e.g. coord.config.json's list was cleared) -- the tree
    // must actively become dense, not stay narrowed because sparseConeDirs returned null.
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: [] }), true);
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] }, 'cone disabled');
    assert.equal(planWorktreeIsSparse(wt), false);
    const admin = repo.g(wt, 'rev-parse', '--absolute-git-dir').trim();
    assert.ok(!existsSync(join(admin, PLAN_SPARSE_MARKER)), 'stale marker removed');
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'the previously excluded store is materialised',
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('ensurePlanSparseCheckout: an empty exclude list over an ALREADY-dense checkout makes no sparse-checkout git call at all', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-stay-dense');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-stay-dense',
      wt,
      'origin/master',
    );
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), false, 'precondition: never sparsified');
    const calls = [];
    const spy = (d, args, opts) => {
      calls.push(args);
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: [], _git: spy }), false);
    assert.ok(
      !calls.some((a) => a[0] === 'sparse-checkout'),
      'an already-dense checkout takes no sparse-checkout call of any kind',
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('ensurePlanSparseCheckout + widenPlanWorktree: the excluded folder stays off disk, ancestor files land, and widening is one call', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p1');
    mkdirSync(dirname(wt), { recursive: true });
    // The plan-3802 sequence cut-worktree.mjs uses for a sparse plan cut: create empty, narrow,
    // then populate -- the dense tree is never written and then deleted again.
    repo.g(repo.main, 'worktree', 'add', '--no-checkout', '-b', 'worktree-p1', wt, 'origin/master');
    assert.equal(planWorktreeIsSparse(wt), false, 'no marker before the cone is applied');
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true);
    for (const kept of [
      'package.json',
      'docs/INDEX.md',
      'frontend/src/c0.tsx',
      'backend/package.json',
      'backend/src/index.ts',
      'backend/data/README.md',
      'backend/data/other-study/rows.json',
      // The excluded folder's PARENT stays: its contract files and small siblings are on disk.
      'backend/data/data-pipeline/observations/o.jsonl',
    ])
      assert.ok(existsSync(join(wt, kept)), `expected ${kept} on disk`);
    assert.ok(
      !existsSync(join(wt, 'backend/data/data-pipeline/render-store')),
      'excluded store must be absent',
    );
    // Still fully in the index and the commit -- only which blobs reach disk changes.
    assert.match(
      repo.g(wt, 'ls-files', '-v', '--', 'backend/data/data-pipeline/render-store'),
      /^S backend\/data\/data-pipeline\/render-store\/r0\.json/m,
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
    // Steady state is a no-op; the marker carries the exact list and git's own list agrees.
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), false);
    const admin = repo.g(wt, 'rev-parse', '--absolute-git-dir').trim();
    assert.ok(existsSync(join(admin, PLAN_SPARSE_MARKER)));
    assert.deepEqual(readSparseState(wt), {
      enabled: true,
      dirs: sparseConeDirs(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, ref: 'HEAD' }),
    });
    // The marker is the POSITIVE identity: without it a sparse tree is "not one of ours" and is
    // left alone by the gates; the next apply re-writes it and it is ours again.
    rmSync(join(admin, PLAN_SPARSE_MARKER));
    assert.equal(planWorktreeIsSparse(wt), false, 'sparse but unmarked = not a plan worktree');
    assert.equal(widenPlanWorktree(wt), false, 'and never widened by a gate');
    assert.equal(
      ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      true,
      'the missing marker is re-written once',
    );
    assert.ok(existsSync(join(admin, PLAN_SPARSE_MARKER)));
    assert.equal(planWorktreeIsSparse(wt), true);
    // Widen: EVERYTHING materialises (a disable, not an add of the six paths -- a directory a
    // later merge brought in under an excluded ancestor comes in too), the config flips, the
    // worktree reads dense from here on.
    assert.equal(widenPlanWorktree(wt), true);
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/observations/o.jsonl')));
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] });
    assert.equal(planWorktreeIsSparse(wt), false);
    assert.ok(!existsSync(join(admin, PLAN_SPARSE_MARKER)));
    assert.equal(widenPlanWorktree(wt), false, 'idempotent: a dense worktree is a no-op');
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
    assert.equal(
      repo.g(wt, 'ls-files', '-v', '--', 'backend/data/data-pipeline/render-store').match(/^S /gm),
      null,
      'nothing is skip-worktree after a widen',
    );
  } finally {
    repo.cleanup();
  }
});

test('planWorktreeIsSparse recognises a marker from an EARLIER generation -- a PLAN_SPARSE_MARKER bump must not orphan worktrees already cut (plan 4110)', () => {
  // gpt-review keys angle-B / angle-C / claude-data-grounding. The marker is written under the
  // admin dir by NAME, and recognition used to test for exactly the CURRENT name -- so bumping
  // the marker (which a planWorktreeExcludedPaths config change requires) made every worktree
  // already on disk read dense, silently no-op its widen, and run the store-reading gates
  // against a tree with no stores. That breaks OTHER sessions' in-flight worktrees, not the one
  // landing the bump, so it is pinned here rather than left for the next bump to rediscover.
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-gen');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-gen',
      wt,
      'origin/master',
    );
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    const admin = repo.g(wt, 'rev-parse', '--absolute-git-dir').trim();
    assert.ok(existsSync(join(admin, PLAN_SPARSE_MARKER)));

    // Simulate a worktree cut under the PREVIOUS generation: rename the marker back to v1 and
    // leave git's own sparse config exactly as it is. This is the on-disk state of every
    // worktree cut before a bump lands.
    const older = join(admin, 'plan-sparse-v1');
    renameSync(join(admin, PLAN_SPARSE_MARKER), older);
    assert.notEqual(
      PLAN_SPARSE_MARKER,
      'plan-sparse-v1',
      'precondition: the constant has moved past v1',
    );
    assert.ok(!existsSync(join(admin, PLAN_SPARSE_MARKER)));

    assert.equal(
      planWorktreeIsSparse(wt),
      true,
      'an older-generation marker is still OUR sparse worktree',
    );
    assert.equal(
      widenPlanWorktree(wt),
      true,
      'and a gate can still widen it -- the silent no-op is what the bump used to cause',
    );
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] });
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'the heavy store actually materialised',
    );
    assert.ok(!existsSync(older), 'the widen clears whichever generation it found');
    assert.equal(widenPlanWorktree(wt), false, 'still idempotent once dense');
  } finally {
    repo.cleanup();
  }
});

test('ensurePlanSparseCheckout: a marker that cannot be written forces the cut DENSE -- no sparse-but-unmarked state exists', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-nomarker');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-nomarker',
      wt,
      'origin/master',
    );
    const unwritable = () => {
      throw new Error('EACCES: marker');
    };
    assert.equal(
      ensurePlanSparseCheckout(wt, {
        excludes: PLAN_WORKTREE_EXCLUDED_PATHS,
        _writeFileSync: unwritable,
      }),
      false,
    );
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] }, 'forced dense');
    assert.equal(planWorktreeIsSparse(wt), false);
    repo.g(wt, 'checkout');
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    // a later healthy call applies the cone and writes the marker
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    assert.equal(planWorktreeIsSparse(wt), true);
  } finally {
    repo.cleanup();
  }
});

test('readSparseState: git boolean spellings count, an inherited global setting does not', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-bool');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-bool',
      wt,
      'origin/master',
    );
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    repo.g(wt, 'config', '--worktree', 'core.sparseCheckout', 'yes');
    assert.equal(readSparseState(wt).enabled, true, '"yes" is true');
    repo.g(wt, 'config', '--worktree', 'core.sparseCheckout', '1');
    assert.equal(readSparseState(wt).enabled, true, '"1" is true');
    assert.equal(planWorktreeIsSparse(wt), true);
    repo.g(wt, 'config', '--worktree', 'core.sparseCheckout', 'true');
    // A DENSE worktree whose repo-level (shared) config says sparse is still dense: the read is
    // worktree-scoped, so the shared-config layer never masquerades as this worktree's state.
    const dense = join(repo.main, '.claude', 'worktrees', 'p-bool-dense');
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-p-bool-dense', dense, 'origin/master');
    assert.equal(readSparseState(dense).enabled, false);
    assert.equal(planWorktreeIsSparse(dense), false);
    assert.equal(widenPlanWorktree(dense), false);
  } finally {
    repo.cleanup();
  }
});

test('widenPlanWorktree / planWorktreeIsSparse: a dense plan worktree (no marker) is left alone', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'dense1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-dense1', wt, 'origin/master');
    assert.equal(planWorktreeIsSparse(wt), false);
    assert.equal(widenPlanWorktree(wt), false);
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    // A tree coned by anything other than the plan cut is NOT a plan worktree either.
    const cdir = coneWorktree(repo);
    assert.equal(planWorktreeIsSparse(cdir), false);
  } finally {
    repo.cleanup();
  }
});

test('sparseConeDirs: a nested ls-tree that fails yields NO cone (null), never a partial one', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-partial');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-partial',
      wt,
      'origin/master',
    );
    const flaky = (d, args, opts) => {
      // the root listing works; the descent into backend/ (an excluded path's ancestor) fails
      if (args[0] === 'ls-tree' && args.includes('--') && /^backend\//.test(args[args.length - 1]))
        throw new Error('transient: cannot read tree');
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(
      sparseConeDirs(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, ref: 'HEAD', _git: flaky }),
      null,
    );
    // ...so the plan cut's helper leaves the worktree dense instead of applying a cone that
    // would lack every backend/ sibling.
    assert.equal(
      ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, _git: flaky }),
      false,
    );
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] });
    repo.g(wt, 'checkout');
    assert.ok(existsSync(join(wt, 'backend/src/index.ts')));
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
  } finally {
    repo.cleanup();
  }
});

// ── plan 4020: narrowPlanWorktree / planNarrowBlockers -- the missing half of widenPlanWorktree ──

test('narrowPlanWorktree: a DENSE worktree that never carried a cone is narrowed -- stores leave disk, ancestor files stay, git status is clean', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-dense1');
    mkdirSync(dirname(wt), { recursive: true });
    // Plain `worktree add`, no `--no-checkout`, no cone applied -- a genuinely dense worktree,
    // the same shape as the existing "dense plan worktree (no marker)" test above.
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-dense1', wt, 'origin/master');
    assert.equal(planWorktreeIsSparse(wt), false, 'dense: no marker, no cone applied yet');
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));

    const result = narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS });
    assert.deepEqual(result, {
      narrowed: true,
      excluded: [...PLAN_WORKTREE_EXCLUDED_PATHS],
      untracked: [],
    });
    for (const ex of PLAN_WORKTREE_EXCLUDED_PATHS)
      assert.ok(!existsSync(join(wt, ex)), `expected ${ex} off disk after narrowing`);
    // The excluded folder's PARENT -- its contract files and small siblings -- stays on disk.
    for (const kept of [
      'backend/package.json',
      'backend/src/index.ts',
      'backend/data/README.md',
      'backend/data/other-study/rows.json',
      'backend/data/data-pipeline/observations/o.jsonl',
    ])
      assert.ok(existsSync(join(wt, kept)), `expected ${kept} to stay on disk`);
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: an ALREADY-sparse worktree is a no-op, mirroring widenPlanWorktree', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-sparse1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-narrow-sparse1',
      wt,
      'origin/master',
    );
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.equal(
      narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      false,
      'already sparse: nothing to do',
    );
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: REFUSES on STAGED (not yet committed) content under an excluded store, and changes nothing', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-staged1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-staged1', wt, 'origin/master');
    const staged = join(wt, 'backend/data/data-pipeline/render-store/r1.json');
    writeFileSync(staged, '{"staged":true}\n');
    repo.g(wt, 'add', 'backend/data/data-pipeline/render-store/r1.json');
    assert.throws(
      () => narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      /REFUSED/,
    );
    assert.equal(readFileSync(staged, 'utf8'), '{"staged":true}\n');
    assert.equal(planWorktreeIsSparse(wt), false);
    assert.match(repo.g(wt, 'status', '--porcelain').trim(), /render-store\/r1\.json/);
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: an in-progress MERGE_HEAD blocks the narrow; removing it lets a retry succeed', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-merge1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-merge1', wt, 'origin/master');
    const admin = repo.g(wt, 'rev-parse', '--absolute-git-dir').trim();
    writeFileSync(join(admin, 'MERGE_HEAD'), `${repo.g(wt, 'rev-parse', 'HEAD').trim()}\n`);
    assert.throws(
      () => narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      /REFUSED/,
    );
    assert.equal(planWorktreeIsSparse(wt), false, 'nothing changed while MERGE_HEAD stood');
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    rmSync(join(admin, 'MERGE_HEAD'));
    assert.deepEqual(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), {
      narrowed: true,
      excluded: [...PLAN_WORKTREE_EXCLUDED_PATHS],
      untracked: [],
    });
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: untracked content under an excluded store does NOT block, and is named in the returned untracked array', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-untracked1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-untracked1', wt, 'origin/master');
    const scratch = join(wt, 'backend/data/data-pipeline/render-store/scratch.json');
    writeFileSync(scratch, '{"scratch":true}\n');
    const result = narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS });
    assert.equal(result.narrowed, true);
    assert.deepEqual(result.excluded, [...PLAN_WORKTREE_EXCLUDED_PATHS]);
    assert.deepEqual(result.untracked, ['backend/data/data-pipeline/render-store/scratch.json']);
    assert.equal(planWorktreeIsSparse(wt), true);
    // sparse-checkout does not manage untracked content, so nothing forces it off disk.
    assert.ok(existsSync(scratch), 'the untracked file survives the narrow');
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree round-trips with widenPlanWorktree: narrow, widen, narrow again all succeed', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-roundtrip1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-roundtrip1', wt, 'origin/master');
    assert.deepEqual(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), {
      narrowed: true,
      excluded: [...PLAN_WORKTREE_EXCLUDED_PATHS],
      untracked: [],
    });
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.equal(widenPlanWorktree(wt), true);
    assert.equal(planWorktreeIsSparse(wt), false);
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'the store is back on disk after widening',
    );
    assert.deepEqual(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), {
      narrowed: true,
      excluded: [...PLAN_WORKTREE_EXCLUDED_PATHS],
      untracked: [],
    });
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

// gpt-review cluster cba137/98e984/0ce9f3/a3f9ae/415ad8 (five finders, one root cause): the
// "already sparse" no-op must key on the cone git is ACTUALLY holding, not on the marker alone.
// A `sparse-checkout add` over a marked worktree leaves the marker matching and
// core.sparseCheckout enabled while a store sits back on disk -- and a narrow that answers
// "nothing to do" there is the exact silent-miss this plan exists to eliminate: the caller is
// told the stores are gone while 3.7 GB is still eating the allowance.
test('narrowPlanWorktree: a marked sparse worktree whose cone was widened by hand IS re-narrowed, not reported as a no-op', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-handcone1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-handcone1', wt, 'origin/master');
    assert.equal(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }).narrowed, true);
    assert.ok(!existsSync(join(wt, 'backend/data/data-pipeline/render-store')));
    // Hand-widen ONE store back into the cone. The marker still matches the list it was written
    // for and git still reads sparse, so the marker-only predicate says "already narrowed".
    repo.g(wt, 'sparse-checkout', 'add', 'backend/data/data-pipeline/render-store');
    assert.equal(planWorktreeIsSparse(wt), true, 'still marked + still sparse by config');
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'but the store is back on disk — the state the no-op must NOT accept',
    );
    assert.equal(
      narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }).narrowed,
      true,
      're-narrowed, not a phantom no-op',
    );
    assert.ok(!existsSync(join(wt, 'backend/data/data-pipeline/render-store')));
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
    // And a genuinely-correct cone is still the no-op the contract promises.
    assert.equal(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), false);
  } finally {
    repo.cleanup();
  }
});

// gpt-review round 2, cluster 75fe1f/556aa0/35e7e6/2cfba2/bb379d (five finders): round 1's fix
// still INFERRED the outcome from git's config ("sparse afterwards ⇒ it was already correct"),
// and ensureSparseCheckout has a failure path that touches neither the config nor the marker --
// a cone computation that yields nothing returns false having changed nothing at all. Over a
// hand-widened marked worktree that reads as "already narrowed" again, with the store still on
// disk. The post-condition must therefore be checked against the DISK, not against config.
test('narrowPlanWorktree: a cone that cannot be computed THROWS — it is never reported as an already-narrowed no-op', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-conefail1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-conefail1', wt, 'origin/master');
    assert.equal(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }).narrowed, true);
    // Hand-widen a store back in: marked, sparse by config, store on disk.
    repo.g(wt, 'sparse-checkout', 'add', 'backend/data/data-pipeline/render-store');
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    // Make the cone uncomputable: sparseConeDirs needs `ls-tree` to enumerate the ancestor's
    // children, and a null cone makes ensureSparseCheckout return false WITHOUT forcing dense
    // and WITHOUT clearing the marker -- the exact shape the inference got wrong.
    const failingGit = (dir, args, opts) => {
      if (args[0] === 'ls-tree') throw new Error('simulated ls-tree failure');
      return git(dir, args, opts);
    };
    assert.throws(
      () => narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, _git: failingGit }),
      /cone is NOT in place|could not be computed/i,
      'a failed apply must be loud, never a phantom no-op',
    );
    // And the store really is still there — the throw is telling the truth.
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
  } finally {
    repo.cleanup();
  }
});

// gpt-review 3239fa/e489c2: `--narrow --dir <path>` takes a directory from a caller that has no
// slug, and narrowPlanWorktree deliberately does NOT require the plan marker (it must work on a
// worktree cut dense by class). Those two together mean an unguarded call could narrow the MAIN
// checkout -- which plan 4020 names explicitly as OUT OF SCOPE ("the main checkout is shared by
// every session in that sandbox"). A linked worktree's admin dir differs from the common dir;
// the main checkout's does not, which is the whole discriminator.
test('narrowPlanWorktree: REFUSES the MAIN checkout — narrowing a shared checkout is out of scope', () => {
  const repo = makeNestedConeRepo();
  try {
    assert.throws(
      () => narrowPlanWorktree(repo.main, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      /main checkout/i,
    );
    assert.ok(
      existsSync(join(repo.main, 'backend/data/data-pipeline/render-store/r0.json')),
      'the main checkout is untouched by the refusal',
    );
    assert.equal(readSparseState(repo.main).enabled, false);
  } finally {
    repo.cleanup();
  }
});

// plan 4071 review round 3 (findings f2e5cf/b33832): an EMPTY exclude list means DENSE is the
// wanted end state, not a cone -- sparseConeDirs legitimately returns null for it (see its own
// comment), and the postcondition used to assert `wantDirs` truthy unconditionally, so it threw
// on every attempt with an empty list -- including a genuine no-op on an already-dense worktree,
// which every non-vetapp checkout's core default (`planWorktreeExcludedPaths: []`) hits on every
// `--narrow`.
test('narrowPlanWorktree: an empty exclude list on an ALREADY-SPARSE worktree ends dense and reports success', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-empty-shrink');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-narrow-empty-shrink',
      wt,
      'origin/master',
    );
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true, 'precondition: starts sparse');
    assert.deepEqual(narrowPlanWorktree(wt, { excludes: [] }), {
      narrowed: true,
      excluded: [],
      untracked: [],
    });
    assert.equal(planWorktreeIsSparse(wt), false, 'now dense');
    assert.equal(readSparseState(wt).enabled, false);
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'the store is materialised back',
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: an empty exclude list on an ALREADY-DENSE worktree is a no-op, not a throw', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-empty-dense');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-empty-dense', wt, 'origin/master');
    assert.equal(planWorktreeIsSparse(wt), false, 'precondition: never sparsified');
    const calls = [];
    const spy = (d, args, opts) => {
      calls.push(args);
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(narrowPlanWorktree(wt, { excludes: [], _git: spy }), false);
    assert.ok(
      !calls.some((a) => a[0] === 'sparse-checkout'),
      'an already-dense worktree with nothing to exclude takes no sparse-checkout call at all',
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

// plan 4071 review round 3 (finding 5dbf97): `excludes` may be a one-shot iterable. A generator
// consumed twice on one call path (once by sparseConeDirs, again by ensureSparseCheckout's own
// empty-list check) would make the SECOND read see an exhausted iterable as empty and wrongly
// force an already-sparse checkout dense, even though the caller's real list was non-empty.
test('ensureSparseCheckout: a generator yielding a NON-EMPTY list applies the cone -- never forced dense', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'ensure-sparse-generator');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-ensure-sparse-generator',
      wt,
      'origin/master',
    );
    function* excludesGen() {
      yield* PLAN_WORKTREE_EXCLUDED_PATHS;
    }
    assert.equal(
      ensurePlanSparseCheckout(wt, { excludes: excludesGen() }),
      true,
      'the cone was applied, not discarded as an empty list',
    );
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true, 'sparse, never forced dense');
    assert.deepEqual(readSparseState(wt), {
      enabled: true,
      dirs: sparseConeDirs(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, ref: 'HEAD' }),
    });
    for (const ex of PLAN_WORKTREE_EXCLUDED_PATHS)
      assert.ok(!existsSync(join(wt, ex)), `expected ${ex} off disk`);
  } finally {
    repo.cleanup();
  }
});

test('publishToMaster: formats merged candidate bytes while leaving ignored content and checkout untouched', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    seedTracked(dir, '.prettierrc', '{"singleQuote":true}\n');
    seedTracked(dir, '.prettierignore', 'ignored.js\n');
    const before = treeSnapshot(dir);
    const result = publishToMaster({
      repoDir: dir,
      base: pubHeadOf(dir),
      changes: { 'code.js': 'const x="hi";\n', 'ignored.js': 'const x="hi";\n' },
      message: 'test: formatting transform',
      tool: 'unit-format',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.formatted, ['code.js']);
    const read = (path) =>
      execFileSync('git', ['--git-dir', origin, 'show', `master:${path}`], { encoding: 'utf8' });
    assert.equal(read('code.js'), "const x = 'hi';\n");
    assert.equal(read('ignored.js'), 'const x="hi";\n');
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

test('master publication fences plan projections using the current tip config, with an explicit repair escape', () => {
  for (const authority of [false, true]) {
    const { dir, origin, cleanup } = makeBareOrigin();
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    try {
      writeFileSync(
        join(dir, 'coord.config.json'),
        JSON.stringify({
          handoffDir: 'docs/handoff',
          planStore: authority ? { authority: 'coord/plans' } : {},
        }),
      );
      g('add', 'coord.config.json');
      g('commit', '-qm', 'policy');
      g('push', '-q', 'origin', 'master');
      // Stale disk policy must not bypass the policy stored at the publish tip.
      writeFileSync(join(dir, 'coord.config.json'), '{}');
      for (const path of ['docs/superpowers/plans/ready/x.md', 'docs/handoff/board.md']) {
        const options = {
          message: 'fixture',
          tool: 'fixture',
          mutate: () => ({ [path]: '# Fixture\n' }),
        };
        if (authority) {
          assert.throws(() => coordWrite(dir, options), /frozen.*edit-plan \/ move-plan \/ board/);
          assert.throws(
            () =>
              publishToMaster({
                repoDir: dir,
                changes: { [path]: '# Fixture\n' },
                base: originTip(origin),
                message: 'fixture',
                tool: 'fixture',
              }),
            /frozen.*edit-plan/,
          );
        } else coordWrite(dir, options);
        coordWrite(dir, { ...options, allowPlanProjection: true });
        assert.equal(originShow(origin, path), '# Fixture\n');
      }
      for (const path of [
        'wiki/fixture.md',
        'docs/runbooks/fixture.md',
        'docs/handoff/sessions/fixture.md',
      ]) {
        coordWrite(dir, {
          message: 'support',
          tool: 'fixture',
          mutate: () => ({ [path]: '# Support\n' }),
        });
        assert.equal(originShow(origin, path), '# Support\n');
      }
    } finally {
      cleanup();
    }
  }
});

test('publishToRef fences final master changes and mutate output only under authority', () => {
  for (const authority of [true, false]) {
    const { dir, origin, cleanup } = makeBareOrigin();
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    try {
      writeFileSync(
        join(dir, 'coord.config.json'),
        JSON.stringify({
          planStore: authority ? { authority: 'coord/plans' } : {},
        }),
      );
      g('add', 'coord.config.json');
      g('commit', '-qm', 'policy');
      g('push', '-q', 'origin', 'master');
      g('push', '-q', 'origin', 'master:refs/heads/coord/plans');
      for (const viaMutate of [false, true]) {
        const path = `docs/superpowers/plans/ready/${viaMutate}.md`;
        const options = {
          repoDir: dir,
          ref: 'master',
          base: originTip(origin),
          message: 'fixture',
          tool: 'fixture',
          ...(viaMutate
            ? { mutate: () => ({ [path]: '# Fixture\n' }) }
            : { changes: { [path]: '# Fixture\n' } }),
        };
        if (authority) assert.throws(() => publishToRef(options), /frozen.*edit-plan/);
        else assert.equal(publishToRef(options).ok, true);
        assert.equal(publishToRef({ ...options, allowPlanProjection: true }).ok, true);
        assert.equal(publishToRef({ ...options, ref: 'coord/plans' }).ok, true);
      }
    } finally {
      cleanup();
    }
  }
});

for (const [name, config, paths] of [
  ['trailing handoff slash', { handoffDir: 'docs/handoff/' }, [['docs/handoff/board.md', true]]],
  [
    'default lanes',
    {},
    [
      ['docs/superpowers/plans/not-a-lane/x.md', false],
      ['docs/superpowers/plans/ready/x.md', true],
    ],
  ],
])
  test(`master projection classifier normalizes ${name}`, () => {
    const { dir, origin, cleanup } = makeBareOrigin();
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    try {
      writeFileSync(
        join(dir, 'coord.config.json'),
        JSON.stringify({
          ...config,
          planStore: { authority: 'coord/plans' },
        }),
      );
      g('add', 'coord.config.json');
      g('commit', '-qm', 'policy');
      g('push', '-q', 'origin', 'master');
      for (const [path, frozen] of paths) {
        const publish = () =>
          publishToMaster({
            repoDir: dir,
            base: originTip(origin),
            changes: { [path]: '# Fixture\n' },
            tool: 'fixture',
            message: 'fixture',
          });
        if (frozen) assert.throws(publish, /frozen.*edit-plan/);
        else assert.equal(publish().ok, true);
      }
    } finally {
      cleanup();
    }
  });
