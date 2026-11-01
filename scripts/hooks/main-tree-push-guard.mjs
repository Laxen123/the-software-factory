#!/usr/bin/env node
// scripts/hooks/main-tree-push-guard.mjs — refuse a hand push of CODE to master from the shared
// main checkout, before any pre-push gate runs (plan 5079 T4(b)).
//
// The Claude-side cover is scripts/hooks/worktree-guard.sh, a PreToolUse hook: it binds Claude
// sessions only, so a Codex or Grok session (or a plain shell) pushing master from the main tree
// met no refusal at all, ran the whole gate, and on losing the master race left its commits
// stranded on the shared local master, where assertLandable refuses every other session's land
// over them. This guard sits in the git pre-push hook itself (the main-tree-push-guard row, right after the
// push preflight), so it reaches every pusher.
//
// It refuses only what main-checkout-allowlist.mjs still calls 'other' — code and data. Doc and
// config paths pass, CLAUDE.md included (plan 5079 T1 classed the same-turn ruling prose doc),
// so it never refuses an operator ruling edit. A linked worktree is never judged here: the land
// spine pushes master from an ephemeral linked worktree, and the close-out push from the main
// tree carries only plan and INDEX files.
//
// stdin: git's pre-push ref lines (`<lref> <lsha> <rref> <rsha>`); cwd: the pushing checkout;
// argv[2]: the remote URL git hands the pre-push hook (its `$2`).
// Exit 3 = refused (message on stderr); 0 = allowed. Anything else (a crash) lets the push
// proceed: the hook treats only 3 as a refusal, so this guard fails OPEN and the gate behind it
// still runs. Escape: MAIN_TREE_CODE_PUSH_AUTHORIZED=1, mirroring DONE_WORKTREE_AUTHORIZED.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainCheckout } from '../coord/check-coordination-branch.mjs';
import { GIT_NONINTERACTIVE_ENV, gitRepoIsolatedEnv } from '../coord/child-env.mjs';
import { loadCoordConfig } from '../coord/coord-config.mjs';
import { stackCommitPaths } from '../coord/git-range.mjs';
import { splitByClass } from '../coord/main-checkout-allowlist.mjs';

export const REFUSED_EXIT = 3;
const ZERO_SHA = /^0+$/;

// Every ref the remote advertises (`git ls-remote`: branches AND tags, so a tag-only remote that
// still holds history is not empty). Throws when the remote cannot be read, which the caller treats
// as "not known to be empty". No prompt: a credential ask must not hang a push.
function defaultRemoteRefs(dir, remoteUrl) {
  const out = execFileSync('git', ['ls-remote', '--', remoteUrl], {
    cwd: dir,
    encoding: 'utf8',
    env: gitRepoIsolatedEnv(GIT_NONINTERACTIVE_ENV),
    timeout: 60_000,
  });
  return out.split('\n').filter((l) => l.trim());
}

function defaultGit(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: gitRepoIsolatedEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
}

// The pushed master ranges `<rsha>..<lsha>` from git's ref lines, and whether any line CREATES
// remote master (zero rsha). A delete (zero lsha) sends no content and is not judged.
export function masterRanges(refsText) {
  return masterRefLines(refsText)
    .filter((l) => !l.creates)
    .map((l) => l.range);
}
function masterRefLines(refsText) {
  const lines = [];
  for (const line of String(refsText || '').split('\n')) {
    const [, lsha, rref, rsha] = line.trim().split(/\s+/);
    if (rref !== 'refs/heads/master' || !lsha || !rsha || ZERO_SHA.test(lsha)) continue;
    lines.push({ creates: ZERO_SHA.test(rsha), range: `${rsha}..${lsha}` });
  }
  return lines;
}

export function judgeMainTreePush({
  dir = process.cwd(),
  refsText = '',
  env = process.env,
  remoteUrl = '',
  _isMainCheckout = isMainCheckout,
  _git = defaultGit,
  _remoteRefs = defaultRemoteRefs,
  configPaths,
} = {}) {
  if (env.MAIN_TREE_CODE_PUSH_AUTHORIZED === '1') return { refuse: false, reason: 'authorized' };
  const lines = masterRefLines(refsText);
  if (lines.length === 0) return { refuse: false, reason: 'no-master-range' };
  if (!_isMainCheckout(dir)) return { refuse: false, reason: 'worktree' };
  // A push that CREATES remote master has no remote tip to judge against (and excluding every
  // remote-tracking ref instead would hide code already on a plan branch), so it is refused. It
  // never happens while origin carries a master; the escape covers a deliberate re-creation.
  // The one exception is a remote with no refs at all (no branch, no tag): the first push into a brand-new repo
  // (a kit adopter's first push, the kit smoke test's demo remote) has no history to protect
  // (plan 5124). An unknown URL or a failed lookup is not proof of emptiness, so it still refuses.
  if (lines.some((l) => l.creates) && remoteIsEmpty(dir, remoteUrl, _remoteRefs))
    return { refuse: false, reason: 'empty-remote' };
  if (lines.some((l) => l.creates))
    return {
      refuse: true,
      reason: 'new-remote-master',
      paths: [],
      message:
        'pre-push: REFUSED — this push from the shared MAIN checkout would CREATE remote master, so there is no ' +
        'remote tip to judge its content against (plan 5079). Set MAIN_TREE_CODE_PUSH_AUTHORIZED=1 if re-creating ' +
        'master is really intended.',
    };
  // The ONE shared reader (git-range.mjs stackCommitPaths): per-commit first-parent diffs, NUL-split,
  // both sides of a rename, so a trailing-space or non-ASCII name classifies by its real bytes.
  const run = (args) => _git(dir, args);
  const paths = new Set();
  for (const l of lines) for (const p of stackCommitPaths(run, l.range)) paths.add(p);
  const code = splitByClass([...paths], {
    configPaths: configPaths ?? loadConfigPaths(dir),
  }).other.sort();
  if (code.length === 0) return { refuse: false, reason: 'docs-only' };
  return { refuse: true, reason: 'code', paths: code, message: formatRefusal(code) };
}

// A bad or missing config must not break the guard: fall back to no extra admitted files.
function loadConfigPaths(dir) {
  try {
    return loadCoordConfig(dir).mainCheckoutConfigPaths;
  } catch {
    return [];
  }
}

function remoteIsEmpty(dir, remoteUrl, remoteRefs) {
  if (!remoteUrl) return false;
  try {
    return remoteRefs(dir, remoteUrl).length === 0;
  } catch {
    return false;
  }
}

export function formatRefusal(paths) {
  const shown =
    paths.slice(0, 10).join(', ') + (paths.length > 10 ? `, … (+${paths.length - 10})` : '');
  return [
    `pre-push: REFUSED — a push to master from the shared MAIN checkout carries ${paths.length} code/data path(s): ${shown}.`,
    '  Nothing ran and nothing was pushed (plan 5079). Code and data land through a plan worktree and',
    '  the landing queue, never a hand push: cut a worktree (node scripts/cut-worktree.mjs <slug>),',
    '  move the change there (git cherry-pick <sha>), and land it (node scripts/done-worktree.mjs <slug>).',
    '  To move already-committed work off local master (the tree must have no tracked edits):',
    '    git branch rescue/master-strand-<YYYY-MM-DD>-<sha7> master   (first, so nothing is lost)',
    '    git reset --keep origin/master                               (git refuses on tracked dirt)',
    '    then in the worktree: git cherry-pick <sha> for each stranded commit, and land it.',
    '  Never heal-main for this: its ahead step pushes the code stack with the hook off.',
    '  A docs-only stack pushes race-safely with node scripts/push-master.mjs.',
    '  To push this exact range anyway, set MAIN_TREE_CODE_PUSH_AUTHORIZED=1.',
  ].join('\n');
}

export function main() {
  let verdict;
  try {
    verdict = judgeMainTreePush({
      refsText: readFileSync(0, 'utf8'),
      remoteUrl: process.argv[2] ?? '',
    });
  } catch (e) {
    console.error(
      `main-tree-push-guard: could not judge the push (${e?.message ?? e}) — not refusing it.`,
    );
    return 0;
  }
  if (!verdict.refuse) return 0;
  console.error(verdict.message);
  return REFUSED_EXIT;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) process.exitCode = main();
