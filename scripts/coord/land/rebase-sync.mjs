// scripts/coord/land/rebase-sync.mjs — the land spine's small git READ helpers (worktree HEAD,
// ancestry, commit parents and the orphaned-merge probe), each with its --dry-run fake.
//
// plan 5729: the branch tip, the master tip, the merge-base and the diff are no longer read here —
// the land snapshot (land-snapshot.mjs) pins them once from one checked fetch. changedFiles,
// the merge-base reader (with its swallowed fetch and null contract), originMasterTip and remoteBranchTip
// are deleted with their last land callers.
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
  dry: Object.freeze(['ancestors', 'branchTip', 'masterParents', 'orphanedMerge']),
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

// NOTE (plan 2654): this reads HEAD, which is the branch tip only while HEAD is ATTACHED to
// worktree-<slug>; resolveWorktree refuses a detached worktree before anything runs. Do not "fix"
// this to rev-parse refs/heads/<branch> — reading the branch ref while HEAD is detached would paper
// over exactly the state that refusal exists for. DRY: DW_FAKE_BRANCH_TIP.
export function worktreeHeadSha(wtPath) {
  const D = landDeps();
  if (D.env.DRY && D.dry.branchTip()) return D.dry.branchTip();
  return D.spawn.run('git', ['-C', wtPath, 'rev-parse', 'HEAD']).trim();
}
