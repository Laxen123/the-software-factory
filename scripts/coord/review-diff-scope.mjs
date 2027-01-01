#!/usr/bin/env node
import { gitExec, gitRepoIsolatedEnv } from './child-env.mjs';
import { execFileSync } from 'node:child_process';
import { GIT_MAXBUFFER, GIT_NONINTERACTIVE_ENV } from './coord-git.mjs';
import { LANE_FAST, readLaneById } from './read-plan-stamps.mjs';
import {
  recordLaunch,
  planIdFromSlug,
  isPastCap,
  fixBriefCandidates,
  fixBriefRequired,
  fixDeltaChangedLines,
} from './review-round-cap.mjs';
import { hasCurrentFixBrief } from './review-fix-brief.mjs';
// Shared review launcher: resolve range/exclusions before spending, then enforce the cap
// after user path narrowing. reviewable-paths.mjs owns path policy; Git resolves configured
// literal entries to filenames, and only literal exclusions reach finder diffs.
//
// Workflow entrypoints: launch --out <patch> [--range <range>] [-- <paths...>],
// finish --launch <patch.launch.json> --result <result.json>. Legacy diff utilities:
// materialize --out <file> <base> <head> [--include-worktree], pathspecs,
// note-for <target...> [-- <pathspec...>], note <excludedCount>.

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  capDenialMessage,
  fixBriefDenialMessage,
  validatePastCapReason,
} from './review-round-cap.mjs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import { resolveMain, publishToMaster } from './coord-git.mjs';
import { parseLedger, parseNoiseFamilies } from './infra-debt-report.mjs';
import {
  computeFoldTargets,
  normalizeReviewLedgerText as ledgerText,
  recheckParkedLines,
} from './parked-line-recheck.mjs';
import { currentPlanIo } from './plan-reader-io.mjs';
import { lsPlans, resolvePlanRel } from './move-plan.mjs';
import { readReviewRecord, reviewSubjectId, upsertReviewRecord } from './review-record-store.mjs';
import { hasPlanDecision, kindWithoutLedgerLine, KINDS_WITHOUT_A_LINE } from './review-markers.mjs';
import {
  classifyFinding,
  findingBlocksLand,
  isMustFixFinding,
  planIdInTree,
} from './done-worktree-lib.mjs';
import { pathToFileURL } from 'node:url';

import { loadCoordConfig } from './coord-config.mjs';
import { CORE_REVIEW_DIFF_EXCLUDES, isExcludedPath } from './reviewable-paths.mjs';
export { CORE_REVIEW_DIFF_EXCLUDES, isExcludedPath } from './reviewable-paths.mjs';

// Existing launch-only safeguard: a configured literal root cannot hide an entire
// mandatory source tree. Nested data-artifact roots may still be excluded.
export const MANDATORY_REVIEW_SOURCE_ROOTS = Object.freeze([
  'frontend/src',
  'backend/src',
  'shared/src',
  'scripts',
]);

// Config remains caller-injected in pure helpers; CLI/launcher boundaries load it once.
export function reviewDiffExcludesFor(configExcludes = []) {
  const out = [...CORE_REVIEW_DIFF_EXCLUDES];
  for (const raw of configExcludes) {
    const literal = String(raw).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!literal) throw new Error('review-diff-scope: empty string exclusion');
    if (
      literal.startsWith('/') ||
      /^[A-Za-z]:/.test(literal) ||
      literal.includes('\\') ||
      literal.split('/').some((part) => part === '.' || part === '..')
    ) {
      throw new Error(
        `review-diff-scope: invalid exclusion "${raw}"; write a repo-relative path like "backend/src/data/seed".`,
      );
    }
    const covered = MANDATORY_REVIEW_SOURCE_ROOTS.find(
      (root) => literal === root || root.startsWith(`${literal}/`),
    );
    if (covered) {
      throw new Error(
        `review-diff-scope: coord.config.json's reviewDiffExcludes entry "${raw}" would hide ` +
          `the mandatory review root "${covered}" from every code review (CLAUDE.md § Plans, ` +
          `specs, landing) -- refusing. An entry NESTED inside a root (e.g. "${covered}/data/` +
          `seed") is fine; an entry equal to, or an ancestor of, the root itself is not.`,
      );
    }
    if (!out.includes(literal)) out.push(literal);
  }
  return out;
}

// `top` magic pins each pattern to the repo root, so the pathspecs mean the same thing
// no matter which subdirectory a caller happens to run git from. These strings are built
// HERE and handed to git as an argv array (never through a shell), so MSYS path mangling
// on Windows never sees them.
const EXCLUDE_LITERAL_MAGIC = ':(top,exclude,literal)';
export function excludePathspecs(excludes = CORE_REVIEW_DIFF_EXCLUDES) {
  return Array.from(excludes, (p) => `${EXCLUDE_LITERAL_MAGIC}${p}`);
}

// The pathspec tail of a scoped diff: the excludes and NOTHING ELSE. Deliberately NOT
// prefixed with a `:/` "match everything" pathspec — git already applies a pathspec list
// made only of exclusions to every path, so `:/` would buy nothing and would COST the one
// property that matters here: this tail must be safe to append to a diff command someone
// else already narrowed. `git diff X -- frontend/src/foo.ts :/ :(top,exclude)…` widens
// that review back to the whole repo; without the `:/` it stays narrowed and merely drops
// the data artifacts (verified: a `-- scripts :(top,exclude)backend/data` diff returns the
// 6 scripts files, not the repo). Round-1 review caught this on the sonnet-review
// explicit-target branch, which appends exactly this tail.
export function scopedPathspecs(excludes = CORE_REVIEW_DIFF_EXCLUDES) {
  return excludePathspecs(excludes);
}

// Full argv for `git <...>`. `gitArgs` carries diff options (e.g. `--name-only`), which
// git requires BEFORE the commits; `targets` is either a resolved (base, head) pair or a
// single range string. The `--` separator is mandatory: without it git would try to
// resolve a leading `:` pathspec as a revision first.
export function scopedDiffArgs(targets, gitArgs = [], excludes = CORE_REVIEW_DIFF_EXCLUDES) {
  return ['diff', ...gitArgs, ...targets, '--', ...scopedPathspecs(excludes)];
}

// Windows caps one process command line at 32,767 characters, the terminating null included
// (CreateProcessW, `lpCommandLine`:
// https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw).
// A scoped diff names every excluded file as its own pathspec, so a branch that carries
// thousands of data-artifact files overflows it: plan 5626's branch had 14,759 excluded files
// and `git diff` died with `spawnSync git ENAMETOOLONG` (2026-11-12). The cap below is that
// limit less room for the executable path and quoting.
export const MAX_GIT_ARGV_CHARS = 30000;

function argvChars(args) {
  // one separating space and two quote characters per argument
  return args.reduce((n, a) => n + String(a).length + 3, 0);
}

// The argv list(s) that produce one `git diff` over `pathspecs`. The whole list when it fits
// one command line. Otherwise the same diff, asked for by naming the KEPT files, in as many
// commands as the cap needs; their outputs concatenate. `kept` is a thunk, so the common case
// never lists the range a second time. A rename whose two names land in different batches
// prints as a deletion plus an addition: the same bytes, without the rename header.
export function diffArgvs(targets, gitArgs, pathspecs, kept, maxChars = MAX_GIT_ARGV_CHARS) {
  const head = ['diff', ...gitArgs, ...targets, '--'];
  const whole = [...head, ...pathspecs];
  if (argvChars(whole) <= maxChars) return [whole];
  const argvs = [];
  let batch = [];
  let chars = argvChars(head);
  for (const p of kept()) {
    const spec = `:(top,literal)${p}`;
    const cost = argvChars([spec]);
    if (batch.length > 0 && chars + cost > maxChars) {
      argvs.push([...head, ...batch]);
      batch = [];
      chars = argvChars(head);
    }
    batch.push(spec);
    chars += cost;
  }
  if (batch.length > 0) argvs.push([...head, ...batch]);
  return argvs;
}

function isUnderAny(path, roots) {
  for (let p = path; p; p = p.slice(0, Math.max(0, p.lastIndexOf('/'))))
    if (roots.has(p)) return true;
  return false;
}

// Run `git diff <gitArgs> <targets> -- <pathspecs>` and return its output, whatever the length
// of the pathspec list. Every diff that carries the resolved exclude list goes through here
// (the scoped patch, the Workflow patch, the runner's path-scope layer), so none of them can
// overflow the command line on its own. `run` takes an argv list and returns git's stdout.
export function runPathspecDiff({
  targets,
  gitArgs = [],
  pathspecs,
  cwd,
  run = (args) => runGit(args, cwd),
  maxChars = MAX_GIT_ARGV_CHARS,
}) {
  // Only reached when the list is too long: the kept files are what the other pathspecs
  // select, minus every literal exclude. `--no-renames` lists both names of a rename, so
  // naming the kept files keeps git's rename detection between them.
  const kept = () => {
    const dropped = new Set();
    const rest = [];
    for (const spec of pathspecs) {
      if (spec.startsWith(EXCLUDE_LITERAL_MAGIC))
        dropped.add(spec.slice(EXCLUDE_LITERAL_MAGIC.length));
      else rest.push(spec);
    }
    return run(['diff', '--name-only', '--no-renames', '-z', ...targets, '--', ...rest])
      .split('\0')
      .filter((p) => p && !isUnderAny(p, dropped));
  };
  return diffArgvs(targets, gitArgs, pathspecs, kept, maxChars)
    .map((args) => run(args))
    .join('');
}

// Single-quote for a POSIX shell, so the printed `diffCommand` can be pasted verbatim.
// Pathspecs contain `:`, `(`, `)` and `!` — unquoted, a shell would mangle them.
function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

export function scopedDiffCommand(targets, gitArgs = [], excludes = CORE_REVIEW_DIFF_EXCLUDES) {
  // Only the pathspecs need quoting; they are the only tokens that start with `:`, and
  // diff options / commits / ranges must stay bare to remain readable and pasteable.
  const args = scopedDiffArgs(targets, gitArgs, excludes).map((a) =>
    a.startsWith(':') ? shellQuote(a) : a,
  );
  return ['git', ...args].join(' ');
}

// Split a changed-file list into what the finders see and what the exclusion dropped.
// Callers use `included` as the scope block's file list and `excluded.length` for the
// note — one pass over a list they already had, rather than a second `git diff` call.
export function partitionPaths(paths, excludes = CORE_REVIEW_DIFF_EXCLUDES) {
  const included = [];
  const excluded = [];
  for (const p of paths) (isExcludedPath(p, excludes) ? excluded : included).push(p);
  return { included, excluded };
}

// The no-silent-truncation sentence. Empty string when nothing was dropped, so a normal
// code-only review's scope block is byte-unchanged from before this plan.
export function excludedNote(excludedCount, excludes = CORE_REVIEW_DIFF_EXCLUDES) {
  if (!excludedCount) return '';
  return (
    // "changed", never "committed": with `--include-worktree` an excluded file may be an
    // UNCOMMITTED working-tree edit, and calling it committed hands the reviewer false
    // provenance about what the range did (round-2 review, 6 findings across 5 angles).
    `Excluded from this diff: ${excludedCount} changed data-artifact file(s) under ` +
    `${Array.from(excludes).join(', ')}. Those paths carry no reviewable source (seed rows ` +
    'have their own seed-diff gates), so their hunks are deliberately absent. Do not ' +
    'report findings against them and do not run `git diff` yourself to recover them.'
  );
}

function runGit(args, cwd) {
  return gitExec(cwd, args);
}

// Always ends the revisions with `--`, so a path named like a ref (a root file `HEAD`) is never
// read as an ambiguous argument (plan 5816 review round 2).
function nameOnly(targets, cwd, paths = []) {
  return runGit(['diff', '--name-only', '-z', ...targets, '--', ...paths], cwd)
    .split('\0')
    .filter(Boolean);
}

// The changed-file split for a review scope. UNSCOPED `--name-only`, partitioned in JS
// rather than a second scoped git call — same answer, one spawn, and the excluded COUNT
// falls out exactly.
//
// `includeWorktree` must mirror whatever the PATCH covers. When the patch appends the
// working-tree diff, its files belong in this list too: round-1 review caught (7 findings
// across 4 angles) that a file changed only in the working tree appeared as hunks in the
// artifact while being absent from the reported file list — so the scope block would show
// a finder a diff for a file it was told had not changed.
export function changedFilePartition({
  targets,
  includeWorktree = false,
  cwd,
  excludes = CORE_REVIEW_DIFF_EXCLUDES,
}) {
  const configured = excludes;
  excludes = resolveReviewExcludes({ cwd, targets, excludes });
  if (includeWorktree) {
    for (const p of resolveReviewExcludes({ cwd, targets: ['HEAD'], excludes: configured }))
      excludes.add(p);
  }
  const seen = new Set();
  const all = [];
  for (const set of includeWorktree ? [targets, ['HEAD']] : [targets]) {
    for (const f of nameOnly(set, cwd)) {
      if (seen.has(f)) continue;
      seen.add(f);
      all.push(f);
    }
  }
  return partitionPaths(all, excludes);
}

// Assemble and write the scoped patch. Split out from `materializeScopedDiff` so
// `scripts/gpt-review.mjs` can reuse the patch assembly WITHOUT re-running the file
// listing it already did (its empty-range guard must run — and short-circuit — before
// codex is ever bootstrapped, so it needs the two halves in that order). Round-1 review's
// altitude angle flagged the alternative: gpt-review hand-rolling its own `git diff` +
// write beside this one.
export function writeScopedPatch({
  targets,
  outPath,
  includeWorktree = false,
  cwd,
  excludes = CORE_REVIEW_DIFF_EXCLUDES,
}) {
  const configured = excludes;
  excludes = resolveReviewExcludes({ cwd, targets, excludes });
  if (includeWorktree)
    for (const p of resolveReviewExcludes({ cwd, targets: ['HEAD'], excludes: configured }))
      excludes.add(p);
  const out = resolvePath(outPath);
  mkdirSync(dirname(out), { recursive: true });

  // The exclusion is applied at diff ASSEMBLY, never post-filtered from a huge patch:
  // the excluded hunks must not exist in the artifact at any point, which is the whole
  // point of the plan (a 19.5 MB patch we then trim is still a 19.5 MB patch on disk and
  // still an ENAMETOOLONG-sized file list on the way there).
  const scopedPatch = (t) =>
    runPathspecDiff({ targets: t, pathspecs: scopedPathspecs(excludes), cwd });
  const patch = scopedPatch(targets);
  writeFileSync(out, patch);

  const commands = [scopedDiffCommand(targets, [], excludes)];
  let worktreePatch = '';
  if (includeWorktree) {
    worktreePatch = scopedPatch(['HEAD']);
    if (worktreePatch.length > 0) {
      appendFileSync(out, worktreePatch);
      commands.push(scopedDiffCommand(['HEAD'], [], excludes));
    }
  }

  return {
    outPath: out,
    bytes: statSync(out).size,
    patch: patch + worktreePatch,
    // Every command needed to reproduce EVERYTHING in the artifact — the claude-review
    // contract for `diffCommand` is that a narrower command would silently review less
    // than the artifact did.
    diffCommand: commands.join(' && '),
  };
}

// How many files a caller's OWN diff command loses to the exclusion. The explicit-target
// lane builds its command itself (a PR number, a branch, a path), so it cannot go through
// `materializeScopedDiff` — but it still owes its finders the no-silent-truncation
// sentence. Round-3 review (2 findings) had that lane doing the arithmetic in the PROMPT:
// build two `--name-only` commands, subtract the counts. Unspecified subtraction order, no
// test, and a wrong sign silently yields "No changes found to review" on a data-only PR.
// One git call and a JS partition here instead — the same primitive the default path uses.
export function excludedCountFor({
  targets,
  pathspecs = [],
  cwd,
  excludes = CORE_REVIEW_DIFF_EXCLUDES,
}) {
  const args = [
    'diff',
    '--name-only',
    '-z',
    ...targets,
    ...(pathspecs.length ? ['--', ...pathspecs] : []),
  ];
  const all = runGit(args, cwd).split('\0').filter(Boolean);
  return partitionPaths(all, resolveReviewExcludes({ cwd, targets, excludes })).excluded.length;
}

// Materialize the scoped patch for a range, optionally appending the scoped working-tree
// diff (the claude-review scope agent's "if there are uncommitted changes" step). Returns
// the same shape the CLI prints so a Node caller could reuse it without re-parsing JSON.
export function materializeScopedDiff({
  targets,
  outPath,
  includeWorktree = false,
  cwd,
  excludes = CORE_REVIEW_DIFF_EXCLUDES,
}) {
  const written = writeScopedPatch({ targets, outPath, includeWorktree, cwd, excludes });
  const { included, excluded } = changedFilePartition({ targets, includeWorktree, cwd, excludes });
  return {
    outPath: written.outPath,
    bytes: written.bytes,
    files: included,
    excludedFiles: excluded.length,
    note: excludedNote(excluded.length, excludes),
    diffCommand: written.diffCommand,
  };
}

function usage() {
  console.error(
    'usage: review-diff-scope.mjs launch --out <patch> [--repo <path>] [--range <range>] [--past-cap <reason>] [--include-worktree] [-- <paths...>]\n' +
      '       review-diff-scope.mjs finish --launch <patch.launch.json> --result <result.json>   (exit 6: record saved, parking failed)\n' +
      '       review-diff-scope.mjs materialize --out <file> <base> <head> [--include-worktree]\n' +
      '       review-diff-scope.mjs pathspecs\n' +
      '       review-diff-scope.mjs note <excludedCount>\n' +
      '       review-diff-scope.mjs note-for <target...> [-- <pathspec...>]',
  );
  return 2;
}

export function main(argv = process.argv.slice(2), cwd = process.cwd(), deps = {}) {
  const sub = argv[0];
  if (sub === 'launch' || sub === 'finish') return workflowCli(argv, cwd, deps);
  // Resolve the project's excludes ONCE, here — this is the CLI entry point plan 4071's
  // Rule 1 carves out ("the chain genuinely terminates at a CLI entry point whose only
  // caller is the shell, that entry point resolves the config once and passes it down").
  // `cwd` already stands in for the repo root by this module's existing contract (every
  // git call above runs unqualified, relying on cwd being the repo), so it is also the
  // right place to read `coord.config.json` from — no scripts-anchor walk needed here.
  const excludes = reviewDiffExcludesFor(loadCoordConfig(cwd).reviewDiffExcludes);
  if (sub === 'pathspecs') {
    console.log(scopedPathspecs(excludes).map(shellQuote).join(' '));
    return 0;
  }
  // The explicit-target lane builds its own diff command, so it never goes through
  // `materialize` and would otherwise have no way to produce the no-silent-truncation
  // sentence — leaving its data-only reviews to report "No changes found" (round-2 review,
  // 3 findings). It counts its own dropped files and asks for the sentence here, so the
  // wording still lives in exactly ONE place.
  if (sub === 'note') {
    const n = Number(argv[1]);
    if (!Number.isInteger(n) || n < 0) return usage();
    console.log(excludedNote(n, excludes));
    return 0;
  }
  // The explicit-target lane's one call: hand it the SAME targets and pathspecs its own
  // diff command uses, and it gets the finished sentence back — no prompt-side arithmetic.
  if (sub === 'note-for') {
    const rest = argv.slice(1);
    const sep = rest.indexOf('--');
    const targets = sep === -1 ? rest : rest.slice(0, sep);
    const pathspecs = sep === -1 ? [] : rest.slice(sep + 1);
    if (targets.length === 0) return usage();
    try {
      console.log(excludedNote(excludedCountFor({ targets, pathspecs, cwd, excludes }), excludes));
    } catch (e) {
      console.error(`[review-diff-scope] git diff failed for ${targets.join(' ')}: ${e.message}`);
      return 2;
    }
    return 0;
  }
  if (sub !== 'materialize') return usage();

  const rest = argv.slice(1);
  let outPath = null;
  let includeWorktree = false;
  const targets = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--out') outPath = rest[++i];
    else if (rest[i] === '--include-worktree') includeWorktree = true;
    else targets.push(rest[i]);
  }
  if (!outPath || targets.length === 0) return usage();

  let result;
  try {
    result = materializeScopedDiff({ targets, outPath, includeWorktree, cwd, excludes });
  } catch (e) {
    console.error(`[review-diff-scope] git diff failed for ${targets.join(' ')}: ${e.message}`);
    return 2;
  }
  // One JSON line on stdout: the scope agent reads it as its structured result. `files`
  // is the full list (not a count) because that lane's scope schema wants the paths.
  console.log(JSON.stringify(result));
  return 0;
}

export const LANDED_GUARD_FETCH_TIMEOUT_MS = 30_000;
export function resolveResumeMergeBase({ recorded, currentEndSha, freshBase }) {
  if (!recorded) {
    return { base: freshBase, pinned: false, reason: 'no recorded pin' };
  }
  if (!recorded.endSha) {
    return { base: freshBase, pinned: false, reason: 'recorded pin has no endSha' };
  }
  if (recorded.endSha !== currentEndSha) {
    return {
      base: freshBase,
      pinned: false,
      reason: 'reviewed tip changed since the recorded pin',
    };
  }
  if (!recorded.base) {
    return { base: freshBase, pinned: false, reason: 'recorded pin has no base' };
  }
  if (recorded.base === freshBase) {
    return {
      base: freshBase,
      pinned: false,
      reason: 'recorded base already matches the fresh base',
    };
  }
  return {
    base: recorded.base,
    pinned: true,
    reason: 'reviewed tip unchanged; adopting the recorded base over upstream-only drift',
  };
}

export function reviewLaunchCapDecision(
  repoRoot,
  {
    slug,
    branch,
    markerRoundFloor = 0,
    previousRecord,
    recordReadError = null,
    pastCapReason = null,
    identityKey = null,
    reviewedTip = null,
    tip = null,
    reviewOutDir = null,
  },
  {
    recordLaunchFn = recordLaunch,
    readLaneByIdFn = readLaneById,
    readRecordFn = readReviewRecord,
    planExistsFn = null,
    createPlanExistsFn = defaultPlanExists,
  } = {},
) {
  const planId = planIdFromSlug(slug);
  if (!planId) return { planId: null, launchOrdinal: null, denied: false };
  // Both launchers pass the warning context's single read. Standalone callers with a
  // prior-round floor use the same pre-charge check; an unreadable record is not absence.
  let previous = previousRecord;
  if (previous === undefined && !recordReadError) {
    try {
      previous =
        markerRoundFloor > 0
          ? readRecordFn(repoRoot, reviewSubjectId(slug), 'review')?.record
          : null;
    } catch (error) {
      recordReadError = error;
      console.error(
        `review-round warning: ${error.code ? `${error.code}: ` : ''}${error.message || error}; ` +
          `the previous-round fix-brief check was skipped for this launch.`,
      );
    }
  }
  // plan 3967 fix round 2 (findings 8/9/11): thread the plan's own `lane: fast` stamp into THIS
  // runner's cap decision, not just the PreToolUse hook's — a dispatched subagent or a direct CLI
  // invocation never passes through that hook. `readLaneByIdFn` fails open to `null` on any lookup
  // error (its own contract), so a read failure here can only ever fall back to the default cap.
  const lane = readLaneByIdFn(repoRoot, planId);
  // Only a plan disposition needs the shared plans snapshot. Initialize it once per
  // launch (including CAS retries), anchored to the caller's checkout, and keep a
  // failed lookup closed for every subsequent id so unresolved debt still needs a brief.
  let lookup = planExistsFn;
  let lookupFailed = false;
  const planExists = (id) => {
    if (lookupFailed) return false;
    try {
      lookup ??= createPlanExistsFn(repoRoot);
      return lookup(id);
    } catch {
      lookupFailed = true;
      return false;
    }
  };
  // plan 3618 finding D2: `recordLaunchFn` itself decides the second-consecutive-`run:` denial
  // ATOMICALLY, from the SAME CAS-loop snapshot it commits (or doesn't) against — never a
  // separate pre-read here, which could race a concurrent launch on this repo's shared `.git`
  // (5-7 parallel sessions is the norm). A plain integer means the launch was recorded; an
  // object means it was NOT (that specific denial writes nothing to the ledger).
  //
  // plan 3757: `identityKey` rides along unchanged — `recordLaunchFn` (recordLaunch) is the one
  // place that decides a same-identity resume is not a new round; this seam just passes it
  // through.
  const result = recordLaunchFn(repoRoot, planId, {
    branch,
    launchFloor: markerRoundFloor,
    pastCapReason,
    identityKey,
    lane,
    beforeCharge: ({ ordinal }) => {
      // Plain cap denials are deliberately recorded, then decided from the returned
      // ordinal below. Skip the brief check so cap guidance still takes precedence.
      if (isPastCap(ordinal, lane) && pastCapReason === null) return null;
      if (!recordReadError && !previous && ordinal >= 2) {
        const subjectId = reviewSubjectId(slug);
        console.error(
          `review-round warning: no records/${subjectId}/review.json for subject ${subjectId} although the launch ledger shows launch ${ordinal} (a prior launch either recorded nothing or its record write failed); ` +
            `the previous-round fix-brief check was skipped for this launch.`,
        );
      }
      // Must-fix only, on purpose (plan 5818): a minor finding deferred to a just-filed plan must not
      // owe a fix note when the plan lookup lags or fails. The land itself stops on a missing plan.
      if (
        recordReadError ||
        !previous?.findings?.some((f) => isMustFixFinding(f) && findingBlocksLand(f, planExists))
      )
        return null;
      const candidates = fixBriefCandidates({ repoRoot, slug, reviewOutDir });
      return fixBriefRequired({
        launchOrdinal: ordinal,
        changedLines: fixDeltaChangedLines(repoRoot, reviewedTip, tip),
        briefExists: hasCurrentFixBrief(candidates, { round: markerRoundFloor, tip: reviewedTip }),
      })
        ? { denied: true, briefDenied: true, candidates }
        : null;
    },
  });
  // A same-identity resume is not a new launch, so the cap must not deny it.
  if (result && typeof result === 'object' && result.resumed) {
    return { planId, launchOrdinal: result.ordinal, denied: false, resumed: true };
  }
  if (result && typeof result === 'object') {
    // plan 3967 fix round 4 (defect F, second denial path — findings af6eda/828d4f/597d76): this
    // is `recordLaunch`'s own atomic consecutive-`run:`-escape denial, and it is the denial a
    // fastlane plan hits MOST often, since its cap is round 1. Round 3 carried `lane` out on the
    // isPastCap path below but not here, so this branch still handed main()'s `capDenialMessage`
    // an undefined lane and printed the generic default-cap guidance — the exact message defect F
    // exists to fix. Same `lane ? …` spread as below; no lane still means byte-identical shape.
    return {
      planId,
      launchOrdinal: result.ordinal,
      denied: true,
      ...(result.consecutiveEscapes ? { consecutiveEscapes: result.consecutiveEscapes } : {}),
      ...(result.briefDenied ? { briefDenied: true, candidates: result.candidates } : {}),
      ...(lane ? { lane } : {}),
    };
  }
  const launchOrdinal = result;
  const denied = isPastCap(launchOrdinal, lane) && pastCapReason === null;
  // plan 3967 fix round 3 (defect F, findings ee26d4/49bd4d/ed9cc7/70e2cf): `lane` rides out on
  // the DENIED path — included ONLY when denied AND truthy, so an ALLOWED decision's shape stays
  // byte-identical to every pre-round-3 caller (pinned by this file's own "denies its SECOND
  // launch" test's `deepEqual` on launch 1's `{ planId, launchOrdinal, denied: false }`), exactly
  // mirroring the guard hook's own `...(planLane ? { planLane } : {})` (scripts/hooks/review-round-
  // cap-guard.mjs). Without it main()'s `capDenialMessage({ ... })` call below had no lane to pass,
  // so a fastlane plan's second-launch denial printed the generic default-cap guidance instead of
  // naming the fastlane and the review-findings parking tool.
  return {
    planId,
    launchOrdinal,
    denied,
    ...(denied && lane ? { lane } : {}),
  };
}

export function fetchOriginForLandedGuard(
  repoRoot,
  runGit = (args) =>
    execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: GIT_MAXBUFFER,
      timeout: LANDED_GUARD_FETCH_TIMEOUT_MS,
      env: gitRepoIsolatedEnv(GIT_NONINTERACTIVE_ENV), // see the long comment below
      // A fetch that stops to ask for credentials would block until the timeout above with
      // nothing on stdout to explain why. Fail it immediately instead — this guard treats an
      // unavailable remote as a degraded diagnosis, never as something to prompt about.
      // The shared constant, NOT a local GIT_TERMINAL_PROMPT: coord-git probed this on a
      // Windows/Credential-Manager host and found GIT_TERMINAL_PROMPT alone still let GCM
      // hang on a re-prompt — GCM_INTERACTIVE is the half a hand-rolled copy forgets.
      // plan 3503, review round 2 finding 84b237: cwd names the repo whose origin/master guards
      // this review. An inherited GIT_DIR/GIT_WORK_TREE can override cwd and fetch into the
      // launcher's checkout, so this named-repo git child must be blind to the ambient repo.
      // Review round 3: gitIsolatedEnv()'s blanket GIT_* strip took GIT_HTTP_PROXY/GIT_CONFIG_*
      // down with GIT_DIR, so on a checkout that gets its remote access through any of them this
      // FETCH — the one call in this function that actually needs the network — failed, and
      // failure here is deliberately non-fatal, so the guard silently fell back to a stale
      // origin/master instead of erroring. gitRepoIsolatedEnv() drops only the repo-selection
      // vars (see GIT_REPO_SELECTOR_VARS in child-env.mjs) and leaves transport/credentials
      // alone, so this fetch stays blind to the ambient repo without going blind to the network.
    }),
) {
  try {
    // --no-tags: tags are never consulted here and are pure transfer cost.
    runGit(['fetch', '--no-tags', 'origin', '+refs/heads/master:refs/remotes/origin/master']);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Normalizes a range expression to the commit set `git diff` would actually review, so the
// containment test below counts THE REVIEWED COMMITS and nothing else.
//
// This exists because `...` means two DIFFERENT things in the two git commands this guard
// straddles. `git diff A...B` is merge-base-based: it diffs `merge-base(A,B)` → B, i.e. B's
// own commits only. `git rev-list A...B` is the SYMMETRIC DIFFERENCE: commits reachable from
// either side but not both — which INCLUDES everything A has that B does not. The documented
// standard invocation (`.claude/commands/gpt-review.md`: `--range "origin/master...HEAD"`)
// is a triple-dot range, so counting it with rev-list charges the caller for every commit
// any OTHER session has landed to origin/master since the branch point. In a repo with 5-7
// parallel sessions landing constantly, origin/master having moved is the NORMAL case, so an
// un-normalized guard would refuse essentially every ordinary review — with a diagnosis
// naming commits the reviewed diff never touches. Verified as a live repro at spec-fix time:
// stranger lands 1 commit, `rev-list --count origin/master...HEAD` = 2 while
// `diff --name-only origin/master...HEAD` shows only the caller's own file.
//
// Double-dot ranges (`A..B`, including the default path's resolved `${mergeBase}..${headSha}`)
// already mean the same thing to both commands and pass through untouched — which is what
// keeps the plan-3213 misfire itself (a stale pre-rebase sha in a `A..B` range) detected.
// Returns null when the merge base cannot be resolved, rather than guessing a range — a wrong
// answer here hard-refuses legitimate work. Null means "undeterminable", NOT "clean": main()
// turns it into an exit-2 operational failure, never a silent pass.
export function containmentRange(
  rangeLabel,
  runGit = (args) =>
    execFileSync('git', args, {
      encoding: 'utf8',
      maxBuffer: GIT_MAXBUFFER,
      env: gitRepoIsolatedEnv(),
    }),
) {
  const m = /^(.*?)\.\.\.(.*)$/.exec(String(rangeLabel));
  if (!m) return String(rangeLabel);
  const left = m[1].trim() || 'HEAD';
  const right = m[2].trim() || 'HEAD';
  try {
    const mergeBase = String(runGit(['merge-base', left, right])).trim();
    if (!mergeBase) return null;
    return `${mergeBase}..${right}`;
  } catch {
    return null;
  }
}

// Counts total vs. already-landed commits in the resolved range. `runGit` is injected for the
// same reason as `collectAheadWorktrees`'s — testable without a repo on disk. `rangeLabel` is
// exactly what main() already computes: `${mergeBase}..${headSha}` on the default path, or the
// caller's own --range string on the explicit path — normalized through containmentRange above
// so the commits counted here are exactly the commits the diff under review contains.
// Returns null when the range cannot be normalized (see containmentRange) — the containment
// test could not be computed, which main() treats as an exit-2 failure. Do NOT reintroduce a
// skip-on-null caller: a guard that quietly does not run is the bug this exists to prevent.
export function detectLandedRange(
  repoRoot,
  rangeLabel,
  runGit = (args) =>
    execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: GIT_MAXBUFFER,
      env: gitRepoIsolatedEnv(),
    }),
) {
  const testRange = containmentRange(rangeLabel, runGit);
  if (testRange == null) return null;
  const total = parseInt(String(runGit(['rev-list', '--count', testRange])).trim(), 10);
  const unlanded = parseInt(
    String(runGit(['rev-list', '--count', testRange, '^origin/master'])).trim(),
    10,
  );
  return { total, unlanded, landed: total - unlanded, testRange };
}

// Two launch phases: resolve before any finder work; charge only after path narrowing has
// proved there is a review to run. Both lanes can use these without importing the runner.
export function resolveReviewLaunch({
  repoRoot,
  range = null,
  endRef = null,
  recorded = null,
  configExcludes = loadCoordConfig(repoRoot).reviewDiffExcludes,
} = {}) {
  let refresh = fetchOriginForLandedGuard(repoRoot);
  if (!refresh.ok) refresh = fetchOriginForLandedGuard(repoRoot);
  let mergeBase = null;
  let headSha = null;
  if (!range && !endRef) {
    headSha = runGit(['rev-parse', 'HEAD'], repoRoot).trim();
    const freshBase = runGit(['merge-base', 'origin/master', headSha], repoRoot).trim();
    mergeBase = resolveResumeMergeBase({ recorded, currentEndSha: headSha, freshBase }).base;
  }
  let diffTargets = mergeBase
    ? [mergeBase, headSha]
    : [range || `origin/master...${endRef || 'HEAD'}`];
  const rangeLabel = mergeBase ? `${mergeBase}..${headSha}` : diffTargets[0];
  if (!mergeBase) {
    const match = /^(.*?)\.\.(\.?)(.*)$/.exec(rangeLabel);
    if (match) {
      const left = match[1] || 'HEAD';
      headSha = runGit(['rev-parse', `${match[3] || 'HEAD'}^{commit}`], repoRoot).trim();
      const base = runGit(
        match[2] ? ['merge-base', left, headSha] : ['rev-parse', `${left}^{commit}`],
        repoRoot,
      ).trim();
      diffTargets = [base, headSha];
    }
  }
  const roots = reviewDiffExcludesFor(configExcludes);
  // One full changed-file listing per launch (plan 5816, review row evvvsy): the partition
  // and the Workflow launcher read this same list. The exclude resolution lists the range
  // itself, without rename detection (see resolveReviewExcludes).
  const changedNames = nameOnly(diffTargets, repoRoot);
  const excludes = resolveReviewExcludes({ cwd: repoRoot, targets: diffTargets, excludes: roots });
  const split = partitionPaths(changedNames, excludes);
  const counts = endRef
    ? null
    : detectLandedRange(repoRoot, diffTargets.length === 2 ? diffTargets.join('..') : rangeLabel);
  if (!endRef && !counts)
    throw new Error(`could not resolve the commit set for range "${rangeLabel}" (no merge base)`);
  return {
    status:
      split.included.length + split.excluded.length === 0
        ? 'empty'
        : counts?.landed > 0
          ? 'landed'
          : 'ready',
    mergeBase,
    headSha,
    diffTargets,
    rangeLabel,
    counts,
    refresh,
    // `excludes` is the resolved per-file set (one entry per changed data file). The
    // "Excluded from this diff" sentence names `excludeRoots`, the short configured list:
    // built from the per-file set it put 14,759 file names into every finder prompt on plan
    // 5626's branch, 2,057,776 characters against a 1,048,576 character input limit.
    excludes,
    excludeRoots: roots,
    pathspecs: scopedPathspecs(excludes),
    files: split.included,
    excludedCount: split.excluded.length,
    changedNames,
  };
}

// Git resolves literal configured roots to changed filenames.
// Resolve against the diff so deleted files are included too. Only resolved filenames reach
// exclude pathspecs, which use literal magic even when a filename contains '*' or ':'.
//
// `--no-renames` is load-bearing: a data file MOVED inside an excluded root must lose both of
// its names. With rename detection on, git lists only the new name, the exclude then leaves the
// old name in the diff, and the old file comes back into the review patch as a whole-file
// deletion. Plan 5626's branch moved 146 stored page captures that way, which put about 1 MB of
// deleted data into a patch of 73 reviewable files (2026-11-12).
export function resolveReviewExcludes({ cwd, targets, excludes = CORE_REVIEW_DIFF_EXCLUDES }) {
  if (excludes instanceof Set) return excludes;
  const command = targets
    ? ['diff', '--name-only', '--no-renames', '-z', ...targets]
    : ['ls-files', '-z'];
  return new Set(
    runGit([...command, '--', ...Array.from(excludes, (p) => `:(top,literal)${p}`)], cwd)
      .split('\0')
      .filter(Boolean),
  );
}

// The Workflow sandbox cannot import modules or run shell commands itself. Its scope
// agent calls launch once; its final agent passes the structured result to finish.
function workflowPatch(launch) {
  const pathspecs = [...launch.paths, ...launch.pathspecs];
  const diff = (targets) => runPathspecDiff({ targets, pathspecs, cwd: launch.repoRoot });
  return diff(launch.diffTargets) + (launch.includeWorktree ? diff(['HEAD']) : '');
}
function workflowFingerprint(launch, patch) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        range: launch.range,
        files: launch.files,
        round: launch.round,
        patch,
      }),
    )
    .digest('hex');
}
// `finish` exits with this code when the review record is written and kept but parking its
// non-must-fix findings failed (plan 5816, review row 1o9jgkj). The JSON result still prints,
// carrying `parking` with the retry command, so the Workflow can report "recorded, parking
// failed, run the retry" instead of reading a completed review or re-running a charged round.
export const REVIEW_PARKING_FAILED_EXIT = 6;

async function workflowCli(argv, cwd, { parkFn } = {}) {
  try {
    const sub = argv[0];
    const opts = {};
    const paths = [];
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--') {
        paths.push(...argv.slice(i + 1));
        break;
      }
      if (argv[i] === '--include-worktree') {
        opts.includeWorktree = true;
        continue;
      }
      if (
        !['--repo', '--range', '--out', '--past-cap', '--launch', '--result'].includes(argv[i]) ||
        !argv[i + 1] ||
        argv[i + 1].startsWith('--')
      )
        throw new Error(`invalid argument ${argv[i]}`);
      opts[argv[i].slice(2)] = argv[++i];
    }
    const { warnBeforeReviewLaunch, resolveLaunchTargetBranch, reviewRoundIdentityKey } =
      await import('./gpt-review.mjs');
    if (sub === 'finish') {
      if (!opts.launch || !opts.result) throw new Error('finish requires --launch and --result');
      const launch = JSON.parse(readFileSync(resolvePath(cwd, opts.launch), 'utf8'));
      const result = JSON.parse(readFileSync(resolvePath(cwd, opts.result), 'utf8'));
      if (!Number.isSafeInteger(launch.round) || launch.round < 1 || result.round !== launch.round)
        throw new Error('result round does not match launch round');
      if (
        result.coverage?.range !== launch.range ||
        !Array.isArray(result.coverage?.files) ||
        JSON.stringify([...result.coverage.files].sort()) !==
          JSON.stringify([...launch.files].sort())
      )
        throw new Error('result coverage does not match launch coverage');
      if (!Array.isArray(result.findings)) throw new Error('result findings must be an array');
      const tip = runGit(['rev-parse', `${launch.targetRef}^{commit}`], launch.repoRoot).trim();
      if (
        tip !== launch.tip ||
        runGit(['rev-parse', 'HEAD'], launch.repoRoot).trim() !== launch.checkoutTip
      )
        throw new Error('reviewed tip changed since launch');
      const fingerprint = workflowFingerprint(launch, workflowPatch(launch));
      if (fingerprint !== launch.fingerprint)
        throw new Error('review coverage changed since launch');
      const written = await finishReviewRound(
        launch.repoRoot,
        {
          slug: launch.slug,
          tip: launch.tip,
          base: launch.recordBase,
          findings: result.findings.map((f) => {
            const file = typeof f.file === 'string' ? f.file.replace(/\\/g, '/') : f.file;
            const root = launch.repoRoot.replace(/\\/g, '/') + '/';
            return {
              ...f,
              file:
                typeof file === 'string' && file.startsWith(root) ? file.slice(root.length) : file,
            };
          }),
          stats: result.stats,
          round: launch.round,
          lane: 'claude-review',
          reviewedCoverage: result.coverage,
          fingerprint,
        },
        parkFn ? { parkFn } : {},
      );
      if (!written.ok) throw new Error(written.reason);
      console.log(JSON.stringify(written));
      return written.parking?.ok === false ? REVIEW_PARKING_FAILED_EXIT : 0;
    }
    if (!opts.out) throw new Error('launch requires --out <patch>');
    const repoRoot = resolvePath(cwd, opts.repo || '.');
    let pastCapReason = null;
    if (opts['past-cap']) {
      const validated = validatePastCapReason(opts['past-cap']);
      if (!validated.accepted) throw new Error(validated.message);
      pastCapReason = validated.reason;
    }
    const scope = resolveReviewLaunch({ repoRoot, range: opts.range });
    const ranges = scope.diffTargets;
    const excludes = scope.excludes;
    if (opts.includeWorktree) {
      const roots = reviewDiffExcludesFor(loadCoordConfig(repoRoot).reviewDiffExcludes);
      for (const p of resolveReviewExcludes({ cwd: repoRoot, targets: ['HEAD'], excludes: roots }))
        excludes.add(p);
    }
    const pathspecs = scopedPathspecs(excludes);
    const target = resolveLaunchTargetBranch({
      args: { range: opts.range, rangeExplicit: !!opts.range },
      repoRoot,
    });
    const context = warnBeforeReviewLaunch(repoRoot, {
      returnContext: true,
      branchName: target?.branch,
    });
    const all = new Set();
    for (const targets of opts.includeWorktree ? [ranges, ['HEAD']] : [ranges]) {
      const listed =
        targets === ranges && paths.length === 0
          ? scope.changedNames
          : nameOnly(targets, repoRoot, paths);
      for (const p of listed) all.add(p);
    }
    const split = partitionPaths([...all], excludes);
    const decision =
      all.size === 0
        ? { launchOrdinal: null }
        : reviewLaunchCapDecision(repoRoot, {
            ...context,
            reviewedTip: context.markerSha,
            tip: scope.headSha,
            reviewOutDir: dirname(resolvePath(repoRoot, opts.out)),
            pastCapReason,
            identityKey: reviewRoundIdentityKey({
              rangeLabel: scope.rangeLabel,
              resolvedShas: ranges,
              paths,
              excludePaths: [],
            }),
          });
    if (decision.denied) {
      console.error(
        decision.message ||
          (decision.briefDenied
            ? fixBriefDenialMessage({ ...decision, slug: context.slug })
            : capDenialMessage({ ...decision, repoRoot, pastCapFlagName: '--past-cap' })),
      );
      return 5;
    }
    const launch = {
      repoRoot,
      slug: context.slug,
      tip: scope.headSha,
      targetRef: opts.range ? opts.range.split(/\.\.\.?/).at(-1) || 'HEAD' : 'HEAD',
      checkoutTip: runGit(['rev-parse', 'HEAD'], repoRoot).trim(),
      recordBase: opts.range ? null : scope.mergeBase,
      diffTargets: ranges,
      range: ranges.join('..'),
      paths,
      pathspecs,
      includeWorktree: !!opts.includeWorktree,
      round: decision.launchOrdinal ?? 1,
      files:
        repoRoot === resolvePath(cwd)
          ? split.included
          : split.included.map((p) => repoRoot.replace(/\\/g, '/') + '/' + p),
      excludedFiles: split.excluded.length,
      note: excludedNote(split.excluded.length, scope.excludeRoots),
      outPath: resolvePath(repoRoot, opts.out),
      diffCommand:
        ['git', '-C', repoRoot, 'diff', ...ranges, '--', ...paths, ...pathspecs]
          .map(shellQuote)
          .join(' ') +
        (opts.includeWorktree
          ? ' && ' +
            ['git', '-C', repoRoot, 'diff', 'HEAD', '--', ...paths, ...pathspecs]
              .map(shellQuote)
              .join(' ')
          : ''),
    };
    const patch = workflowPatch(launch);
    launch.bytes = Buffer.byteLength(patch);
    launch.fingerprint = workflowFingerprint(launch, patch);
    launch.launchPath = launch.outPath + '.launch.json';
    mkdirSync(dirname(launch.outPath), { recursive: true });
    writeFileSync(launch.outPath, patch);
    writeFileSync(launch.launchPath, JSON.stringify(launch, null, 2) + '\n');
    console.log(JSON.stringify(launch));
    return 0;
  } catch (e) {
    console.error(`review-diff-scope: ${e.message}`);
    return 2;
  }
}

// Shared round end for both runner lanes and the manual recovery entrypoint.
export async function finishReviewRound(
  repoRoot,
  fields,
  {
    writeRecordFn = null,
    parkFn = parkReviewFindings,
    recheckFn = recheckParkedLines,
    error = console.error,
    parkingOptions = {},
    recheckOptions = {},
  } = {},
) {
  const write = writeRecordFn ?? (await import('./gpt-review.mjs')).writeRunnerReviewRecord;
  const written = await write(repoRoot, fields);
  if (!written.ok) return written;
  const retry = `node scripts/park-review-findings.mjs ${written.record.planId} --repo ${shellQuote(repoRoot)}`;
  let record = written.record;
  let parking;
  try {
    const parked = await parkFn(written.record.planId, {
      mainDir: repoRoot,
      cwd: repoRoot,
      resolveSlugFn: () => fields.slug,
      record: written.record,
      // Keep Workflow stdout a single JSON result.
      log: () => {},
      error,
      ...parkingOptions,
    });
    if (parked.code) {
      const failure = new Error(`parking exited ${parked.code}`);
      failure.parkingCode = parked.code;
      throw failure;
    }
    const { record: parkedRecord, ...rest } = parked;
    record = parkedRecord ?? written.record;
    parking = { ok: true, ...rest };
  } catch (e) {
    const reason = String(e?.message || e);
    const retryCommand = retry;
    error(`REVIEW PARKING FAILED: ${reason}. Review record is saved. Retry: ${retryCommand}`);
    parking = { ok: false, code: e.parkingCode ?? 1, reason, retryCommand };
  }
  // plan 6868: look back at this plan's earlier parked lines. Its own try/catch: nothing in the
  // step can change the round's result, its `parking` field or the workflow's exit code.
  let recheck;
  try {
    recheck = await recheckFn(written.record.planId, {
      at: written.record.tip,
      beforeRound: written.record.round,
      dry: parkingOptions.dry === true,
      mainDir: repoRoot,
      log: () => {},
      error,
      ...recheckOptions,
    });
  } catch (e) {
    error(`parked-line recheck failed: ${String(e?.message || e).split('\n')[0]}`);
    recheck = { ok: false, deleted: [], errors: [String(e?.message || e)] };
  }
  return { ...written, record, parking, recheck };
}

export function slugForPlanId(mainDir, planId) {
  const rel = resolvePlanRel(lsPlans(currentPlanIo(mainDir)), planId);
  return rel.split('/').pop().replace(/\.md$/i, '');
}

function defaultPlanExists(mainDir) {
  let listing;
  return (id) => {
    listing ??= currentPlanIo(mainDir)
      .list('docs/superpowers/plans', { recursive: true })
      .join('\n');
    return Boolean(String(id ?? '').trim()) && planIdInTree(listing, id);
  };
}

const REVIEW_LEDGER = 'docs/handoff/infra-debt.md';
// plan 6584: the operator's list of finding kinds named noise; its `[review findings]` lines are
// the families a leftover finding's `noise` mark may name.
const REVIEW_NOISE = 'docs/handoff/noise.md';

function defaultReadNoiseFamilies(mainDir) {
  runGit(
    ['fetch', '--no-tags', 'origin', '+refs/heads/master:refs/remotes/origin/master'],
    mainDir,
  );
  return parseNoiseFamilies(runGit(['show', `origin/master:${REVIEW_NOISE}`], mainDir));
}

/** Split the leftovers: a member whose `noise` mark names a family in the noise file goes to
 * `noise` with that family; every other member goes to `ledger`, parked exactly as before. Pure. */
export function splitNoiseLeftovers(openAdvisory, families) {
  const bySlug = new Map((families ?? []).map((f) => [f.slug, f]));
  const ledger = [],
    noise = [];
  for (const f of openAdvisory) {
    const family = typeof f.noise === 'string' ? bySlug.get(f.noise) : undefined;
    if (family && !isMustFixFinding(f)) noise.push({ finding: f, family });
    else ledger.push(f);
  }
  return { ledger, noise };
}

export function reviewLedgerTag(file) {
  const path = String(file ?? '').replace(/\\/g, '/');
  if (
    /(?:^|\/)(?:__tests__|tests)\//.test(path) ||
    /\.test\./.test(path) ||
    /(?:^|\/)test_[^/]*\.py$/.test(path)
  )
    return 'test';
  if (/^scripts\/(?:coord|hooks)\//.test(path)) return 'coord';
  if (path.startsWith('scripts/')) return 'scripts';
  if (path.startsWith('backend/')) return 'backend';
  if (path.startsWith('frontend/')) return 'frontend';
  return 'misc';
}

export function reviewLedgerSlug(finding, usedSlugs) {
  const base =
    String(finding.summary ?? '')
      .trim()
      .split(/\s+/)
      .slice(0, 8)
      .join('-')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-|-$/g, '') || 'finding';
  if (!usedSlugs.has(base)) return base;
  const prefixed = `${finding.key}-${base}`;
  let slug = prefixed;
  for (let n = 2; usedSlugs.has(slug); n++) slug = `${prefixed}-${n}`;
  return slug;
}

export function buildReviewLedgerLine({ planId, round, finding, date, slug, tip = null }) {
  return (
    `- ${date} [${reviewLedgerTag(finding.file)}] \`${slug}\` — ` +
    `\`${ledgerText(finding.file) || '(unknown file)'}:${finding.line ?? '?'}\`: ${ledgerText(finding.summary)} ` +
    `(${finding.verdict}; kind ${finding.kind}). Fix-now failed on clause (b): parked at review round end ` +
    `of plan ${planId}, round ${round}; the owning land merges without it. ` +
    `Origin: plan ${planId} round-${round} finding \`${finding.key}\`, parked by the review runner` +
    // plan 6868: the commit the round reviewed, so a reader knows which code the line numbers are of.
    (tip ? `; reviewed at \`${String(tip).slice(0, 12)}\`.` : '.')
  );
}

// Build from the fetched master blob. Existing origin pointers retain their original date/slug
// even if a retry happens on another day or in another review round.
export function insertReviewLedger(
  text,
  { planId, round = 1, findings, date, tip = null, foldTargets = new Map() },
) {
  const lines = text.split('\n');
  const heading = lines.findIndex((line) => /^## Entries\s*$/.test(line));
  if (heading < 0) throw new Error('infra-debt ledger has no ## Entries heading');
  const usedSlugs = new Set();
  const origins = new Map();
  const standingBySlug = new Map();
  for (const entry of parseLedger(text).entries) {
    if (!entry.date || !entry.slug) continue;
    standingBySlug.set(entry.slug, usedSlugs.has(entry.slug) || entry.terminal ? null : entry);
    usedSlugs.add(entry.slug);
    const origin = entry.raw.match(/Origin: plan (\S+) round-\d+ finding `([^`]+)`/);
    if (origin && origin[1] === String(planId))
      origins.set(origin[2], { date: entry.date, slug: entry.slug, line: entry.raw });
    // plan 6868: a defect found again was folded into its standing line as `as \`key\``; a retry
    // reuses that pointer the same way it reuses an Origin key.
    if (origin && origin[1] === String(planId))
      for (const seen of entry.raw.matchAll(/Seen again in round \d+ as `([^`]+)`/g))
        if (!origins.has(seen[1]))
          origins.set(seen[1], { date: entry.date, slug: entry.slug, line: entry.raw });
  }
  const entries = [],
    newEntries = [],
    folded = new Map(); // standing slug -> { from: original line, line: line with its sentences }
  for (const finding of findings) {
    let entry = origins.get(finding.key);
    const target = foldTargets.get(finding.key);
    const standing = entry ? null : standingBySlug.get(target?.slug);
    if (standing && standing.raw === target.raw && standing.date === target.date) {
      const summary = ledgerText(finding.summary).replace(/[.]+$/, '');
      const sentence = `Seen again in round ${round} as \`${finding.key}\`: ${summary}.`;
      const prior = folded.get(standing.slug);
      folded.set(standing.slug, {
        from: standing.raw,
        line: `${prior?.line ?? standing.raw} ${sentence}`,
      });
      entry = { date: standing.date, slug: standing.slug, line: standing.raw };
      origins.set(finding.key, entry);
    } else if (!entry) {
      const slug = reviewLedgerSlug(finding, usedSlugs);
      usedSlugs.add(slug);
      entry = {
        date,
        slug,
        line: buildReviewLedgerLine({ planId, round, finding, date, slug, tip }),
      };
      origins.set(finding.key, entry);
      newEntries.push(entry);
    }
    entries.push({ ...entry, key: finding.key });
  }
  for (const { from, line } of folded.values()) {
    const at = lines.indexOf(from);
    if (at >= 0) lines[at] = line;
  }
  if (newEntries.length) lines.splice(heading + 1, 0, ...newEntries.map((entry) => entry.line));
  return { text: lines.join('\n'), entries, newEntries, foldedSlugs: [...folded.keys()] };
}

function defaultPublishLedger({ mainDir, planId, round, findings, date, dry, tip, foldTargets }) {
  if (dry) {
    runGit(
      ['fetch', '--no-tags', 'origin', '+refs/heads/master:refs/remotes/origin/master'],
      mainDir,
    );
    const text = runGit(['show', `origin/master:${REVIEW_LEDGER}`], mainDir);
    return insertReviewLedger(text, { planId, round, findings, date, tip, foldTargets });
  }
  let prepared;
  const published = publishToMaster({
    repoDir: mainDir,
    mutate(reader) {
      const current = reader.read(REVIEW_LEDGER);
      prepared = insertReviewLedger(current, { planId, round, findings, date, tip, foldTargets });
      return prepared.text !== current ? { [REVIEW_LEDGER]: prepared.text } : {};
    },
    message: `docs(infra-debt): park review findings of plan ${planId} round ${round}`,
    tool: 'review-parking',
  });
  if (!published.ok) throw new Error(`ledger publish failed: ${JSON.stringify(published)}`);
  return prepared;
}

function defaultDispositionBatch({ batchPath, mainDir, record }) {
  const batch = JSON.parse(readFileSync(batchPath, 'utf8'));
  try {
    const written = upsertReviewRecord(
      mainDir,
      record.planId,
      'review',
      (existing) => {
        if (!existing || existing.patchId !== record.patchId || existing.round !== record.round)
          throw new Error('review round changed while parking; retry the current round');
        const selected = new Map(batch.map((f) => [f.key, f.value]));
        return {
          ...existing,
          findings: existing.findings.map((f) => {
            if (
              !selected.has(f.key) ||
              isMustFixFinding(f) ||
              (f.disposition &&
                f.disposition.type !== 'deferred-by-tag' &&
                JSON.stringify(f.disposition) !==
                  JSON.stringify(record.findings.find((old) => old.key === f.key)?.disposition))
            )
              return f;
            return { ...f, disposition: { type: 'wontfix', reason: selected.get(f.key) } };
          }),
        };
      },
      {
        tool: 'park-review-findings',
        message: `chore(review): park ${record.planId} round ${record.round}`,
      },
    );
    return {
      status: 0,
      stdout: 'Review debt dispositions recorded.',
      stderr: '',
      record: written.record,
    };
  } catch (e) {
    return { status: 1, stdout: '', stderr: e.message };
  }
}

export async function parkReviewFindings(
  planId,
  {
    dry = false,
    record: suppliedRecord = null,
    mainDir = resolveMain(),
    cwd = mainDir,
    resolveSlugFn = slugForPlanId,
    readRecordFn = readReviewRecord,
    publishLedgerFn = defaultPublishLedger,
    now = () => new Date(),
    dispositionBatchFn = defaultDispositionBatch,
    readLaneByIdFn = readLaneById,
    planExists = defaultPlanExists(mainDir),
    readNoiseFamiliesFn = defaultReadNoiseFamilies,
    foldTargetsFn = computeFoldTargets,
    log = console.log,
    error = console.error,
  } = {},
) {
  let slug;
  try {
    slug = resolveSlugFn(mainDir, planId);
  } catch (e) {
    error(`park-review-findings: could not resolve plan ${planId}: ${e.message}`);
    return { code: 2 };
  }

  const planLane = readLaneByIdFn(mainDir, planId);

  const recordId = reviewSubjectId(slug);
  if (!recordId) {
    error(`park-review-findings: the plan slug ${slug} names no review record id`);
    return { code: 2 };
  }
  let record;
  try {
    record = suppliedRecord ?? readRecordFn(mainDir, recordId).record;
  } catch (e) {
    error(
      `park-review-findings: could not read the review record for plan ${planId}: ${e.message}`,
    );
    return { code: 1 };
  }
  if (!record) {
    log(`park-review-findings: no recorded review for plan ${planId} (${slug}) — nothing to park.`);
    return { code: 0 };
  }

  // Tagged advisories are already gate-resolved, but still need a durable debt home.
  // Fastlane additionally parks all remaining non-must-fix findings.
  const openAdvisory = record.findings.filter(
    (f) =>
      !isMustFixFinding(f) &&
      (f.disposition?.type === 'deferred-by-tag' ||
        (planLane === LANE_FAST && classifyFinding(f, planExists) !== 'ok')),
  );

  if (!openAdvisory.length) {
    log(
      `park-review-findings: nothing open for plan ${planId} (${slug}) — already dispositioned. Nothing to do.`,
    );
    return { code: 0 };
  }

  const date = new Date(now()).toISOString().slice(0, 10);
  const round = record.round ?? 1;
  const planDecisions = [];
  const otherLeftovers = [];
  const runnerWritten = record.writer?.kind === 'runner';
  for (const finding of openAdvisory) {
    if (runnerWritten && hasPlanDecision(finding)) planDecisions.push(finding);
    else otherLeftovers.push(finding);
  }
  // plan 6584: a leftover the review runner marked as one of the operator's noise families gets
  // no ledger line, only a wontfix pointing at its noise line. The file is read only when some
  // leftover carries a mark; an unreadable file parks everything exactly as before.
  // Only the gpt-review runner marks, so a mark on a record another writer wrote is ignored.
  let families = [];
  if (runnerWritten && otherLeftovers.some((f) => typeof f.noise === 'string' && f.noise)) {
    try {
      families = readNoiseFamiliesFn(mainDir) ?? [];
    } catch (e) {
      log(
        `park-review-findings: noise file unreadable (${String(e.message ?? e).split('\n')[0]}) — ` +
          (planDecisions.length
            ? 'parking the other leftovers in infra-debt.md'
            : 'parking every leftover in infra-debt.md'),
      );
      families = [];
    }
  }
  const split = splitNoiseLeftovers(otherLeftovers, families);
  // plan 9443: a leftover about tidying or test cost stays in its review record and gets no line.
  const toLedger = [];
  const kept = [];
  for (const finding of split.ledger) {
    const kind = kindWithoutLedgerLine(finding);
    if (kind) kept.push({ finding, kind });
    else toLedger.push(finding);
  }
  // The publisher also prepares dry previews from master; it must never publish with dry=true.
  let ledger = { entries: [], newEntries: [] };
  if (toLedger.length) {
    // Prove identity using the reviewed code, then revalidate the target against the publish blob.
    let foldTargets = new Map();
    try {
      foldTargets =
        (await foldTargetsFn({
          mainDir,
          subject: reviewSubjectId(slug) ?? String(planId),
          round,
          tip: record.tip,
          findings: toLedger,
        })) ?? new Map();
    } catch (e) {
      error(`park-review-findings: fold check skipped: ${String(e?.message ?? e).split('\n')[0]}`);
    }
    try {
      ledger = await publishLedgerFn({
        mainDir,
        planId,
        round,
        findings: toLedger,
        date,
        dry,
        tip: record.tip,
        foldTargets,
      });
    } catch (e) {
      error(`park-review-findings: publishing the ledger failed: ${e.message}`);
      return { code: 1 };
    }
  }
  const batch = [
    ...ledger.entries.map((entry) => ({
      key: entry.key,
      kind: 'wontfix',
      value: `sub-floor → infra-debt.md ${entry.date} ${entry.slug}`,
    })),
    ...split.noise.map(({ finding, family }) => ({
      key: finding.key,
      kind: 'wontfix',
      value: `noise.md ${family.date} ${family.slug}`,
    })),
    ...kept.map(({ finding, kind }) => ({
      key: finding.key,
      kind: 'wontfix',
      value: `no ledger line: ${kind}, kept in the review record (docs/coord/review.md, Round-end parking)`,
    })),
    ...planDecisions.map(({ key, planDecision: { planId, section, quote } }) => ({
      key,
      kind: 'wontfix',
      value: `plan decision: plan ${planId} § ${section}: "${quote}"`,
    })),
  ];
  const perFamily = new Map();
  for (const { family } of split.noise)
    perFamily.set(family.slug, (perFamily.get(family.slug) ?? 0) + 1);
  const keptOf = (kind) => kept.filter((k) => k.kind === kind).length;
  const keptKinds = [...KINDS_WITHOUT_A_LINE.values()]
    .filter(keptOf)
    .map((kind) => `${kind} ${keptOf(kind)}`);
  const splitNote =
    `${toLedger.length} to infra-debt.md, ${split.noise.length} left out as noise` +
    (perFamily.size ? ` (${[...perFamily].map(([s, n]) => `${s} ${n}`).join(', ')})` : '') +
    (kept.length ? `, ${kept.length} kept in the review record (${keptKinds.join(', ')})` : '') +
    (planDecisions.length ? `, ${planDecisions.length} left out by plan decision` : '');
  if (dry) {
    log(`[dry] ${splitNote}`);
    if (split.noise.length) {
      log(`[dry] would leave ${split.noise.length} finding(s) out as noise:`);
      for (const { finding, family } of split.noise)
        log(
          `  noise.md ${family.date} ${family.slug} ← ${finding.key} ${finding.file}:${finding.line ?? '?'}: ${finding.summary}`,
        );
    }
    log(`[dry] would add ${ledger.newEntries.length} ledger line(s):`);
    for (const entry of ledger.newEntries) log(entry.line);
    for (const slug of ledger.foldedSlugs ?? []) log(`[dry] would fold a repeat into ${slug}`);
    log(`[dry] would write dispositions: ${JSON.stringify(batch, null, 2)}`);
    return { code: 0 };
  }

  const slugs = ledger.entries.map((entry) => entry.slug);
  const scratch = join(
    tmpdir(),
    'park-review-findings',
    `${planId}-${record.patchId ?? record.sha ?? 'legacy'}-r${round}`,
  );
  const batchPath = join(scratch, 'batch.json');
  let batchReady = false;
  let dispositionResult;
  try {
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch, { recursive: true });
    writeFileSync(batchPath, JSON.stringify(batch, null, 2), 'utf8');
    batchReady = true;
    dispositionResult = await dispositionBatchFn({ batchPath, slug, mainDir, cwd, record });
  } catch (e) {
    dispositionResult = { status: 1, stderr: e.message, stdout: '' };
  }
  if (dispositionResult.status !== 0) {
    error(
      `park-review-findings: ledger slugs ${slugs.join(', ')} already written, but dispositioning the findings failed ` +
        `(exit ${dispositionResult.status}):\n${dispositionResult.stderr}${dispositionResult.stdout}\n` +
        (batchReady
          ? `Fix by hand: node scripts/record-review.mjs disposition --batch ${shellQuote(batchPath)} --slug ${shellQuote(slug)}`
          : 'Retry parking to record the ledger pointers.'),
    );
    return { code: dispositionResult.status || 1, slugs };
  }
  log(dispositionResult.stdout.trim());
  log(`park-review-findings: parked ${openAdvisory.length} finding(s) for ${slug}: ${splitNote}.`);
  rmSync(scratch, { recursive: true, force: true });
  return { code: 0, added: ledger.newEntries.length, slugs, record: dispositionResult.record };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
