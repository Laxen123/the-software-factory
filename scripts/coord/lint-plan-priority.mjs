#!/usr/bin/env node
import { currentPlanIo, planEntries, readPlanText } from './plan-reader-io.mjs';
// scripts/lint-plan-priority.mjs — pre-push guard: plan 2520 ruling 3 (fail loud at write time).
//
// WHY: the `priority:` frontmatter stamp had FOUR values in the wild (`high`/`medium`/`normal`/
// `low`) while every consumer collapsed all but `high` to "absent" — silently. `priority:
// urgnet` (a typo), `priority: P1`, or `priority: low` all used to resolve to "not high" with no
// warning anywhere: mint, spec-pass, lint, and push gates were all silent, which is exactly what
// let four values accumulate without anyone noticing (plan 2520 grill question 3). The three-tier
// ruling closes the vocabulary to exactly `{high, medium, low}` (case-insensitive); anything else
// must be caught HERE, at push time, rather than discovered months later reading the drain's sort
// code.
//
// READ-TIME consumers (queue-drain, build-index-lib, claim-plan, done-worktree,
// read-plan-stamps) do NOT crash on an escaped bad value — they warn to stderr and fall back to
// `medium` (build-index-lib.mjs's normalizePriorityTier/isValidPriorityValue). This lint is the
// OTHER half of ruling 3: hard-refuse at write time so a bad value never legitimately reaches
// those readers to begin with.
//
// archive/ and parked/ are skipped — closed/frozen, nothing left to route.
//
// SCOPE (plan 2540): `.husky/pre-push` diff-scopes only WHETHER this gate runs (a push
// touching plans/), not WHAT it scans once running — it used to always scan the whole
// tracked corpus via `git ls-files`, so a stray illegal value on any plan ANYWHERE blocked
// every other session's push that merely touched a different plan file. The hook now pipes
// its already-computed `$CHANGED` list on stdin (one repo-relative path per line, same
// contract as select-battery-tests.mjs); this scopes the scan to those paths. `--all`
// forces the old corpus-wide sweep (board-pass / a manual full check) and takes priority
// over stdin. With no `--all` and no piped stdin (an interactive manual run), this falls
// back to a full sweep too — only the automated hook path is scoped. A push that touches
// TOOLING_PATHS (this lint, or a module it reads its rules from) also forces a full sweep
// regardless of what else is in the diff — see resolveLintChangeScope in
// build-index-lib.mjs, the shared scoping logic this file and its execmodel-drift sibling
// both use.
//
// Exit codes: 0 clean · 1 an illegal priority value found (push blocked) · 2 error.

import { readFileSync, existsSync } from 'node:fs';
// plan 2615: the shared reader (bounded EAGAIN retry + a temp-file diagnostic). Was a local
// `readFileSync(0)` in a bare catch, which made a Windows read failure indistinguishable from
// empty input — the silent-skip class this plan exists to close. Fail-open shape unchanged.
import { readStdin } from './stdin-read.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { execFileSync } from 'node:child_process';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  readFrontmatterScalar,
  isValidPriorityValue,
  PRIORITY_VALUES,
  resolveLintChangeScope,
  priorityStampProblem,
  priorityStampFixHint,
  readPriorityBy,
  readPriorityTier,
  PRIORITY_BY_DIRECTIVES,
  planIdOf,
} from './build-index-lib.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';

const REPO_ROOT = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
const PLANS_PREFIX = 'docs/superpowers/plans/';
// A push touching any of these forces a full-corpus sweep (see resolveLintChangeScope) —
// this lint's own source, or a module it derives its validation rules from.
const TOOLING_PATHS = [
  'scripts/lint-plan-priority.mjs',
  'scripts/read-plan-stamps.mjs',
  'scripts/coord/build-index-lib.mjs',
];

// pure: given [{ path, content }] (repo-relative plan path + its text), return one
// { basename, value, message } per illegal `priority:` stamp. `path` must be
// `docs/superpowers/plans/<status>/<basename>.md`.
export function findIllegalPriority(entries) {
  const problems = [];
  for (const { path, content } of entries) {
    const rel = path.slice(PLANS_PREFIX.length);
    const status = rel.split('/')[0];
    if (status === 'archive') continue; // closed — never gated
    if (status === 'parked') continue; // frozen long-term — filename/stamp churn stops here too
    const raw = readFrontmatterScalar(content, 'priority');
    if (!raw) continue; // absent is always legal — defaults to `medium`
    if (isValidPriorityValue(raw)) continue;
    const base = basename(path);
    problems.push({
      basename: base,
      value: raw,
      message:
        `${base} (${status}/): priority: "${raw}" is not a legal value — must be one of ` +
        `${PRIORITY_VALUES.join('|')} (case-insensitive). Fix with: node scripts/edit-plan.mjs ` +
        `${base.replace(/\.md$/, '')} --find "priority: ${raw}" --replace "priority: medium"  ` +
        `(or --replace "" to strip it — absent is byte-equivalent to medium).`,
    });
  }
  return problems;
}

// plan 3999 § The corpus: the ten live bare `priority: high` stamps measured in-worktree on
// 2026-09-13, grandfathered so this lint (and its mint-time twin, next-plan-id.mjs) can go
// live WITHOUT first forcing an operator sitting on every one of them — the plan's land order
// is lint + mint refusal FIRST with the corpus temporarily grandfathered, operator sitting
// SECOND. Keyed by PLAN ID (the numeric filename prefix), never by basename or full path — a
// plan moves folders constantly (pickup-plan, move-plan) and can be retitled, and keying by
// either would silently UN-grandfather it the moment that happens. The basename trails each
// row as a plain comment for readability only; nothing reads it.
//
// REMOVAL CONDITION: the operator sitting plan 3999 § The corpus describes rules each row
// (keep it — stamp `priorityBy: operator <date>` — or reset to `priority: medium`) in one
// sitting. This whole array is DELETED in the same change that applies that ruling; it is
// never trimmed row-by-row against a still-live corpus.
//
// The allowlist exempts a plan ONLY from the 'unbacked-high' problem — an illegal
// `priorityBy:` VALUE on a grandfathered plan is still an error: priorityStampProblem
// (build-index-lib.mjs) reports 'bad-priorityBy-value' before 'unbacked-high' ever gets a
// chance to fire, so this list never has to special-case that itself.
export const BARE_HIGH_GRANDFATHERED_2026_09_13 = new Set([
  '1823', // waiting-date/1823-Infra-weekly-price-sweep-tick-loop.md
  '3915', // in-progress/3915-SOL-Pipe-judges-need-a-split-proposal-lane.md
  '3925', // waiting-blocked/3925-App-variant-label-full-wrapping-r6.md
  '3973', // in-progress/3973-FABLE-Coord-landing-queue-and-stamp-chains-off-master-history.md
  '3974', // in-progress/3974-FABLE-Infra-land-rebase-survives-stray-index-lock.md
  '3986', // in-progress/3986-Infra-pathspec-commit-prettier-fails-open-over-1mb-prettierignored-file.md
  '4003', // waiting-operator/4003-FABLE-Infra-land-battery-resumes-from-ledger-and-cap-clock-starts-at-slot-grant.md
  '4004', // waiting-operator/4004-Infra-land-battery-diff-scoped-cloud-daily-routine-is-the-full-battery-backstop.md
  '4005', // waiting-operator/4005-Infra-battery-load-sensitive-test-trio-reads-environment-through-parameters.md
  '4006', // pending-approval/4006-Infra-battery-cap-counts-its-own-test-queue-wait.md
]);

// pure: given [{ path, content }] (repo-relative plan path + its text), return one
// { basename, problem, message } per plan whose `priority:` / `priorityBy:` pairing is broken
// (plan 3999): a bare `priority: high` with no legal authority, a `priorityBy:` stranded on a
// non-high plan, or a `priorityBy:` that does not parse. Sibling to findIllegalPriority above —
// same entry shape, same archive/parked carve-out — wired into main() alongside it so a push
// sees BOTH problem sets. `grandfathered` is injectable (default
// BARE_HIGH_GRANDFATHERED_2026_09_13) so tests drive their own set instead of depending on the
// live corpus, per the plan body's explicit ask.
// plan 4395 F2: `inherited: true` (main() always passes it) drops the demote-to-medium suggestion
// from the fix sentence and reports `demoteApplicable: false` on each problem.
export function findUnbackedHigh(
  entries,
  { grandfathered = BARE_HIGH_GRANDFATHERED_2026_09_13, inherited = false } = {},
) {
  const problems = [];
  for (const { path, content } of entries) {
    const rel = path.slice(PLANS_PREFIX.length);
    const status = rel.split('/')[0];
    if (status === 'archive') continue; // closed — never gated
    if (status === 'parked') continue; // frozen long-term — filename/stamp churn stops here too
    const problem = priorityStampProblem(content);
    if (!problem) continue;
    const base = basename(path);
    const idMatch = base.match(/^(\d+)/);
    const id = idMatch ? idMatch[1] : null;
    // The allowlist exempts ONLY 'unbacked-high' — see the array's own comment above for why a
    // bad-value problem is never reachable here for a grandfathered plan in the first place.
    if (problem === 'unbacked-high' && id && grandfathered.has(id)) continue;
    const idForFix = base.replace(/\.md$/, '');
    let message;
    let demoteApplicable = false;
    if (problem === 'stale-priorityBy') {
      message =
        `${base} (${status}/): \`priorityBy:\` is present but priority is not high — a stale ` +
        `leftover (probably from a since-demoted plan). Remove the \`priorityBy:\` line, or ` +
        `restore \`priority: high\` if that was intended.`;
    } else {
      // 'unbacked-high' or 'bad-priorityBy-value' — review fix round 1 (key 32672c): the fix
      // sentence is TIER-AWARE via the shared priorityStampFixHint (build-index-lib.mjs), so a
      // bad VALUE on a medium/low plan (its `priority:` stamp is fine, only the payload isn't)
      // never suggests demoting a `priority: high` line that doesn't exist.
      const tier = readPriorityTier(content);
      const hint = priorityStampFixHint(problem, tier, { inherited });
      demoteApplicable = hint.demoteApplicable;
      const demoteSuffix = hint.demoteApplicable
        ? `, or node scripts/edit-plan.mjs ${idForFix} --find "priority: high" --replace "priority: medium"`
        : '';
      const fix = `Fix with: ${hint.guidance}${demoteSuffix}.`;
      if (problem === 'unbacked-high') {
        message =
          `${base} (${status}/): priority: high with no legal \`priorityBy:\` — the stamp must ` +
          `be operator-set, never the authoring session's own call. ${fix}`;
      } else {
        // 'bad-priorityBy-value'
        const rawBy = readPriorityBy(content);
        const shown = rawBy
          ? `\`priorityBy: ${rawBy}\` does not parse`
          : '`priorityBy:` is present but has no value';
        message =
          `${base} (${status}/): ${shown} — must be \`operator <YYYY-MM-DD>\` (a real, ` +
          `non-future calendar date) or \`directive <name>\` (one of ` +
          `${PRIORITY_BY_DIRECTIVES.join(', ')}). ${fix}`;
      }
    }
    problems.push({ basename: base, problem, message, demoteApplicable });
  }
  return problems;
}

// plan 4395 F2 — the lint blames only content THIS push authored. `$CHANGED` is the
// `old-remote-tip..new-tip` diff, which after a rebase includes plan files that merely came from
// master (plan 4342: the operator's `priority: high` landed on master, then the land's push was
// blamed for it). An entry is INHERITED when origin/master holds a plan with the same PLAN ID
// (`planIdOf`; the whole basename when it has none) in ANY status folder — a
// pickup/move changes the folder and an execModel edit renames the file, neither the stamp — whose raw `priority:`
// and `priorityBy:` values equal the pushed entry's — a prose-only edit therefore stays
// inherited, a changed stamp or a basename origin/master lacks is kept and blamed.
// Pure: `listOriginPaths()` returns the plan paths on origin/master, `readOrigin(path)` the
// text (or null); both are injected, and a throw from either keeps the entry.
export function dropInheritedEntries(
  entries,
  { listOriginPaths, readOrigin, stampKeys = ['priority', 'priorityBy'] },
) {
  let originPaths = [];
  try {
    originPaths = listOriginPaths() || [];
  } catch {
    originPaths = [];
  }
  // The canonical id parser first. review round 4: a basename it rejects (a 1–2 digit id, or a
  // slug whose first word starts with a digit — `4351-2fa-…`) still keys by its leading number, so
  // a rename across folders stays inherited; only a `YYYY-MM-DD-…` legacy basename keys by the
  // whole basename, so two dated plans never collide on their year.
  const planKey = (p) => {
    const b = basename(p);
    const id = planIdOf(b);
    if (Number.isFinite(id)) return `id:${id}`;
    const lead = /^\d{4}-\d{2}-\d{2}-/.test(b) ? null : b.match(/^(\d+)-/);
    return lead ? `id:${Number(lead[1])}` : `base:${b}`;
  };
  const byBase = new Map();
  for (const p of originPaths) {
    const b = planKey(p);
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(p);
  }
  const stamp = (c) => stampKeys.map((key) => readFrontmatterScalar(c, key)).join('\u0000');
  return entries.filter(({ path, content }) => {
    const candidates = byBase.get(planKey(path)) || [];
    const mine = stamp(content);
    for (const cand of candidates) {
      try {
        const origin = readOrigin(cand);
        if (origin !== null && origin !== undefined && stamp(origin) === mine) return false;
      } catch {
        /* unreadable — keep looking, else keep the entry */
      }
    }
    return true;
  });
}

// Share lazy origin reads across stamp checks, preserving failures as throws.
export function memoizeOriginReaders({ listOriginPaths, readOrigin }) {
  const cache = new Map();
  const memoized = (key, read) => {
    if (!cache.has(key)) {
      try {
        cache.set(key, { value: read() });
      } catch (error) {
        cache.set(key, { error });
      }
    }
    const result = cache.get(key);
    if ('error' in result) throw result.error;
    return result.value;
  };
  const listKey = Symbol('origin paths');
  return {
    listOriginPaths: () => memoized(listKey, listOriginPaths),
    readOrigin: (path) => memoized(path, () => readOrigin(path)),
  };
}

function readOriginBlob(rel, baseline) {
  try {
    return execFileSync('git', ['show', `${baseline}:${rel}`], {
      cwd: REPO_ROOT,
      env: gitRepoIsolatedEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return null; // no origin/master, or no such path there — keep the entry
  }
}

// One listing per run (never per entry).
function listOriginPlanPaths(baseline) {
  try {
    return execFileSync(
      'git',
      ['ls-tree', '-r', '--name-only', baseline, '--', 'docs/superpowers/plans'],
      {
        cwd: REPO_ROOT,
        env: gitRepoIsolatedEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 32 * 1024 * 1024,
      },
    )
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.endsWith('.md'));
  } catch {
    return [];
  }
}

// Current plans-ref records are validated as records. Explicit legacy IO retains push
// diff scoping; a branch projection can never supply a current stamp or baseline.
function trackedPlans(changedPaths, io) {
  const entries = planEntries(io);
  if (io.source === 'plans') return entries;
  return changedPaths ? entries.filter((entry) => changedPaths.includes(entry.path)) : entries;
}

export function main() {
  const forceAll = process.argv.slice(2).includes('--all');
  let changedPaths = null;
  if (!forceAll && !process.stdin.isTTY) {
    let raw = '';
    try {
      raw = readStdin();
    } catch {
      raw = '';
    }
    changedPaths = resolveLintChangeScope(raw, {
      plansPrefix: PLANS_PREFIX,
      toolingPaths: TOOLING_PATHS,
    });
  }
  let entries;
  let io;
  try {
    io = currentPlanIo(REPO_ROOT);
    entries = trackedPlans(changedPaths, io);
  } catch (e) {
    console.error('lint-plan-priority: could not list plan files:', e.message);
    return 2;
  }
  const problems = findIllegalPriority(entries);
  const originReaders = memoizeOriginReaders({
    // Inheritance is a code-publication baseline, deliberately distinct from current
    // plan authority. Pin to the policy commit selected with this invocation's IO.
    listOriginPaths: () => listOriginPlanPaths(io.policySha),
    readOrigin: (rel) => readOriginBlob(rel, io.policySha),
  });
  // Scoped (push-time) runs skip content that is byte-equal to origin/master (F2); the `--all`
  // sweep is deliberately untouched. Either way the push-time hint never offers a demote.
  const unbackedProblems = findUnbackedHigh(
    changedPaths && io.source !== 'plans' ? dropInheritedEntries(entries, originReaders) : entries,
    { inherited: true },
  );
  if (problems.length === 0 && unbackedProblems.length === 0) return 0;

  if (problems.length > 0) {
    console.error('');
    console.error('lint-plan-priority: illegal `priority:` frontmatter value(s) (plan 2520):');
    for (const p of problems) console.error(`  - ${p.message}`);
  }
  if (unbackedProblems.length > 0) {
    console.error('');
    console.error('lint-plan-priority: `priority: high` needs a named authority (plan 3999):');
    for (const p of unbackedProblems) console.error(`  - ${p.message}`);
  }
  console.error('');
  console.error(
    '  Repair the authoritative record with scripts/edit-plan.mjs; this lint is advisory.',
  );
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
