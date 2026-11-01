import { changedPaths } from '../git-range.mjs';
// scripts/coord/land/rebase-sync.mjs — the land spine's small git READ helpers (worktree HEAD,
// origin/master tip, the remote branch tip, the branch's changed files, the merge-base, and the
// orphaned-merge probe), each with its --dry-run fake.
//
// plan 5282: the land is a merge-only spine. It never rebases, never syncs the branch onto master
// and never pushes the branch, so everything this module used to own for that — tryRebase,
// trySkipSync and the gate-key sync-skip verdict, the pinned/churn sync lander, the land-prep and
// land-spec scratch markers, and the prep-loop sha hooks — is deleted, not flagged off. The file
// keeps its name only because `pushTriggerEnv` (imported by scripts/coord/gpt-review.mjs) and the
// read helpers below live here; nothing in it moves a ref.
//
// HOW THIS MODULE REACHES THE REST OF THE WORLD. A non-test module under scripts/coord/ may
// import only scripts/coord/** and node: builtins (Rule 3, docs/coord/scripts-layout.md), so
// every plain scripts/*.mjs module this code needs is read off the bound dependency container,
// `landDeps()` (scripts/coord/land/deps.mjs), at call time.

import { landDeps } from './deps.mjs';
import { isCloudSession } from '../session-env.mjs';

// plan 4066 task 0: the member-level container-read manifest for this module — see
// container-manifest.mjs's header for the aggregator that asserts it at boot. Generated, not
// hand-typed; regenerate with the same scanner on a real change to this file's container reads.
export const CONTAINER_READS = Object.freeze({
  coordGit: Object.freeze(['lsRemoteTimed']),
  dry: Object.freeze([
    'ancestors',
    'branchTip',
    'diff',
    'masterParents',
    'originTipOrThrow',
    'orphanedMerge',
    'remoteBranchTipOrThrow',
  ]),
  env: Object.freeze(['DRY']),
  landLib: Object.freeze(['mergeHeadExists', 'rebaseStateDir']),
  spawn: Object.freeze(['run']),
});

// plan 3422 D4: which in-progress mutation ('rebase' | 'merge' | null) the worktree carries. The
// preflight refuses to land over either and prints the matching two-command remedy. `rebase-apply`
// is also where `git am` keeps its state, so an interrupted `git am` reports as 'rebase' — the
// right refusal either way. DRY: DW_FAKE_ORPHANED_MERGE names the fake state.
export function worktreeMutationKind(wtPath) {
  const D = landDeps();
  if (D.env.DRY) return D.dry.orphanedMerge() || null;
  try {
    if (D.landLib.rebaseStateDir(wtPath) !== null) return 'rebase';
    if (D.landLib.mergeHeadExists(wtPath)) return 'merge';
    return null;
  } catch {
    return null;
  }
}

// The branch's own changed files, `origin/master...HEAD`. No try/catch on purpose: a silently
// empty list would let the lane scope and every seam that keys on the diff proceed on wrong
// data. DRY: DW_FAKE_DIFF (comma-separated) — honoured ONLY under --dry-run, so a leaked variable
// can never narrow a real land's diff.
export function changedFiles(wtPath) {
  const D = landDeps();
  if (D.env.DRY && D.dry.diff() !== undefined) {
    return D.dry.diff().split(',').filter(Boolean);
  }
  return changedPaths(
    (args) => D.spawn.run('git', ['-C', wtPath, ...args]),
    ['origin/master...HEAD'],
  );
}

// plan 1074: the merge-base of the branch with origin/master — the fork point, so a diff against
// it is exactly THIS branch's changes. Best-effort fetch refreshes the ref first; on any failure
// return null (plan 3282: the caller refuses with its unresolved-base seam).
export function mergeBaseRef(wtPath) {
  const D = landDeps();
  try {
    try {
      D.spawn.run('git', ['-C', wtPath, 'fetch', 'origin', 'master']);
    } catch {
      /* a stale origin/master is still a usable base — don't fail the gate on a fetch hiccup */
    }
    return D.spawn.run('git', ['-C', wtPath, 'merge-base', 'origin/master', 'HEAD']).trim() || null;
  } catch {
    return null;
  }
}

/** Child env overlay for push provenance (gpt-review.mjs's own pushes); callers keep their own env sanitation. */
export function pushTriggerEnv(kind, env = process.env) {
  return { PREPUSH_TRIGGER: isCloudSession(env) ? 'cloud' : kind };
}

// `git merge-base --is-ancestor`, as a boolean. Fails CLOSED (false) on any git error.
// DRY: DW_FAKE_ANCESTORS is a comma-separated list of "<ancestor>:<descendant>" pairs that answer
// true — everything else answers false, so a test spells out exactly the graph it means.
export function isAncestor(wtPath, ancestor, descendant) {
  const D = landDeps();
  if (!ancestor || !descendant) return false;
  if (D.env.DRY) return D.dry.ancestors().includes(`${ancestor}:${descendant}`);
  try {
    D.spawn.run('git', ['-C', wtPath, 'merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

// The parent shas of <rev>, in order. `[]` when the commit is not a merge or the read fails.
// DRY: DW_FAKE_MASTER_PARENTS is a comma-separated list.
export function commitParents(wtPath, rev) {
  const D = landDeps();
  if (D.env.DRY) return D.dry.masterParents();
  if (!rev) return [];
  try {
    return D.spawn
      .run('git', ['-C', wtPath, 'rev-list', '--parents', '-n', '1', rev])
      .trim()
      .split(/\s+/)
      .slice(1);
  } catch {
    return [];
  }
}

// The local origin/master tip. DRY honours DW_FAKE_ORIGIN_TIP ('__ERROR__' simulates a rev-parse
// that fails after a successful fetch — ref churn under a concurrent gc on the shared `.git`).
export function originMasterTip(wtPath) {
  const D = landDeps();
  if (D.env.DRY) {
    const fake = D.dry.originTipOrThrow();
    if (fake) return fake;
  }
  return D.spawn.run('git', ['-C', wtPath, 'rev-parse', 'origin/master']).trim();
}

// NOTE (plan 2654): this reads HEAD, which is the branch tip only while HEAD is ATTACHED to
// worktree-<slug>; resolveWorktree refuses a detached worktree before anything runs. Do not "fix"
// this to rev-parse refs/heads/<branch> — reading the branch ref while HEAD is detached would paper
// over exactly the state that refusal exists for. DRY: DW_FAKE_BRANCH_TIP.
export function worktreeHeadSha(wtPath) {
  const D = landDeps();
  if (D.env.DRY && D.dry.branchTip()) return D.dry.branchTip();
  return D.spawn.run('git', ['-C', wtPath, 'rev-parse', 'HEAD']).trim();
}

// plan 2274 Fix 4: the LIVE remote tip of <branch> via a TIMED `git ls-remote` (coord-git.mjs's
// lsRemoteTimed — an untimed ls-remote would hang the spine on a slow origin). Reads origin
// directly, never a possibly-stale remote-tracking ref. THROWS on any ls-remote failure — the
// caller decides how to treat that. null when the branch has no ref on origin at all.
// DW_FAKE_REMOTE_BRANCH_TIP injects a value under --dry-run: unset defaults to "matches the local
// tip"; '' simulates the branch being absent on origin; '__ERROR__' simulates a transient failure.
export function remoteBranchTip(wtPath, branch) {
  const D = landDeps();
  if (D.env.DRY) {
    const fake = D.dry.remoteBranchTipOrThrow();
    if (fake === undefined) return worktreeHeadSha(wtPath);
    return fake || null;
  }
  const out = D.coordGit.lsRemoteTimed(wtPath, `refs/heads/${branch}`).trim();
  if (!out) return null;
  return out.split(/\s+/)[0];
}
