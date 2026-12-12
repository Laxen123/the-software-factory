import { scrubGitRepoSelectors } from '../coord/child-env.mjs';
scrubGitRepoSelectors();
// Shared temp-repo fixtures for record-review's per-file budget split (plan 4603), also used by the
// record-wiki / record-live-check / record-marker tests (makeOriginFindingsRepo, runRecordCli).
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitIn, initRepo } from './git-fixture.mjs';
import { makeBareOrigin, cloneOf } from './coord-git-fixtures.mjs';
import { readReviewRecord, REVIEWS_REF } from '../coord/review-record-store.mjs';
const SCRIPT = fileURLToPath(new URL('../record-review.mjs', import.meta.url));

export function runRecordCli(script, cwd, args) {
  return execFileSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, COORD_MAIN_DIR: '' },
  });
}

// plan 1286: an origin-backed sessions-layout fixture — the ROUTED default path lands via
// the coord-checkout + push, so it needs a real origin (the sessions layout is pushed there).
export function makeOriginFindingsRepo(
  slug,
  {
    sessionFile = 'docs/handoff/sessions/2026-07-02-session-1286.md',
    extraFiles = { main: {}, worktree: { 'g.txt': 'b\n' } },
    tmpPrefix = 'record-review-routed-',
    gitignore = '.claude/\n',
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), tmpPrefix));
  const g = (dir, ...args) => gitIn(dir)(...args);
  const origin = join(root, 'origin.git');
  mkdirSync(origin);
  initRepo(origin, { bare: true });
  const mainDir = join(root, 'main');
  gitIn(root)('clone', '-q', '-c', 'core.autocrlf=false', origin, mainDir);
  writeFileSync(
    join(mainDir, 'coord.config.json'),
    '{"handoffLayout":"sessions","handoffDir":"docs/handoff"}\n',
  );
  if (gitignore !== null) writeFileSync(join(mainDir, '.gitignore'), gitignore);
  const sf = sessionFile;
  mkdirSync(dirname(join(mainDir, sf)), { recursive: true });
  writeFileSync(join(mainDir, sf), `# session\n\nclaim: ${slug}\n`);
  for (const [rel, content] of Object.entries(extraFiles.main || {})) {
    mkdirSync(dirname(join(mainDir, rel)), { recursive: true });
    writeFileSync(join(mainDir, rel), content);
  }
  g(mainDir, 'add', '-A');
  g(mainDir, 'commit', '-qm', 'init main + session');
  g(mainDir, 'push', '-q', 'origin', 'master');
  const wtDir = join(root, 'wt');
  g(mainDir, 'worktree', 'add', '-q', wtDir, '-b', `worktree-${slug}`);
  for (const [rel, content] of Object.entries(extraFiles.worktree || {})) {
    mkdirSync(dirname(join(wtDir, rel)), { recursive: true });
    writeFileSync(join(wtDir, rel), content);
    g(wtDir, 'add', rel);
  }
  g(wtDir, 'commit', '-qm', 'branch work');
  return {
    root,
    origin,
    mainDir,
    wtDir,
    sf,
    g,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// plan 5742 B1: the review-family fixture. record-review writes ONE place now, the plan's review
// record on `refs/heads/coord/reviews`, so the fixture is a real bare origin (makeBareOrigin), its
// work clone as MAIN (on master), and a `worktree-<slug>` worktree one reviewable commit ahead.
// No session entry: the review family no longer reads or writes one. `mainFiles` are committed to
// master and pushed before the worktree is cut; `worktreeFiles` form the branch's one commit.
export function makeReviewStoreRepo(
  slug,
  { mainFiles = {}, worktreeFiles = { 'scripts/feature.mjs': 'export const feature = 1;\n' } } = {},
) {
  const o = makeBareOrigin();
  const root = dirname(o.origin);
  const g = (dir, ...args) => gitIn(dir)(...args);
  const mainDir = o.dir;
  if (Object.keys(mainFiles).length) {
    for (const [rel, content] of Object.entries(mainFiles)) {
      mkdirSync(dirname(join(mainDir, rel)), { recursive: true });
      writeFileSync(join(mainDir, rel), content);
    }
    g(mainDir, 'add', '-A');
    g(mainDir, 'commit', '-qm', 'main fixture files');
    g(mainDir, 'push', '-q', 'origin', 'master');
  }
  const wtDir = join(root, 'wt');
  g(mainDir, 'worktree', 'add', '-q', wtDir, '-b', `worktree-${slug}`);
  g(wtDir, 'config', 'user.email', 'wt@t.t');
  g(wtDir, 'config', 'user.name', 'wt');
  const commitWt = (files, msg = 'branch work') => {
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(wtDir, rel)), { recursive: true });
      writeFileSync(join(wtDir, rel), content);
    }
    g(wtDir, 'add', '-A');
    g(wtDir, 'commit', '-qm', msg);
    return g(wtDir, 'rev-parse', 'HEAD').trim();
  };
  commitWt(worktreeFiles);
  // The stored record as a fresh clone of origin reads it — never MAIN's own refs.
  const stored = (planId) => readReviewRecord(cloneOf(o.origin), planId).record;
  const reviewsTip = () =>
    execFileSync(
      'git',
      ['--git-dir', o.origin, 'for-each-ref', '--format=%(objectname)', REVIEWS_REF],
      {
        encoding: 'utf8',
      },
    ).trim();
  return {
    root,
    origin: o.origin,
    mainDir,
    wtDir,
    g,
    commitWt,
    stored,
    reviewsTip,
    cleanup: o.cleanup,
  };
}

// Run record-review from `cwd` and capture everything; never throws on a non-zero exit.
export function runRRCapture(cwd, args, env = {}) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, COORD_MAIN_DIR: '', ...env },
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}
