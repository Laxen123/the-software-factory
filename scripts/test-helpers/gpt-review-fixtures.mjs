// Plan 5687: shared fixtures for gpt-review.test.mjs and its slow sibling.
import { fileURLToPath } from 'node:url';
// ─── plan 2665: cloud codex self-bootstrap ──────────────────────────────────
// Pure-parts testing only, per the header contract: authPath/installFn/env are
// injected, so no real HOME write, no real npm install, no codex spawn.
import { writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { scrubGitRepoSelectors } from '../coord/child-env.mjs';
scrubGitRepoSelectors();
import { tmpdir } from 'node:os';
import { join as joinPath, dirname } from 'node:path';
// ─── Empty-range guard (plan 3193) ─────────────────────────────────────────
// A review launched from the MAIN checkout while the diff lives on a worktree
// branch resolves an empty range. That used to exit 0 with a pass-shaped
// stats.json — feedable straight to `record-review.mjs PASS --review-stats`,
// i.e. a PASS marker on a diff no reviewer read. These cover the hard failure,
// the diagnosis that points at the right worktree, and the ONE legitimate empty
// case (artifacts-only) that must still pass.
import { spawnSync } from 'node:child_process';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const GPT_REVIEW_PATH = fileURLToPath(
  new URL('./gpt-review.mjs', new URL('../coord/gpt-review.test.mjs', import.meta.url).href),
);

function launchCapRepo(
  branch = 'worktree-3527-SOL-review-round-cap',
  { artifactOnly = false } = {},
) {
  const dir = mkdtempSync(joinPath(tmpdir(), 'gptrev-launch-cap-'));
  const g = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  g(['init', '-q', '-b', 'master']);
  g(['config', 'user.email', 'f@x']);
  g(['config', 'user.name', 'f']);
  writeFileSync(joinPath(dir, 'base.txt'), 'base\n');
  g(['add', 'base.txt']);
  g(['commit', '-qm', 'base']);
  g(['update-ref', 'refs/remotes/origin/master', 'HEAD']);
  g(['remote', 'add', 'origin', dir]);
  g(['switch', '-q', '-c', branch]);
  const featurePath = artifactOnly ? 'input/raw/fixture.txt' : 'feature.txt';
  mkdirSync(joinPath(dir, dirname(featurePath)), { recursive: true });
  writeFileSync(joinPath(dir, featurePath), 'review me\n');
  g(['add', featurePath]);
  g(['commit', '-qm', 'feature']);

  // GPT_REVIEW_CODEX_BIN points at Node itself; its first positional (`exec`) is this local file.
  // That makes the first token-spending seam observable without launching codex or Claude.
  const spawnLog = joinPath(dir, 'model-spawns.log');
  writeFileSync(
    joinPath(dir, 'exec'),
    `require('node:fs').appendFileSync(process.env.GPT_REVIEW_SPAWN_LOG, 'spawn\\n');\nprocess.exit(1);\n`,
  );
  const run = (
    extra = [],
    outDir = joinPath(dir, `out-${Date.now()}-${Math.random()}`),
    env = {},
  ) =>
    spawnSync(
      process.execPath,
      [
        GPT_REVIEW_PATH,
        '--no-detach',
        '--out',
        outDir,
        '--no-claude-arm',
        '--no-gate-prep',
        ...extra,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          CODEX_LOGIN_B64: '',
          GPT_REVIEW_CODEX_BIN: process.execPath,
          GPT_REVIEW_SPAWN_LOG: spawnLog,
          ...env,
        },
      },
    );
  return { dir, g, run, spawnLog };
}

// A repo whose HEAD IS origin/master — exactly the main-checkout-on-master shape.
function emptyRangeRepo() {
  const dir = mkdtempSync(joinPath(tmpdir(), 'gptrev-empty-'));
  const g = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  g(['init', '-q', '-b', 'master']);
  g(['config', 'user.email', 'f@x']);
  g(['config', 'user.name', 'f']);
  writeFileSync(joinPath(dir, 'README.md'), 'fixture\n');
  g(['add', '-A']);
  g(['commit', '-qm', 'fixture']);
  g(['update-ref', 'refs/remotes/origin/master', 'HEAD']);
  return dir;
}

// A repo reproducing the plan-3213 misfire end to end: a base commit, a branch off it, a
// STRANGER session landing a commit on origin/master in the meantime, then a rebase of the
// branch onto the advanced origin/master — which rewrites the branch's own commit sha and
// leaves the OLD merge-base sha (staleBase) resolvable as a real ancestor of the now-advanced
// origin/master. A --range built from staleBase..(post-rebase HEAD) is exactly the range a
// session would have hand-copied before the rebase, and it silently spans the stranger's
// landed commit too.
// The shared prefix of both landed-range fixtures: a base commit that origin/master points at,
// a feature branch with one commit of its own, and then a STRANGER landing a commit on master
// and advancing origin/master past the branch point. Where the two fixtures diverge is what
// happens next — see their own comments.
function divergedFixtureBase(prefix) {
  const dir = mkdtempSync(joinPath(tmpdir(), prefix));
  const g = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  g(['init', '-q', '-b', 'master']);
  g(['config', 'user.email', 'f@x']);
  g(['config', 'user.name', 'f']);
  writeFileSync(joinPath(dir, 'README.md'), 'fixture\n');
  g(['add', '-A']);
  g(['commit', '-qm', 'base']);
  const staleBase = g(['rev-parse', 'HEAD']).trim();
  g(['update-ref', 'refs/remotes/origin/master', 'HEAD']);

  g(['checkout', '-qb', 'feature']);
  writeFileSync(joinPath(dir, 'feature.txt'), 'my own change\n');
  g(['add', '-A']);
  g(['commit', '-qm', 'my own change']);

  // Another session lands work on master in the meantime.
  g(['checkout', '-q', 'master']);
  writeFileSync(joinPath(dir, 'stranger.txt'), 'landed by someone else\n');
  g(['add', '-A']);
  g(['commit', '-qm', 'stranger landed work']);
  g(['update-ref', 'refs/remotes/origin/master', 'HEAD']);
  g(['checkout', '-q', 'feature']);
  return { dir, g, staleBase };
}

function landedRangeRepo() {
  const { dir, g, staleBase } = divergedFixtureBase('gptrev-landed-');
  // Rebase the feature branch onto the advanced master — REWRITES the feature commit's sha,
  // leaving staleBase resolvable only as an ancestor of the now-advanced origin/master.
  g(['rebase', '-q', 'master']);
  const headSha = g(['rev-parse', 'HEAD']).trim();
  return { dir, staleBase, headSha };
}

// Never a real codex install/network call: this repo carries no CODEX_LOGIN_B64, so
// ensureCodexBootstrap() no-ops and a missing `codex` binary fails fast as ENOENT (`spawn:`
// prefixed, exit 2) — the point of these tests is the GUARD, not the finder transport past it.
function envWithoutCodexAuth() {
  const { CODEX_LOGIN_B64, ...rest } = process.env;
  return rest;
}

// A real temp repo with one file to KEEP, one to drop via --exclude-paths, and one .jsonl file
// (a DEFAULT_DATA_EXCLUDE_GLOBS member) to prove the auto-budget layer actually changes what's
// in the patch, not just its own metadata.
function pathScopeRepo() {
  const dir = mkdtempSync(joinPath(tmpdir(), 'gptrev-scope-'));
  const g = (args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  g(['init', '-q', '-b', 'master']);
  g(['config', 'user.email', 'f@x']);
  g(['config', 'user.name', 'f']);
  mkdirSync(joinPath(dir, 'scripts'), { recursive: true });
  writeFileSync(joinPath(dir, 'scripts', 'keep.mjs'), 'export const a = 1;\n');
  g(['add', '-A']);
  g(['commit', '-qm', 'base']);
  g(['update-ref', 'refs/remotes/origin/master', 'HEAD']);
  mkdirSync(joinPath(dir, 'notes'), { recursive: true });
  writeFileSync(joinPath(dir, 'notes', 'drop-me.txt'), 'excluded by --exclude-paths\n');
  writeFileSync(joinPath(dir, 'scripts', 'keep.mjs'), 'export const a = 2;\n');
  writeFileSync(joinPath(dir, 'telemetry.jsonl'), '{"event":"x"}\n');
  g(['add', '-A']);
  g(['commit', '-qm', 'change']);
  return dir;
}

export {
  mkdtempSync,
  GPT_REVIEW_PATH,
  launchCapRepo,
  emptyRangeRepo,
  divergedFixtureBase,
  landedRangeRepo,
  envWithoutCodexAuth,
  pathScopeRepo,
};
