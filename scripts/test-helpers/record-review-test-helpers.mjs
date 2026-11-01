import { scrubGitRepoSelectors } from '../coord/child-env.mjs';
scrubGitRepoSelectors();
// Shared temp-repo fixtures for record-review's per-file budget split (plan 4603).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitIn, initRepo } from './git-fixture.mjs';
const SCRIPT = fileURLToPath(new URL('../record-review.mjs', import.meta.url));

export function makeFindingsRepo(slug, sessionBody = `# session\n\nclaim: ${'${slug}'}\n`) {
  const root = mkdtempSync(join(tmpdir(), 'record-review-findings-'));
  const g = (dir, ...args) => gitIn(dir)(...args);
  const mainDir = join(root, 'main');
  mkdirSync(mainDir);
  initRepo(mainDir);
  writeFileSync(
    join(mainDir, 'coord.config.json'),
    '{"handoffLayout":"sessions","handoffDir":"docs/handoff"}\n',
  );
  const sf = `docs/handoff/sessions/2026-06-30-session-1205.md`;
  mkdirSync(dirname(join(mainDir, sf)), { recursive: true });
  writeFileSync(join(mainDir, sf), sessionBody.replace('${slug}', slug));
  g(mainDir, 'add', '-A');
  g(mainDir, 'commit', '-qm', 'init main + session');
  const wtDir = join(root, 'wt');
  g(mainDir, 'worktree', 'add', '-q', wtDir, '-b', `worktree-${slug}`);
  writeFileSync(join(wtDir, 'g.txt'), 'b\n');
  g(wtDir, 'add', 'g.txt');
  g(wtDir, 'commit', '-qm', 'branch work');
  return {
    root,
    mainDir,
    wtDir,
    sf,
    g,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function runRecordCli(script, cwd, args) {
  return execFileSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, COORD_MAIN_DIR: '' },
  });
}

export const runRR = (cwd, args) => runRecordCli(SCRIPT, cwd, args);

// plan 1286: origin-backed variant of makeFindingsRepo — the ROUTED default path lands via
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

export function makeRepoForRepin(slug, { sessions = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'record-review-repin-'));
  const g = (dir, ...args) => gitIn(dir)(...args);
  const bare = join(root, 'origin.git');
  mkdirSync(bare);
  initRepo(bare, { bare: true });
  const mainDir = join(root, 'main');
  mkdirSync(mainDir);
  initRepo(mainDir);
  writeFileSync(
    join(mainDir, 'coord.config.json'),
    '{"handoffLayout":"sessions","handoffDir":"docs/handoff"}\n',
  );
  const entries = sessions || {
    'docs/handoff/sessions/2026-07-09-session-1.md': `# Session 1\n\nClaimed ${slug}.\n`,
  };
  const sf = Object.keys(entries)[0];
  for (const [rel, content] of Object.entries(entries)) {
    mkdirSync(dirname(join(mainDir, rel)), { recursive: true });
    writeFileSync(join(mainDir, rel), content);
  }
  writeFileSync(join(mainDir, 'shared.txt'), 'line\n');
  g(mainDir, 'add', '-A');
  g(mainDir, 'commit', '-qm', 'init');
  g(mainDir, 'remote', 'add', 'origin', bare);
  g(mainDir, 'push', '-qu', 'origin', 'master');
  const wtDir = join(root, 'wt');
  g(mainDir, 'worktree', 'add', '-q', wtDir, '-b', `worktree-${slug}`);
  writeFileSync(join(wtDir, 'feature.txt'), 'work\n');
  g(wtDir, 'add', 'feature.txt');
  g(wtDir, 'commit', '-qm', 'branch work');
  return {
    root,
    mainDir,
    wtDir,
    sf,
    g,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
