// scripts/coord/land/land-snapshot.test.mjs — plan 5729: the land's one snapshot.
//
// NEW-FILE JUSTIFICATION (CLAUDE.md § a new scripts/*.test.mjs file requires one): the name-pair
// of a new module, scripts/coord/land/land-snapshot.mjs.
//
// Drives takeLandSnapshot through its front door against a REAL fixture: a bare origin, a MAIN
// clone and a pushed branch. The `io` parameter is the module's own seam for running outside the
// land container; every case below uses real git through it, and only the shallow case wraps it
// to stand in for a shallow clone (which a local fixture cannot produce deterministically).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanGitEnv } from '../../test-helpers/clean-git-env.mjs';
import { loadCoordConfigAtOriginStrict } from '../coord-config.mjs';
import { takeLandSnapshot, landFetchArgs, publishLandSnapshot } from './land-snapshot.mjs';
import { acquire, readLease, releaseOwn } from '../ref-lease.mjs';
import { buildClaimMessage } from '../claim-plan-lib.mjs';
import { scrubGitRepoSelectors } from '../child-env.mjs';
scrubGitRepoSelectors();

const SEAM = Object.freeze({
  COORD_CONTENTION: 'COORD_CONTENTION',
  PREFLIGHT_FAIL: 'PREFLIGHT_FAIL',
});
const BRANCH = 'worktree-5729-x';

function sh(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanGitEnv(),
  });
}

function commitFile(dir, rel, content, msg) {
  writeFileSync(join(dir, rel), content);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-qm', msg);
  return sh(dir, 'rev-parse', 'HEAD').trim();
}

// origin (bare) ← author (pushes master + the branch) ; MAIN = a separate clone that has NOT
// fetched the branch yet, so the snapshot's own fetch is what brings it in.
function fixture({ withConfig = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'land-snapshot-'));
  const origin = join(root, 'origin.git');
  const author = join(root, 'author');
  const MAIN = join(root, 'main');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin], { env: cleanGitEnv() });
  execFileSync('git', ['clone', '-q', origin, author], { env: cleanGitEnv() });
  for (const [k, v] of [
    ['user.email', 't@t.t'],
    ['user.name', 'T'],
    ['commit.gpgsign', 'false'],
  ])
    sh(author, 'config', k, v);
  sh(author, 'checkout', '-q', '-b', 'master');
  const fork = withConfig
    ? commitFile(author, 'coord.config.json', JSON.stringify({ handoffLayout: 'single' }), 'cfg')
    : commitFile(author, 'f.txt', 'x', 'no cfg');
  sh(author, 'push', '-q', 'origin', 'master');
  execFileSync('git', ['clone', '-q', origin, MAIN], { env: cleanGitEnv() });
  // master moves on after the fork, with a policy change the snapshot must see
  if (withConfig)
    commitFile(author, 'coord.config.json', JSON.stringify({ handoffLayout: 'sessions' }), 'cfg2');
  else commitFile(author, 'g.txt', 'y', 'more');
  const masterTip = sh(author, 'rev-parse', 'HEAD').trim();
  sh(author, 'push', '-q', 'origin', 'master');
  sh(author, 'checkout', '-q', '-b', BRANCH, fork);
  commitFile(author, 'a.mjs', 'a', 'branch a');
  const branchSha = commitFile(author, 'b.mjs', 'b', 'branch b');
  sh(author, 'push', '-q', 'origin', BRANCH);
  return {
    root,
    origin,
    author,
    MAIN,
    fork,
    masterTip,
    branchSha,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function realIo(MAIN) {
  return {
    git: (args) => sh(MAIN, ...args),
    branchOnOrigin: (b) => sh(MAIN, 'ls-remote', 'origin', `refs/heads/${b}`).trim() !== '',
    policyAt: (sha) => loadCoordConfigAtOriginStrict(MAIN, sha),
    claimTip: (id) => readLease(MAIN, id),
  };
}

test('a snapshot pins both tips, the fork-point base, the branch diff and the policy AT masterTip', () => {
  const f = fixture();
  try {
    // MAIN's own working tree carries a DIFFERENT policy — it must not be what the land reads.
    writeFileSync(join(f.MAIN, 'coord.config.json'), JSON.stringify({ handoffLayout: 'single' }));
    const r = takeLandSnapshot({ MAIN: f.MAIN, branch: BRANCH }, realIo(f.MAIN), SEAM);
    assert.equal(r.ok, true, JSON.stringify(r));
    const s = r.snapshot;
    assert.equal(s.masterTip, f.masterTip);
    assert.equal(s.branchSha, f.branchSha);
    assert.deepEqual(s.base, { ok: true, sha: f.fork });
    assert.deepEqual([...s.changedFiles].sort(), ['a.mjs', 'b.mjs']);
    assert.equal(s.policy.handoffLayout, 'sessions', 'policy is read at masterTip, not MAIN');
    assert.ok(Object.isFrozen(s) && Object.isFrozen(s.base) && Object.isFrozen(s.changedFiles));
  } finally {
    f.cleanup();
  }
});

test('the fetch writes the branch tracking ref even when the clone fetches master only', () => {
  const f = fixture();
  try {
    sh(f.MAIN, 'config', 'remote.origin.fetch', '+refs/heads/master:refs/remotes/origin/master');
    const r = takeLandSnapshot({ MAIN: f.MAIN, branch: BRANCH }, realIo(f.MAIN), SEAM);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.snapshot.branchSha, f.branchSha);
    assert.deepEqual(landFetchArgs(BRANCH).slice(-1), [
      `+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}`,
    ]);
  } finally {
    f.cleanup();
  }
});

test("a failed fetch is COORD_CONTENTION carrying git's error, never swallowed", () => {
  const f = fixture();
  try {
    sh(f.MAIN, 'remote', 'set-url', 'origin', join(f.root, 'nowhere.git'));
    const r = takeLandSnapshot({ MAIN: f.MAIN, branch: BRANCH }, realIo(f.MAIN), SEAM);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'COORD_CONTENTION');
    assert.ok(r.fetchError, 'the git error rides along for the halt text');
  } finally {
    f.cleanup();
  }
});

test('a branch absent on origin is PREFLIGHT_FAIL naming the push, not contention', () => {
  const f = fixture();
  try {
    const r = takeLandSnapshot(
      { MAIN: f.MAIN, branch: 'worktree-never-pushed' },
      realIo(f.MAIN),
      SEAM,
    );
    assert.equal(r.ok, false);
    assert.equal(r.code, 'PREFLIGHT_FAIL');
    assert.match(r.reason, /origin\/worktree-never-pushed does not exist/);
    assert.match(r.reason, /git push -u origin worktree-never-pushed/);
  } finally {
    f.cleanup();
  }
});

test('a branch with no history in common with master is one typed PREFLIGHT_FAIL (no-merge-base)', () => {
  const f = fixture();
  try {
    sh(f.author, 'checkout', '-q', '--orphan', 'worktree-orphan');
    commitFile(f.author, 'z.txt', 'z', 'orphan');
    sh(f.author, 'push', '-q', 'origin', 'worktree-orphan');
    const r = takeLandSnapshot({ MAIN: f.MAIN, branch: 'worktree-orphan' }, realIo(f.MAIN), SEAM);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'PREFLIGHT_FAIL');
    assert.match(r.reason, /merge-base .* cannot be resolved \(no-merge-base/);
  } finally {
    f.cleanup();
  }
});

test('an unresolved base on a shallow checkout names the shallow repair', () => {
  const f = fixture();
  try {
    const io = realIo(f.MAIN);
    const shallowIo = {
      ...io,
      git: (args) => {
        if (args[0] === 'merge-base')
          throw Object.assign(new Error('merge-base failed'), { status: 1, stderr: '' });
        if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return 'true\n';
        return io.git(args);
      },
    };
    const r = takeLandSnapshot({ MAIN: f.MAIN, branch: BRANCH }, shallowIo, SEAM);
    assert.equal(r.code, 'PREFLIGHT_FAIL');
    assert.match(r.reason, /\(shallow:/);
    assert.match(r.reason, /fetch --unshallow/);
  } finally {
    f.cleanup();
  }
});

test("no coord.config.json at masterTip is a PREFLIGHT_FAIL — never MAIN's working-tree copy", () => {
  const f = fixture({ withConfig: false });
  try {
    writeFileSync(join(f.MAIN, 'coord.config.json'), JSON.stringify({ handoffLayout: 'single' }));
    const r = takeLandSnapshot({ MAIN: f.MAIN, branch: BRANCH }, realIo(f.MAIN), SEAM);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'PREFLIGHT_FAIL');
    assert.match(r.reason, /coord\.config\.json at origin\/master/);
  } finally {
    f.cleanup();
  }
});

test('review da79d5: a branch absent on origin names --finish-close-out for an already-landed one', () => {
  const f = fixture();
  try {
    const r = takeLandSnapshot({ MAIN: f.MAIN, branch: 'worktree-gone' }, realIo(f.MAIN), SEAM);
    assert.equal(r.code, 'PREFLIGHT_FAIL');
    assert.match(r.reason, /--finish-close-out/);
  } finally {
    f.cleanup();
  }
});

// LAST in this file: publishing pins the process for the rest of it.
// plan 5741 task 2 (S6): the land reads each plan's claim tip ONCE, here, so every later release
// names the exact claim this land judged (`--expect-holder`), never whatever holds the ref then.
test('the snapshot pins the claim sha of every plan it is given (a tombstone or no ref is null)', () => {
  const f = fixture();
  try {
    const claim = (planId) =>
      acquire(f.MAIN, {
        planId,
        message: buildClaimMessage({ planId, sessionUuid: 'S', host: 'H', iso: 'I' }),
      });
    const held = claim('5729');
    const released = claim('5730');
    releaseOwn(f.MAIN, { planId: '5730', expectedSha: released.sha });
    const r = takeLandSnapshot(
      { MAIN: f.MAIN, branch: BRANCH, planIds: ['5729', '5730', '5731'] },
      realIo(f.MAIN),
      SEAM,
    );
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual({ ...r.snapshot.claimShas }, { 5729: held.sha, 5730: null, 5731: null });
    assert.ok(Object.isFrozen(r.snapshot.claimShas));
    const none = takeLandSnapshot({ MAIN: f.MAIN, branch: BRANCH }, realIo(f.MAIN), SEAM);
    assert.deepEqual({ ...none.snapshot.claimShas }, {});
  } finally {
    f.cleanup();
  }
});

test('an unreadable claim ref is one PREFLIGHT_FAIL naming the plan, never a null claim', () => {
  const f = fixture();
  try {
    const io = {
      ...realIo(f.MAIN),
      claimTip: () => {
        throw new Error('ls-remote timed out');
      },
    };
    const r = takeLandSnapshot({ MAIN: f.MAIN, branch: BRANCH, planIds: ['5729'] }, io, SEAM);
    assert.equal(r.ok, false);
    assert.equal(r.code, SEAM.PREFLIGHT_FAIL);
    assert.match(r.reason, /claim ref of plan 5729/);
    assert.match(r.reason, /ls-remote timed out/);
  } finally {
    f.cleanup();
  }
});
