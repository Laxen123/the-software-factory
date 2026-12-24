import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/land-lib.test.mjs (plan 355)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  writeFileSync,
  readFileSync,
  mkdirSync,
  chmodSync,
  rmSync,
  readdirSync,
  utimesSync,
  symlinkSync,
} from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import {
  landBranchViaEphemeral,
  landBranchViaCheckout,
  mergeBranchToMaster,
  attributeConflict,
  formatConflictCulprits,
  unmergedPathsFromPorcelain,
  assertLandable,
  classifyAheadCommit,
  landDirBaseFor,
  worktreeBranchAt,
  worktreeEntryAt,
  reclaimLandDirIfSafe,
  registrationAdminDirFor,
  registrationIdleMs,
  sweepDeadLandRegistrations,
  worktreeAddCollisionFallback,
  rangePatchIdOnce,
  rangePatchId,
  cleanCatchUp,
  catchUpDrift,
  commitPatchIds,
  run,
  fetchOriginBeforePatchId,
  rangePatchIdOnceWithFetch,
  PATCH_ID_FETCH_TIMEOUT_MS,
  PATCH_ID_FETCH_REF,
  PATCH_ID_FETCH_REMOTE,
  PATCH_ID_FETCH_BRANCH,
  classifyPushFailure,
  isRetryablePushFailure,
  assertExpectedBranchTip,
  branchAlreadyLanded,
  landedMergeSha,
  mergeTestOntoMaster,
  mergeTreeWriteTree,
} from './land-lib.mjs';
import { indexLockPath } from './coord-git.mjs';
import { classifyAllowlist } from './main-checkout-allowlist.mjs';
import { sandbox } from './_land-sandbox.mjs';
// plan 4489 review r1: the sync push's hook budget (read at push-spawn time).
// plan 5259 review 142267: the push-side red ladder's base choice (its CLI tests' own file,
// gates-runner.test.mjs, is another task's surface; the hand-off half lives here beside T4's).
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// capture the thrown Error (assert.throws returns undefined, not the error)
function caught(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new assert.AssertionError({ message: 'expected fn to throw, but it did not' });
}

// plan 1573: landDirBaseFor caps the ephemeral land checkout's DIRECTORY basename at 40 chars
// (mirrors the plan-909 cut-worktree convention) — a long branch name plus a deep committed
// path (backend/data/data-pipeline/render-store/…) exceeded Windows MAX_PATH (260) on an
// untruncated `_land-<branch>` dir (session 1436 incident). The BRANCH itself is never
// truncated — only the throwaway directory name.
test('landDirBaseFor: short branch names are unchanged', () => {
  assert.equal(landDirBaseFor('worktree-909-Infra-foo'), '_land-worktree-909-Infra-foo');
});

test('landDirBaseFor: the plan-1573 incident branch (session 1436, 2026-07-07) is truncated to 40 chars', () => {
  const longBranch = 'worktree-1559-FABLE-Infra-orchestrated-execution-skill-missing';
  const base = landDirBaseFor(longBranch);
  assert.ok(base.length <= 40, `basename must be ≤40 chars, got ${base.length}: ${base}`);
  assert.equal(base, `_land-${longBranch}`.slice(0, 40).replace(/-+$/, ''));
});

// plan 1573 "Done when": a 63-char SLUG (branch = `worktree-<63-char slug>`, 72 chars total)
// must not overflow MAX_LAND_DIR_SLUG.
test('landDirBaseFor: a 63-char slug (plan 1573 "Done when") is capped at 40 chars', () => {
  const slug63 = '1573-Infra-done-worktree-land-ephemeral-maxpath-extra-padding-x'.slice(0, 63);
  assert.equal(slug63.length, 63);
  const branch = `worktree-${slug63}`;
  const base = landDirBaseFor(branch);
  assert.ok(base.length <= 40, `basename must be ≤40 chars, got ${base.length}: ${base}`);
  assert.ok(base.startsWith('_land-worktree-1573-'), `plan ID preserved: ${base}`);
});

test('landDirBaseFor: a clip ending mid-hyphen carries no trailing dash', () => {
  // `_land-` (6) + this branch's first 34 chars ends on a hyphen boundary.
  const branch = 'worktree-1286-Infra-main-checkout-mutex-heal-and-coord-write-isolation';
  const base = landDirBaseFor(branch);
  assert.ok(!base.endsWith('-'), `no trailing hyphen: ${base}`);
});

test('landDirBaseFor: truncation keeps the plan ID prefix — uniqueness preserved', () => {
  const branch = 'worktree-903-DQ-halsokontroll-lowconf-variant-display-floor-and-misextract-sweep';
  const base = landDirBaseFor(branch);
  assert.ok(base.startsWith('_land-worktree-903-'), `plan ID preserved: ${base}`);
});

test('landDirBaseFor: collided:true appends a short hash and stays within the 40-char budget', () => {
  const branch = 'worktree-1559-FABLE-Infra-orchestrated-execution-skill-missing';
  const plain = landDirBaseFor(branch);
  const collided = landDirBaseFor(branch, true);
  assert.notEqual(collided, plain, 'collision fallback must differ from the plain truncation');
  assert.ok(collided.length <= 40, `hashed basename must be ≤40 chars: ${collided}`);
  assert.match(collided, /-[0-9a-f]{8}$/, 'collision fallback ends with an 8-hex-char hash');
  // deterministic — same branch always yields the same hash suffix
  assert.equal(landDirBaseFor(branch, true), collided);
});

test('lands a branch onto origin/master without touching MAIN working tree', () => {
  const s = sandbox();
  // a feature branch on origin (as pickup-plan would push it)
  s.g(s.main, ['checkout', '-b', 'worktree-x', 'origin/master']);
  writeFileSync(join(s.main, 'b.txt'), 'feature\n');
  s.g(s.main, ['add', 'b.txt']);
  s.g(s.main, ['commit', '-m', 'feat b']);
  s.g(s.main, ['push', 'origin', 'worktree-x']);
  s.g(s.main, ['checkout', 'master']);
  // dirty the MAIN working tree with FOREIGN uncommitted content (the wedge trigger)
  writeFileSync(join(s.main, 'a.txt'), 'LOCAL FOREIGN DIRT\n');

  const sha = landBranchViaEphemeral(s.main, 'worktree-x', 'done x');

  // origin/master advanced and contains the merge of the feature file
  s.g(s.main, ['fetch', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha);
  assert.match(s.g(s.main, ['log', 'origin/master', '--oneline']), /Merge worktree-x/);
  // MAIN's foreign dirt is untouched — NO autostash, NO conflict
  assert.equal(readFileSync(join(s.main, 'a.txt'), 'utf8'), 'LOCAL FOREIGN DIRT\n');
  assert.equal(s.g(s.main, ['status', '--porcelain']).includes('UU'), false);
});

// plan 2466: the point of the swap is that the median land checks NOTHING out. A land that
// quietly fell back to the checkout path would still be correct and still return a sha — and
// would still pass every other test in this file — so the absence of a checkout is asserted
// directly, not inferred from wall-clock.
test('plan 2466: a clean land creates NO ephemeral worktree (object-db fast path, not the checkout)', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-fast', 'origin/master']);
  writeFileSync(join(s.main, 'fast.txt'), 'feature\n');
  s.g(s.main, ['add', 'fast.txt']);
  s.g(s.main, ['commit', '-m', 'feat fast']);
  s.g(s.main, ['push', 'origin', 'worktree-fast']);
  s.g(s.main, ['checkout', 'master']);

  const before = s.g(s.main, ['worktree', 'list', '--porcelain']);
  const sha = landBranchViaEphemeral(s.main, 'worktree-fast', 'done fast');
  const after = s.g(s.main, ['worktree', 'list', '--porcelain']);

  assert.equal(after, before, 'no worktree was registered or left behind by a clean land');
  assert.equal(
    existsSync(join(s.main, '.claude', 'worktrees')),
    false,
    'the fast path must not even create the ephemeral worktrees directory',
  );

  // …and it is a REAL land: a genuine two-parent merge commit on origin/master.
  s.g(s.main, ['fetch', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha);
  assert.match(s.g(s.main, ['log', 'origin/master', '--oneline']), /Merge worktree-fast/);
  assert.equal(
    s.g(s.main, ['rev-list', '--parents', '-n', '1', sha]).trim().split(/\s+/).length,
    3,
    'the fast-path commit must have exactly two parents (a real merge, not a fast-forward)',
  );
  // parent ORDER is load-bearing for `log --first-parent` and conflict attribution
  assert.equal(
    s.g(s.main, ['rev-parse', `${sha}^1`]),
    s.g(s.main, ['rev-parse', 'origin/master~1']),
  );
  assert.equal(
    s.g(s.main, ['rev-parse', `${sha}^2`]),
    s.g(s.main, ['rev-parse', 'origin/worktree-fast']),
  );
});

// review fix (/sonnet-review xhigh, CONFIRMED TOCTOU): the fast path must PIN the branch tip for
// the whole retry sequence. The push is --no-verify, justified (plan 768) by "the branch's own
// push already ran the FULL hook on identical content" — true only of the tip that was reviewed
// and queued. If a non-ff retry re-resolved origin/<branch>, a commit pushed to the branch mid-land
// would be picked up and landed hook-unverified and unreviewed.
test('plan 2466: a non-ff retry lands the PINNED branch tip, never a newer one pushed mid-land', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-q', '-b', 'worktree-pin', 'origin/master']);
  writeFileSync(join(s.main, 'pinned.txt'), 'reviewed content\n');
  s.g(s.main, ['add', '-A']);
  s.g(s.main, ['commit', '-q', '-m', 'the REVIEWED commit']);
  s.g(s.main, ['push', '-q', 'origin', 'worktree-pin']);
  const pinnedTip = s.g(s.main, ['rev-parse', 'HEAD']);
  s.g(s.main, ['checkout', '-q', 'master']);

  // Lose the first push race AND, in the same moment, push an UNREVIEWED commit to the branch —
  // exactly the interleaving the review described.
  let fired = false;
  const sha = landBranchViaEphemeral(s.main, 'worktree-pin', 'done pin', {
    _injectRaceOnce: (originUrl) => {
      fired = true;
      const sib = mkdtempSync(join(tmpdir(), 'sibling-'));
      execFileSync('git', ['clone', '-q', originUrl, sib]);
      execFileSync('git', ['-C', sib, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', sib, 'config', 'user.name', 't']);
      // (a) a sibling advances master → our push is rejected non-ff → we retry
      writeFileSync(join(sib, 'sibling.txt'), 'sibling\n');
      execFileSync('git', ['-C', sib, 'add', '-A']);
      execFileSync('git', ['-C', sib, 'commit', '-q', '-m', 'sibling land']);
      execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
      // (b) the worktree session pushes an UNREVIEWED commit onto the branch mid-land
      execFileSync('git', ['-C', sib, 'checkout', '-q', '-b', 'wp', 'origin/worktree-pin']);
      writeFileSync(join(sib, 'unreviewed.txt'), 'NOT reviewed, NOT hook-verified\n');
      execFileSync('git', ['-C', sib, 'add', '-A']);
      execFileSync('git', ['-C', sib, 'commit', '-q', '-m', 'UNREVIEWED commit']);
      execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'wp:worktree-pin']);
    },
  });

  assert.ok(fired, 'the race seam must have fired, otherwise this proves nothing');
  s.g(s.main, ['fetch', '-q', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha, 'the land succeeded after retry');
  // the merge's second parent is the tip we PINNED, not the tip the branch has now
  assert.equal(
    s.g(s.main, ['rev-parse', `${sha}^2`]),
    pinnedTip,
    'second parent is the pinned tip',
  );
  assert.notEqual(
    s.g(s.main, ['rev-parse', 'origin/worktree-pin']),
    pinnedTip,
    'sanity: the branch really did move during the land',
  );
  // the unreviewed content must NOT be on master
  assert.equal(
    s.g(s.main, ['ls-tree', '-r', '--name-only', sha]).includes('unreviewed.txt'),
    false,
    'a commit pushed to the branch mid-land must never reach master',
  );
});

// plan 2466: `git merge --no-ff` refuses to commit when the branch is already an ancestor
// ("Already up to date."), so the old path pushed a no-op and returned the existing tip.
// merge-tree has no such signal — without the short-circuit, commit-tree would seal a merge
// commit whose second parent contributes nothing and ADVANCE master with it. Reachable for real:
// a land re-run after a land whose review/queue marker did not record.
test('plan 2466: a branch already merged into master is a NO-OP — no degenerate merge commit is pushed', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-q', '-b', 'worktree-already', 'origin/master']);
  writeFileSync(join(s.main, 'already.txt'), 'feature\n');
  s.g(s.main, ['add', '-A']);
  s.g(s.main, ['commit', '-q', '-m', 'feat already']);
  s.g(s.main, ['push', '-q', 'origin', 'worktree-already']);
  s.g(s.main, ['checkout', '-q', 'master']);

  // land it once — the normal path
  const first = landBranchViaEphemeral(s.main, 'worktree-already', 'done already');
  s.g(s.main, ['fetch', '-q', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), first);

  // land the SAME branch again: it is now an ancestor of master
  const second = landBranchViaEphemeral(s.main, 'worktree-already', 'done already');
  s.g(s.main, ['fetch', '-q', 'origin']);

  assert.equal(
    second,
    first,
    'the second land returns the existing tip, it does not mint a commit',
  );
  assert.equal(
    s.g(s.main, ['rev-parse', 'origin/master']),
    first,
    'origin/master must NOT advance on a re-land of an already-merged branch',
  );
  assert.equal(
    s
      .g(s.main, ['log', 'origin/master', '--oneline'])
      .split('\n')
      .filter((l) => /Merge worktree-already/.test(l)).length,
    1,
    'exactly one merge commit for this branch — no degenerate second merge',
  );
});

test('plan 1239: an ephemeral-merge CONFLICT throws a TYPED ephemeral-merge-conflict (never a raw crash)', () => {
  const s = sandbox();
  // the branch rewrites a.txt (base line) — a whole-file-style overwrite of a shared file.
  s.g(s.main, ['checkout', '-b', 'worktree-cf', 'origin/master']);
  writeFileSync(join(s.main, 'a.txt'), 'BRANCH rewrite\n');
  s.g(s.main, ['add', 'a.txt']);
  s.g(s.main, ['commit', '-m', 'branch rewrites a.txt']);
  s.g(s.main, ['push', 'origin', 'worktree-cf']);
  // a SIBLING land advances origin/master with a CONFLICTING rewrite of the same line, AFTER
  // the branch's base — so the ephemeral `reset --hard origin/master` + `merge origin/worktree-cf`
  // cannot auto-merge (both sides changed the base line).
  s.g(s.main, ['checkout', 'master']);
  writeFileSync(join(s.main, 'a.txt'), 'MASTER conflicting rewrite\n');
  s.g(s.main, ['add', 'a.txt']);
  s.g(s.main, ['commit', '-m', 'sibling rewrites a.txt']);
  s.g(s.main, ['push', 'origin', 'master']);

  const e = caught(() => landBranchViaEphemeral(s.main, 'worktree-cf', 'done cf'));
  assert.equal(e.reason, 'ephemeral-merge-conflict');
  assert.match(e.message, /CONFLICT/);
  assert.match(e.conflictDetail || '', /a\.txt/); // the raw git detail names the conflicted path
  // plan 1239: the classifier is PORCELAIN-based (unmerged paths), not a stderr regex, and
  // attributes the conflict to the sibling that moved the file.
  assert.ok(e.conflictedPaths.includes('a.txt'), 'conflicted paths parsed from porcelain');
  assert.ok(Array.isArray(e.culprits), 'culprits is an attribution array');
  // the sibling was a direct (non-plan-tagged) commit, so the path is attributed to its commit
  assert.ok(
    e.culprits.some((c) => c.path === 'a.txt' && (c.commits || []).length > 0),
    'the conflicted path is attributed to the sibling commit that moved it',
  );
  // the branch did NOT land on origin/master (safe to recover with the slot held)
  s.g(s.main, ['fetch', 'origin']);
  assert.equal(
    s.g(s.main, ['log', 'origin/master', '--oneline']).includes('Merge worktree-cf'),
    false,
  );
  // the ephemeral worktree was cleaned up by the finally (no _land-* left behind)
  assert.equal(s.g(s.main, ['worktree', 'list']).includes('_land-worktree-cf'), false);
});

// review fix (batch-2026-07-07-coord-spine, /sonnet-review high finding): landBranchViaEphemeral's
// tmp-dir reclaim previously force-removed WHATEVER occupied the path before checking whether it
// was a stale leftover of the SAME branch vs. a LIVE sibling land's in-flight ephemeral checkout
// that merely truncates to the same basename. reclaimLandDirIfSafe + worktreeBranchAt fix this —
// only reclaim when the path is unregistered (orphaned) or registered for THIS SAME branch; never
// touch a path registered for a DIFFERENT branch.
test('worktreeBranchAt: null for a path with nothing there', () => {
  const s = sandbox();
  assert.equal(worktreeBranchAt(s.main, join(s.root, 'nothing-here')), null);
});

test('worktreeBranchAt: returns the branch name for a registered worktree', () => {
  const s = sandbox();
  const dir = join(s.root, 'wt-branch-probe');
  s.g(s.main, ['worktree', 'add', '-b', 'probe-branch', dir, 'origin/master']);
  assert.equal(worktreeBranchAt(s.main, dir), 'probe-branch');
  s.g(s.main, ['worktree', 'remove', '--force', dir]);
});

test('reclaimLandDirIfSafe: nothing at the path — reclaimed trivially, no git calls needed', () => {
  const s = sandbox();
  const dir = join(s.root, 'never-existed');
  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'any-branch'), true);
});

test('reclaimLandDirIfSafe: a path registered for THIS SAME branch (stale crashed-prior-land remnant) is force-removed', () => {
  const s = sandbox();
  const dir = join(s.root, 'wt-self-stale');
  s.g(s.main, ['worktree', 'add', '-b', 'worktree-self-stale', dir, 'origin/master']);
  assert.equal(worktreeBranchAt(s.main, dir), 'worktree-self-stale');

  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-self-stale'), true);

  assert.equal(existsSync(dir), false, 'the stale self-collision worktree dir is gone');
  assert.equal(
    s.g(s.main, ['worktree', 'list', '--porcelain']).includes('worktree-self-stale'),
    false,
    'no longer registered',
  );
});

test('reclaimLandDirIfSafe: a path registered for a DIFFERENT branch (live sibling) is NOT touched', () => {
  const s = sandbox();
  const dir = join(s.root, 'wt-live-sibling');
  s.g(s.main, ['worktree', 'add', '-b', 'sibling-live-branch', dir, 'origin/master']);

  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-mine'), false);

  assert.equal(existsSync(dir), true, 'the live sibling worktree dir must still exist');
  assert.equal(
    s.g(s.main, ['worktree', 'list', '--porcelain']).includes('sibling-live-branch'),
    true,
    'still registered — untouched',
  );
  s.g(s.main, ['worktree', 'remove', '--force', dir]); // test cleanup
});

test('reclaimLandDirIfSafe: an orphaned (unregistered) leftover directory is cleared via the rmSync fallback', () => {
  const s = sandbox();
  const dir = join(s.root, 'orphan-leftover');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'debris.txt'), 'leftover\n');
  assert.equal(worktreeBranchAt(s.main, dir), null, 'not a registered worktree');

  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'any-branch'), true);

  assert.equal(existsSync(dir), false, 'the orphaned directory was cleared');
});

// plan 2481: reclaimLandDirIfSafe must evict any memoized indexLockPath(dir) UNCONDITIONALLY at
// entry, so a same-path worktree recreated right after cannot inherit a stale cached admin dir.
// Observable without a spy: prime the cache while `dir` is a resolvable worktree, reclaim it (which
// removes the worktree), then prove indexLockPath(dir) is forced to re-probe — a still-cached entry
// would silently hand back the now-gone path instead of throwing on the missing repo.
test('reclaimLandDirIfSafe: evicts the memoized indexLockPath(dir) even on the accepted (same-branch) reclaim path', () => {
  const s = sandbox();
  const dir = join(s.root, 'wt-cache-evict-accepted');
  s.g(s.main, ['worktree', 'add', '-b', 'worktree-cache-evict-accepted', dir, 'origin/master']);
  indexLockPath(dir); // populate the process-local cache

  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-cache-evict-accepted'), true);

  assert.equal(existsSync(dir), false, 'reclaimed — the worktree dir is gone');
  assert.throws(
    () => indexLockPath(dir),
    /fatal|not a git repository/i,
    'a stale cache hit would have returned the old path instead of re-probing the gone dir',
  );
});

// plan 1640: generalizes plan 1621's coord-git.mjs resolveCoordCheckout rmSync EBUSY/EPERM/
// ENOTEMPTY retry-with-backoff (a killed process leaving an open handle under
// `.git/worktrees/<name>/`, docs/runbooks/branch-hygiene.md) into reclaimLandDirIfSafe's own
// rmSync fallback, which previously swallowed the identical error class and gave up immediately.
// Mirrors coord-git.test.mjs's plan-1621 "transient EBUSY is retried" test.
test('reclaimLandDirIfSafe: a transient rmSync EBUSY on the orphaned-leftover fallback is retried, not swallowed on the first throw (plan 1640)', () => {
  const s = sandbox();
  const dir = join(s.root, 'orphan-flaky-ebusy');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'debris.txt'), 'leftover\n');

  // Injected rm seam: mimics a Windows-held file handle — throws EBUSY once, then delegates to
  // the real rmSync.
  let calls = 0;
  const flakyRmSync = (p, opts) => {
    calls++;
    if (calls === 1) {
      const e = new Error(`EBUSY: resource busy or locked, rmdir '${p}'`);
      e.code = 'EBUSY';
      throw e;
    }
    return rmSync(p, opts);
  };

  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'any-branch', { _rmSync: flakyRmSync }), true);

  assert.equal(
    existsSync(dir),
    false,
    'the orphaned directory was cleared after the transient EBUSY',
  );
  assert.ok(calls >= 2, 'the flaky rmSync must have been retried at least once');
});

test('reclaimLandDirIfSafe: an rmSync EBUSY that never clears exhausts to the existing best-effort contract, not an uncaught throw (plan 1640)', () => {
  const s = sandbox();
  const dir = join(s.root, 'orphan-always-busy');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'debris.txt'), 'leftover\n');

  const alwaysBusyRmSync = () => {
    const e = new Error("EBUSY: resource busy or locked, rmdir 'x'");
    e.code = 'EBUSY';
    throw e;
  };

  // Must not throw uncaught — reclaimLandDirIfSafe's contract is "leave it, caller re-checks and
  // falls back if still present", never a raw crash.
  assert.equal(
    reclaimLandDirIfSafe(s.main, dir, 'any-branch', { _rmSync: alwaysBusyRmSync }),
    false,
    'still present after exhausting the retry budget — falls back per the existing contract',
  );
  assert.equal(
    existsSync(dir),
    true,
    'the directory was never removed — the always-busy seam never delegates',
  );
});

// ── plan 1663: crash-safe reclaim of a killed land's locked ephemeral registration ──
// A hard kill during `git worktree add` (the 10-min foreground tool cap, session 1492,
// 2026-07-09) leaves git's worst-of-both state: directory MISSING, registration PRESENT,
// locked "initializing". Every subsequent `worktree add` at that path then dies with
// "fatal: '<dir>' is a missing but locked worktree". Dead debris and a LIVE sibling
// mid-add/mid-merge are identical by STATE (branchless + locked/detached) — they are
// discriminated by admin-metadata IDLENESS (registrationIdleMs ≥ LAND_REGISTRATION_STALE_MS).

// Plant the exact incident state: a completed detached add, locked with git's own
// "initializing" reason, directory ripped away — registration survives.
function plantKilledAddDebris(s, dir) {
  s.g(s.main, ['worktree', 'add', '--detach', dir, 'origin/master']);
  s.g(s.main, ['worktree', 'lock', '--reason', 'initializing', dir]);
  rmSync(dir, { recursive: true, force: true });
}

// Backdate every file in the registration's admin dir so the debris is provably idle —
// exercises the REAL mtime path (registrationAdminDirFor + registrationIdleMs), no fake clock.
function backdateRegistration(main, dir, hoursAgo = 2) {
  const admin = registrationAdminDirFor(main, dir);
  assert.ok(admin, 'registration admin dir resolves via its gitdir file');
  const t = Date.now() / 1000 - hoursAgo * 3600;
  for (const e of readdirSync(admin, { withFileTypes: true })) {
    if (e.isFile()) utimesSync(join(admin, e.name), t, t);
  }
}

test('worktreeEntryAt: parses the killed-add debris shape (branchless, detached, locked "initializing")', () => {
  const s = sandbox();
  const dir = join(s.root, 'entry-probe');
  plantKilledAddDebris(s, dir);

  const entry = worktreeEntryAt(s.main, dir);
  assert.ok(entry, 'missing-but-registered entry is FOUND (not conflated with unregistered)');
  assert.equal(entry.branch, null);
  assert.equal(entry.detached, true);
  assert.equal(entry.locked, true);
  assert.equal(entry.lockReason, 'initializing');
  assert.equal(worktreeEntryAt(s.main, join(s.root, 'nowhere')), null);
});

test('registrationIdleMs: fresh registration reads near-zero idle; backdated reads stale', () => {
  const s = sandbox();
  const dir = join(s.root, 'idle-probe');
  plantKilledAddDebris(s, dir);

  const fresh = registrationIdleMs(s.main, dir);
  assert.ok(fresh !== null && fresh < 60_000, `fresh debris idles < 60s (got ${fresh})`);
  backdateRegistration(s.main, dir);
  const stale = registrationIdleMs(s.main, dir);
  assert.ok(stale > 3_600_000, `backdated debris idles > 1h (got ${stale})`);
  assert.equal(registrationIdleMs(s.main, join(s.root, 'nowhere')), null);
});

test('reclaimLandDirIfSafe: missing dir + STALE locked registration (the plan-1663 incident) is reclaimed and worktree add succeeds', () => {
  const s = sandbox();
  const dir = join(s.root, 'incident-1631');
  plantKilledAddDebris(s, dir);
  // pre-fix behaviour check: the debris blocks a fresh add (the incident's crash site)
  assert.throws(() => s.g(s.main, ['worktree', 'add', '--detach', dir, 'origin/master']));
  backdateRegistration(s.main, dir);

  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-1631-whatever'), true);

  assert.equal(worktreeEntryAt(s.main, dir), null, 'registration is GONE (unlock + prune)');
  // the incident's fatal now succeeds
  s.g(s.main, ['worktree', 'add', '--detach', dir, 'origin/master']);
  s.g(s.main, ['worktree', 'remove', '--force', dir]); // test cleanup
});

test('reclaimLandDirIfSafe: missing dir + FRESH locked registration (a sibling could be mid-add) is refused untouched', () => {
  const s = sandbox();
  const dir = join(s.root, 'fresh-mid-add');
  plantKilledAddDebris(s, dir); // NOT backdated — indistinguishable from a live sibling

  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-mine'), false);

  const entry = worktreeEntryAt(s.main, dir);
  assert.ok(entry && entry.locked, 'the fresh registration is untouched, still locked');
});

test('reclaimLandDirIfSafe: dir present + LOCKED registration for THIS SAME branch is reclaimed including the unlock', () => {
  const s = sandbox();
  const dir = join(s.root, 'self-locked');
  s.g(s.main, ['worktree', 'add', '-b', 'worktree-self-locked', dir, 'origin/master']);
  s.g(s.main, ['worktree', 'lock', '--reason', 'initializing', dir]);

  // same-branch: reclaimable regardless of age (the landing queue serializes same-branch lands)
  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-self-locked'), true);

  assert.equal(existsSync(dir), false, 'dir removed despite the lock (unlock step ran)');
  assert.equal(worktreeEntryAt(s.main, dir), null, 'registration gone');
});

test('reclaimLandDirIfSafe: dir present + FRESH branchless (detached) registration is refused — a live sibling ephemeral checkout is never ripped', () => {
  const s = sandbox();
  const dir = join(s.root, 'live-detached-sibling');
  // a sibling land's ephemeral checkout is created --detach: branchless, NO lock after add
  s.g(s.main, ['worktree', 'add', '--detach', dir, 'origin/master']);

  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-mine'), false);

  assert.ok(existsSync(dir), 'live detached sibling checkout untouched');
  assert.ok(worktreeEntryAt(s.main, dir), 'still registered');
  s.g(s.main, ['worktree', 'remove', '--force', dir]); // test cleanup
});

test('reclaimLandDirIfSafe: dir present + STALE branchless registration (crashed post-add land) is reclaimed', () => {
  const s = sandbox();
  const dir = join(s.root, 'stale-detached-debris');
  s.g(s.main, ['worktree', 'add', '--detach', dir, 'origin/master']);
  backdateRegistration(s.main, dir);

  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-mine'), true);

  assert.equal(existsSync(dir), false);
  assert.equal(worktreeEntryAt(s.main, dir), null);
});

test('sweepDeadLandRegistrations: clears only dead _land-* debris — fresh, branch-carrying, dir-present, and non-_land entries spared', () => {
  const s = sandbox();
  const wtDir = join(s.main, '.claude', 'worktrees');
  mkdirSync(wtDir, { recursive: true });
  const dead = join(wtDir, '_land-dead-branch');
  const fresh = join(wtDir, '_land-fresh-branch');
  const present = join(wtDir, '_land-present-branch');
  const branchy = join(wtDir, '_land-branchy');
  const plain = join(wtDir, 'worktree-normal-plan');
  plantKilledAddDebris(s, dead);
  backdateRegistration(s.main, dead);
  plantKilledAddDebris(s, fresh); // not backdated
  s.g(s.main, ['worktree', 'add', '--detach', present, 'origin/master']);
  backdateRegistration(s.main, present); // stale but dir EXISTS → per-path reclaim territory
  s.g(s.main, ['worktree', 'add', '-b', 'some-plan-branch', branchy, 'origin/master']);
  s.g(s.main, ['worktree', 'lock', branchy]);
  rmSync(branchy, { recursive: true, force: true });
  backdateRegistration(s.main, branchy); // stale + missing but BRANCH-carrying → not ours to judge
  s.g(s.main, ['worktree', 'add', '-b', 'plan-branch-2', plain, 'origin/master']);

  const swept = sweepDeadLandRegistrations(s.main);

  assert.deepEqual(
    swept.map((x) => x.path.replace(/\\/g, '/')),
    [dead.replace(/\\/g, '/')],
    'exactly the one dead entry swept',
  );
  assert.equal(worktreeEntryAt(s.main, dead), null, 'dead registration pruned');
  assert.ok(worktreeEntryAt(s.main, fresh)?.locked, 'fresh debris spared (possible live sibling)');
  assert.ok(worktreeEntryAt(s.main, present), 'dir-present entry spared');
  assert.ok(worktreeEntryAt(s.main, branchy)?.locked, 'branch-carrying entry spared');
  assert.ok(worktreeEntryAt(s.main, plain), 'non-_land plan worktree spared');
});

// plan 2479 finding 1 (review fix): worktreeAddCollisionFallback is the call-site handler for a
// RETRIED `worktree add --detach` that dies "already exists" because an earlier attempt of the
// SAME command already registered `tmp`. Rather than trying to prove the collision was our OWN
// retry (impossible to distinguish from a live sibling truncating to the identical basename —
// every ephemeral land worktree is detached at origin/master, so a sha check alone cannot tell
// the two apart), it unconditionally switches to the hash-suffixed fallback path — the same one
// `reclaimLandDirIfSafe` already routes to for a live-sibling collision earlier in this function.
test('worktreeAddCollisionFallback: an "already exists" collision returns the reclaimed hash-suffixed fallback path', () => {
  const s = sandbox();
  const branch = 'worktree-collision-fallback-reclaim';
  const wtDir = join(s.main, '.claude', 'worktrees');
  mkdirSync(wtDir, { recursive: true });
  const expectedFallback = join(wtDir, landDirBaseFor(branch, true));
  // stale killed-add debris AT the fallback path — proves reclaimLandDirIfSafe actually ran
  plantKilledAddDebris(s, expectedFallback);
  backdateRegistration(s.main, expectedFallback);

  const fakeErr = new Error(`fatal: '${join(wtDir, landDirBaseFor(branch))}' already exists`);
  fakeErr.stderr = fakeErr.message;
  const fallback = worktreeAddCollisionFallback(s.main, branch, fakeErr);

  assert.equal(fallback, expectedFallback);
  assert.equal(worktreeEntryAt(s.main, expectedFallback), null, 'stale debris reclaimed');
});

test('worktreeAddCollisionFallback: a non-"already exists" error returns null — caller must rethrow', () => {
  const s = sandbox();
  const fakeErr = new Error('fatal: some unrelated worktree add failure');
  fakeErr.stderr = fakeErr.message;
  assert.equal(worktreeAddCollisionFallback(s.main, 'worktree-irrelevant', fakeErr), null);
});

// review fix (/sonnet-review xhigh, CONFIRMED): re-pointing the three tests below at
// landBranchViaCheckout left NOTHING exercising the ENTRY POINT → fallback wiring end-to-end for
// the debris scenarios — a future edit that mis-forwards `branch`/`summary`/`opts` into the
// fallback closure would break production without failing a test. This drives the real entry
// point into the fallback (via a genuine conflict) WITH stale debris parked at the primary tmp
// path, so the sweep/reclaim path and the argument forwarding are both covered through the
// function done-worktree actually calls.
test('plan 2466: the ENTRY POINT falls back through to the checkout path — debris swept, typed error, args forwarded', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-q', '-b', 'worktree-fb-wire', 'origin/master']);
  writeFileSync(join(s.main, 'a.txt'), 'BRANCH rewrite\n');
  s.g(s.main, ['add', '-A']);
  s.g(s.main, ['commit', '-q', '-m', 'branch rewrites a.txt']);
  s.g(s.main, ['push', '-q', 'origin', 'worktree-fb-wire']);
  // a sibling advances master with a CONFLICTING rewrite, forcing the fast path to fall back
  s.g(s.main, ['checkout', '-q', 'master']);
  writeFileSync(join(s.main, 'a.txt'), 'MASTER conflicting rewrite\n');
  s.g(s.main, ['add', '-A']);
  s.g(s.main, ['commit', '-q', '-m', 'sibling rewrites a.txt']);
  s.g(s.main, ['push', '-q', 'origin', 'master']);

  // park STALE killed-add debris exactly where the fallback will want to cut its worktree
  const wtDir = join(s.main, '.claude', 'worktrees');
  mkdirSync(wtDir, { recursive: true });
  const primaryTmp = join(wtDir, landDirBaseFor('worktree-fb-wire'));
  plantKilledAddDebris(s, primaryTmp);
  backdateRegistration(s.main, primaryTmp);

  const e = caught(() => landBranchViaEphemeral(s.main, 'worktree-fb-wire', 'done fb wire'));

  // the fallback ran (only it can produce this typed error + porcelain-derived attribution)
  assert.equal(e.reason, 'ephemeral-merge-conflict');
  assert.ok(e.conflictedPaths.includes('a.txt'), 'conflicted paths parsed from porcelain');
  assert.ok(Array.isArray(e.culprits), 'culprits attribution array present');
  // `summary` reached the fallback: it is what the merge commit subject would have carried, and
  // `branch` reached it too — the error names the branch.
  assert.match(e.message, /worktree-fb-wire/);
  // the fallback's debris reclaim ran through the entry point
  assert.equal(worktreeEntryAt(s.main, primaryTmp), null, 'stale debris registration swept');
  // and the branch did NOT land
  s.g(s.main, ['fetch', '-q', 'origin']);
  assert.equal(
    s.g(s.main, ['log', 'origin/master', '--oneline']).includes('Merge worktree-fb-wire'),
    false,
  );
});

// plan 2466: the three tmp-dir-management tests below drive landBranchViaCheckout DIRECTLY, not
// the landBranchViaEphemeral entry point. They must: the entry point now merges in the object db
// and creates no worktree at all, so routing them through it would leave them passing while
// exercising NONE of the reclaim/collision logic they exist to pin — green tests covering nothing.
// The checkout path is still reached on every conflicting land, so this behaviour is still live.
test('landBranchViaCheckout: STALE killed-add debris at the primary tmp path is swept and the land succeeds at that path', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-1663-dead', 'origin/master']);
  writeFileSync(join(s.main, 'd1.txt'), 'feature\n');
  s.g(s.main, ['add', 'd1.txt']);
  s.g(s.main, ['commit', '-m', 'feat d1']);
  s.g(s.main, ['push', 'origin', 'worktree-1663-dead']);
  s.g(s.main, ['checkout', 'master']);

  const wtDir = join(s.main, '.claude', 'worktrees');
  mkdirSync(wtDir, { recursive: true });
  const primaryTmp = join(wtDir, landDirBaseFor('worktree-1663-dead'));
  plantKilledAddDebris(s, primaryTmp);
  backdateRegistration(s.main, primaryTmp);

  // pre-fix this crashed: "fatal: '<primaryTmp>' is a missing but locked worktree"
  const sha = landBranchViaCheckout(s.main, 'worktree-1663-dead', 'done 1663 dead');

  s.g(s.main, ['fetch', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha);
  assert.match(s.g(s.main, ['log', 'origin/master', '--oneline']), /Merge worktree-1663-dead/);
  assert.equal(worktreeEntryAt(s.main, primaryTmp), null, 'debris registration gone');
});

// plan 2481: the land-teardown finally block must evict indexLockPath(tmp) alongside the worktree
// removal — a later land in this process re-adding a worktree at this same slug-truncated path
// must not inherit a cached admin dir from this land's now-torn-down ephemeral checkout.
// landBranchViaCheckout's own `run(tmp, …)` calls populate the cache mid-land (via
// gitWithLockRetry → waitForIndexLock → indexLockPath), so no manual priming is needed here —
// observable without a spy: a still-cached entry after teardown would silently hand back the
// dead admin dir instead of forcing a fresh probe that fails on the now-removed directory.
test('landBranchViaCheckout: teardown evicts the memoized indexLockPath(tmp) for the ephemeral land worktree', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-2481-cache-evict', 'origin/master']);
  writeFileSync(join(s.main, 'e1.txt'), 'feature\n');
  s.g(s.main, ['add', 'e1.txt']);
  s.g(s.main, ['commit', '-m', 'feat e1']);
  s.g(s.main, ['push', 'origin', 'worktree-2481-cache-evict']);
  s.g(s.main, ['checkout', 'master']);

  const wtDir = join(s.main, '.claude', 'worktrees');
  mkdirSync(wtDir, { recursive: true });
  const primaryTmp = join(wtDir, landDirBaseFor('worktree-2481-cache-evict'));

  const sha = landBranchViaCheckout(s.main, 'worktree-2481-cache-evict', 'done 2481 evict');
  s.g(s.main, ['fetch', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha);

  assert.equal(existsSync(primaryTmp), false, 'the ephemeral land worktree was torn down');
  assert.throws(
    () => indexLockPath(primaryTmp),
    /fatal|not a git repository/i,
    'a still-cached admin dir from the just-finished land would return silently instead of ' +
      're-probing the now-removed dir',
  );
});

test('landBranchViaCheckout: FRESH killed-add debris at the primary tmp path is spared — the land succeeds via the hash-suffixed fallback', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-1663-fresh', 'origin/master']);
  writeFileSync(join(s.main, 'f1.txt'), 'feature\n');
  s.g(s.main, ['add', 'f1.txt']);
  s.g(s.main, ['commit', '-m', 'feat f1']);
  s.g(s.main, ['push', 'origin', 'worktree-1663-fresh']);
  s.g(s.main, ['checkout', 'master']);

  const wtDir = join(s.main, '.claude', 'worktrees');
  mkdirSync(wtDir, { recursive: true });
  const primaryTmp = join(wtDir, landDirBaseFor('worktree-1663-fresh'));
  plantKilledAddDebris(s, primaryTmp); // NOT backdated — could be a live sibling mid-add

  const sha = landBranchViaCheckout(s.main, 'worktree-1663-fresh', 'done 1663 fresh');

  s.g(s.main, ['fetch', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha);
  assert.match(s.g(s.main, ['log', 'origin/master', '--oneline']), /Merge worktree-1663-fresh/);
  // the possibly-live registration was never touched (locked entries survive the finally's prune)
  assert.ok(worktreeEntryAt(s.main, primaryTmp)?.locked, 'fresh debris registration spared');
});

test('landBranchViaCheckout: a LIVE sibling occupying the primary tmp dir (different branch) is never removed — falls back to the hash-suffixed name', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-sib-collide', 'origin/master']);
  writeFileSync(join(s.main, 'c2.txt'), 'feature\n');
  s.g(s.main, ['add', 'c2.txt']);
  s.g(s.main, ['commit', '-m', 'feat c2']);
  s.g(s.main, ['push', 'origin', 'worktree-sib-collide']);
  s.g(s.main, ['checkout', 'master']);

  const wtDir = join(s.main, '.claude', 'worktrees');
  mkdirSync(wtDir, { recursive: true });
  const primaryTmp = join(wtDir, landDirBaseFor('worktree-sib-collide'));
  // occupy the primary tmp dir with a LIVE worktree for a DIFFERENT branch — simulates a sibling
  // land in flight whose branch happens to truncate to the same basename.
  s.g(s.main, ['worktree', 'add', '-b', 'sibling-other-branch', primaryTmp, 'origin/master']);

  const sha = landBranchViaCheckout(s.main, 'worktree-sib-collide', 'done collide');

  // the live sibling worktree is UNTOUCHED — still registered, still on disk
  assert.equal(
    s.g(s.main, ['worktree', 'list', '--porcelain']).includes('sibling-other-branch'),
    true,
  );
  assert.ok(existsSync(primaryTmp), 'primary tmp dir (live sibling) must still exist');

  // our branch still landed — via the hash-suffixed fallback path
  s.g(s.main, ['fetch', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha);
  assert.match(s.g(s.main, ['log', 'origin/master', '--oneline']), /Merge worktree-sib-collide/);

  s.g(s.main, ['worktree', 'remove', '--force', primaryTmp]); // test cleanup
});

test('plan 971: mergeBranchToMaster({syncMain:false}) lands on origin but does NOT advance the shared local master', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-sm', 'origin/master']);
  writeFileSync(join(s.main, 'sm.txt'), 'feature\n');
  s.g(s.main, ['add', 'sm.txt']);
  s.g(s.main, ['commit', '-m', 'feat sm']);
  s.g(s.main, ['push', 'origin', 'worktree-sm']);
  s.g(s.main, ['checkout', 'master']);
  const before = s.g(s.main, ['rev-parse', 'master']); // local master tip BEFORE the land

  // plan 971: the done-worktree spine passes syncMain:false — the close-out runs in an
  // ephemeral worktree, so the shared local master is never a push source and is NOT
  // advanced here (the spine fast-forwards it opportunistically afterward instead).
  const sha = mergeBranchToMaster(s.main, 'worktree-sm', 'done sm', { syncMain: false });

  s.g(s.main, ['fetch', 'origin']);
  // the merge DID land on origin/master ...
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha);
  assert.match(s.g(s.main, ['log', 'origin/master', '--oneline']), /Merge worktree-sm/);
  // ... but the shared LOCAL master is untouched (no syncLocalMaster, so no
  // master-diverged-post-land throw can ever block the completed land).
  assert.equal(s.g(s.main, ['rev-parse', 'master']), before);
});

test('plan 971: the default (syncMain omitted) advances detached MAIN without reattaching master', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-sd', 'origin/master']);
  writeFileSync(join(s.main, 'sd.txt'), 'feature\n');
  s.g(s.main, ['add', 'sd.txt']);
  s.g(s.main, ['commit', '-m', 'feat sd']);
  s.g(s.main, ['push', 'origin', 'worktree-sd']);
  s.g(s.main, ['checkout', 'master']);

  const sha = mergeBranchToMaster(s.main, 'worktree-sd', 'done sd'); // default syncMain:true

  // local master fast-forwarded up to the landed merge (the pre-971 contract)
  assert.equal(s.g(s.main, ['rev-parse', 'HEAD']), sha);
  assert.equal(s.g(s.main, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
});

test('retries the whole merge on a non-ff race (origin moved mid-land)', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-y', 'origin/master']);
  writeFileSync(join(s.main, 'c.txt'), 'y\n');
  writeFileSync(join(s.main, 'code.js'), 'const x={value:1};\n');
  s.g(s.main, ['add', 'code.js']);
  s.g(s.main, ['add', 'c.txt']);
  s.g(s.main, ['commit', '-m', 'feat c']);
  s.g(s.main, ['push', 'origin', 'worktree-y']);
  s.g(s.main, ['checkout', 'master']);
  // simulate a sibling landing onto origin AFTER our fetch but BEFORE our push,
  // by injecting a one-shot sibling push (land-lib calls this with the RESOLVED
  // origin URL — the same bare remote the ephemeral worktree pushes to).
  const sha = landBranchViaEphemeral(s.main, 'worktree-y', 'done y', {
    _injectRaceOnce: (originUrl) => {
      const sib = mkdtempSync(join(s.root, 'sib-'));
      execFileSync('git', ['clone', originUrl, sib]);
      execFileSync('git', ['-C', sib, 'config', 'user.email', 's@s']);
      execFileSync('git', ['-C', sib, 'config', 'user.name', 's']);
      writeFileSync(join(sib, 'sibling.txt'), 'sib\n');
      execFileSync('git', ['-C', sib, 'add', 'sibling.txt']);
      execFileSync('git', ['-C', sib, 'commit', '-m', 'sibling push']);
      execFileSync('git', ['-C', sib, 'push', 'origin', 'master']);
    },
  });
  s.g(s.main, ['fetch', 'origin']);
  // final master contains BOTH the sibling commit and our merge
  const log = s.g(s.main, ['log', 'origin/master', '--oneline']);
  assert.match(log, /sibling push/);
  assert.match(log, /Merge worktree-y/);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha);
  assert.equal(s.g(s.main, ['show', 'origin/master:code.js']), 'const x = { value: 1 };');
  assert.equal(s.g(s.main, ['show', 'origin/master:c.txt']), 'y');
  assert.equal(s.g(s.main, ['show', 'origin/master:sibling.txt']), 'sib');
});

// plan 8561: a push that does not name the master commit it was built on makes git look up master's
// new tip to word its refusal, and in a partial clone that lookup downloads the whole history.
for (const [label, land] of [
  ['landBranchViaEphemeral', landBranchViaEphemeral],
  ['landBranchViaCheckout', landBranchViaCheckout],
]) {
  test(`plan 8561: ${label} downloads no history in a partial clone when its push loses a race`, () => {
    const s = sandbox();
    for (let i = 1; i <= 40; i++) {
      writeFileSync(join(s.main, 'a.txt'), `base ${i}\n`);
      s.g(s.main, ['commit', '-q', '-am', `history ${i}`]);
    }
    s.g(s.main, ['push', '-q', 'origin', 'master']);
    pushFeatureBranch(s, 'worktree-partial', 'partial.txt');
    s.g(s.origin, ['config', 'uploadpack.allowFilter', 'true']);
    s.g(s.origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    const box = join(s.root, 'box');
    // `file://`, or git ignores the filter
    s.g(s.root, ['clone', '-q', '--filter=blob:none', pathToFileURL(s.origin).href, box]);
    for (const [key, value] of [
      ['user.email', 't@t'],
      ['user.name', 't'],
      ['gc.auto', '0'],
    ])
      s.g(box, ['config', key, value]);
    const objects = () => {
      const out = s.g(box, ['count-objects', '-v']);
      return Number(/^count: (\d+)/m.exec(out)[1]) + Number(/^in-pack: (\d+)/m.exec(out)[1]);
    };

    const before = objects();
    let races = 0;
    const sha = land(box, 'worktree-partial', 'done partial', {
      _injectRaceOnce: () => {
        races++;
        s.g(s.main, ['checkout', '-q', 'master']);
        writeFileSync(join(s.main, 'sibling.txt'), 'sib\n');
        s.g(s.main, ['add', 'sibling.txt']);
        s.g(s.main, ['commit', '-q', '-m', 'sibling land']);
        s.g(s.main, ['push', '-q', 'origin', 'master']);
      },
    });
    assert.equal(races, 1);
    assert.equal(s.g(s.origin, ['rev-parse', 'master']), sha, 'landed on the second try');
    assert.match(s.g(s.origin, ['log', '--oneline', 'master']), /sibling land/);
    const gained = objects() - before;
    assert.ok(gained < 40, `gained ${gained} objects; the history alone holds 40 commits`);
  });
}

test('classifyPushFailure retries ff-abort wording and preserves failed-to-push breadth', () => {
  assert.equal(
    classifyPushFailure(
      { stdout: 'fatal: Not possible to fast-forward, aborting.' },
      { i: 0, branch: 'worktree-test' },
    ),
    'retry',
  );

  for (const message of [
    'fatal: Not possible to fast-forward, aborting.',
    'error: failed to push some refs',
  ]) {
    assert.equal(isRetryablePushFailure(message), true);
    assert.equal(classifyPushFailure({ message }, { i: 0, branch: 'worktree-test' }), 'retry');
  }
});

// plan 2411 D1: push-retry EXHAUSTION (all 6 attempts lose the non-ff race) previously rethrew
// the RAW git error on the final iteration — escaping past this function to done-worktree's crash
// path and releasing the queue slot even though the branch never reached origin/master. Uses the
// `_injectRaceEvery` seam (fires on EVERY iteration, unlike the single-shot `_injectRaceOnce`
// above) to push a fresh sibling commit before each of the 6 push attempts, forcing every one to
// lose the race.
test('plan 2411: push-retry EXHAUSTION after 6 losing races throws a TYPED ephemeral-push-nonff-exhausted (never a raw crash)', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-z', 'origin/master']);
  writeFileSync(join(s.main, 'z.txt'), 'z\n');
  s.g(s.main, ['add', 'z.txt']);
  s.g(s.main, ['commit', '-m', 'feat z']);
  s.g(s.main, ['push', 'origin', 'worktree-z']);
  s.g(s.main, ['checkout', 'master']);

  let raceCount = 0;
  const e = caught(() =>
    landBranchViaEphemeral(s.main, 'worktree-z', 'done z', {
      _injectRaceEvery: (originUrl) => {
        raceCount++;
        const sib = mkdtempSync(join(s.root, `sib-${raceCount}-`));
        execFileSync('git', ['clone', originUrl, sib]);
        execFileSync('git', ['-C', sib, 'config', 'user.email', 's@s']);
        execFileSync('git', ['-C', sib, 'config', 'user.name', 's']);
        writeFileSync(join(sib, `sibling-${raceCount}.txt`), 'sib\n');
        execFileSync('git', ['-C', sib, 'add', `sibling-${raceCount}.txt`]);
        execFileSync('git', ['-C', sib, 'commit', '-m', `sibling push ${raceCount}`]);
        execFileSync('git', ['-C', sib, 'push', 'origin', 'master']);
      },
    }),
  );

  assert.equal(
    raceCount,
    6,
    'all 6 attempts must have raced (proves genuine exhaustion, not an early bail)',
  );
  assert.equal(e.reason, 'ephemeral-push-nonff-exhausted');
  assert.equal(e.attempts, 6);
  assert.match(e.message, /branch/i);
  // review fix (sonnet-review high, CONFIRMED): the last attempt's raw git detail must be
  // carried on the typed error (mirrors ephemeral-merge-conflict's e.conflictDetail) — dropping
  // it left an operator with zero diagnostic signal to tell "6 genuine races" apart from a
  // PERMANENT rejection that also matches the retry regex.
  assert.ok(e.pushDetail && e.pushDetail.length > 0, 'the raw push-failure detail must be carried');
  // the branch did NOT land on origin/master — safe to recover with the slot held
  s.g(s.main, ['fetch', 'origin']);
  assert.equal(
    s.g(s.main, ['log', 'origin/master', '--oneline']).includes('Merge worktree-z'),
    false,
    'the branch must NOT have landed after exhaustion',
  );
  // the ephemeral worktree was cleaned up by the finally (no _land-* left behind)
  assert.equal(s.g(s.main, ['worktree', 'list']).includes('_land-worktree-z'), false);
});

// plan 2411 acceptance 3: a push failure the non-ff regex does NOT match (auth/network/hook-shaped
// — simulated here by the origin remote vanishing mid-land) must keep today's fail-FAST behaviour:
// no retry loop, raw error straight through.
test('plan 2411: a non-retryable push failure (regex non-match) fails FAST on the first attempt — not retried, raw error', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-nf', 'origin/master']);
  writeFileSync(join(s.main, 'nf.txt'), 'nf\n');
  s.g(s.main, ['add', 'nf.txt']);
  s.g(s.main, ['commit', '-m', 'feat nf']);
  s.g(s.main, ['push', 'origin', 'worktree-nf']);
  s.g(s.main, ['checkout', 'master']);

  let hookCalls = 0;
  const e = caught(() =>
    landBranchViaEphemeral(s.main, 'worktree-nf', 'done nf', {
      _injectRaceEvery: () => {
        hookCalls++;
        // the bare origin vanishing mid-land is a non-non-ff, non-retryable push failure
        // ("does not appear to be a git repository" — no "rejected"/"non-fast-forward"/
        // "fetch first"/"failed to push" in the message), the auth/network/hook-shaped class
        // task 1 says must keep failing fast on the first attempt.
        rmSync(s.origin, { recursive: true, force: true });
      },
    }),
  );

  assert.equal(hookCalls, 1, 'must fail on the FIRST attempt — the retry loop must not engage');
  assert.notEqual(e.reason, 'ephemeral-push-nonff-exhausted');
  const msg = `${e.stdout || ''}${e.stderr || ''}${e.message || ''}`;
  assert.ok(
    !isRetryablePushFailure(msg),
    `sanity: this failure must genuinely not match the retry regex, got: ${msg}`,
  );
});

// ── plan 495: mergeBranchToMaster — diverged-local-master guard (no half-land / no raw crash) ──

test('plan 5440: local divergence does not block the object merge and mirror refusal is typed', () => {
  const s = sandbox();
  // a feature branch on origin (as pickup-plan would push it)
  s.g(s.main, ['checkout', '-b', 'worktree-d', 'origin/master']);
  writeFileSync(join(s.main, 'f.txt'), 'feat\n');
  s.g(s.main, ['add', 'f.txt']);
  s.g(s.main, ['commit', '-m', 'feat']);
  s.g(s.main, ['push', 'origin', 'worktree-d']);
  s.g(s.main, ['checkout', 'master']);
  const originBefore = s.g(s.main, ['rev-parse', 'origin/master']);
  // a SIBLING session's commit sits UNPUSHED on the shared local master carrying a SEED/CODE
  // path (plan 1240 Group B: a code/seed remnant STILL blocks; a doc-only remnant no longer does —
  // covered by the plan-1240 allow-case test below). This is the plan-493 half-land setup with a
  // non-exempt payload so the diverged-master guard still fires.
  writeFileSync(join(s.main, 'sibling-code.ts'), 'export const x = 1;\n');
  s.g(s.main, ['add', 'sibling-code.ts']);
  s.g(s.main, ['commit', '-m', 'sibling unpushed code remnant']);

  let landFnCalled = false;
  const landFn = (...a) => {
    landFnCalled = true;
    return landBranchViaEphemeral(...a);
  };
  const e = caught(() => mergeBranchToMaster(s.main, 'worktree-d', 'done d', { run: s.g, landFn }));

  // typed (.reason) → the spine converts to a recoverable LAND_BLOCKED seam, never a raw crash
  assert.equal(e.reason, 'master-diverged-post-land');
  assert.equal(landFnCalled, true, 'the object merge does not depend on MAIN checkout state');
  s.g(s.main, ['fetch', 'origin']);
  assert.notEqual(s.g(s.main, ['rev-parse', 'origin/master']), originBefore);
  assert.equal(s.g(s.main, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
});

test('plan 495: a normal (synced) land merges the branch AND fast-forwards detached MAIN', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-n', 'origin/master']);
  writeFileSync(join(s.main, 'n.txt'), 'n\n');
  s.g(s.main, ['add', 'n.txt']);
  s.g(s.main, ['commit', '-m', 'feat n']);
  s.g(s.main, ['push', 'origin', 'worktree-n']);
  s.g(s.main, ['checkout', 'master']);

  const sha = mergeBranchToMaster(s.main, 'worktree-n', 'done n', { run: s.g });

  s.g(s.main, ['fetch', 'origin']);
  assert.equal(
    s.g(s.main, ['rev-parse', 'origin/master']),
    sha,
    'origin/master advanced to the merge',
  );
  assert.equal(
    s.g(s.main, ['rev-parse', 'HEAD']),
    sha,
    'detached MAIN fast-forwarded to the landed tip',
  );
  assert.match(s.g(s.main, ['log', 'HEAD', '--oneline']), /Merge worktree-n/);
  assert.equal(s.g(s.main, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
});

test('plan 495: a divergence appearing AFTER the land surfaces a typed seam (branch already on origin), not a raw crash', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-z', 'origin/master']);
  writeFileSync(join(s.main, 'z.txt'), 'z\n');
  s.g(s.main, ['add', 'z.txt']);
  s.g(s.main, ['commit', '-m', 'feat z']);
  s.g(s.main, ['push', 'origin', 'worktree-z']);
  s.g(s.main, ['checkout', 'master']);

  // landFn lands for real, then simulates a sibling committing to the SHARED local master
  // in the micro-window between the pre-merge assertLandable re-check and the ff-only sync.
  const landFn = (MAIN, branch, summary) => {
    const sha = landBranchViaEphemeral(MAIN, branch, summary);
    s.g(MAIN, ['commit', '--allow-empty', '-m', 'sibling commit during land']);
    return sha;
  };
  const e = caught(() => mergeBranchToMaster(s.main, 'worktree-z', 'done z', { run: s.g, landFn }));

  assert.equal(e.reason, 'master-diverged-post-land');
  assert.ok(
    e.landedSha,
    'the seam carries the landed sha — the branch IS on origin (recoverable, not lost)',
  );
  // the branch genuinely landed on origin — recovery is a rebase + finish-bookkeeping, not a re-land
  s.g(s.main, ['fetch', 'origin']);
  assert.match(s.g(s.main, ['log', 'origin/master', '--oneline']), /Merge worktree-z/);
});

// ── plan 502: resume-after-merge — the re-merge is skipped, not re-run ──

test('plan 502: a resume after the branch already landed SKIPS the re-merge and syncs detached MAIN', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-r', 'origin/master']);
  writeFileSync(join(s.main, 'r.txt'), 'r\n');
  s.g(s.main, ['add', 'r.txt']);
  s.g(s.main, ['commit', '-m', 'feat r']);
  s.g(s.main, ['push', 'origin', 'worktree-r']);
  s.g(s.main, ['checkout', 'master']);

  // first invocation lands for real
  const sha1 = mergeBranchToMaster(s.main, 'worktree-r', 'done r', { run: s.g });
  s.g(s.main, ['fetch', 'origin']);
  const originAfterFirst = s.g(s.main, ['rev-parse', 'origin/master']);
  assert.equal(originAfterFirst, sha1);

  // resume (e.g. after an index.lock-exhaustion seam mid-close-out): the second
  // invocation must NOT re-merge — landFn throwing proves it is never reached
  const sha2 = mergeBranchToMaster(s.main, 'worktree-r', 'done r', {
    run: s.g,
    landFn: () => {
      throw new Error('must not re-merge an already-landed branch');
    },
  });

  s.g(s.main, ['fetch', 'origin']);
  assert.equal(
    s.g(s.main, ['rev-parse', 'origin/master']),
    originAfterFirst,
    'origin/master unchanged — no second merge commit',
  );
  const merges = s
    .g(s.main, ['log', 'origin/master', '--oneline', '--merges'])
    .split('\n')
    .filter((l) => /Merge worktree-r/.test(l));
  assert.equal(merges.length, 1, 'exactly ONE merge commit for the branch');
  assert.equal(sha2, sha1, 'the skip returns the ORIGINAL merge sha (for the archive note)');
  assert.equal(
    s.g(s.main, ['rev-parse', 'HEAD']),
    originAfterFirst,
    'detached MAIN synced to the landed tip',
  );
});

test('plan 502: the already-landed skip still surfaces a typed seam when local master diverged', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-q', 'origin/master']);
  writeFileSync(join(s.main, 'q.txt'), 'q\n');
  s.g(s.main, ['add', 'q.txt']);
  s.g(s.main, ['commit', '-m', 'feat q']);
  s.g(s.main, ['push', 'origin', 'worktree-q']);
  s.g(s.main, ['checkout', 'master']);
  mergeBranchToMaster(s.main, 'worktree-q', 'done q', { run: s.g });

  // a sibling commit lands on the SHARED local master before the resume
  s.g(s.main, ['commit', '--allow-empty', '-m', 'sibling commit before resume']);

  const e = caught(() =>
    mergeBranchToMaster(s.main, 'worktree-q', 'done q', {
      run: s.g,
      landFn: () => {
        throw new Error('must not re-merge an already-landed branch');
      },
    }),
  );
  // typed — the spine converts it to a recoverable LAND_BLOCKED seam with the
  // rebase-then-finish recovery (the branch IS already on origin)
  assert.equal(e.reason, 'master-diverged-post-land');
  assert.ok(e.landedSha, 'carries the landed sha');
});

// ── plan 507: merge-bearing branches sync via freshen-merge, never a re-fighting rebase ──

// Build a branch that freshen-merged origin/master through a conflict the author
// already resolved (the 479 shape), with master advancing again afterwards.
// Returns the sandbox with `worktree-m` checked out in s.main.
function mergeBearingSetup() {
  const s = sandbox();
  // branch edits a.txt
  s.g(s.main, ['checkout', '-b', 'worktree-m', 'origin/master']);
  writeFileSync(join(s.main, 'a.txt'), 'branch edit\n');
  s.g(s.main, ['add', 'a.txt']);
  s.g(s.main, ['commit', '-m', 'branch work']);
  s.g(s.main, ['push', 'origin', 'worktree-m']);
  // a sibling lands a CONFLICTING edit to the same file on master
  s.g(s.main, ['checkout', 'master']);
  writeFileSync(join(s.main, 'a.txt'), 'sibling edit\n');
  s.g(s.main, ['add', 'a.txt']);
  s.g(s.main, ['commit', '-m', 'sibling landing 1']);
  s.g(s.main, ['push', 'origin', 'master']);
  // the author freshen-merges origin/master mid-flight and RESOLVES the conflict
  s.g(s.main, ['checkout', 'worktree-m']);
  s.g(s.main, ['fetch', 'origin']);
  try {
    s.g(s.main, ['merge', 'origin/master', '-m', 'freshen']);
  } catch {
    /* expected conflict */
  }
  writeFileSync(join(s.main, 'a.txt'), 'author resolution\n');
  s.g(s.main, ['add', 'a.txt']);
  s.g(s.main, ['commit', '-m', 'freshen (resolved)']);
  s.g(s.main, ['push', 'origin', 'worktree-m']);
  // master advances AGAIN before the land (fleet contention) — non-conflicting file
  s.g(s.main, ['checkout', 'master']);
  writeFileSync(join(s.main, 'other.txt'), 'sibling 2\n');
  s.g(s.main, ['add', 'other.txt']);
  s.g(s.main, ['commit', '-m', 'sibling landing 2']);
  s.g(s.main, ['push', 'origin', 'master']);
  s.g(s.main, ['checkout', 'worktree-m']);
  return s;
}

// ── plan 768: the ephemeral land push skips the master-push pre-push hook ──
// The ephemeral worktree is a throwaway detached checkout off origin/master with
// NO node_modules, so the real master-landing hook's pnpm-based gates (`pnpm exec
// prettier --check`, the frontend/backend `tsc`, `pnpm validate-seed`) resolve no
// binary and crash the land (`'prettier' is not recognized`, hit on plan 763).
// landBranchViaEphemeral now pushes with --no-verify; the gates already ran on the
// worktree-branch push of identical content + the spine's worktree preflights.

test('plan 768: an ephemeral land push does NOT run the master-push pre-push hook (binary-less checkout)', () => {
  const s = sandbox();
  // A pre-push hook that FAILS on any push to master — the crash class the real
  // hook hits in the binary-less ephemeral worktree. The ephemeral worktree is a
  // linked worktree of s.main, so it inherits this shared (common-config) hook.
  const hooksDir = join(s.root, 'hooks').replace(/\\/g, '/');
  mkdirSync(hooksDir, { recursive: true });
  const hook = join(hooksDir, 'pre-push');
  writeFileSync(
    hook,
    '#!/bin/sh\n' +
      'while read -r _l _ls rref _rs; do\n' +
      '  case "$rref" in\n' +
      '    refs/heads/master)\n' +
      '      echo "pre-push (test): simulating plan-768 — \'prettier\' is not recognized" 1>&2\n' +
      '      exit 1 ;;\n' +
      '  esac\n' +
      'done\n' +
      'exit 0\n',
  );
  chmodSync(hook, 0o755);
  // core.hooksPath lives in the shared common config, so the ephemeral worktree's
  // `git push origin HEAD:master` (remote ref = refs/heads/master) sees this hook.
  s.g(s.main, ['config', 'core.hooksPath', hooksDir]);

  // a feature branch (remote ref = refs/heads/worktree-h → the hook lets it through)
  s.g(s.main, ['checkout', '-b', 'worktree-h', 'origin/master']);
  writeFileSync(join(s.main, 'feat.ts'), 'export const x = 1;\n'); // a prettier-relevant file
  s.g(s.main, ['add', 'feat.ts']);
  s.g(s.main, ['commit', '-m', 'feat ts']);
  s.g(s.main, ['push', 'origin', 'worktree-h']);
  s.g(s.main, ['checkout', 'master']);

  // WITHOUT --no-verify the ephemeral HEAD:master push trips the hook and the land
  // throws; WITH the plan-768 fix the push skips the hook and the land completes.
  const sha = landBranchViaEphemeral(s.main, 'worktree-h', 'done h');

  s.g(s.main, ['fetch', 'origin']);
  assert.equal(
    s.g(s.main, ['rev-parse', 'origin/master']),
    sha,
    'origin/master advanced to the merge — the hook did not block the land',
  );
  assert.match(s.g(s.main, ['log', 'origin/master', '--oneline']), /Merge worktree-h/);
});

// ── plan 2471: land-lib's shared run() helper retries the fetch-side ref-CAS race ───────────
// Live crash 2026-07-25: recoverRebasedUnpushed's bare `run(wtPath, ['fetch', 'origin'])` died
// on `error: fetching ref refs/remotes/origin/master failed: incorrect old value provided` — a
// sibling session's concurrent push moved origin/master mid-fetch. `run()` now delegates to
// coord-git's gitWithLockRetry (the one shared seam every land-lib call site goes through), so
// this transient self-heals instead of surfacing a raw stack trace mid-land. `run` is exported
// specifically so a fake `_git` can be injected via its third (opts) argument without needing to
// provoke a real concurrent-push race, which cannot be done on demand.
test('plan 2471: run() retries a "fetching ref … failed: incorrect old value provided" race then succeeds', () => {
  let n = 0;
  const _git = () => {
    if (++n <= 2)
      throw new Error(
        'error: fetching ref refs/remotes/origin/master failed: incorrect old value provided',
      );
    return 'fetched output';
  };
  const out = run('/irrelevant/dir', ['fetch', 'origin'], { attempts: 5, delayMs: 1, _git });
  assert.equal(out, 'fetched output');
  assert.equal(n, 3, 'retried twice (fetch ref-update race) then succeeded');
});

test('plan 2471: run() exhausts a persistent ref-update race with a clean, attributable error (not a raw stack trace)', () => {
  const _git = () => {
    throw new Error(
      'error: fetching ref refs/remotes/origin/master failed: incorrect old value provided',
    );
  };
  assert.throws(
    () => run('/irrelevant/dir', ['fetch', 'origin'], { attempts: 3, delayMs: 1, _git }),
    /coord-git: `git fetch origin` blocked by index\.lock \/ transient index-write \/ ref-lock race \/ ref-update race after 3 attempts/,
  );
});

test('plan 2471: run() still surfaces a genuine non-transient error immediately, unretried', () => {
  let n = 0;
  const _git = () => {
    n++;
    throw new Error('fatal: repository not found');
  };
  assert.throws(
    () => run('/irrelevant/dir', ['fetch', 'origin'], { attempts: 5, delayMs: 1, _git }),
    /repository not found/,
  );
  assert.equal(n, 1, 'a non-lock, non-transient error is never retried');
});

// advance origin/master by one non-conflicting commit (a sibling landing), leaving the
// working tree back on `branch`.
function advanceMaster(s, file, content, branch) {
  s.g(s.main, ['checkout', 'master']);
  writeFileSync(join(s.main, file), content);
  s.g(s.main, ['add', file]);
  s.g(s.main, ['commit', '-m', `master advance ${file}`]);
  s.g(s.main, ['push', 'origin', 'master']);
  s.g(s.main, ['checkout', branch]);
}

// ── plan 1000 Task 3: name the real culprit on a seed/builder land conflict ──
const NUL = '\u0000';

test('attributeConflict: a conflicted file landed by one plan names that plan', () => {
  const fakeRun = (_cwd, args) => {
    const path = args[args.length - 1];
    assert.equal(path, 'apply-chainx-prices.py');
    assert.equal(args[1], 'BASE..origin/master'); // <base>..origin/master per the plan
    // --full-history is REQUIRED: default simplification prunes the landing merge commit
    // (TREESAME to the side branch), and only the merge subject carries the plan id.
    assert.ok(args.includes('--full-history'), 'must pass --full-history');
    return `0ad73bf4c0011${NUL}Merge worktree-993-ChainX-pricelist-gaps: done 993-ChainX-pricelist-gaps`;
  };
  const out = attributeConflict('/wt', ['apply-chainx-prices.py'], 'BASE', { run: fakeRun });
  assert.equal(out.length, 1);
  assert.equal(out[0].path, 'apply-chainx-prices.py');
  assert.deepEqual(
    out[0].plans.map((p) => p.id),
    ['993'],
  );
  assert.equal(out[0].plans[0].sha, '0ad73bf4c0011');
});

test('plan 5729 review b6da70: attributeConflict reads <base>..<pinned master tip>, never the mutable origin/master', () => {
  const seen = [];
  attributeConflict('/wt', ['x.txt'], 'BASE', {
    run: (_cwd, args) => {
      seen.push(args[1]);
      return '';
    },
    tip: 'c'.repeat(40),
  });
  assert.deepEqual(seen, [`BASE..${'c'.repeat(40)}`]);
});

test('attributeConflict: multiple landing plans (incl 4-digit id) are all named, de-duped', () => {
  const fakeRun = () =>
    [
      `aaaaaaaaaaa1${NUL}Merge worktree-1000-Infra-foo: done 1000-Infra-foo`,
      `bbbbbbbbbbb2${NUL}Merge worktree-996-valp-synth: done 996-valp-synth`,
      `ccccccccccc3${NUL}Merge worktree-996-valp-synth: done 996-valp-synth`,
    ].join('\n');
  const out = attributeConflict('/wt', ['seed-records.json'], 'BASE', { run: fakeRun });
  assert.deepEqual(
    out[0].plans.map((p) => p.id),
    ['1000', '996'],
  );
  assert.equal(out[0].commits.length, 3);
});

test('attributeConflict: a file touched only by a non-plan commit yields no plan but surfaces the commit', () => {
  const fakeRun = () => `deadbeef0001${NUL}chore: hand-edit on master`;
  const out = attributeConflict('/wt', ['x.txt'], 'BASE', { run: fakeRun });
  assert.deepEqual(out[0].plans, []);
  assert.equal(out[0].commits.length, 1);
  assert.equal(out[0].commits[0].subject, 'chore: hand-edit on master');
});

test('attributeConflict: a git failure for a path yields empty attribution, never throws', () => {
  const fakeRun = () => {
    throw new Error('git boom');
  };
  const out = attributeConflict('/wt', ['x.txt'], 'BASE', { run: fakeRun });
  assert.deepEqual(out, [{ path: 'x.txt', plans: [], commits: [] }]);
});

test('formatConflictCulprits: renders the landing plan(s) per conflicted path', () => {
  const s = formatConflictCulprits([
    {
      path: 'apply-chainx-prices.py',
      plans: [{ id: '993', sha: '0ad73bf4c0011', subject: 'Merge worktree-993-x: done 993-x' }],
      commits: [],
    },
  ]);
  assert.match(s, /apply-chainx-prices\.py/);
  assert.match(s, /plan 993/);
  assert.match(s, /0ad73bf4c/);
});

test('formatConflictCulprits: an unattributed path reports the raw commit, not a guess', () => {
  const s = formatConflictCulprits([
    { path: 'x.txt', plans: [], commits: [{ sha: 'deadbeef0001', subject: 'chore: hand-edit' }] },
  ]);
  assert.match(s, /x\.txt/);
  assert.match(s, /no plan-tagged/i);
  assert.match(s, /deadbeef0/);
});

test('unmergedPathsFromPorcelain: extracts only the unmerged (UU/AA/…) paths from porcelain status', () => {
  const status = [
    'UU shared.py',
    'AA both-added.txt',
    ' M normal-mod.txt',
    '?? untracked.txt',
    'DU del-mod.txt',
    'M  staged.txt',
  ].join('\n');
  assert.deepEqual(unmergedPathsFromPorcelain(status), [
    'shared.py',
    'both-added.txt',
    'del-mod.txt',
  ]);
});

test('unmergedPathsFromPorcelain: empty / clean status yields no paths', () => {
  assert.deepEqual(unmergedPathsFromPorcelain(''), []);
  assert.deepEqual(unmergedPathsFromPorcelain(' M only-modified.txt\n?? new.txt'), []);
});

// ── plan 1240 Group B: narrow the unpushed-master block to 'other' (or opaque) ahead-commits ──
// Ahead commits touching ONLY sanctioned direct-master surfaces (main-checkout-allowlist 'doc' +
// 'config') ride to origin OUTSIDE the landing queue, so they must never gate a land; an 'other'
// (seed/code) remnant OR an empty/opaque commit still blocks. The queue-exempt SET is the CANONICAL
// classifyAllowlist (one source of truth — reviews [3]/[5] + delta [1]); a COMMITTED
// .claude/config change IS exempt (a done config commit rides to origin — unlike coord-git's
// isCoordDocPath, which governs UNCOMMITTED dirt). Pure classifier tests first, then real-git.

test('plan 1240: the queue-exempt set is main-checkout-allowlist (doc + config exempt, other blocks)', () => {
  // 'doc' + 'config' are exempt (sanctioned direct-master surfaces)
  for (const p of [
    'wiki/index.md',
    'docs/handoff/board.md',
    'docs/superpowers/plans/in-progress/1240-foo.md',
    'docs/superpowers/specs/2026-07-01-x.md',
    'docs/INDEX.md',
    'WIKI.md',
    'docs/runbooks/branch-hygiene.md', // plan 2692 — runbooks joined 'doc', so runbook-only ahead commits ride
    // plan 5079: same-turn ruling prose rides too — an unpushed CLAUDE.md commit held up every land
    'CLAUDE.md',
    'docs/coord/land-spine.md',
    'docs/PIPELINE.md',
    'docs/FEATURES.md',
    'output/reports/2026-10-20-x.md',

    '.claude/settings.json', // 'config' — delta review [1]: a committed config change rides to origin
    '.claude/settings.local.json',
  ]) {
    assert.notEqual(classifyAllowlist(p), 'other', `${p} must be queue-exempt (doc/config)`);
  }
  // 'other' — code/seed/data/arbitrary docs — must block
  for (const p of [
    'backend/src/data/seed-records.json',
    'backend/data/price-outreach/responses.json', // plan 5079: data stays 'other'
    'scripts/coord/land-lib.mjs',
    'docs/ARCHITECTURE.md',
    'docs/research/x.md',
    'docs/runbooks/cloud-drain-setup-script.sh', // plan 2692: runbook PAGES ride, the executable does not
    'output/reports/2026-10-20-x.py', // plan 5079: an executable under reports stays worktree-only
  ]) {
    assert.equal(classifyAllowlist(p), 'other', `${p} must NOT be queue-exempt`);
  }
});

test('plan 1240: classifyAheadCommit — exempt-only ⇒ exempt, any other path ⇒ block (mixed blocks), EMPTY ⇒ opaque block', () => {
  assert.deepEqual(classifyAheadCommit(['wiki/a.md', 'docs/INDEX.md']), {
    exempt: true,
    empty: false,
    nonExempt: [],
  });
  // delta review [1]: a lone COMMITTED .claude/settings.json ahead-commit is exempt (config rides)
  assert.deepEqual(classifyAheadCommit(['.claude/settings.json']), {
    exempt: true,
    empty: false,
    nonExempt: [],
  });
  // review [0]: an EMPTY path set (empty / no-op commit) is NOT exempt — it is opaque and blocks
  assert.deepEqual(classifyAheadCommit([]), { exempt: false, empty: true, nonExempt: [] });
  assert.deepEqual(classifyAheadCommit(['', null, '  ']), {
    exempt: false,
    empty: true,
    nonExempt: [],
  });
  // a MIXED commit surfaces its code path → blocks (not exempt)
  const mixed = classifyAheadCommit(['.claude/settings.json', 'backend/src/x.ts']);
  assert.equal(mixed.exempt, false);
  assert.equal(mixed.empty, false);
  assert.deepEqual(mixed.nonExempt, ['backend/src/x.ts']);
  // de-dupes + trims
  assert.deepEqual(classifyAheadCommit(['scripts/a.mjs', 'scripts/a.mjs']), {
    exempt: false,
    empty: false,
    nonExempt: ['scripts/a.mjs'],
  });
});

test('plan 5400 Group B: an account-state flip and a country doc ahead of origin are exempt, a code twin is not', () => {
  assert.equal(classifyAheadCommit(['scripts/account-state.json']).exempt, true);
  assert.equal(classifyAheadCommit(['docs/countries/dk.md']).exempt, true);
  // the ledger path is project data: exempt only when the config key names it
  const ledger = 'backend/data/record-corrections/ledger.json';
  assert.equal(classifyAheadCommit([ledger]).exempt, false);
  assert.equal(classifyAheadCommit([ledger], { configPaths: [ledger] }).exempt, true);
  assert.deepEqual(classifyAheadCommit(['docs/countries/x.mjs']).nonExempt, [
    'docs/countries/x.mjs',
  ]);
});

test('plan 1240: assertLandable ALLOWS an ahead commit touching only queue-exempt docs', () => {
  const s = sandbox();
  // a sibling's hand-committed wiki + handoff edit sits UNPUSHED on the shared local master
  mkdirSync(join(s.main, 'wiki'), { recursive: true });
  writeFileSync(join(s.main, 'wiki', 'log.md'), 'note\n');
  mkdirSync(join(s.main, 'docs', 'handoff'), { recursive: true });
  writeFileSync(join(s.main, 'docs', 'handoff', 'board.md'), 'board\n');
  s.g(s.main, ['add', 'wiki/log.md', 'docs/handoff/board.md']);
  s.g(s.main, ['commit', '-m', 'wiki + handoff edit (sibling, unpushed)']);
  const tipBefore = s.g(s.main, ['rev-parse', 'master']);

  // no throw — the land may proceed; the exempt sibling commit is NOT dropped (assertLandable is
  // read-only, and the spine lands the branch off origin/master with syncMain:false)
  assert.deepEqual(assertLandable(s.main, { run: s.g }), { ok: true });
  assert.equal(
    s.g(s.main, ['rev-parse', 'master']),
    tipBefore,
    'sibling commit preserved untouched',
  );
});

test('plan 5079: assertLandable ALLOWS an unpushed ruling commit touching only CLAUDE.md + docs/coord', () => {
  const s = sandbox();
  writeFileSync(join(s.main, 'CLAUDE.md'), '# rules\n- a same-turn ruling\n');
  mkdirSync(join(s.main, 'docs', 'coord'), { recursive: true });
  writeFileSync(join(s.main, 'docs', 'coord', 'land-spine.md'), 'spine\n');
  s.g(s.main, ['add', 'CLAUDE.md', 'docs/coord/land-spine.md']);
  s.g(s.main, ['commit', '-m', 'operator ruling (unpushed)']);
  assert.deepEqual(assertLandable(s.main, { run: s.g }), { ok: true });
});

test('plan 1240: assertLandable BLOCKS an unpushed seed/code remnant (typed unpushed-master)', () => {
  const s = sandbox();
  mkdirSync(join(s.main, 'backend', 'src', 'data'), { recursive: true });
  writeFileSync(join(s.main, 'backend', 'src', 'data', 'seed-records.json'), '[]\n');
  s.g(s.main, ['add', 'backend/src/data/seed-records.json']);
  s.g(s.main, ['commit', '-m', 'unpushed seed remnant']);

  const e = caught(() => assertLandable(s.main, { run: s.g }));
  assert.equal(e.reason, 'unpushed-master');
  assert.ok(
    e.blockingPaths.includes('backend/src/data/seed-records.json'),
    'the seam names the blocking seed path',
  );
  assert.match(e.message, /SEED\/CODE remnant/);
});

test('plan 1240: assertLandable BLOCKS a MIXED doc+code ahead-commit', () => {
  const s = sandbox();
  mkdirSync(join(s.main, 'wiki'), { recursive: true });
  mkdirSync(join(s.main, 'scripts'), { recursive: true });
  writeFileSync(join(s.main, 'wiki', 'a.md'), 'doc\n');
  writeFileSync(join(s.main, 'scripts', 'helper.mjs'), 'export const y = 2;\n');
  s.g(s.main, ['add', 'wiki/a.md', 'scripts/helper.mjs']);
  s.g(s.main, ['commit', '-m', 'mixed doc + code in one commit']);

  const e = caught(() => assertLandable(s.main, { run: s.g }));
  assert.equal(e.reason, 'unpushed-master');
  assert.deepEqual(e.blockingPaths, ['scripts/helper.mjs'], 'only the code path is blocking');
});

test('plan 1240: assertLandable reads a MERGE commit via first-parent diff — a code-bearing merge blocks', () => {
  const s = sandbox();
  // a feature branch with a code commit, merged --no-ff into the SHARED local master but NOT pushed
  // (the "prior land pushed nothing" shape: a landing merge left on local master). `git diff-tree
  // --name-only` alone would collapse the merge to empty and hide the payload; the first-parent
  // diff surfaces it, so the land blocks.
  s.g(s.main, ['checkout', '-b', 'feat-code', 'master']);
  mkdirSync(join(s.main, 'backend', 'src'), { recursive: true });
  writeFileSync(join(s.main, 'backend', 'src', 'x.ts'), 'export const z = 3;\n');
  s.g(s.main, ['add', 'backend/src/x.ts']);
  s.g(s.main, ['commit', '-m', 'feat code']);
  s.g(s.main, ['checkout', 'master']);
  s.g(s.main, ['merge', '--no-ff', 'feat-code', '-m', 'Merge feat-code: landing merge']);

  const e = caught(() => assertLandable(s.main, { run: s.g }));
  assert.equal(e.reason, 'unpushed-master');
  assert.ok(e.blockingPaths.includes('backend/src/x.ts'), 'the merge-borne code path blocks');
});

test('plan 1240: assertLandable ALLOWS a doc-only MERGE commit (merge content classified, not naively blocked)', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'feat-doc', 'master']);
  mkdirSync(join(s.main, 'wiki'), { recursive: true });
  writeFileSync(join(s.main, 'wiki', 'note.md'), 'doc\n');
  s.g(s.main, ['add', 'wiki/note.md']);
  s.g(s.main, ['commit', '-m', 'feat doc']);
  s.g(s.main, ['checkout', 'master']);
  s.g(s.main, ['merge', '--no-ff', 'feat-doc', '-m', 'Merge feat-doc: doc-only']);

  assert.deepEqual(assertLandable(s.main, { run: s.g }), { ok: true });
});

test('plan 1240 review [0]: assertLandable BLOCKS an EMPTY/no-op ahead commit (unexplained divergence, no path-diff)', () => {
  const s = sandbox();
  // an empty bookkeeping/merge commit (no file diff) unpushed on the shared local master — the
  // half-reconciled-master hazard the guard exists to catch. Its payload is invisible to a
  // path-diff, so it must BLOCK, not slip through the all-exempt door.
  s.g(s.main, ['commit', '--allow-empty', '-m', 'empty bookkeeping commit (sibling, unpushed)']);

  const e = caught(() => assertLandable(s.main, { run: s.g }));
  assert.equal(e.reason, 'unpushed-master');
  assert.match(e.message, /empty\/no-op ahead commit/);
  assert.deepEqual(e.blockingPaths, [], 'an empty commit has no blocking path but still blocks');
});

test('plan 1240 delta [1]: assertLandable ALLOWS a lone committed .claude/settings.json ahead commit (sanctioned direct-master config rides to origin)', () => {
  const s = sandbox();
  // CLAUDE.md sanctions editing .claude/settings.json directly on master; a COMMITTED such change
  // sitting briefly unpushed must NOT hard-block an unrelated sibling's land (the delta-[1]
  // false-block). main-checkout-allowlist classifies it 'config' → exempt.
  mkdirSync(join(s.main, '.claude'), { recursive: true });
  writeFileSync(join(s.main, '.claude', 'settings.json'), '{}\n');
  s.g(s.main, ['add', '.claude/settings.json']);
  s.g(s.main, ['commit', '-m', 'settings change (unpushed, sibling)']);

  assert.deepEqual(assertLandable(s.main, { run: s.g }), { ok: true });
});

test('plan 1240: assertLandable BLOCKS a non-allowlisted ("other") ahead commit — e.g. docs/ARCHITECTURE.md', () => {
  const s = sandbox();
  // docs/ARCHITECTURE.md is allowlist class 'other' (Tier-1 DENIES direct-master edits; it lands via
  // worktree), so a committed ahead commit touching it is a genuine unpushed remnant that must still
  // block. (CLAUDE.md was this test's example until plan 5079 classed it doc.)
  mkdirSync(join(s.main, 'docs'), { recursive: true });
  writeFileSync(join(s.main, 'docs', 'ARCHITECTURE.md'), '# edited\n');
  s.g(s.main, ['add', 'docs/ARCHITECTURE.md']);
  s.g(s.main, ['commit', '-m', 'ARCHITECTURE.md edit (unpushed)']);

  const e = caught(() => assertLandable(s.main, { run: s.g }));
  assert.equal(e.reason, 'unpushed-master');
  assert.ok(e.blockingPaths.includes('docs/ARCHITECTURE.md'), 'an "other" path still blocks');
});

// ── plan 2743 grill Q1: rangePatchIdOnce memoizes PER THUNK, never process-wide ──────────────
// The round-2 form of this helper cached on a module-level Map keyed on (dir, tip, baseRef). It
// was reverted by operator ruling 2026-08-03 because `rangePatchId` returns null on ANY failure,
// so one transient git failure would be stored and re-served as "no computable identity" — i.e.
// every marker stale — to every later caller in the process. These two assertions pin the
// reverted shape: an uncomputable read must NOT poison a later thunk, and one thunk must still
// compute at most once.
test('plan 2743: rangePatchIdOnce memoizes per thunk — an uncomputable read never poisons a later one', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-q', '-b', 'feat']);
  writeFileSync(join(s.main, 'b.txt'), 'b\n');
  s.g(s.main, ['add', 'b.txt']);
  s.g(s.main, ['commit', '-m', 'work']);

  // The 2-ARG form first: every production caller (record-review, record-marker, the repin CLI,
  // done-worktree) invokes this with (dir, tip) only and rides the `baseRef = 'origin/master'`
  // default, so that default gets its own assertion here rather than being covered only through
  // the CLI integration suites. sandbox() already pushed master, so origin/master resolves.
  const viaDefaultBase = rangePatchIdOnce(s.main, 'feat')();
  assert.ok(viaDefaultBase && viaDefaultBase !== 'empty', 'the default baseRef is origin/master');

  // A sibling publishes the base branch this thunk is keyed on, but THIS clone has not fetched
  // it yet — merge-base fails ⇒ null. That is the transient-failure shape: with a process-wide
  // cache the null is what every later caller for the same key reads for the rest of the process.
  // (set on the BARE origin, not pushed from this clone — a push would update this clone's
  // remote-tracking ref in the same breath, and the point is that it does not have it yet.)
  s.g(s.origin, ['update-ref', 'refs/heads/release', s.g(s.main, ['rev-parse', 'master'])]);
  const BASE_REF = 'origin/release';
  const uncomputable = rangePatchIdOnce(s.main, 'feat', BASE_REF);
  assert.equal(uncomputable(), null, 'base ref not fetched yet ⇒ uncomputable');

  s.g(s.main, ['fetch', '-q', 'origin']);
  const afterFetch = rangePatchIdOnce(s.main, 'feat', BASE_REF);
  const pid = afterFetch();
  assert.ok(
    pid && pid !== 'empty',
    'a FRESH thunk recomputes — the earlier null did not poison it',
  );
  assert.equal(uncomputable(), null, 'and the old thunk keeps its OWN memoized value');

  // Memoized: one thunk computes at most once, even when the repo state moves under it.
  assert.equal(afterFetch(), pid, 'second call is served from the thunk memo');
  // A plain push here — the inverse of the step above, and deliberately so: pushing updates this
  // clone's own `origin/release` in the same breath, which is exactly what that step had to avoid
  // and exactly what this step wants. One subprocess, no follow-up fetch.
  s.g(s.main, ['push', '-q', 'origin', 'feat:release']);
  assert.equal(afterFetch(), pid, 'still memoized after the base moved');
  assert.equal(
    rangePatchIdOnce(s.main, 'feat', BASE_REF)(),
    'empty',
    'a fresh thunk sees it moved',
  );
});

// ── plan 3447: fetchOriginBeforePatchId — ONE shared fetch-before-patch-id policy ────────────
// Mirrors gpt-review.mjs's fetchOriginForLandedGuard: fetch origin/master before any
// rangePatchIdOnce read of it, non-fatal, `--no-fetch`-skippable, DI'd runGit for tests.
test('plan 3447: a stale local origin/master yields a STALE patch-id before the fetch and the REFRESHED one after', () => {
  const s = sandbox();
  // A sibling clone advances the REAL origin/master to C1 (touching a file `tip` never
  // touches), while s.main's own origin/master remote-tracking ref is never told — it stays
  // pinned at the sandbox's original `base` commit (C0) until fetchOriginBeforePatchId runs.
  const sibling = join(s.root, 'sibling');
  execFileSync('git', ['clone', s.origin, sibling], { encoding: 'utf8' });
  s.g(sibling, ['config', 'user.email', 't@t']);
  s.g(sibling, ['config', 'user.name', 't']);
  writeFileSync(join(sibling, 'other.txt'), 'advanced\n');
  s.g(sibling, ['add', 'other.txt']);
  s.g(sibling, ['commit', '-m', 'C1: advance master (unrelated file)']);
  s.g(sibling, ['push', 'origin', 'master']);

  // The tip branches off the ADVANCED master (C1) and adds its own file — built in the same
  // sibling clone (which has C1 locally from the commit above), then pushed as `feat`.
  s.g(sibling, ['checkout', '-q', '-b', 'feat']);
  writeFileSync(join(sibling, 'b.txt'), 'feature\n');
  s.g(sibling, ['add', 'b.txt']);
  s.g(sibling, ['commit', '-m', 'feat: tip']);
  s.g(sibling, ['push', 'origin', 'feat']);

  // s.main learns about `feat` (and, incidentally, C1's objects) WITHOUT touching its
  // origin/master remote-tracking ref — exactly the "resolveRecordTarget deliberately does
  // NOT fetch" shape the record path lived with pre-fix.
  s.g(s.main, ['fetch', '-q', 'origin', 'feat:refs/remotes/origin/feat']);
  const tip = s.g(s.main, ['rev-parse', 'origin/feat']);

  // PRE-FIX behavior: rangePatchIdOnce's default baseRef ('origin/master') reads the STALE
  // C0 ref — merge-base(C0, tip) is C0, so the diff swallows C1's "other.txt" change too.
  const stalePatchId = rangePatchIdOnce(s.main, tip)();
  assert.ok(stalePatchId && stalePatchId !== 'empty', 'stale-base patch-id is computable');

  // The fix: refresh origin/master via the shared policy, using an INJECTED runGit (real git,
  // routed through the sandbox's own runner) — same DI shape fetchOriginForLandedGuard uses.
  const fetchResult = fetchOriginBeforePatchId(s.main, { runGit: (args) => s.g(s.main, args) });
  assert.deepEqual(fetchResult, { ok: true });

  // POST-FIX behavior: a FRESH thunk (rangePatchIdOnce memoizes per-thunk, plan 2743) now
  // reads the REFRESHED origin/master (C1) — merge-base(C1, tip) is C1, so the diff excludes
  // C1's change and covers only `feat`'s own commit. Provably different from the stale read.
  const freshPatchId = rangePatchIdOnce(s.main, tip)();
  assert.ok(freshPatchId && freshPatchId !== 'empty', 'refreshed-base patch-id is computable');
  assert.notEqual(
    freshPatchId,
    stalePatchId,
    'fetching origin/master first changes the computed patch-id — the marker identity bug',
  );
});

test('plan 3447: fetchOriginBeforePatchId --no-fetch (repin path) skips the fetch entirely', () => {
  const s = sandbox();
  let calls = 0;
  const result = fetchOriginBeforePatchId(s.main, {
    noFetch: true,
    runGit: () => {
      calls += 1;
      throw new Error('runGit must never be called under noFetch');
    },
  });
  assert.deepEqual(result, { ok: true, skipped: true });
  assert.equal(calls, 0, 'runGit was never invoked');
});

// ── plan 3447 fix round 1: the LAZY composed thunk ──────────────────────────────────────────
// Review finding 98ab0c (CONFIRMED): calling fetchOriginBeforePatchId EAGERLY above
// rangePatchIdOnce defeats the laziness both record paths document — record-review.mjs's own
// comment says the patch-id is a memoized thunk precisely so "every refusal below — a bad
// --findings file above all — still refuses without paying", and an eager fetch makes a
// malformed --findings file pay a network round-trip before it can refuse. Findings d52c68 /
// 11ea1e (CONFIRMED): the wiki/conclusion record flow (record-marker-cli runRecordMain) built
// its patch-id with no fetch at all. rangePatchIdOnceWithFetch fixes both at once — ONE policy
// that fetches exactly when the patch-id is actually computed, and never before.
test('plan 3447 fix: rangePatchIdOnceWithFetch does NOT fetch at construction — only on first evaluation', () => {
  const s = sandbox();
  const tip = s.g(s.main, ['rev-parse', 'HEAD']);
  let fetches = 0;
  const thunk = rangePatchIdOnceWithFetch(s.main, tip, {
    runGit: (args) => {
      fetches += 1;
      return s.g(s.main, args);
    },
  });
  assert.equal(fetches, 0, 'constructing the thunk must cost nothing — this is the whole point');
  thunk();
  assert.equal(fetches, 1, 'the first evaluation fetches');
});

test('plan 3447 fix: rangePatchIdOnceWithFetch fetches at most ONCE across repeated evaluations', () => {
  const s = sandbox();
  const tip = s.g(s.main, ['rev-parse', 'HEAD']);
  let fetches = 0;
  const thunk = rangePatchIdOnceWithFetch(s.main, tip, {
    runGit: (args) => {
      fetches += 1;
      return s.g(s.main, args);
    },
  });
  const a = thunk();
  const b = thunk();
  const c = thunk();
  assert.equal(fetches, 1, 'coordWrite re-runs mutateIn on freshen-and-retry — never re-fetch');
  assert.equal(a, b);
  assert.equal(b, c);
});

test('plan 3447 fix: rangePatchIdOnceWithFetch honors noFetch and still computes the patch-id', () => {
  const s = sandbox();
  const tip = s.g(s.main, ['rev-parse', 'HEAD']);
  let fetches = 0;
  const thunk = rangePatchIdOnceWithFetch(s.main, tip, {
    noFetch: true,
    runGit: () => {
      fetches += 1;
      throw new Error('runGit must never be called under noFetch');
    },
  });
  const value = thunk();
  assert.equal(fetches, 0, 'noFetch skips the fetch entirely');
  assert.equal(value, rangePatchIdOnce(s.main, tip)(), 'the patch-id is still computed');
});

test('plan 3447 fix: rangePatchIdOnceWithFetch is non-fatal — a throwing fetch still yields a patch-id', () => {
  const s = sandbox();
  const tip = s.g(s.main, ['rev-parse', 'HEAD']);
  const thunk = rangePatchIdOnceWithFetch(s.main, tip, {
    runGit: () => {
      throw new Error('offline: could not resolve host');
    },
  });
  // Degrades to the local ref rather than crashing a record that was otherwise fine to run.
  assert.equal(thunk(), rangePatchIdOnce(s.main, tip)());
});

test('plan 3447 fix: the composed thunk refreshes a STALE origin/master before computing', () => {
  const s = sandbox();
  // Same shape as the policy test above: a sibling advances the real origin/master while
  // s.main's remote-tracking ref stays pinned, so the composed thunk must fetch to be correct.
  const sibling = join(s.root, 'sibling');
  execFileSync('git', ['clone', s.origin, sibling], { encoding: 'utf8' });
  s.g(sibling, ['config', 'user.email', 't@t']);
  s.g(sibling, ['config', 'user.name', 't']);
  writeFileSync(join(sibling, 'other.txt'), 'advanced\n');
  s.g(sibling, ['add', 'other.txt']);
  s.g(sibling, ['commit', '-m', 'C1: advance master (unrelated file)']);
  s.g(sibling, ['push', 'origin', 'master']);
  s.g(sibling, ['checkout', '-q', '-b', 'feat']);
  writeFileSync(join(sibling, 'b.txt'), 'feature\n');
  s.g(sibling, ['add', 'b.txt']);
  s.g(sibling, ['commit', '-m', 'feat: tip']);
  s.g(sibling, ['push', 'origin', 'feat']);
  s.g(s.main, ['fetch', '-q', 'origin', 'feat:refs/remotes/origin/feat']);
  const tip = s.g(s.main, ['rev-parse', 'origin/feat']);

  const stale = rangePatchIdOnce(s.main, tip)();
  const fresh = rangePatchIdOnceWithFetch(s.main, tip, { runGit: (args) => s.g(s.main, args) })();
  assert.notEqual(fresh, stale, 'the composed thunk fetches before computing — not after');
});

test('plan 3447 fix round 2: the ref the policy FETCHES is the ref the thunk COMPARES against', () => {
  // Review finding 5e31ef/176415: the wrapper briefly took a `baseRef` option while the fetch
  // was hardwired to origin/master, so a caller passing another base would have been compared
  // against a ref nothing refreshed. The two are now one constant — pin both halves of that.
  const s = sandbox();
  const tip = s.g(s.main, ['rev-parse', 'HEAD']);
  let fetchedArgs = null;
  const value = rangePatchIdOnceWithFetch(s.main, tip, {
    runGit: (args) => {
      fetchedArgs = args;
      return s.g(s.main, args);
    },
  })();
  assert.deepEqual(
    fetchedArgs,
    ['fetch', '--no-tags', PATCH_ID_FETCH_REMOTE, PATCH_ID_FETCH_BRANCH],
    'fetches the PATCH_ID_FETCH_REF components verbatim — no re-parse of the joined name',
  );
  assert.equal(PATCH_ID_FETCH_REF, `${PATCH_ID_FETCH_REMOTE}/${PATCH_ID_FETCH_BRANCH}`);
  assert.equal(
    value,
    rangePatchIdOnce(s.main, tip, PATCH_ID_FETCH_REF)(),
    'and computes against that same ref',
  );
  // The knob is gone: an unknown option must not silently redirect the comparison base.
  assert.equal(
    rangePatchIdOnceWithFetch(s.main, tip, { baseRef: 'origin/nonexistent', noFetch: true })(),
    rangePatchIdOnce(s.main, tip, PATCH_ID_FETCH_REF)(),
  );
});

test('plan 3447: the fetch timeout mirrors gpt-review.mjs LANDED_GUARD_FETCH_TIMEOUT_MS (30s)', () => {
  // The two policies are deliberate MIRRORS, not a shared import (importing from gpt-review.mjs
  // would cycle — it already imports rangePatchIdOnce from this module). Pin the constant so a
  // silent drift between the two copies fails here rather than only under a wedged remote.
  assert.equal(PATCH_ID_FETCH_TIMEOUT_MS, 30_000);
});

test('plan 3447: fetchOriginBeforePatchId is non-fatal — a throwing runGit never escapes', () => {
  const s = sandbox();
  const result = fetchOriginBeforePatchId(s.main, {
    runGit: () => {
      throw new Error('offline: could not resolve host');
    },
  });
  assert.deepEqual(result, { ok: false, error: 'offline: could not resolve host' });
});

// ── plan 3972: the merge refuses any branch tip but the one the spine reviewed ────────────────
//
// `expectedHead` rides from mergeBranchToMaster into both land paths; a mismatch throws the typed
// `branch-tip-moved` BEFORE any merge-tree / checkout / push, so a force-push to the branch after
// review can never reach master through the `--no-verify` merge push.
function pushFeatureBranch(s, branch, file) {
  s.g(s.main, ['checkout', '-b', branch, 'origin/master']);
  writeFileSync(join(s.main, file), 'feature\n');
  s.g(s.main, ['add', file]);
  s.g(s.main, ['commit', '-m', `feat ${file}`]);
  s.g(s.main, ['push', 'origin', branch]);
  const tip = s.g(s.main, ['rev-parse', 'HEAD']);
  s.g(s.main, ['checkout', 'master']);
  return tip;
}

test('plan 3972 assertExpectedBranchTip: pure — unset expectation passes, mismatch throws typed branch-tip-moved', () => {
  assert.doesNotThrow(() => assertExpectedBranchTip('worktree-a', 'abc', null));
  assert.doesNotThrow(() => assertExpectedBranchTip('worktree-a', 'abc', undefined));
  assert.doesNotThrow(() => assertExpectedBranchTip('worktree-a', 'abc\n', ' abc '));
  const e = caught(() => assertExpectedBranchTip('worktree-a', 'abc', 'def'));
  assert.equal(e.reason, 'branch-tip-moved');
  assert.equal(e.branch, 'worktree-a');
  assert.equal(e.expectedHead, 'def');
  assert.equal(e.actualHead, 'abc');
  assert.match(e.message, /pushed by someone else after review/);
  const absent = caught(() => assertExpectedBranchTip('worktree-a', '', 'def'));
  assert.equal(absent.actualHead, null);
});

test('plan 3972: landBranchViaEphemeral with a mismatched expectedHead throws branch-tip-moved before any merge (master untouched)', () => {
  const s = sandbox();
  const reviewedTip = pushFeatureBranch(s, 'worktree-moved', 'moved.txt');
  const masterBefore = s.g(s.main, ['rev-parse', 'origin/master']);
  // Someone force-pushes a NEW commit onto the branch after review.
  s.g(s.main, ['checkout', 'worktree-moved']);
  writeFileSync(join(s.main, 'unreviewed.txt'), 'sneaked in\n');
  s.g(s.main, ['add', 'unreviewed.txt']);
  s.g(s.main, ['commit', '-m', 'unreviewed']);
  s.g(s.main, ['push', '--force', 'origin', 'worktree-moved']);
  const movedTip = s.g(s.main, ['rev-parse', 'HEAD']);
  s.g(s.main, ['checkout', 'master']);

  const e = caught(() =>
    landBranchViaEphemeral(s.main, 'worktree-moved', 'done moved', { expectedHead: reviewedTip }),
  );
  assert.equal(e.reason, 'branch-tip-moved');
  assert.equal(e.expectedHead, reviewedTip);
  assert.equal(e.actualHead, movedTip);
  s.g(s.main, ['fetch', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), masterBefore, 'NOT merged');
  assert.equal(
    existsSync(join(s.main, '.claude', 'worktrees')),
    false,
    'the refusal is not routed into the checkout fallback either (no ephemeral worktree)',
  );
});

test('plan 3972: a matching expectedHead proceeds and lands exactly that tip', () => {
  const s = sandbox();
  const reviewedTip = pushFeatureBranch(s, 'worktree-pinned', 'pinned.txt');
  const sha = landBranchViaEphemeral(s.main, 'worktree-pinned', 'done pinned', {
    expectedHead: reviewedTip,
  });
  s.g(s.main, ['fetch', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha);
  assert.equal(
    s.g(s.main, ['rev-parse', `${sha}^2`]),
    reviewedTip,
    'second parent is the pinned tip',
  );
});

test('plan 3972: the checkout fallback carries the same refusal (a moved tip cannot bypass it there)', () => {
  const s = sandbox();
  const reviewedTip = pushFeatureBranch(s, 'worktree-fb-moved', 'fb-moved.txt');
  s.g(s.main, ['checkout', 'worktree-fb-moved']);
  writeFileSync(join(s.main, 'fb-unreviewed.txt'), 'sneaked in\n');
  s.g(s.main, ['add', 'fb-unreviewed.txt']);
  s.g(s.main, ['commit', '-m', 'unreviewed']);
  s.g(s.main, ['push', '--force', 'origin', 'worktree-fb-moved']);
  s.g(s.main, ['checkout', 'master']);
  const e = caught(() =>
    landBranchViaCheckout(s.main, 'worktree-fb-moved', 'done fb moved', {
      expectedHead: reviewedTip,
    }),
  );
  assert.equal(e.reason, 'branch-tip-moved');
  assert.equal(
    existsSync(join(s.main, '.claude', 'worktrees')),
    false,
    'refused before the ephemeral worktree is even added',
  );
});

test('plan 3972: mergeBranchToMaster threads expectedHead into the lander', () => {
  const s = sandbox();
  const reviewedTip = pushFeatureBranch(s, 'worktree-thread', 'thread.txt');
  let seen;
  const recoverMergeTree = () => null;
  const landFn = (MAIN, branch, summary, opts) => {
    seen = opts;
    return 'fake-sha';
  };
  mergeBranchToMaster(s.main, 'worktree-thread', 'done thread', {
    run: s.g,
    landFn,
    syncMain: false,
    expectedHead: reviewedTip,
    recoverMergeTree,
  });
  assert.deepEqual(seen, { expectedHead: reviewedTip, recoverMergeTree, transformMergeTree: null });
  // and the real lander refuses through the same door when the tip moved
  const e = caught(() =>
    mergeBranchToMaster(s.main, 'worktree-thread', 'done thread', {
      run: s.g,
      syncMain: false,
      expectedHead: '0000000000000000000000000000000000000000',
    }),
  );
  assert.equal(e.reason, 'branch-tip-moved');
});

// ── plan 3972 round 2 ─────────────────────────────────────────────────────────────────────────
//
// Cluster 2 (gpt-review 3972 r2 findings 070dc9 / 35d2ce / 8013b4 / 043a43): the checkout fallback merges the sha it CHECKED,
// never `origin/<branch>` by name — the plan-2466 pin test, replayed on the fallback path.
test('plan 3972: the checkout fallback lands the PINNED tip on a non-ff retry, never a tip pushed mid-land', () => {
  const s = sandbox();
  const pinnedTip = pushFeatureBranch(s, 'worktree-fb-pin', 'fb-pin.txt');
  let fired = false;
  const sha = landBranchViaCheckout(s.main, 'worktree-fb-pin', 'done fb pin', {
    expectedHead: pinnedTip,
    _injectRaceOnce: (originUrl) => {
      fired = true;
      const sib = mkdtempSync(join(tmpdir(), 'sibling-'));
      execFileSync('git', ['clone', '-q', originUrl, sib]);
      execFileSync('git', ['-C', sib, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', sib, 'config', 'user.name', 't']);
      writeFileSync(join(sib, 'sibling.txt'), 'sibling\n');
      execFileSync('git', ['-C', sib, 'add', '-A']);
      execFileSync('git', ['-C', sib, 'commit', '-q', '-m', 'sibling land']);
      execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
      execFileSync('git', ['-C', sib, 'checkout', '-q', '-b', 'wp', 'origin/worktree-fb-pin']);
      writeFileSync(join(sib, 'unreviewed.txt'), 'NOT reviewed\n');
      execFileSync('git', ['-C', sib, 'add', '-A']);
      execFileSync('git', ['-C', sib, 'commit', '-q', '-m', 'UNREVIEWED commit']);
      execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'wp:worktree-fb-pin']);
      // make the tracking ref in MAIN see the moved tip too, so a by-name merge WOULD pick it up
      execFileSync('git', ['-C', s.main, 'fetch', '-q', 'origin', 'worktree-fb-pin']);
    },
  });
  assert.ok(fired, 'the race seam must have fired');
  s.g(s.main, ['fetch', '-q', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha, 'landed after the retry');
  assert.equal(
    s.g(s.main, ['rev-parse', `${sha}^2`]),
    pinnedTip,
    'second parent is the CHECKED sha',
  );
  assert.equal(
    s.g(s.main, ['cat-file', '-p', sha]).includes('Merge worktree-fb-pin:'),
    true,
    'the merge subject still names the branch, only the merged object is the sha',
  );
});

// Cluster 3 (gpt-review 3972 r2 findings 0c0a29 / ee86ea / e204d3): the already-landed shortcut asks about the reviewed TIP,
// so a branch rewound on origin to an already-landed commit cannot skip the merge and its pin.
test('plan 3972: branchAlreadyLanded with `tip` judges that sha, not origin/<branch>', () => {
  const s = sandbox();
  const tipA = pushFeatureBranch(s, 'worktree-rewind', 'rewind.txt'); // reviewed, NOT on master
  const masterTip = s.g(s.main, ['rev-parse', 'origin/master']); // already on master
  // rewind origin/<branch> to a commit that IS on master
  s.g(s.main, ['push', '-q', '--force', 'origin', `${masterTip}:refs/heads/worktree-rewind`]);
  assert.equal(
    branchAlreadyLanded(s.main, 'worktree-rewind', { run: s.g }),
    true,
    'by ref: the rewound branch reads as landed (the hole)',
  );
  assert.equal(
    branchAlreadyLanded(s.main, 'worktree-rewind', { run: s.g, tip: tipA }),
    false,
    'by tip: the reviewed content is NOT on master',
  );
  // and through mergeBranchToMaster the reviewed tip is neither "already landed" nor merged:
  // the lander refuses because origin/<branch> no longer carries it.
  const e = caught(() =>
    mergeBranchToMaster(s.main, 'worktree-rewind', 'done rewind', {
      run: s.g,
      syncMain: false,
      expectedHead: tipA,
    }),
  );
  assert.equal(e.reason, 'branch-tip-moved');
  assert.equal(e.expectedHead, tipA);
  assert.equal(e.actualHead, masterTip);
  s.g(s.main, ['fetch', '-q', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), masterTip, 'master untouched');
});

// ── plan 3972 round 3 ─────────────────────────────────────────────────────────────────────────
//
// Cluster Z (gpt-review 3972 r3 findings 623dee / 7e5442 / 674b1c / bd650b): with `tip`, "already landed" also requires
// origin/<branch> to still BE that tip. Reviewed tip A on master + remote force-pushed to an
// unreviewed B is NOT landed — the shortcut must not return before the lander's branch-tip-moved
// refusal and close out with B silently discarded.
test('plan 3972 round 3: branchAlreadyLanded with `tip` is false when origin/<branch> moved past the landed tip, and the merge then refuses branch-tip-moved', () => {
  const s = sandbox();
  const tipA = pushFeatureBranch(s, 'worktree-moved-on', 'moved-on.txt');
  // land A for real, so it IS an ancestor of origin/master
  const landed = landBranchViaEphemeral(s.main, 'worktree-moved-on', 'done moved-on', {
    expectedHead: tipA,
  });
  s.g(s.main, ['fetch', '-q', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), landed);
  assert.equal(
    branchAlreadyLanded(s.main, 'worktree-moved-on', { run: s.g, tip: tipA }),
    true,
    'tip A on master AND origin/<branch> at A: landed (the resume-after-merge case)',
  );
  // someone force-pushes an unreviewed B onto the branch after the land
  s.g(s.main, ['checkout', 'worktree-moved-on']);
  writeFileSync(join(s.main, 'unreviewed-b.txt'), 'sneaked in\n');
  s.g(s.main, ['add', 'unreviewed-b.txt']);
  s.g(s.main, ['commit', '-m', 'unreviewed B']);
  s.g(s.main, ['push', '-q', '--force', 'origin', 'worktree-moved-on']);
  const tipB = s.g(s.main, ['rev-parse', 'HEAD']);
  s.g(s.main, ['checkout', 'master']);
  assert.equal(
    branchAlreadyLanded(s.main, 'worktree-moved-on', { run: s.g, tip: tipA }),
    false,
    'tip A on master but origin/<branch> at B: NOT landed',
  );
  assert.equal(
    branchAlreadyLanded(s.main, 'worktree-moved-on', { run: s.g }),
    false,
    'by ref: B itself is not on master either',
  );
  const e = caught(() =>
    mergeBranchToMaster(s.main, 'worktree-moved-on', 'done moved-on', {
      run: s.g,
      syncMain: false,
      expectedHead: tipA,
    }),
  );
  assert.equal(e.reason, 'branch-tip-moved', 'the normal path reaches assertExpectedBranchTip');
  assert.equal(e.expectedHead, tipA);
  assert.equal(e.actualHead, tipB);
  s.g(s.main, ['fetch', '-q', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), landed, 'master untouched');
});

// ── plan 6871: the already-landed shortcut names a merge of THIS tip, never an earlier cycle's ─────
//
// A recurring plan reuses one branch name every cycle. A cycle whose branch adds nothing to master
// has a tip that is already on master; the newest `Merge <branch>:` merge belongs to the PREVIOUS
// cycle, and its sha would collide with that cycle's close-out receipt.
test('plan 6871: landedMergeSha / mergeBranchToMaster return the tip for an empty cycle, and the merge for a resume', () => {
  const s = sandbox();
  const branch = 'worktree-recurring-6871';
  const tipA = pushFeatureBranch(s, branch, 'cycle-one.txt');
  const m1 = landBranchViaEphemeral(s.main, branch, 'done cycle one', { expectedHead: tipA });
  s.g(s.main, ['fetch', '-q', 'origin']);
  // resume shape: origin/<branch> still at the tip M1 merged
  assert.equal(landedMergeSha(s.main, branch, { run: s.g }), m1, 'resume: no tip, own merge');
  assert.equal(landedMergeSha(s.main, branch, { run: s.g, tip: tipA }), m1, 'resume: with tip');
  assert.equal(
    mergeBranchToMaster(s.main, branch, 'done cycle one', {
      run: s.g,
      syncMain: false,
      expectedHead: tipA,
    }),
    m1,
    'resume through the shortcut keeps its own merge',
  );
  // empty cycle: the branch is re-cut at the current master tip and carries no commit of its own
  s.g(s.main, ['merge', '-q', '--ff-only', 'origin/master']);
  writeFileSync(join(s.main, 'later-master.txt'), 'later\n');
  s.g(s.main, ['add', 'later-master.txt']);
  s.g(s.main, ['commit', '-q', '-m', 'later master commit']);
  s.g(s.main, ['push', '-q', 'origin', 'master']);
  const masterTip = s.g(s.main, ['rev-parse', 'origin/master']);
  s.g(s.main, ['push', '-q', '--force', 'origin', `${masterTip}:refs/heads/${branch}`]);
  s.g(s.main, ['fetch', '-q', 'origin']);
  assert.equal(
    mergeBranchToMaster(s.main, branch, 'done cycle two', {
      run: s.g,
      syncMain: false,
      expectedHead: masterTip,
    }),
    masterTip,
    'empty cycle: the tip, not the previous cycle merge',
  );
  assert.equal(
    landedMergeSha(s.main, branch, { run: s.g }),
    masterTip,
    'no tip given: resolved from origin',
  );
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), masterTip, 'master does not move');
});

// ── plan 4338 R3: cleanCatchUp — the re-pin's proof that a new tip is only a catch-up ──────────
function catchUpFixture() {
  const root = mkdtempSync(join(tmpdir(), 'catchup-4338-'));
  const g = (...args) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    }).trim();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`);
  const write = (arr) => writeFileSync(join(root, 'f.txt'), arr.join('\n') + '\n');
  g('init', '-q', '-b', 'master');
  write(lines);
  g('add', '.');
  g('commit', '-qm', 'base');
  g('checkout', '-qb', 'feature');
  const own = [...lines];
  own[5] = 'OWN CHANGE';
  write(own);
  g('commit', '-qam', 'own');
  const reviewed = g('rev-parse', 'HEAD');
  return { root, g, lines, own, write, reviewed };
}

test('plan 4338: cleanCatchUp — a clean rebase over a master edit in the hunk CONTEXT is proven a catch-up', () => {
  const { root, g, lines, write, reviewed } = catchUpFixture();
  try {
    g('checkout', '-q', 'master');
    const m = [...lines];
    // line 7: inside the branch hunk's 3-line context, one line clear of the branch's own line
    // (git treats directly-adjacent edits as a conflict).
    m[7] = 'MASTER CHANGE';
    write(m);
    g('commit', '-qam', 'master near');
    g('checkout', '-q', 'feature');
    g('rebase', '-q', 'master');
    const head = g('rev-parse', 'HEAD');
    assert.notEqual(
      rangePatchId(root, head, 'master'),
      rangePatchId(root, reviewed, 'master'),
      'the context change moved the range patch-id — the case the old gate refused',
    );
    assert.equal(cleanCatchUp(root, reviewed, head, 'master'), true);
    // Any authored change on top is not a catch-up.
    const edited = [...m];
    edited[5] = 'OWN CHANGE v2';
    write(edited);
    g('commit', '-qam', 'rework');
    assert.equal(cleanCatchUp(root, reviewed, g('rev-parse', 'HEAD'), 'master'), false);
    assert.equal(cleanCatchUp(root, 'no-such-ref', head, 'master'), null, 'null when unprovable');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Review 4637d7 / b23fa5: a CONFLICT resolution that leaves the branch's own +/- lines byte-identical
// must NOT count — the resolution was never reviewed.
test('plan 4338: cleanCatchUp — a hand-resolved conflict is never proven a catch-up, even with identical own lines', () => {
  const { root, g, lines, own, write, reviewed } = catchUpFixture();
  try {
    g('checkout', '-q', 'master');
    const m = [...lines];
    m[4] = 'MASTER EDITS THE LINE ABOVE'; // directly adjacent to the branch's line 5 → conflict
    write(m);
    g('commit', '-qam', 'master adjacent');
    g('checkout', '-q', 'feature');
    assert.throws(() => g('rebase', '-q', 'master'), 'the fixture must actually conflict');
    const resolved = [...m];
    resolved[5] = own[5]; // keep the branch's own line exactly
    write(resolved);
    g('add', 'f.txt');
    execFileSync('git', ['-C', root, '-c', 'core.editor=true', 'rebase', '--continue'], {
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    });
    assert.notEqual(cleanCatchUp(root, reviewed, g('rev-parse', 'HEAD'), 'master'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan 4628: catchUpDrift compares clean and hand-resolved rebases, and rejects missing objects', () => {
  for (const conflicted of [false, true]) {
    const { root, g, lines, own, write, reviewed } = catchUpFixture();
    try {
      g('checkout', '-q', 'master');
      const master = [...lines];
      master[conflicted ? 5 : 9] = 'MASTER CHANGE';
      write(master);
      g('commit', '-qam', 'master edit');
      g('checkout', '-q', 'feature');
      if (conflicted) {
        assert.throws(() => g('rebase', '-q', 'master'));
        const resolved = [...master];
        resolved[5] = own[5];
        write(resolved);
        g('add', 'f.txt');
        g('-c', 'core.editor=true', 'rebase', '--continue');
      } else {
        g('rebase', '-q', 'master');
      }
      const tip = g('rev-parse', 'HEAD');
      assert.deepEqual(catchUpDrift(root, reviewed, tip, 'master'), conflicted ? ['f.txt'] : []);
      assert.equal(catchUpDrift(root, 'no-such-ref', tip, 'master'), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

// ── plan 5282: the pre-queue merge test ─────────────────────────────────────────────────────────
// The land never rebases. Before it takes a queue slot it dry-runs the merge of the PUSHED tip
// onto the master tip its snapshot pinned (plan 5729: the merge test itself fetches nothing) with `git merge-tree --write-tree` (no checkout, no index): a
// clean tree proceeds; a conflict names the files and who landed them, so the spine halts
// LAND_BLOCKED before holding anything.

test('plan 5282: mergeTestOntoMaster — a branch that merges cleanly onto a moved master is clean', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-5282-clean', 'origin/master']);
  writeFileSync(join(s.main, 'mine.txt'), 'branch\n');
  s.g(s.main, ['add', 'mine.txt']);
  s.g(s.main, ['commit', '-m', 'branch work']);
  s.g(s.main, ['push', 'origin', 'worktree-5282-clean']);
  const tip = s.g(s.main, ['rev-parse', 'HEAD']);
  advanceMaster(s, 'theirs.txt', 'master\n', 'worktree-5282-clean');
  s.g(s.main, ['fetch', 'origin', 'master']);
  const masterTip = s.g(s.main, ['rev-parse', 'origin/master']);
  const v = mergeTestOntoMaster(s.main, tip, masterTip);
  assert.equal(v.clean, true);
  assert.equal(v.masterTip, masterTip);
});

test('plan 5282: mergeTestOntoMaster — a merge-bearing branch whose author already resolved stays clean (merge-equivalence)', () => {
  const s = mergeBearingSetup();
  const tip = s.g(s.main, ['rev-parse', 'HEAD']);
  s.g(s.main, ['fetch', 'origin', 'master']);
  const masterTip = s.g(s.main, ['rev-parse', 'origin/master']);
  assert.equal(mergeTestOntoMaster(s.main, tip, masterTip).clean, true);
});

test('plan 5282: mergeTestOntoMaster — a real conflict names the file and the plan that landed it', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-5282-x', 'origin/master']);
  writeFileSync(join(s.main, 'a.txt'), 'branch edit\n');
  s.g(s.main, ['add', 'a.txt']);
  s.g(s.main, ['commit', '-m', 'branch work']);
  s.g(s.main, ['push', 'origin', 'worktree-5282-x']);
  const tip = s.g(s.main, ['rev-parse', 'HEAD']);
  s.g(s.main, ['checkout', 'master']);
  writeFileSync(join(s.main, 'a.txt'), 'sibling edit\n');
  s.g(s.main, ['add', 'a.txt']);
  s.g(s.main, ['commit', '-m', 'Merge worktree-1219-sibling: done 1219-sibling']);
  s.g(s.main, ['push', 'origin', 'master']);
  s.g(s.main, ['fetch', 'origin', 'master']);
  const v = mergeTestOntoMaster(s.main, tip, s.g(s.main, ['rev-parse', 'origin/master']));
  assert.equal(v.clean, false);
  assert.deepEqual(v.files, ['a.txt']);
  assert.ok(v.masterTip, 'names the master tip it tested against');
  assert.ok(
    v.culprits.some((c) => c.path === 'a.txt' && c.plans.some((p) => p.id === '1219')),
    `culprit attribution names plan 1219: ${JSON.stringify(v.culprits)}`,
  );
  // nothing was checked out or merged: the branch tip and the working tree are untouched
  assert.equal(s.g(s.main, ['rev-parse', 'worktree-5282-x']), tip);
  assert.equal(s.g(s.main, ['status', '--porcelain']), '');
});

test('plan 5729: mergeTestOntoMaster fetches nothing — it merges the two pinned shas', () => {
  const calls = [];
  const sha = 'c'.repeat(40);
  mergeTestOntoMaster('/m', sha, 'd'.repeat(40), {
    run: (_cwd, args) => {
      calls.push(args[0]);
      return `${sha}\n`;
    },
  });
  assert.ok(!calls.includes('fetch'), `no fetch: ${calls.join(',')}`);
  assert.ok(!calls.includes('rev-parse'), 'full shas are used as given, never re-resolved');
});

test('plan 5729: mergeTestOntoMaster — an unpinnable input is not-clean with the detail, never a pass', () => {
  const v = mergeTestOntoMaster('/m', 'not-a-sha', 'd'.repeat(40), {
    run: () => {
      throw Object.assign(new Error('Command failed'), { stderr: 'fatal: bad revision' });
    },
  });
  assert.equal(v.clean, false);
  assert.deepEqual(v.files, []);
  assert.match(v.detail, /could not pin its commit inputs: fatal: bad revision/);
});

test('5285: Git errors, malformed diagnostics and non-content conflicts never reach recovery', () => {
  const oid = 'a'.repeat(40),
    blob = 'b'.repeat(40);
  const stage = (n) => `100644 ${blob} ${n}\tgenerated.json`;
  const contents = `${oid}\n${[1, 2, 3].map(stage).join('\n')}\n\nCONFLICT (content): Merge conflict in generated.json\n`;
  for (const [status, stdout] of [
    [128, contents],
    [1, oid],
    [1, 'fatal: cannot read tree'],
    [1, contents.replace(stage(1) + '\n', '')],
    [1, contents.replace('(content)', '(modify/delete)')],
    [1, contents.replace('100644', '120000')],
  ]) {
    let called = false;
    assert.equal(
      mergeTreeWriteTree('/unused', 'ours', 'theirs', {
        run: () => {
          throw Object.assign(new Error('git failure'), { status, stdout });
        },
        recoverMergeTree: () => {
          called = true;
          return oid;
        },
      }),
      null,
    );
    assert.equal(called, false, `status ${status}: ${stdout}`);
  }
});

test('5285: recovery callback is optional and invalid results cannot become merge trees', () => {
  const oid = 'a'.repeat(40),
    blob = 'b'.repeat(40);
  const stdout = `${oid}\n${[1, 2, 3].map((n) => `100644 ${blob} ${n}\tgenerated.json`).join('\n')}\n\nCONFLICT (content): Merge conflict in generated.json\n`;
  const conflictRun = (_repo, args) => {
    if (args[0] === 'cat-file') return 'commit';
    throw Object.assign(new Error('conflict'), { status: 1, stdout });
  };
  assert.equal(mergeTreeWriteTree('/unused', 'ours', 'theirs', { run: conflictRun }), null);
  for (const recoverMergeTree of [
    () => null,
    () => 'garbage',
    () => oid,
    () => {
      throw Error('compiler');
    },
  ])
    assert.equal(
      mergeTreeWriteTree('/unused', 'ours', 'theirs', { run: conflictRun, recoverMergeTree }),
      null,
    );
});

test('5285: an unreadable master tip refuses before merge or recovery', () => {
  const calls = [];
  let recovered = false;
  const verdict = mergeTestOntoMaster('/repo', 'branch', 'a'.repeat(40), {
    run: (_repo, args) => {
      calls.push(args[0]);
      throw Error('unreadable origin/master');
    },
    recoverMergeTree: () => {
      recovered = true;
    },
  });
  assert.equal(verdict.clean, false);
  assert.deepEqual(verdict.files, []);
  assert.match(verdict.detail, /could not pin.*unreadable origin\/master/);
  assert.deepEqual(calls, ['rev-parse']);
  assert.equal(recovered, false);
});

// ── plan 6579: the link guard in front of every removal in land-lib ─────────────────────────────
// On Linux git does not follow a symlink when it removes a worktree, so these cases prove the
// placement and the 'failed' branches, not the Windows hazard itself.
function linkFixtureIn(dir) {
  const victim = join(dir, '..', `victim-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(victim, 'sub'), { recursive: true });
  writeFileSync(join(victim, 'package.json'), '{}');
  mkdirSync(join(dir, 'shared'), { recursive: true });
  symlinkSync(victim, join(dir, 'shared', 'node_modules'), 'junction');
  return victim;
}

test('reclaimLandDirIfSafe (6579): a path registered for a different branch that holds a link is untouched', () => {
  const s = sandbox();
  const dir = join(s.root, 'wt-6579-sibling');
  s.g(s.main, ['worktree', 'add', '-b', 'sibling-6579', dir, 'origin/master']);
  const victim = linkFixtureIn(dir);
  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-mine'), false);
  assert.equal(existsSync(join(dir, 'shared', 'node_modules')), true, 'the link is still there');
  assert.equal(existsSync(join(victim, 'package.json')), true);
  s.g(s.main, ['worktree', 'remove', '--force', dir]); // test cleanup
});

test('reclaimLandDirIfSafe (6579): a same-branch stale worktree holding a link is reclaimed and the target survives', () => {
  const s = sandbox();
  const dir = join(s.root, 'wt-6579-self');
  s.g(s.main, ['worktree', 'add', '-b', 'worktree-6579-self', dir, 'origin/master']);
  const victim = linkFixtureIn(dir);
  assert.equal(reclaimLandDirIfSafe(s.main, dir, 'worktree-6579-self'), true);
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(join(victim, 'package.json')), true, 'the link target survives');
});

test('reclaimLandDirIfSafe (6579): a guard that answers failed returns false and never calls _rmSync', () => {
  const s = sandbox();
  const dir = join(s.root, 'wt-6579-failed');
  s.g(s.main, ['worktree', 'add', '-b', 'worktree-6579-failed', dir, 'origin/master']);
  let rmCalls = 0;
  const ok = reclaimLandDirIfSafe(s.main, dir, 'worktree-6579-failed', {
    _disarm: () => 'failed',
    _rmSync: () => {
      rmCalls++;
    },
  });
  assert.equal(ok, false);
  assert.equal(rmCalls, 0);
  assert.equal(existsSync(dir), true, 'nothing was removed');
  s.g(s.main, ['worktree', 'remove', '--force', dir]); // test cleanup
});

test('landBranchViaCheckout (6579): a guard that throws still returns the merge sha', () => {
  const s = sandbox();
  s.g(s.main, ['checkout', '-b', 'worktree-6579-throw', 'origin/master']);
  writeFileSync(join(s.main, 'g1.txt'), 'feature\n');
  s.g(s.main, ['add', 'g1.txt']);
  s.g(s.main, ['commit', '-m', 'feat g1']);
  s.g(s.main, ['push', 'origin', 'worktree-6579-throw']);
  s.g(s.main, ['checkout', 'master']);
  const sha = landBranchViaCheckout(s.main, 'worktree-6579-throw', 'done 6579 throw', {
    _disarm: () => {
      throw new Error('guard blew up');
    },
  });
  s.g(s.main, ['fetch', 'origin']);
  assert.equal(s.g(s.main, ['rev-parse', 'origin/master']), sha, 'the pushed merge sha returns');
});
