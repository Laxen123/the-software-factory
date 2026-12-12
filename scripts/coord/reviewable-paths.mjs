// scripts/coord/reviewable-paths.mjs (plan 5742 S8): the ONE per-path "does this file need a
// code-review verdict" predicate. It decides two things that must never disagree: whether a land
// needs a review at all (done-worktree-lib's reviewSeam / enqueueReadinessWarning, through
// isReviewableDiff), and which paths the review record's key covers (review-record-store's
// reviewKeyPatchId, through isReviewablePath as rangePatchId's path filter). A commit that
// touches no reviewable path therefore leaves the key unchanged, which is why the seed-only and
// no-logic marker carries can retire. Moved here unchanged from done-worktree-lib.mjs.

export const SOURCE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|rb)$/;
// plan 3765: hook logic moved from .claude/hooks/ into scripts/hooks/, so a hook is app
// source on the review axis too. SOURCE_RE is extension-keyed and carries no `.sh`, which
// left the five relocated SHELL guards — worktree-guard.sh above all, the one that gates
// every hand push to master — landable with no recorded verdict at all.
//
// Scoped to `scripts/**`, not to `scripts/hooks/`: the mandatory-review surface in
// your project's `CLAUDE.md` is the whole of scripts/**, so a future project-side maintenance
// script needs a verdict for exactly the same reason a hook does, and a hooks-only rule would be a
// second, narrower answer to a question the repo has already answered once. A committed
// `.sh` OUTSIDE scripts/ (docs/runbooks/, .husky/) keeps its own class and is untouched.
export const SCRIPTS_SHELL_RE = /^scripts\/.*\.sh$/;
export const REVIEW_EXCLUDE_RE =
  /(\.test\.|\.spec\.|\/tests?\/|\/__tests__\/|\/fixtures\/|\/node_modules\/|\/seed-[^/]*\.json)/;

// Shared data-artifact exclusions for finder diffs and the land predicate. Tests and
// fixtures stay visible to finders; only the land's verdict requirement excludes them.
export const CORE_REVIEW_DIFF_EXCLUDES = Object.freeze(['output', 'input', 'pnpm-lock.yaml']);

export function isExcludedPath(path, excludes = CORE_REVIEW_DIFF_EXCLUDES) {
  const raw = String(path ?? '');
  const f = excludes instanceof Set ? raw : raw.replace(/\\/g, '/').replace(/^\.\//, '');
  return excludes instanceof Set
    ? excludes.has(f)
    : excludes.some((ex) => f === ex || f.startsWith(`${ex}/`));
}

/** True when one repo-relative path (forward slashes) is source that needs a review verdict. */
export function isReviewablePath(path) {
  const f = String(path ?? '');
  return (
    (SOURCE_RE.test(f) || SCRIPTS_SHELL_RE.test(f)) &&
    !REVIEW_EXCLUDE_RE.test(f) &&
    !isExcludedPath(f)
  );
}

/** True when any path of a changed-file list is reviewable. */
export function isReviewableDiff(paths) {
  return (paths || []).some(isReviewablePath);
}

/** Conclusion decisions cover source and configured seed shards/lane files. */
export function isConclusionPath(path, configs = []) {
  const p = String(path ?? '');
  return (
    isReviewablePath(p) ||
    configs.some(
      ({ seedShardDir, seedLaneFile }) =>
        (seedShardDir && (p === seedShardDir || p.startsWith(`${seedShardDir}/`))) ||
        (seedLaneFile && p === seedLaneFile),
    )
  );
}

/** Wiki decisions also cover seed shards and every configured subject, including docs/tests. */
export function isWikiPath(path, configs = []) {
  const p = String(path ?? '');
  return (
    isConclusionPath(p, configs) ||
    configs.some(({ wikiSubjectPatterns = [] }) =>
      wikiSubjectPatterns.some((src) => new RegExp(src).test(p)),
    )
  );
}

// Recipe mapping belongs to the project. Core never imports scripts/project/.
let recipePathPredicate = null;
export function registerLiveCheckPaths(predicate) {
  recipePathPredicate = predicate;
}
export function hasLiveCheckPaths() {
  return typeof recipePathPredicate === 'function';
}
export function isLiveCheckPath(path, root, tip) {
  if (!recipePathPredicate)
    throw new Error('liveCheck record key: project recipe paths not registered');
  return recipePathPredicate(path, root, tip);
}
