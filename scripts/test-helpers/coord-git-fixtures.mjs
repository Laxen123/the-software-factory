// Plan 5687: shared fixtures for coord-git.test.mjs and its slow sibling.
import { execFileSync } from 'node:child_process';
import { scrubGitRepoSelectors } from '../coord/child-env.mjs';
scrubGitRepoSelectors();
import {
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  utimesSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { ensureSparseCheckout } from '../coord/coord-git.mjs';
import { trackedMkdtempSync } from './tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const COORD_CHECKOUT_EXCLUDED_TOP_LEVEL = ['backend', 'frontend'];

const PLAN_WORKTREE_EXCLUDED_PATHS = [
  'backend/data/data-pipeline/render-store',
  'backend/data/data-pipeline/render-archive',
  'backend/data/data-pipeline/render-fingerprints',
  'backend/data/data-pipeline/batches',
  'backend/data/data-pipeline/prompt-bench',
  'backend/data/data-pipeline/llm-runs',
  'backend/data/data-pipeline/page-extractions',
];

// Backdate a file's mtime so it reads as `ageMs` old (for the stale-lock tests).
function ageFile(path, ageMs) {
  const when = (Date.now() - ageMs) / 1000; // utimesSync takes seconds
  utimesSync(path, when, when);
}

// --- real-git temp-repo harness (used by the lock-retry tests) ----------------
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'coord-git-test-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('init', '-q');
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  writeFileSync(join(dir, 'f.txt'), 'one\n');
  g('add', 'f.txt');
  g('commit', '-qm', 'init');
  return { dir, g, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// --- coordWrite (the single sanctioned shared-doc write path, plan 421) --------
// Bare origin + a working clone (`dir`) seeded with a master branch, plus a
// `cloneOf(origin)` helper for simulating a parallel session. The sibling clones
// live under the same root so makeBareOrigin's cleanup removes them too.
function makeBareOrigin() {
  const root = mkdtempSync(join(tmpdir(), 'coord-write-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const dir = join(root, 'work');
  execFileSync('git', ['clone', '-q', origin, dir]);
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('config', 'user.email', 'work@t.t');
  g('config', 'user.name', 'work');
  writeFileSync(join(dir, 'base.txt'), 'base\n');
  g('add', 'base.txt');
  g('commit', '-qm', 'base');
  g('push', '-q', 'origin', 'master');
  g('branch', '--set-upstream-to=origin/master', 'master');
  return { dir, origin, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function cloneOf(origin) {
  const dir = mkdtempSync(join(dirname(origin), 'sib-'));
  execFileSync('git', ['clone', '-q', origin, dir]);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'sib@t.t']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'sib']);
  return dir;
}

// --- plan 5400 Phase 1: publishToRef / publishToMaster (object-level publish) --------------
// Each case runs against makeBareOrigin's real bare origin + clone. The clone's working tree and
// index are snapshotted around every publish: the primitive may only write objects and refs.
function treeSnapshot(dir) {
  const idx = execFileSync('git', ['-C', dir, 'rev-parse', '--git-path', 'index'], {
    encoding: 'utf8',
  }).trim();
  const idxAbs = idx.match(/^([A-Za-z]:|\/)/) ? idx : join(dir, idx);
  return {
    status: execFileSync(
      'git',
      ['--no-optional-locks', '-C', dir, 'status', '--porcelain', '--untracked-files=all'],
      {
        encoding: 'utf8',
      },
    ),
    head: execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }),
    index: readFileSync(idxAbs).toString('base64'),
    indexMtime: statSync(idxAbs).mtimeMs,
  };
}

const originTip = (origin) =>
  execFileSync('git', ['--git-dir', origin, 'rev-parse', 'master'], { encoding: 'utf8' }).trim();

const originShow = (origin, p) =>
  execFileSync('git', ['--git-dir', origin, 'show', `master:${p}`], { encoding: 'utf8' });

const pubHeadOf = (dir) =>
  execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

function sibPush(origin, name, body) {
  const sib = cloneOf(origin);
  writeFileSync(join(sib, name), body);
  execFileSync('git', ['-C', sib, 'add', name]);
  execFileSync('git', ['-C', sib, 'commit', '-qm', `sib ${name}`]);
  execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
  return originTip(origin);
}

// --- plan 5400 Phase 2 step A: treeReaderAt + coordWrite (pure-blob coord write) ----------
function commitFiles(dir, files, msg = 'seed tree') {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', msg]);
  execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master']);
  return pubHeadOf(dir);
}

// ── plan 3802: the top-level coord cone ─────────────────────────────────────────────────────
// History: the retired `.claude/coord-worktree` materialised every tracked file (~119,700 in
// vetapp, of which backend/ + frontend/ are ~107,700) inside the coord lock, so plan 3802 coned it.
// These pin the cone's shape, its idempotency marker, and the runtime guard that keeps a coord
// write from targeting an excluded app tree.

// A repo shaped like vetapp: an origin, a main clone, and two "giant" app trees that the cone
// must exclude alongside the coordination trees it must keep.
function makeConeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'coord-cone-'));
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const main = join(root, 'main');
  const g = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'master', seed], { encoding: 'utf8' });
  g(seed, 'config', 'user.email', 't@t.t');
  g(seed, 'config', 'user.name', 'T');
  const put = (rel, body) => {
    mkdirSync(dirname(join(seed, rel)), { recursive: true });
    writeFileSync(join(seed, rel), body);
  };
  put('package.json', '{"name":"cone"}\n');
  // plan 4071 T2: coordWrite/cutWorktree resolve their exclude lists from
  // <root>/coord.config.json (empty core default) rather than a coord-git.mjs module constant, so
  // this synthetic repo needs its own copy — the SAME lists this test file loaded from the real
  // vetapp root — for the cone to apply here exactly as it did when the lists were literals. A
  // root-level file, so cone mode always materialises it (see topLevelSegment's comment above).
  put(
    'coord.config.json',
    `${JSON.stringify(
      {
        coordCheckoutExcludedTopLevel: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
        planWorktreeExcludedPaths: PLAN_WORKTREE_EXCLUDED_PATHS,
      },
      null,
      2,
    )}\n`,
  );
  put('docs/INDEX.md', '# index\n');
  put('docs/handoff/board.md', '# board\n');
  put('wiki/index.md', '# wiki\n');
  put('output/reports/r.md', '# report\n');
  for (let i = 0; i < 40; i++) put(`backend/data/f${i}.json`, `{"i":${i}}\n`);
  for (let i = 0; i < 10; i++) put(`frontend/src/c${i}.tsx`, `// ${i}\n`);
  g(seed, 'add', '-A');
  g(seed, 'commit', '-qm', 'seed');
  g(seed, 'remote', 'add', 'origin', origin);
  g(seed, 'push', '-q', 'origin', 'master');
  execFileSync('git', ['clone', '-q', origin, main], { encoding: 'utf8' });
  g(main, 'config', 'user.email', 't@t.t');
  g(main, 'config', 'user.name', 'T');
  g(main, 'config', 'extensions.worktreeConfig', 'true');
  mkdirSync(join(main, '.claude'), { recursive: true });
  return { root, main, g, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// plan 5400: the disposable coord checkout these cone cases used to run against is gone.
// The shared ensureSparseCheckout logic they pin (marker recompute, dense fallback, a contended
// disable) is exercised on a plain detached worktree coned with the same top-level rule, under a
// test marker name: cut with --no-checkout, coned, then populated, like a plan worktree.
const CONE_MARKER = 'test-cone-v1';

const coneApply = (dir, opts = {}) =>
  ensureSparseCheckout(dir, {
    excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
    markerName: CONE_MARKER,
    ...opts,
  });

function coneWorktree(repo) {
  const dir = join(repo.main, '.claude', 'cone-wt');
  if (!existsSync(dir)) {
    repo.g(repo.main, 'worktree', 'add', '-q', '--no-checkout', '--detach', dir, 'origin/master');
    coneApply(dir);
    repo.g(dir, 'checkout', '-q');
    return dir;
  }
  // a later call: catch up with origin the way a re-cut tree would (fetch, re-cone, reset)
  repo.g(repo.main, 'fetch', '-q', 'origin', 'master');
  coneApply(dir);
  repo.g(dir, 'reset', '-q', '--hard', 'origin/master');
  return dir;
}

// ── plan 3956: one cone computation for every coned tree (plan worktrees, the land finish tree) ──

// A tree with the real shape the plan-worktree cone has to handle: the excluded path is TWO levels
// down, with files and sibling directories at every ancestor level.
function makeNestedConeRepo() {
  const repo = makeConeRepo();
  const seed = join(repo.root, 'seed');
  const put = (rel, body) => {
    mkdirSync(dirname(join(seed, rel)), { recursive: true });
    writeFileSync(join(seed, rel), body);
  };
  put('backend/package.json', '{"name":"backend"}\n');
  put('backend/src/index.ts', '// src\n');
  put('backend/data/README.md', '# data\n');
  put('backend/data/other-study/rows.json', '[]\n');
  for (let i = 0; i < 30; i++) put(`backend/data/data-pipeline/render-store/r${i}.json`, `{}\n`);
  put('backend/data/data-pipeline/observations/o.jsonl', '{}\n');
  repo.g(seed, 'add', '-A');
  repo.g(seed, 'commit', '-qm', 'nested');
  repo.g(seed, 'push', '-q', 'origin', 'master');
  repo.g(repo.main, 'fetch', '-q', 'origin');
  repo.g(repo.main, 'merge', '-q', '--ff-only', 'origin/master');
  return repo;
}

export {
  mkdtempSync,
  COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
  PLAN_WORKTREE_EXCLUDED_PATHS,
  ageFile,
  makeRepo,
  makeBareOrigin,
  cloneOf,
  treeSnapshot,
  originTip,
  originShow,
  pubHeadOf,
  sibPush,
  commitFiles,
  makeConeRepo,
  CONE_MARKER,
  coneApply,
  coneWorktree,
  makeNestedConeRepo,
};
