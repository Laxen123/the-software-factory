// scripts/coord/land/queue-probe.mjs — the land spine's no-laundering backstop.
//
// plan 2463's invariant, kept: a land must never merge another plan's unlanded, unreviewed
// commits. `foreignStackedBranch` asks git directly, right before the merge: is any OTHER live
// `origin/worktree-*` tip an ancestor of our branch while NOT being an ancestor of origin/master?
//
// plan 5282: the queue-waiter pre-convergence rebase (plan 1805), the speculative stacking and its
// marker-driven un-stack (plan 2463) are deleted with the rest of the rebase machinery — the land
// is merge-only and never moves the branch. The backstop stays because a hand-merge of a sibling
// branch into this one can still produce the same graft, and the check is one local `rev-list`.
//
// Rule 3 (docs/coord/scripts-layout.md): a non-test module under scripts/coord/ imports only
// scripts/coord/** and node: builtins; the spawn primitive is read off `landDeps()` at call time.

import { landDeps } from './deps.mjs';

// plan 4066 task 0: the member-level container-read manifest for this module — see
// container-manifest.mjs's header for the aggregator that asserts it at boot. Generated, not
// hand-typed; regenerate with the same scanner on a real change to this file's container reads.
export const CONTAINER_READS = Object.freeze({
  dry: Object.freeze(['foreignStack']),
  env: Object.freeze(['DRY']),
  spawn: Object.freeze(['run']),
});

// A sibling that LANDED has its commits on master (so it never matches) and its branch deleted at
// teardown; a sibling that failed out still has a live branch — exactly the case that must never
// merge. Returns the offending ref name, or null. Scans the LOCAL refs/remotes/origin/worktree-*
// view (free); fail-open on a git error, but says so — a silent null would read as a clean scan.
// DRY: DW_FAKE_FOREIGN_STACK names the fake offending ref.
export function foreignStackedBranch(wtPath, branch) {
  const D = landDeps();
  if (D.env.DRY) return D.dry.foreignStack() || null;
  // ONE `rev-list` instead of up to 2N `merge-base --is-ancestor` subprocesses: "is ref R an
  // ancestor of HEAD but not of origin/master" is exactly "is R's sha one of the commits in
  // `origin/master..HEAD`", so the scan is a set-membership test over a single command's output.
  let ours;
  try {
    ours = new Set(
      D.spawn
        .run('git', ['-C', wtPath, 'rev-list', 'origin/master..HEAD'])
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    );
  } catch (e) {
    console.error(
      `done-worktree: foreign-stack scan could not enumerate origin/master..HEAD ` +
        `(${e.message || e}) — the no-laundering backstop did NOT run this time.`,
    );
    return null;
  }
  if (ours.size === 0) return null;
  let refs;
  try {
    refs = D.spawn
      .run('git', [
        '-C',
        wtPath,
        'for-each-ref',
        '--format=%(refname:short) %(objectname)',
        'refs/remotes/origin/worktree-*',
      ])
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  } catch (e) {
    console.error(
      `done-worktree: foreign-stack scan could not enumerate sibling worktree refs ` +
        `(${e.message || e}) — the no-laundering backstop did NOT run this time.`,
    );
    return null;
  }
  for (const line of refs) {
    const [ref, sha] = line.split(/\s+/);
    if (!ref || !sha) continue;
    if (ref === `origin/${branch}`) continue;
    if (ours.has(sha)) return ref; // a live sibling tip sitting in our unlanded history
  }
  return null;
}
