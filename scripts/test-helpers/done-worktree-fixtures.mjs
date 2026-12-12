// Shared fixtures for the paired and daily-only test siblings (plan 5687).

import { execFileSync } from 'node:child_process';
import { scrubGitRepoSelectors } from '../coord/child-env.mjs';
scrubGitRepoSelectors();
import { join } from 'node:path';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { initialQueueDoc } from '../coord/landing-queue-lib.mjs';
import { BOARD_START, BOARD_END } from '../coord/board-lib.mjs';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

const BATCH_PLAN_BODY = (title) =>
  `> 🟩 **SEED-WRITE: NO** — test.\n\n**Status:** 📋 READY — opened 2026-07-03.\n\n# ${title}\n`;

// ── plan 1364 review R1 (F2, CONFIRMED): boardRemoveIdempotentBatch — a real board.mjs
// ── subprocess fixture (bare origin + one clone, mirroring landing-queue.test.mjs's
// ── makeOriginAndClones pattern), because the bug is specifically in what a REAL board.mjs
// ── invocation throws for a single-slug `remove` vs a multi-slug one — a DRY trace can't
// ── exercise it (node() never spawns the real subprocess under --dry-run).

function makeBoardOriginAndClone() {
  const root = mkdtempSync(join(tmpdir(), 'dw-board-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const clone = join(root, 'clone');
  execFileSync('git', ['clone', '-q', origin, clone]);
  execFileSync('git', ['-C', clone, 'config', 'user.email', 't@t.t']);
  execFileSync('git', ['-C', clone, 'config', 'user.name', 't']);
  execFileSync('git', ['-C', clone, 'config', 'commit.gpgsign', 'false']);
  const boardDoc = [
    '# Handoff board',
    '',
    '<!-- BOARD-START -->',
    '| Worktree | Branch tip | State | Plan/claim | Last touched | Resume |',
    '| --- | --- | --- | --- | --- | --- |',
    '<!-- BOARD-END -->',
    '',
  ].join('\n');
  writeFileSync(join(clone, 'handoff-board.md'), boardDoc);
  // plan 989: ignore .claude/ (the pre-5400 coord checkout's home) so a `git add -A` here never sweeps it.
  writeFileSync(join(clone, '.gitignore'), '.claude/\n');
  execFileSync('git', ['-C', clone, 'add', '-A']);
  execFileSync('git', ['-C', clone, 'commit', '-qm', 'init']);
  execFileSync('git', ['-C', clone, 'push', '-q', 'origin', 'master']);
  return { root, origin, clone, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// COORD_MAIN_DIR makes resolveMain() (called by the REAL `node scripts/board.mjs` child
// process boardRemoveIdempotentBatch spawns) target the fixture clone instead of this
// worktree's real main checkout — the same override done-worktree's own close-out uses for
// its ephemeral finish worktree (plan 971).
function withCoordMainDir(dir, fn) {
  const saved = process.env.COORD_MAIN_DIR;
  process.env.COORD_MAIN_DIR = dir;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.COORD_MAIN_DIR;
    else process.env.COORD_MAIN_DIR = saved;
  }
}

// ── plan 1508: verifyCloseOutOnOrigin — the origin-truth check that closes the plan-1384 drift
// ── class (SUCCESS/closedOut:true reported while a board-row-removal push never reached origin).
// ── Real-git-fixture tests: a bare origin + one clone playing MAIN, seeded with a board row +
// ── plan file exactly as a pre-close-out land would find them, mirroring makeBoardOriginAndClone.

function makeCloseOutVerifyRepo() {
  const root = mkdtempSync(join(tmpdir(), 'dw-verify-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const main = join(root, 'main');
  execFileSync('git', ['clone', '-q', origin, main]);
  execFileSync('git', ['-C', main, 'config', 'user.email', 't@t.t']);
  execFileSync('git', ['-C', main, 'config', 'user.name', 't']);
  execFileSync('git', ['-C', main, 'config', 'commit.gpgsign', 'false']);
  const boardDoc = [
    '# Handoff board',
    '',
    '<!-- BOARD-START -->',
    '| Worktree | Branch tip | State | Plan/claim | Last touched | Resume |',
    '| --- | --- | --- | --- | --- | --- |',
    '| 1508-test-plan | `abc1234` | 🔄 ACTIVE | in-progress/1508-test-plan.md | 2026-07-07 | — |',
    '<!-- BOARD-END -->',
    '',
  ].join('\n');
  writeFileSync(join(main, 'handoff-board.md'), boardDoc);
  writeFileSync(join(main, 'coord.config.json'), JSON.stringify({ handoffLayout: 'sessions' }));
  mkdirSync(join(main, 'docs/superpowers/plans/in-progress'), { recursive: true });
  // plan 1452: `git mv` does NOT create the destination directory (a rename() failure on
  // Windows) — pre-create archive/ on disk (it stays untracked/empty until the first mv
  // commits into it, same as the archiveBatchMembers happy-path fixture above).
  mkdirSync(join(main, 'docs/superpowers/plans/archive'), { recursive: true });
  writeFileSync(
    join(main, 'docs/superpowers/plans/in-progress/1508-test-plan.md'),
    '# 1508 test plan\n',
  );
  execFileSync('git', ['-C', main, 'add', '-A']);
  execFileSync('git', ['-C', main, 'commit', '-qm', 'init']);
  execFileSync('git', ['-C', main, 'push', '-q', 'origin', 'master']);
  return { root, origin, main, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// ── plan 3375: resumable close-out — origin-only fact gathering + the teardown clears ────────
// Idiom 2 (the verifyCloseOutOnOrigin idiom): hand-build origin into the exact post-kill state a
// platform-killed land leaves behind, then call the real functions against it. The four kill
// boundaries the plan names are asserted here at the FACT level (what a fresh session can see of
// each) and, for the two boundaries that need no coord machinery, end-to-end through
// runFinishCloseOut. The DECISION each fact-set produces is asserted exhaustively — all four
// boundaries, the no-op, and every refusal — in done-worktree-lib.test.mjs.
//
// The fixture is deliberately a FRESH clone with no plan worktree registered except the one a
// given boundary still has: that is the whole point of the seam (a fresh cloud session's
// checkout cannot see the dead session's worktree, `.scratch/` sidecars, or in-memory state).
function makeFinishCloseOutRepo({ slug = '3375-test-plan', archived = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dw-finish-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const main = join(root, 'main');
  execFileSync('git', ['clone', '-q', origin, main]);
  const g = (...a) => execFileSync('git', ['-C', main, ...a], { encoding: 'utf8' });
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  g('config', 'commit.gpgsign', 'false');

  const folder = archived ? 'archive' : 'in-progress';
  const planDir = join(main, 'docs', 'superpowers', 'plans', folder);
  mkdirSync(planDir, { recursive: true });
  writeFileSync(join(planDir, `${slug}.md`), '---\nsummary: fixture\n---\n\n# fixture\n');
  // The two coord docs gatherCloseOutFacts reads at origin/master. Both deliberately EMPTY of
  // this slug, so the board/queue residues read `false` and the clears this fixture exercises
  // are exactly the teardown ones (no board.mjs / landing-queue.mjs subprocess in the loop).
  writeFileSync(
    join(main, 'handoff-board.md'),
    `# Board\n\n${BOARD_START}\n| Plan | State |\n| --- | --- |\n${BOARD_END}\n`,
  );
  writeFileSync(join(main, 'landing-queue.md'), initialQueueDoc());
  g('add', '-A');
  g('commit', '-qm', 'seed');
  g('push', '-q', 'origin', 'master');
  return {
    root,
    origin,
    main,
    slug,
    g,
    branch: `worktree-${slug}`,
    cleanup: () => {
      try {
        execFileSync('git', ['-C', main, 'worktree', 'prune']);
      } catch {
        /* best-effort */
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// Publish `worktree-<slug>` at the current master tip — i.e. a branch whose merge HAS landed
// (its tip is an ancestor of origin/master), which is the state every one of these kills is in.
function publishLandedBranch(f, { withWorktree = false } = {}) {
  f.g('branch', f.branch, 'master');
  f.g('push', '-q', 'origin', f.branch);
  f.g('fetch', '-q', 'origin');
  if (withWorktree) {
    const wt = join(f.root, 'wt');
    f.g('worktree', 'add', '-q', wt, f.branch);
    return wt;
  }
  return null;
}

const mkdtempSync = trackedMkdtempSync();

export {
  BATCH_PLAN_BODY,
  makeBoardOriginAndClone,
  withCoordMainDir,
  makeCloseOutVerifyRepo,
  makeFinishCloseOutRepo,
  publishLandedBranch,
  mkdtempSync,
};
