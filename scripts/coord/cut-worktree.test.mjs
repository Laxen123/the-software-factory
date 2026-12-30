import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/cut-worktree.test.mjs — plan 871: a worktree must be cut off the FRESH origin tip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  mkdirSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  cutWorktree as realCutWorktree,
  branchFor,
  worktreePathFor,
  planWorktreeMode,
  resolvePlanForSlug,
  widenWorktree,
  narrowWorktree,
  DENSE_CATEGORIES,
  denseBodyTermsFor,
  loadReplaceRules,
} from './cut-worktree.mjs';
import { PLAN_SPARSE_MARKER, ensurePlanSparseCheckout } from './coord-git.mjs';
import { claimRef } from './coord-refs.mjs';
import { COORD_IDENTITY_ENV_NAMES } from './coord-session-id.mjs';
import { MUTATION_BANNER_LABEL } from './build-index-lib.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
// Plan 6099: a real cut ends by starting a DETACHED reap sweep whose cwd is the main checkout,
// which on Windows holds the temp repo open past the test's cleanup. These fixtures never
// test the reaper, so every cut here stubs it unless the test passes its own `reap`.
const cutWorktree = (mainDir, slug, opts = {}) =>
  realCutWorktree(mainDir, slug, { reap: () => {}, ...opts });
// These fixtures own their claims; never inherit a real host's conflicting session identities.
for (const name of COORD_IDENTITY_ENV_NAMES) delete process.env[name];
// plan 4071 T2: PLAN_WORKTREE_EXCLUDED_PATHS / DENSE_BODY_TERMS are no longer coord-git.mjs /
// cut-worktree.mjs module constants -- they are coord.config.json's `planWorktreeExcludedPaths`
// key (empty core default) and a function of that list. plan 3958: this module ships as-is into
// the public coord-kit, so a shipped core test must not pin THIS repo's real coord.config.json
// value — PLAN_WORKTREE_EXCLUDED_PATHS below is a fixed, portable fixture (today's real vetapp
// value, kept as a snapshot, same technique as coord-git.test.mjs's
// COORD_CHECKOUT_EXCLUDED_TOP_LEVEL) and `makeSparseOrigin()`'s synthetic fixture writes the SAME
// constant into its own coord.config.json so `cutWorktree`'s self-resolution (from the mainDir it
// already receives) sees the identical list.
const PLAN_WORKTREE_EXCLUDED_PATHS = [
  'backend/data/data-pipeline/fetch-store',
  'backend/data/data-pipeline/render-archive',
  'backend/data/data-pipeline/render-fingerprints',
  'backend/data/data-pipeline/batches',
  'backend/data/data-pipeline/prompt-bench',
  'backend/data/data-pipeline/llm-runs',
  'backend/data/data-pipeline/page-extractions',
];
const DENSE_BODY_TERMS = denseBodyTermsFor(PLAN_WORKTREE_EXCLUDED_PATHS);
// plan 3958: same rationale as build-index-lib.test.mjs's own `sw()` — MUTATION_BANNER_LABEL is
// the kit's neutral 'DATA-WRITE' default there, not vetapp's real 'SEED-WRITE' row, and is the
// IDENTITY function on vetapp itself (where the label really is 'SEED-WRITE').
const sw = (s) => s.replaceAll('SEED-WRITE', MUTATION_BANNER_LABEL);

// plan 338: git leaks GIT_DIR/GIT_WORK_TREE/… into the test process, overriding `git -C`.
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

test('branchFor / worktreePathFor follow the vetapp naming convention', () => {
  assert.equal(branchFor('871-Infra-foo'), 'worktree-871-Infra-foo');
  assert.equal(worktreePathFor('871-Infra-foo'), '.claude/worktrees/871-Infra-foo');
});

// plan 909: worktreePathFor truncates the directory slug to ≤40 chars when the
// full slug exceeds 40, to avoid Windows MAX_PATH (260) overflows in Turbopack
// build artifacts. The BRANCH stays `worktree-<full-slug>` — the spine resolves
// by branch name first, so a short dir is invisible to done-worktree.
test('worktreePathFor: short slugs (≤40 chars) are unchanged', () => {
  const exactly40 = '903-DQ-halsokontroll-lowconf-variant-dis'; // exactly 40 chars
  assert.equal(exactly40.length, 40);
  assert.equal(worktreePathFor(exactly40), `.claude/worktrees/${exactly40}`);
  assert.equal(worktreePathFor('909-Infra-foo'), '.claude/worktrees/909-Infra-foo');
});

test('worktreePathFor: long slugs (>40 chars) are truncated to 40 chars in the dir', () => {
  const long71 = '903-DQ-halsokontroll-lowconf-variant-display-floor-and-misextract-sweep';
  assert.equal(long71.length, 71);
  // plan 1286: trailing hyphens left by a mid-word clip are trimmed (a `…-heal-and-` dir
  // name broke the 1286 pickup's first cd) — the expectation is slice-then-trim.
  const expected = `.claude/worktrees/${long71.slice(0, 40).replace(/-+$/, '')}`;
  assert.equal(worktreePathFor(long71), expected);
  // The plan-909 own slug (57 chars) is also truncated
  const slug909 = '909-Infra-done-worktree-build-preflight-maxpath-long-slug';
  assert.equal(slug909.length, 57);
  assert.equal(
    worktreePathFor(slug909),
    `.claude/worktrees/${slug909.slice(0, 40).replace(/-+$/, '')}`,
  );
});

test('worktreePathFor: a clip ending mid-hyphen carries no trailing dash (plan 1286)', () => {
  // The 40-char slice of this slug ends in "-"; the dir name must not.
  const slug = '1286-Infra-main-checkout-mutex-heal-and-coord-write-isolation';
  const p = worktreePathFor(slug);
  assert.ok(!p.endsWith('-'), `no trailing hyphen: ${p}`);
  assert.equal(p, '.claude/worktrees/1286-Infra-main-checkout-mutex-heal-and');
});

test('worktreePathFor: truncation keeps plan ID prefix — uniqueness preserved', () => {
  const slug = '903-DQ-halsokontroll-lowconf-variant-display-floor-and-misextract-sweep';
  const dir = worktreePathFor(slug).replace('.claude/worktrees/', '');
  assert.ok(dir.startsWith('903-'), 'plan ID is preserved in truncated dir');
});

test('cutWorktree with a long slug: dir is truncated but branch keeps the full slug', () => {
  const longSlug = '903-DQ-halsokontroll-lowconf-variant-display-floor-and-misextract-sweep';
  const calls = [];
  const r = cutWorktree('/main', longSlug, {
    run: (args) => {
      calls.push(args);
      return '';
    },
    push: false,
    installDeps: false,
  });
  // branch name must be the FULL slug
  assert.equal(r.branch, `worktree-${longSlug}`);
  // worktree PATH must use the TRUNCATED dir (first 40 chars)
  assert.equal(r.worktreePath, `.claude/worktrees/${longSlug.slice(0, 40)}`);
  // git worktree add must use the truncated path but the full branch name
  // call shape: ['worktree', 'add', '-b', <branch>, <path>, 'origin/master']
  const addCall = calls.find((a) => a[0] === 'worktree');
  assert.equal(addCall[3], `worktree-${longSlug}`, 'branch arg is the full slug');
  assert.equal(addCall[4], `.claude/worktrees/${longSlug.slice(0, 40)}`, 'path arg is truncated');
});

test('cutWorktree FETCHES before adding, cuts from origin/master, then pushes (order + args)', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    return '';
  };
  const r = cutWorktree('/main', 'abc', { run, installDeps: false });

  // 1. fetch must come first
  assert.deepEqual(calls[0], ['fetch', 'origin', 'master'], 'fetch is the first git op');
  // 2. the add must reference origin/master (the fresh remote-tracking ref), not local master
  assert.deepEqual(calls[1], [
    'worktree',
    'add',
    '-b',
    'worktree-abc',
    '.claude/worktrees/abc',
    'origin/master',
  ]);
  // 3. publish the empty branch
  assert.deepEqual(calls[5], ['push', '-u', 'origin', 'worktree-abc']);
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[2], ['config', '--get', 'extensions.worktreeConfig']);
  assert.deepEqual(r, {
    branch: 'worktree-abc',
    worktreePath: '.claude/worktrees/abc',
    depsInstalled: false,
    // plan 3956: a mocked run with no resolvePlan resolves no plan file → DENSE by rule.
    sparse: false,
    modeRule: 'plan file not resolved (batch slug or non-plan worktree)',
    // plan 5741 task 3: a mocked fresh cut with no claim seam holds no claim.
    claims: [],
  });
});

test('cutWorktree --no-push omits the publish step but still fetches first', () => {
  const calls = [];
  cutWorktree('/main', 'abc', { run: (a) => calls.push(a), push: false, installDeps: false });
  assert.deepEqual(calls[0], ['fetch', 'origin', 'master']);
  assert.equal(calls.length, 5, 'fetch + add + extension check/enable + shield — no push');
});

test('4876 cutWorktree warns and continues when the core.bare shield write fails', (t) => {
  const main = resolve('/main');
  const warnings = [];
  t.mock.method(console, 'error', (message) => warnings.push(message));
  const result = cutWorktree(main, 'abc', {
    run: (args) => {
      if (args.includes('--worktree')) throw new Error('shield write refused');
      return '';
    },
    push: false,
    installDeps: false,
  });
  assert.equal(result.branch, 'worktree-abc');
  assert.deepEqual(warnings, [
    `cut-worktree: ⚠️ core.bare shield not written for ${join(main, worktreePathFor('abc'))} (shield write refused); run node scripts/heal-main.mjs to add it`,
  ]);
});

test('cutWorktree throws without a slug', () => {
  assert.throws(() => cutWorktree('/main', '', { run: () => {} }), /slug/);
});

test('F-004 (plan 1313): cutWorktree REJECTS a slug outside the ASCII charset BEFORE touching git', () => {
  const calls = [];
  assert.throws(
    () => cutWorktree('/main', "869-UI-rec's-fix", { run: (a) => calls.push(a) }),
    /--slug/,
  );
  assert.deepEqual(calls, [], 'no git op ran — the guard fired before any exec()');
});

test('F-004 (plan 1313): cutWorktree REJECTS a non-ASCII/space slug too', () => {
  assert.throws(() => cutWorktree('/main', '869-UI-öäå plan', { run: () => {} }), /--slug/);
});

// plan 5958: a project's own regenerable paths reach the cut only as injected `replaceRules`
// (coord.config.json `worktreeReplaceRulesModule`). These neutral fixture rules stand in for
// one; with none injected the same paths refuse like any other ignored file.
const FIXTURE_REPLACE_RULES = Object.freeze({
  directories: Object.freeze([/^generated\/ranks\//]),
  files: Object.freeze([/^generated\/index\.json$/]),
  isDisposableCache: () => false,
});

test('plan 5958: loadReplaceRules loads a module inside scripts/ and refuses one a link takes outside', async () => {
  const root = mkdtempSync(join(tmpdir(), 'replace-rules-'));
  try {
    const rules =
      'export const regenerableIgnoredDirectories = [/^generated\\/ranks\\//];\n' +
      'export const regenerableIgnoredFiles = [];\n' +
      'export const isDisposableCache = () => false;\n';
    mkdirSync(join(root, 'repo', 'scripts', 'project'), { recursive: true });
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(root, 'repo', 'scripts', 'project', 'rules.mjs'), rules);
    writeFileSync(join(root, 'outside', 'rules.mjs'), rules);
    const repo = join(root, 'repo');
    const loaded = await loadReplaceRules(repo, 'scripts/project/rules.mjs');
    assert.ok(loaded.directories[0].test('generated/ranks/a.json'));
    // A name that merely starts with two dots is still inside scripts/ (review round 3).
    writeFileSync(join(repo, 'scripts', '..rules.mjs'), rules);
    assert.ok(await loadReplaceRules(repo, 'scripts/..rules.mjs'));
    // A global or sticky pattern carries lastIndex between test() calls: refused.
    for (const flag of ['g', 'y']) {
      writeFileSync(
        join(repo, 'scripts', `stateful-${flag}.mjs`),
        rules.replace('[/^generated\\/ranks\\//]', `[/^generated\\/ranks\\//${flag}]`),
      );
      await assert.rejects(
        loadReplaceRules(repo, `scripts/stateful-${flag}.mjs`),
        /must export regenerableIgnoredDirectories/,
        flag,
      );
    }
    symlinkSync(join(root, 'outside'), join(repo, 'scripts', 'linked'), 'junction');
    symlinkSync(
      join(root, 'outside', 'rules.mjs'),
      join(repo, 'scripts', 'project', 'file-link.mjs'),
    );
    for (const path of ['scripts/linked/rules.mjs', 'scripts/project/file-link.mjs'])
      await assert.rejects(
        loadReplaceRules(repo, path),
        new RegExp(`worktreeReplaceRulesModule "${path}" resolves outside scripts/`),
        path,
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- real-git: the cut sees a commit pushed to origin AFTER our last fetch (the staleness fix) ---
function makeOriginAndClones() {
  const root = mkdtempSync(join(tmpdir(), 'cut-wt-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const clone = (name) => {
    const dir = join(root, name);
    execFileSync('git', ['clone', '-q', origin, dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.email', `${name}@t.t`]);
    execFileSync('git', ['-C', dir, 'config', 'user.name', name]);
    execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false']);
    execFileSync('git', ['-C', dir, 'config', 'extensions.worktreeConfig', 'true']);
    return dir;
  };
  const commitPush = (dir, file, msg) => {
    writeFileSync(join(dir, file), `${msg}\n`);
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', msg]);
    execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master']);
  };
  const A = clone('A'); // our "main" checkout
  commitPush(A, 'base.txt', 'base');
  const B = clone('B'); // a parallel session
  return { root, A, B, commitPush, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('cutWorktree: a repo without worktreeConfig enables it and writes a shield', () => {
  const s = makeOriginAndClones();
  try {
    execFileSync('git', ['-C', s.A, 'config', '--unset', 'extensions.worktreeConfig']);
    cutWorktree(s.A, 'no-extension', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', 'no-extension');
    assert.ok(existsSync(join(wt, 'base.txt')), 'dense cut succeeds');
    assert.equal(
      execFileSync('git', ['-C', s.A, 'config', '--get', 'extensions.worktreeConfig'], {
        encoding: 'utf8',
      }).trim(),
      'true',
    );
    assert.equal(
      execFileSync('git', ['-C', wt, 'config', '--worktree', '--get', 'core.bare'], {
        encoding: 'utf8',
      }).trim(),
      'false',
    );
  } finally {
    s.cleanup();
  }
});

test('cutWorktree: new worktree includes a sibling commit that landed AFTER our clone went stale', () => {
  const s = makeOriginAndClones();
  try {
    // B (a parallel session) lands a new commit on origin. A's local origin/master is now STALE.
    s.commitPush(s.B, 'sibling.txt', 'sibling-landed');
    // Cut a worktree from A WITHOUT pushing (the bare origin has no extra branch to publish-test).
    cutWorktree(s.A, 'xyz', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', 'xyz');
    assert.equal(
      execFileSync('git', ['-C', wt, 'config', '--worktree', '--get', 'core.bare'], {
        encoding: 'utf8',
      }).trim(),
      'false',
    );
    assert.ok(existsSync(wt), 'worktree directory created');
    // The whole point: the cut fetched first, so the sibling's file is present on the new branch.
    assert.ok(
      existsSync(join(wt, 'sibling.txt')),
      "the worktree must include the sibling commit (cut off the FRESH origin tip, not A's stale ref)",
    );
  } finally {
    s.cleanup();
  }
});

// plan 985: the `.owner` marker (plan 958) is written at the worktree root, where the main
// repo's `.claude/worktrees/` gitignore does NOT cover it from inside the linked worktree.
// cut-worktree must add `.owner` to the worktree's effective exclude so done-worktree's
// preflight clean-check (`git -C <wtPath> status --porcelain`) does not trip on `?? .owner`.
test('cutWorktree: .owner exists AND the worktree is git-clean (preflight passes)', () => {
  const s = makeOriginAndClones();
  try {
    cutWorktree(s.A, 'owner-clean', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', 'owner-clean');
    // the marker is present...
    assert.ok(existsSync(join(wt, '.owner')), '.owner marker is written');
    // ...and yet `git status --porcelain` is empty — the marker is hidden via the exclude.
    const porcelain = execFileSync('git', ['-C', wt, 'status', '--porcelain'], {
      encoding: 'utf8',
    });
    assert.equal(porcelain.trim(), '', 'worktree is clean (no `?? .owner`)');
    // git agrees the path is ignored
    let ignored = false;
    try {
      execFileSync('git', ['-C', wt, 'check-ignore', '.owner'], { encoding: 'utf8' });
      ignored = true;
    } catch {
      ignored = false;
    }
    assert.ok(ignored, '.owner is ignored from inside the linked worktree');
    // the exclude is ANCHORED (`/.owner`): a NESTED `.owner` must still be trackable,
    // not shadowed repo-wide. (check-ignore matches the path string; the file need not exist.)
    let nestedIgnored = false;
    try {
      execFileSync('git', ['-C', wt, 'check-ignore', 'sub/.owner'], { encoding: 'utf8' });
      nestedIgnored = true;
    } catch {
      nestedIgnored = false;
    }
    assert.equal(
      nestedIgnored,
      false,
      'a nested `sub/.owner` is NOT shadowed by the anchored exclude',
    );
  } finally {
    s.cleanup();
  }
});

// plan 2465 review fix: a torn prior teardown leaves wtPath's admin dir REGISTERED
// (`.git/worktrees/<name>` present) even after its working directory is gone — `git
// worktree add` at the same path then refuses outright with "already registered
// worktree", regardless of any lock file inside the stale admin dir. The self-heal must
// actually clear the REGISTRATION (reclaimLandDirIfSafe), not just an index.lock, or this
// re-cut still fails exactly as before the heal existed.
test('cutWorktree: self-heals a torn prior teardown (registered-but-missing worktree dir) and re-cuts cleanly', () => {
  const s = makeOriginAndClones();
  try {
    cutWorktree(s.A, 'torn-slug', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', 'torn-slug');
    assert.ok(existsSync(wt), 'sanity: first cut created the worktree');
    // Simulate the torn teardown: the working directory is gone, but the admin
    // registration under .git/worktrees/ is NOT pruned (a killed teardown mid-removal).
    rmSync(wt, { recursive: true, force: true });
    const before = execFileSync('git', ['-C', s.A, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
    });
    assert.match(before, /torn-slug/, 'sanity: the dead registration is still present');
    // Without the plan-2465 heal this throws: "fatal: '<path>' is a missing but already
    // registered worktree; use 'add -f' to override, or 'prune' or 'remove' to clear".
    cutWorktree(s.A, 'torn-slug', { push: false, installDeps: false });
    assert.ok(existsSync(wt), 're-cut succeeds and recreates the worktree directory');
    const porcelain = execFileSync('git', ['-C', wt, 'status', '--porcelain'], {
      encoding: 'utf8',
    });
    assert.equal(porcelain.trim(), '', 're-cut worktree is clean');
  } finally {
    s.cleanup();
  }
});

// plan 2465 review fix: reclaimLandDirIfSafe must NEVER touch a registration for a
// DIFFERENT branch — only a torn remnant of the exact branch this cut is about to create
// is safe to reclaim. Two DIFFERENT plan slugs never share a branch name, so this is a
// structural (not merely incidental) safety property of the heal.
test('cutWorktree: never reclaims a registered worktree belonging to a DIFFERENT branch', () => {
  const s = makeOriginAndClones();
  try {
    // A live sibling worktree for an UNRELATED slug/branch.
    cutWorktree(s.A, 'sibling-slug', { push: false, installDeps: false });
    const siblingWt = join(s.A, '.claude', 'worktrees', 'sibling-slug');
    assert.ok(existsSync(siblingWt), 'sanity: the sibling worktree exists');
    // Cutting an UNRELATED slug must not disturb the sibling's live registration at all.
    cutWorktree(s.A, 'other-slug', { push: false, installDeps: false });
    assert.ok(existsSync(siblingWt), 'the sibling worktree is untouched by an unrelated cut');
    const porcelain = execFileSync('git', ['-C', siblingWt, 'status', '--porcelain'], {
      encoding: 'utf8',
    });
    assert.equal(porcelain.trim(), '', 'the sibling worktree is still clean and usable');
  } finally {
    s.cleanup();
  }
});

// plan 5870: exercise the real cut and reclaim through their public entry point.
test('plan 5870: an unregistered directory with personal files refuses and preserves them', () => {
  const s = makeOriginAndClones();
  try {
    const slug = 'orphan-personal';
    const wt = resolve(s.A, worktreePathFor(slug));
    const options = { push: false, installDeps: false, reap: () => {} };
    mkdirSync(join(wt, 'nested'), { recursive: true });
    writeFileSync(join(wt, 'notes.txt'), 'personal notes\n');
    assert.throws(
      () => cutWorktree(s.A, slug, options),
      /cannot replace worktree .*unregistered directory holds non-regenerable paths: notes\.txt/,
    );
    assert.equal(readFileSync(join(wt, 'notes.txt'), 'utf8'), 'personal notes\n');

    const files = ['notes.txt', 'nested/a.txt', 'nested/b.txt', 'nested/c.txt'];
    for (const file of files.slice(1)) writeFileSync(join(wt, file), 'keep me\n');
    assert.throws(
      () => cutWorktree(s.A, slug, options),
      (e) => {
        const listed = e.message.match(/non-regenerable paths: (.*?)\. Use --adopt/)[1].split(', ');
        assert.equal(listed.length, 3, 'the scan stops after three offenders');
        for (const path of listed) assert.ok(files.includes(path), path);
        assert.match(e.message, /Heartbeat re-cut/);
        return true;
      },
    );
    for (const file of files) assert.ok(existsSync(join(wt, file)), `${file} survives`);
    assert.equal(existsSync(join(wt, '.git')), false, 'no replacement was cut');
  } finally {
    s.cleanup();
  }
});

test('plan 5870: reclaims an unregistered directory with a stale git file and dependency tree', () => {
  const s = makeOriginAndClones();
  try {
    const slug = 'orphan-regenerable';
    const wt = resolve(s.A, worktreePathFor(slug));
    mkdirSync(join(wt, 'node_modules/package'), { recursive: true });
    mkdirSync(join(wt, 'empty/nested'), { recursive: true });
    writeFileSync(join(wt, '.git'), 'gitdir: /removed/worktree/admin\n');
    writeFileSync(join(wt, 'node_modules/package/index.js'), 'regenerable dependency\n');

    cutWorktree(s.A, slug, { push: false, installDeps: false, reap: () => {} });

    assert.equal(readFileSync(join(wt, 'base.txt'), 'utf8').trim(), 'base');
    assert.notEqual(readFileSync(join(wt, '.git'), 'utf8'), 'gitdir: /removed/worktree/admin\n');
    assert.equal(existsSync(join(wt, 'node_modules')), false);
    assert.equal(existsSync(join(wt, 'empty')), false);
    assert.equal(
      execFileSync('git', ['-C', wt, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
      branchFor(slug),
    );
  } finally {
    s.cleanup();
  }
});

// plan 6099: the cut never waits on the reaper. It starts the reaper once, last, after its own
// worktree exists on its branch; a cut that refuses earlier starts none.
test('plan 6099: the cut starts the reaper once, after its own worktree is made', () => {
  const s = makeOriginAndClones();
  try {
    const slug = 'reap-last';
    const wt = resolve(s.A, worktreePathFor(slug));
    const seen = [];
    cutWorktree(s.A, slug, {
      push: false,
      installDeps: false,
      reap: (dir) => {
        assert.equal(dir, s.A);
        seen.push(
          execFileSync('git', ['-C', wt, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
        );
      },
    });
    assert.deepEqual(
      seen,
      [branchFor(slug)],
      'one reap, with the new worktree already on its branch',
    );

    const refused = [];
    const blocked = resolve(s.A, worktreePathFor('reap-refused'));
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, 'notes.txt'), 'personal notes\n');
    assert.throws(
      () =>
        cutWorktree(s.A, 'reap-refused', {
          push: false,
          installDeps: false,
          reap: () => refused.push('reap'),
        }),
      /cannot replace worktree/,
    );
    assert.deepEqual(refused, [], 'a refused cut starts no reaper');
  } finally {
    s.cleanup();
  }
});

test('plan 5870: unregistered artifact names must have the regenerable entry type', () => {
  const s = makeOriginAndClones();
  try {
    const slug = 'orphan-artifact-types';
    const wt = resolve(s.A, worktreePathFor(slug));
    const options = {
      push: false,
      installDeps: false,
      reap: () => {},
      replaceRules: FIXTURE_REPLACE_RULES,
    };
    mkdirSync(join(wt, 'generated'), { recursive: true });
    const directoryNames = [
      'node_modules',
      'test-results',
      '.next',
      '.turbo',
      '__pycache__',
      '.pytest_cache',
      'generated/ranks',
      '.husky/_',
      '.scratch/gpt-review',
    ];
    for (const file of directoryNames) {
      mkdirSync(dirname(join(wt, file)), { recursive: true });
      writeFileSync(join(wt, file), 'personal file\n');
      assert.throws(
        () => cutWorktree(s.A, slug, options),
        (e) => {
          assert.ok(e.message.includes(`non-regenerable paths: ${file}. Use --adopt`));
          return true;
        },
      );
      assert.equal(readFileSync(join(wt, file), 'utf8'), 'personal file\n');
      assert.equal(existsSync(join(wt, '.git')), false, 'no replacement was cut');
      unlinkSync(join(wt, file));
    }
    for (const file of [
      '.owner',
      'build.tsbuildinfo',
      'next-env.d.ts',
      'generated/index.json',
      '.git',
    ]) {
      mkdirSync(join(wt, file), { recursive: true });
      writeFileSync(join(wt, file, 'notes.txt'), 'personal directory contents\n');
      assert.throws(
        () => cutWorktree(s.A, slug, options),
        (e) => {
          assert.ok(e.message.includes(`non-regenerable paths: ${file}/notes.txt. Use --adopt`));
          return true;
        },
      );
      assert.equal(
        readFileSync(join(wt, file, 'notes.txt'), 'utf8'),
        'personal directory contents\n',
      );
      rmSync(join(wt, file), { recursive: true });
    }
  } finally {
    s.cleanup();
  }
});

test('plan 5870: unregistered directory links are leaves and reclaim never follows them', () => {
  const s = makeOriginAndClones();
  try {
    const slug = 'orphan-links';
    const wt = resolve(s.A, worktreePathFor(slug));
    const external = join(s.root, 'personal');
    const options = { push: false, installDeps: false, reap: () => {} };
    mkdirSync(wt, { recursive: true });
    mkdirSync(external);
    writeFileSync(join(external, 'notes.txt'), 'external notes\n');
    // Junctions need no Windows symlink privilege; on POSIX this creates a directory symlink.
    for (const name of ['personal-link', '.git']) {
      const link = join(wt, name);
      symlinkSync(external, link, 'junction');
      assert.throws(
        () => cutWorktree(s.A, slug, options),
        (e) => {
          assert.ok(e.message.includes(`non-regenerable paths: ${name}. Use --adopt`));
          assert.doesNotMatch(e.message, /notes\.txt/, 'the link target was not walked');
          return true;
        },
      );
      unlinkSync(link);
    }
    symlinkSync(external, join(wt, 'node_modules'), 'junction');
    assert.throws(() => cutWorktree(s.A, slug, options), /non-regenerable paths: node_modules/);
    assert.equal(readFileSync(join(wt, 'node_modules/notes.txt'), 'utf8'), 'external notes\n');
    unlinkSync(join(wt, 'node_modules'));
    cutWorktree(s.A, slug, options);
    assert.equal(readFileSync(join(external, 'notes.txt'), 'utf8'), 'external notes\n');
    assert.equal(readFileSync(join(wt, 'base.txt'), 'utf8').trim(), 'base');
    assert.equal(existsSync(join(wt, 'node_modules')), false);
  } finally {
    s.cleanup();
  }
});

function makeHeartbeatCheckout(elsewhere, slug = 'spent-heartbeat') {
  const s = makeOriginAndClones();
  const g = (dir, ...args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const branch = branchFor(slug);
  const target = resolve(s.A, worktreePathFor(slug));
  const wt = elsewhere ? join(s.root, 'old-checkout') : target;
  g(s.A, 'worktree', 'add', '-b', branch, wt, 'origin/master');
  writeFileSync(
    join(wt, '.owner'),
    JSON.stringify({
      sessionUuid: 'foreign-holder-uuid',
      claims: [{ planId: '5870', sha: 'b'.repeat(40), sessionUuid: 'foreign-holder-uuid' }],
    }),
  );
  const options = { push: false, installDeps: false, reap: () => {} };
  return { ...s, g, slug, branch, wt, target, options };
}

for (const elsewhere of [false, true]) {
  for (const remoteExists of [false, true]) {
    test(`plan 5870: replaces a spent checkout with a foreign owner (elsewhere=${elsewhere}, remote=${remoteExists})`, () => {
      const s = makeHeartbeatCheckout(elsewhere, '5870-Coord-foreign-heartbeat');
      try {
        writeFileSync(join(s.wt, 'landed.txt'), 'landed heartbeat work\n');
        s.g(s.wt, 'add', 'landed.txt');
        s.g(s.wt, 'commit', '-qm', 'heartbeat work');
        s.g(s.wt, 'push', 'origin', 'HEAD:master');
        if (remoteExists) s.g(s.wt, 'push', 'origin', s.branch);
        // Advance master without updating A's tracking ref. The replacement must fetch it.
        s.g(s.B, 'pull', '--ff-only', 'origin', 'master');
        s.commitPush(s.B, 'next.txt', 'next heartbeat base');
        assert.notEqual(s.g(s.A, 'rev-parse', 'origin/master'), s.g(s.B, 'rev-parse', 'HEAD'));
        // The fixture deliberately leaves the root .owner unignored.
        assert.equal(s.g(s.wt, 'status', '--porcelain'), '?? .owner');

        cutWorktree(s.A, s.slug, {
          ...s.options,
          selfId: 'S-cut-test',
          planTextFn: () => SPECCED_TEXT,
          planStatusFn: (_dir, planId) => ({
            planId,
            held: true,
            youAreHolder: true,
            sha: WIN_SHA,
            holder: { sessionUuid: 'S-cut-test' },
          }),
          acquireAllFn: () => assert.fail('already-held claim needs no acquire'),
          releaseOwnFn: () => assert.fail('already-held claim must stay held'),
        });

        assert.equal(s.g(s.target, 'rev-parse', 'HEAD'), s.g(s.B, 'rev-parse', 'HEAD'));
        assert.equal(s.g(s.target, 'rev-parse', 'HEAD'), s.g(s.A, 'rev-parse', 'origin/master'));
        assert.equal(
          readFileSync(join(s.target, 'next.txt'), 'utf8').trim(),
          'next heartbeat base',
        );
        const owner = JSON.parse(readFileSync(join(s.target, '.owner'), 'utf8'));
        assert.equal(owner.sessionUuid, null, 'fresh creator-only owner is unbound');
        if (elsewhere)
          assert.equal(existsSync(s.wt), false, 'old registration elsewhere was reclaimed');
      } finally {
        s.cleanup();
      }
    });
  }

  for (const scenario of [
    'dirty',
    'untracked',
    'unmerged',
    'remote ahead',
    'nested owner',
    'no owner',
    'invalid owner',
    'invalid owner shape',
  ]) {
    test(`plan 5870: refuses ${scenario} without changing the checkout (elsewhere=${elsewhere})`, () => {
      const s = makeHeartbeatCheckout(elsewhere);
      try {
        let reason;
        if (scenario === 'dirty') {
          writeFileSync(join(s.wt, 'base.txt'), 'unfinished tracked edit\n');
          reason = /1 uncommitted\/untracked file\(s\)/;
        } else if (scenario === 'untracked' || scenario === 'nested owner') {
          if (scenario === 'nested owner') mkdirSync(join(s.wt, 'nested'));
          writeFileSync(
            join(s.wt, scenario === 'untracked' ? 'work.txt' : 'nested/.owner'),
            'keep me\n',
          );
          reason = /1 uncommitted\/untracked file\(s\)/;
        } else if (scenario === 'unmerged') {
          writeFileSync(join(s.wt, 'work.txt'), 'unlanded commit\n');
          s.g(s.wt, 'add', 'work.txt');
          s.g(s.wt, 'commit', '-qm', 'unmerged work');
          reason = /HEAD [a-f0-9]+ not in origin\/master/;
        } else if (scenario === 'no owner') {
          unlinkSync(join(s.wt, '.owner'));
          reason = /no readable \.owner/;
        } else if (scenario === 'invalid owner' || scenario === 'invalid owner shape') {
          writeFileSync(join(s.wt, '.owner'), scenario === 'invalid owner' ? '{' : 'null');
          reason = /no readable \.owner/;
        } else {
          s.g(s.wt, 'push', 'origin', s.branch);
          s.g(s.B, 'checkout', '-b', s.branch);
          writeFileSync(join(s.B, 'work.txt'), 'remote work\n');
          s.g(s.B, 'add', 'work.txt');
          s.g(s.B, 'commit', '-qm', 'remote ahead');
          s.g(s.B, 'push', 'origin', s.branch);
          reason = /origin\/worktree-spent-heartbeat at [a-f0-9]+ not in origin\/master/;
        }
        const beforeHead = s.g(s.wt, 'rev-parse', 'HEAD');
        const beforeStatus = s.g(s.wt, 'status', '--porcelain', '--untracked-files=all');
        const beforeRegistration = s.g(s.A, 'worktree', 'list', '--porcelain');
        const files = ['base.txt', '.owner', 'work.txt', 'nested/.owner']
          .filter((file) => existsSync(join(s.wt, file)))
          .map((file) => [file, readFileSync(join(s.wt, file), 'utf8')]);

        assert.throws(
          () => cutWorktree(s.A, s.slug, s.options),
          (e) => {
            assert.ok(e.message.includes(s.wt.replaceAll('\\', '/')) || e.message.includes(s.wt));
            assert.match(e.message, reason);
            assert.match(e.message, /--adopt/);
            assert.match(e.message, /docs\/coord\/worktrees\.md § Heartbeat re-cut/);
            assert.doesNotMatch(e.message, /\n/, 'one clear refusal line');
            return true;
          },
        );

        assert.equal(s.g(s.wt, 'rev-parse', 'HEAD'), beforeHead);
        assert.equal(s.g(s.wt, 'status', '--porcelain', '--untracked-files=all'), beforeStatus);
        assert.equal(s.g(s.A, 'worktree', 'list', '--porcelain'), beforeRegistration);
        for (const [file, contents] of files)
          assert.equal(readFileSync(join(s.wt, file), 'utf8'), contents, `${file} is untouched`);
        if (elsewhere) assert.equal(existsSync(s.target), false, 'no replacement was cut');
      } finally {
        s.cleanup();
      }
    });
  }
}

test('plan 5870: a second cut sharing the first cut claim preserves its checkout', () => {
  const s = makeOriginAndClones();
  try {
    const slug = '5870-Coord-same-claim';
    const wt = resolve(s.A, worktreePathFor(slug));
    const options = {
      push: false,
      installDeps: false,
      reap: () => {},
      selfId: 'S-cut-test',
      ownerEnv: { CLAUDE_CODE_SESSION_ID: 'S-cut-test' },
      acquireAllFn: WIN,
      releaseOwnFn: () => assert.fail('a successful or self-held cut must keep its claim'),
    };
    cutWorktree(s.A, slug, { ...options, planStatusFn: FREE, planTextFn: () => SPECCED_TEXT });
    const beforeOwner = readFileSync(join(wt, '.owner'), 'utf8');
    const beforeRegistration = execFileSync('git', ['-C', s.A, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(beforeOwner).claims[0].sha, WIN_SHA);

    assert.throws(
      () =>
        cutWorktree(s.A, slug, {
          ...options,
          planTextFn: () => SPECCED_TEXT,
          planStatusFn: (_dir, planId) => ({
            planId,
            held: true,
            youAreHolder: true,
            sha: WIN_SHA,
            holder: { sessionUuid: 'S-cut-test' },
          }),
          acquireAllFn: () => assert.fail('same-session claim is already held'),
        }),
      /it was cut under the claim this cut holds \(cccccccccc\); use it, do not re-cut/,
    );
    assert.equal(readFileSync(join(wt, '.owner'), 'utf8'), beforeOwner);
    assert.equal(readFileSync(join(wt, 'base.txt'), 'utf8').trim(), 'base');
    assert.equal(
      execFileSync('git', ['-C', s.A, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }),
      beforeRegistration,
    );
  } finally {
    s.cleanup();
  }
});

// plan 6924 (Design 5): the stub check of `claim-plan acquire` at the cut's own claim door.
const STUB_TEXT = '---\nstage: stub\n---\n# a stub\n';
const SPECCED_TEXT = `---\nstage: specced\nspecReview: ${'b'.repeat(40)}\n---\n# specced\n`;
for (const adopt of [false, true]) {
  test(`plan 6924: cutWorktree (adopt=${adopt}) refuses an unheld stub, claims nothing and creates nothing`, () => {
    const s = makeOriginAndClones();
    try {
      const slug = '6924-Coord-stub-cut';
      assert.throws(
        () =>
          cutWorktree(s.A, slug, {
            push: false,
            installDeps: false,
            adopt,
            selfId: 'S-cut-test',
            planStatusFn: FREE,
            planTextFn: () => STUB_TEXT,
            acquireAllFn: () => assert.fail('a refused stub must not be claimed'),
          }),
        (e) => {
          assert.match(
            e.message,
            /node scripts\/claim-plan\.mjs acquire 6924 --slug 6924-Coord-stub-cut --stub-ok/,
          );
          assert.match(e.message, /stage "stub"/);
          return true;
        },
      );
      assert.equal(existsSync(resolve(s.A, worktreePathFor(slug))), false);
    } finally {
      s.cleanup();
    }
  });
}
// review fix (6924): the stub gate decides from the config pinned to the plan's snapshot, and an
// unreadable unheld plan is refused before any claim is taken.
const MECH_TEXT =
  '---\nstage: stub\nspecReview: exempt-mechanical\n---\n# m\n\n**SEED-WRITE:** yes\n\ntouches pinnedField\n';
for (const [name, planTextFn, expected] of [
  [
    'a field only the pinned config gates is refused',
    () => ({ rel: 'ready/x.md', text: MECH_TEXT, seedLane: true, pipelineFields: ['pinnedField'] }),
    /exempt-mechanical/,
  ],
  [
    'an unreadable plan (throws) is refused',
    () => {
      throw new Error('cannot resolve');
    },
    /claim-plan\.mjs acquire 6924 --slug 6924-Coord-pinned-cut(?! --stub-ok)/,
  ],
]) {
  test(`plan 6924 review fix: ${name}; nothing is claimed or created`, () => {
    const s = makeOriginAndClones();
    try {
      const slug = '6924-Coord-pinned-cut';
      assert.throws(
        () =>
          cutWorktree(s.A, slug, {
            push: false,
            installDeps: false,
            selfId: 'S-cut-test',
            planStatusFn: FREE,
            planTextFn,
            acquireAllFn: () => assert.fail('a refused plan must not be claimed'),
          }),
        expected,
      );
      assert.equal(existsSync(resolve(s.A, worktreePathFor(slug))), false);
    } finally {
      s.cleanup();
    }
  });
}
test('plan 6924 review fix: a plan the store cannot find (null) is skipped by the stub check', () => {
  const s = makeOriginAndClones();
  try {
    let acquired = 0;
    cutWorktree(s.A, '6924-Coord-notfound-cut', {
      push: false,
      installDeps: false,
      selfId: 'S-cut-test',
      ownerEnv: { CLAUDE_CODE_SESSION_ID: 'S-cut-test' },
      releaseOwnFn: () => assert.fail('the cut keeps its claim'),
      planStatusFn: FREE,
      planTextFn: () => null,
      acquireAllFn: (...args) => {
        acquired++;
        return WIN(...args);
      },
    });
    assert.equal(acquired, 1);
  } finally {
    s.cleanup();
  }
});
test('plan 6924: a specced plan is cut and claimed; a held claim is cut with no stub check', () => {
  const s = makeOriginAndClones();
  try {
    const base = {
      push: false,
      installDeps: false,
      selfId: 'S-cut-test',
      ownerEnv: { CLAUDE_CODE_SESSION_ID: 'S-cut-test' },
      releaseOwnFn: () => assert.fail('the cut keeps its claim'),
    };
    let acquired = 0;
    cutWorktree(s.A, '6924-Coord-specced-cut', {
      ...base,
      planStatusFn: FREE,
      planTextFn: () => SPECCED_TEXT,
      acquireAllFn: (...args) => {
        acquired++;
        return WIN(...args);
      },
    });
    assert.equal(acquired, 1);
    cutWorktree(s.A, '6925-Coord-held-stub-cut', {
      ...base,
      planStatusFn: (_dir, planId) => ({
        planId,
        held: true,
        youAreHolder: true,
        sha: WIN_SHA,
        holder: { sessionUuid: 'S-cut-test' },
      }),
      // plan 8296: the text is read for the adoptBranch stamp; a held claim is still not stub-checked.
      planTextFn: () => STUB_TEXT,
      acquireAllFn: () => assert.fail('a held claim is not acquired again'),
    });
    assert.ok(existsSync(resolve(s.A, worktreePathFor('6925-Coord-held-stub-cut'))));
  } finally {
    s.cleanup();
  }
});

test('plan 5870: spent and reclaim refusals release only claims acquired by this cut', () => {
  const s = makeHeartbeatCheckout(false, '5870-Coord-claim-release');
  try {
    writeFileSync(join(s.wt, 'base.txt'), 'keep unfinished work\n');
    for (const refusal of ['spent', 'reclaim']) {
      if (refusal === 'reclaim') s.g(s.wt, 'checkout', '-b', 'unrelated-sibling');
      for (const alreadyHeld of [false, true]) {
        const released = [];
        let acquired = false;
        const options = {
          ...s.options,
          selfId: 'S-cut-test',
          planTextFn: () => SPECCED_TEXT,
          planStatusFn: (_dir, planId) =>
            alreadyHeld
              ? {
                  planId,
                  held: true,
                  youAreHolder: true,
                  sha: WIN_SHA,
                  holder: { sessionUuid: 'S-cut-test' },
                }
              : { planId, held: false },
          acquireAllFn: (...args) => {
            assert.equal(alreadyHeld, false, 'self-held claims are never acquired again');
            acquired = true;
            assert.ok(existsSync(join(s.wt, '.owner')), 'claim precedes reclaim');
            return WIN(...args);
          },
          releaseOwnFn: (_dir, opts) => released.push(opts),
        };
        assert.throws(
          () => cutWorktree(s.A, s.slug, options),
          refusal === 'spent' ? /uncommitted\/untracked/ : /reclaim could not remove/,
        );
        assert.equal(acquired, !alreadyHeld);
        assert.deepEqual(
          released,
          alreadyHeld
            ? []
            : [
                {
                  planId: '5870',
                  expectedSha: WIN_SHA,
                  reason: 'cut-worktree: worktree add failed',
                },
              ],
        );
        assert.equal(readFileSync(join(s.wt, 'base.txt'), 'utf8'), 'keep unfinished work\n');
      }
      assert.throws(
        () =>
          cutWorktree(s.A, s.slug, {
            ...s.options,
            selfId: 'S-cut-test',
            planTextFn: () => SPECCED_TEXT,
            planStatusFn: FREE,
            acquireAllFn: () => ({
              won: false,
              lostOn: '5870',
              holder: { sessionUuid: 'S-rival' },
            }),
            releaseOwnFn: () => assert.fail('a lost acquire took no claim'),
          }),
        /claim acquire lost/,
      );
      assert.equal(readFileSync(join(s.wt, 'base.txt'), 'utf8'), 'keep unfinished work\n');
    }
  } finally {
    s.cleanup();
  }
});

test('plan 5870: adopt preserves pushed work, refuses local-only work and accepts an override source', () => {
  const s = makeHeartbeatCheckout(false, '5870-Coord-adopt-heartbeat');
  try {
    const options = {
      ...s.options,
      adopt: true,
      selfId: 'S-cut-test',
      planTextFn: () => SPECCED_TEXT,
      planStatusFn: FREE,
      acquireAllFn: WIN,
      releaseOwnFn: () => {},
    };
    writeFileSync(join(s.wt, 'pushed.txt'), 'remote work\n');
    s.g(s.wt, 'add', 'pushed.txt');
    s.g(s.wt, 'commit', '-qm', 'pushed work');
    s.g(s.wt, 'push', 'origin', s.branch);
    writeFileSync(join(s.wt, 'local.txt'), 'local work\n');
    s.g(s.wt, 'add', 'local.txt');
    s.g(s.wt, 'commit', '-qm', 'local-only work');
    const localHead = s.g(s.wt, 'rev-parse', 'HEAD');
    assert.throws(
      () => cutWorktree(s.A, s.slug, options),
      /HEAD [a-f0-9]+ not in origin\/master or origin\/worktree-/,
    );
    assert.equal(s.g(s.wt, 'rev-parse', 'HEAD'), localHead);
    assert.equal(readFileSync(join(s.wt, 'local.txt'), 'utf8'), 'local work\n');

    // Once every local commit is pushed, adopt replaces the checkout at that pushed tip.
    s.g(s.wt, 'push', 'origin', s.branch);
    const adopted = cutWorktree(s.A, s.slug, options);
    assert.equal(adopted.adopted, true);
    assert.equal(s.g(s.target, 'rev-parse', 'HEAD'), localHead);
    assert.equal(readFileSync(join(s.target, 'pushed.txt'), 'utf8').trim(), 'remote work');
    assert.equal(readFileSync(join(s.target, 'local.txt'), 'utf8').trim(), 'local work');
    assert.equal(
      spawnSync('git', ['-C', s.A, 'merge-base', '--is-ancestor', localHead, 'origin/master'])
        .status,
      1,
      'adopted work is not landed',
    );

    // The spine remote is unlanded too, but its tip is covered by the override source.
    const source = 'claude/drain-5870';
    writeFileSync(join(s.target, 'override.txt'), 'override work\n');
    s.g(s.target, 'add', 'override.txt');
    s.g(s.target, 'commit', '-qm', 'override work');
    s.g(s.target, 'push', 'origin', `HEAD:refs/heads/${source}`);
    const overrideHead = s.g(s.target, 'rev-parse', 'HEAD');
    // A later session adopts under a new claim; the prior cut's claim owns its tree.
    cutWorktree(s.A, s.slug, {
      ...options,
      adoptBranch: source,
      selfId: 'S-next-cut',
      acquireAllFn: (...args) => {
        const won = WIN(...args);
        return { ...won, claims: won.claims.map((claim) => ({ ...claim, sha: 'd'.repeat(40) })) };
      },
    });
    assert.equal(s.g(s.target, 'rev-parse', 'HEAD'), overrideHead);
    assert.equal(readFileSync(join(s.target, 'override.txt'), 'utf8').trim(), 'override work');
  } finally {
    s.cleanup();
  }
});

test('plan 5870: ignored personal output refuses; only regenerable ignored entries allow replacement', () => {
  const s = makeHeartbeatCheckout(false);
  try {
    writeFileSync(
      join(s.wt, '.gitignore'),
      '.scratch/\nnode_modules/\n.husky/_/\n__pycache__/\n.pytest_cache/\n.next/\n.turbo/\nnext-env.d.ts\n*.tsbuildinfo\n/.owner\ngenerated/index.json\ngenerated/ranks/\ntest-results/\n',
    );
    s.g(s.wt, 'add', '.gitignore');
    s.g(s.wt, 'commit', '-qm', 'ignore fixture artifacts');
    s.g(s.wt, 'push', 'origin', 'HEAD:master');
    const outputs = [
      '.scratch/notes.txt',
      '.scratch/gpt-review/x/findings.json',
      'generated/index.json',
      'generated/ranks/ids.json',
      'test-results/a.txt',
      'frontend/test-results/a.txt',
      'node_modules/package/index.js',
      '.husky/_/hook',
      'nested/__pycache__/x.pyc',
      'nested/.pytest_cache/result',
      '.next/cache/build',
      '.turbo/build',
      'frontend/.turbo/build',
      'nested/next-env.d.ts',
      'nested/build.tsbuildinfo',
    ];
    for (const file of outputs) {
      mkdirSync(dirname(join(s.wt, file)), { recursive: true });
      writeFileSync(join(s.wt, file), 'local output\n');
    }
    const before = s.g(s.A, 'worktree', 'list', '--porcelain');
    const options = { ...s.options, replaceRules: FIXTURE_REPLACE_RULES };
    assert.throws(
      () => cutWorktree(s.A, s.slug, options),
      /1 ignored file\(s\) that are not regenerable: \.scratch\/notes\.txt/,
    );
    assert.equal(readFileSync(join(s.wt, '.scratch/notes.txt'), 'utf8'), 'local output\n');
    assert.equal(s.g(s.A, 'worktree', 'list', '--porcelain'), before);

    unlinkSync(join(s.wt, '.scratch/notes.txt'));
    cutWorktree(s.A, s.slug, options);
    assert.equal(s.g(s.target, 'rev-parse', 'HEAD'), s.g(s.A, 'rev-parse', 'origin/master'));
    for (const file of outputs) assert.equal(existsSync(join(s.target, file)), false, file);
    assert.ok(existsSync(join(s.target, '.owner')), 'the cut recreates its owner file');
  } finally {
    s.cleanup();
  }
});

test('plan 5870: registered ignored artifact names must have the regenerable entry type', () => {
  const s = makeHeartbeatCheckout(false);
  try {
    const directoryNames = [
      'node_modules',
      'test-results',
      '.next',
      '.turbo',
      '__pycache__',
      '.pytest_cache',
      'generated/ranks',
      '.husky/_',
      '.scratch/gpt-review',
    ];
    const fileNames = ['next-env.d.ts', 'build.tsbuildinfo', 'generated/index.json'];
    const options = { ...s.options, replaceRules: FIXTURE_REPLACE_RULES };
    writeFileSync(
      join(s.wt, '.gitignore'),
      [...directoryNames, ...fileNames, '/.owner'].join('\n') + '\n',
    );
    s.g(s.wt, 'add', '.gitignore');
    s.g(s.wt, 'commit', '-qm', 'ignore artifact names regardless of entry type');
    s.g(s.wt, 'push', 'origin', 'HEAD:master');
    const beforeRegistration = s.g(s.A, 'worktree', 'list', '--porcelain');
    for (const file of directoryNames) {
      mkdirSync(dirname(join(s.wt, file)), { recursive: true });
      writeFileSync(join(s.wt, file), 'personal file\n');
      assert.throws(
        () => cutWorktree(s.A, s.slug, options),
        (e) => {
          assert.match(e.message, /ignored file\(s\) that are not regenerable/);
          assert.ok(e.message.includes(file));
          return true;
        },
      );
      assert.equal(readFileSync(join(s.wt, file), 'utf8'), 'personal file\n');
      assert.equal(s.g(s.A, 'worktree', 'list', '--porcelain'), beforeRegistration);
      unlinkSync(join(s.wt, file));
    }
    for (const file of fileNames) {
      mkdirSync(join(s.wt, file), { recursive: true });
      writeFileSync(join(s.wt, file, 'notes.txt'), 'personal directory contents\n');
      assert.throws(
        () => cutWorktree(s.A, s.slug, options),
        /ignored file\(s\) that are not regenerable/,
      );
      assert.equal(
        readFileSync(join(s.wt, file, 'notes.txt'), 'utf8'),
        'personal directory contents\n',
      );
      assert.equal(s.g(s.A, 'worktree', 'list', '--porcelain'), beforeRegistration);
      rmSync(join(s.wt, file), { recursive: true });
    }
  } finally {
    s.cleanup();
  }
});

test('plan 5870: replaces spent checkouts with ignored build, review and test artifacts', () => {
  const s = makeHeartbeatCheckout(false);
  const options = { ...s.options, replaceRules: FIXTURE_REPLACE_RULES };
  try {
    writeFileSync(
      join(s.wt, '.gitignore'),
      '.next/\nfrontend/next-env.d.ts\n.scratch/\ngenerated/index.json\ngenerated/ranks/\ntest-results/\n',
    );
    s.g(s.wt, 'add', '.gitignore');
    s.g(s.wt, 'commit', '-qm', 'ignore Next.js build artifacts');
    s.g(s.wt, 'push', 'origin', 'HEAD:master');
    mkdirSync(join(s.wt, 'frontend/.next/cache'), { recursive: true });
    writeFileSync(join(s.wt, 'frontend/.next/cache/build'), 'build cache\n');
    writeFileSync(join(s.wt, 'frontend/next-env.d.ts'), 'generated declarations\n');
    assert.match(s.g(s.wt, 'status', '--porcelain', '--ignored=matching'), /!! frontend\/\.next\//);
    assert.match(
      s.g(s.wt, 'status', '--porcelain', '--ignored=matching'),
      /!! frontend\/next-env\.d\.ts/,
    );

    cutWorktree(s.A, s.slug, options);

    assert.equal(s.g(s.target, 'rev-parse', 'HEAD'), s.g(s.A, 'rev-parse', 'origin/master'));
    assert.equal(existsSync(join(s.target, 'frontend/.next')), false);
    assert.equal(existsSync(join(s.target, 'frontend/next-env.d.ts')), false);
    assert.equal(readFileSync(join(s.target, 'base.txt'), 'utf8').trim(), 'base');

    // Reuse the spent checkout with exactly the newly allowed ignored artifacts.
    const outputs = [
      '.scratch/gpt-review/x/findings.json',
      'generated/index.json',
      'generated/ranks/ids.json',
      'test-results/a.txt',
    ];
    for (const file of outputs) {
      mkdirSync(dirname(join(s.target, file)), { recursive: true });
      writeFileSync(join(s.target, file), 'generated output\n');
    }
    cutWorktree(s.A, s.slug, options);
    assert.equal(s.g(s.target, 'rev-parse', 'HEAD'), s.g(s.A, 'rev-parse', 'origin/master'));
    for (const file of outputs) assert.equal(existsSync(join(s.target, file)), false, file);
    assert.equal(readFileSync(join(s.target, 'base.txt'), 'utf8').trim(), 'base');
  } finally {
    s.cleanup();
  }
});

// Windows caps one command line at 32,767 characters (CreateProcessW); git's own trace shows what
// each call was given, so the limit is checked on every platform.
test('plan 8286: a spent checkout with 700 ignored cache folders is replaced with no long git call', () => {
  const LIMIT = 32767;
  const s = makeHeartbeatCheckout(false);
  const trace = join(s.root, 'git-trace.jsonl');
  const before = process.env.GIT_TRACE2_EVENT;
  try {
    writeFileSync(join(s.wt, '.gitignore'), 'cache-*/\n');
    s.g(s.wt, 'add', '.gitignore');
    s.g(s.wt, 'commit', '-qm', 'ignore cache folders');
    s.g(s.wt, 'push', 'origin', 'HEAD:master');
    const folders = Array.from(
      { length: 700 },
      (_, i) => `cache-${String(i).padStart(4, '0')}-${'x'.repeat(50)}`,
    );
    assert.ok(folders.join(' ').length > LIMIT);
    for (const folder of folders) {
      mkdirSync(join(s.wt, folder, '__pycache__'), { recursive: true });
      writeFileSync(join(s.wt, folder, '__pycache__/x.pyc'), '');
    }
    const personal = join(s.wt, folders[699], 'notes.txt');
    writeFileSync(personal, 'personal\n');
    assert.throws(
      () => cutWorktree(s.A, s.slug, s.options),
      (e) =>
        e.message.includes(`1 ignored file(s) that are not regenerable: ${folders[699]}/notes.txt`),
    );
    unlinkSync(personal);

    process.env.GIT_TRACE2_EVENT = trace;
    cutWorktree(s.A, s.slug, s.options);
    const starts = readFileSync(trace, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((event) => event.event === 'start');
    assert.ok(
      starts.some(({ argv }) => argv.includes('--ignored=traditional')),
      'the trace covers the spent check',
    );
    const longest = Math.max(...starts.map(({ argv }) => argv.join(' ').length));
    assert.ok(longest <= LIMIT, `a git call took ${longest} characters`);
    assert.equal(s.g(s.target, 'rev-parse', 'HEAD'), s.g(s.A, 'rev-parse', 'origin/master'));
    assert.equal(existsSync(join(s.target, folders[0])), false);
  } finally {
    if (before === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = before;
    s.cleanup();
  }
});

test('plan 5958: project paths refuse with no injected rules; generic entries still allow it', () => {
  const s = makeHeartbeatCheckout(false);
  try {
    writeFileSync(join(s.wt, '.gitignore'), 'generated/\nnode_modules/\n/.owner\n');
    s.g(s.wt, 'add', '.gitignore');
    s.g(s.wt, 'commit', '-qm', 'ignore generated output');
    s.g(s.wt, 'push', 'origin', 'HEAD:master');
    const project = ['generated/index.json', 'generated/ranks/ids.json'];
    writeFiles(s.wt, project);
    writeFiles(s.wt, ['node_modules/package/index.js']);
    const before = s.g(s.A, 'worktree', 'list', '--porcelain');
    assert.throws(
      () => cutWorktree(s.A, s.slug, s.options),
      (e) => {
        assert.match(e.message, /2 ignored file\(s\) that are not regenerable/);
        for (const file of project) assert.ok(e.message.includes(file), file);
        assert.doesNotMatch(e.message, /node_modules/);
        return true;
      },
    );
    assert.equal(s.g(s.A, 'worktree', 'list', '--porcelain'), before);
    for (const file of project) assert.ok(existsSync(join(s.wt, file)), file);
    cutWorktree(s.A, s.slug, { ...s.options, replaceRules: FIXTURE_REPLACE_RULES });
    for (const file of [...project, 'node_modules'])
      assert.equal(existsSync(join(s.target, file)), false, file);
  } finally {
    s.cleanup();
  }
});

test('plan 5958: an injected isDisposableCache decides which other ignored files are cache', () => {
  for (const unregistered of [false, true]) {
    const s = makeHeartbeatCheckout(false);
    try {
      writeFileSync(join(s.wt, '.gitignore'), 'cache/\n/.owner\n');
      s.g(s.wt, 'add', '.gitignore');
      s.g(s.wt, 'commit', '-qm', 'ignore cache');
      s.g(s.wt, 'push', 'origin', 'HEAD:master');
      if (unregistered) s.g(s.A, 'worktree', 'remove', '--force', s.wt);
      writeFiles(s.wt, ['cache/kept.bin', 'cache/uploaded.bin']);
      const seen = [];
      const replaceRules = {
        ...FIXTURE_REPLACE_RULES,
        isDisposableCache: (root, path) => {
          seen.push([resolve(root), path]);
          return path === 'cache/uploaded.bin';
        },
      };
      const where = unregistered
        ? 'non-regenerable paths'
        : 'ignored file\\(s\\) that are not regenerable';
      assert.throws(
        () => cutWorktree(s.A, s.slug, { ...s.options, replaceRules }),
        (e) => {
          assert.match(e.message, new RegExp(where));
          assert.ok(e.message.includes('cache/kept.bin'), e.message);
          assert.ok(!e.message.includes('cache/uploaded.bin'), e.message);
          return true;
        },
      );
      assert.ok(
        seen.some(([root, path]) => root === resolve(s.wt) && path === 'cache/uploaded.bin'),
        'the check receives the checkout root and the repo-relative path',
      );
      unlinkSync(join(s.wt, 'cache/kept.bin'));
      cutWorktree(s.A, s.slug, { ...s.options, replaceRules });
      assert.equal(existsSync(join(s.target, 'cache')), false);
    } finally {
      s.cleanup();
    }
  }
});

function writeFiles(root, files, content = 'leftover\n') {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
}

test('plan 5870: remote branch at an older landed commit permits replacement', () => {
  const s = makeHeartbeatCheckout(false);
  try {
    s.g(s.wt, 'push', 'origin', s.branch);
    const oldTip = s.g(s.wt, 'rev-parse', 'HEAD');
    writeFileSync(join(s.wt, 'landed.txt'), 'landed without repushing branch\n');
    s.g(s.wt, 'add', 'landed.txt');
    s.g(s.wt, 'commit', '-qm', 'landed heartbeat');
    s.g(s.wt, 'push', 'origin', 'HEAD:master');
    const landedTip = s.g(s.wt, 'rev-parse', 'HEAD');
    assert.notEqual(landedTip, oldTip);
    cutWorktree(s.A, s.slug, s.options);
    assert.equal(s.g(s.target, 'rev-parse', 'HEAD'), landedTip);
    assert.equal(s.g(s.A, 'ls-remote', 'origin', `refs/heads/${s.branch}`).split(/\s+/)[0], oldTip);
  } finally {
    s.cleanup();
  }
});

test('plan 5870: refuses a failed reclaim at the target with a clear path and keeps the sibling', () => {
  const s = makeOriginAndClones();
  try {
    const slug = 'reclaim-refused';
    const wt = resolve(s.A, worktreePathFor(slug));
    execFileSync('git', ['-C', s.A, 'worktree', 'add', '-b', 'unrelated-sibling', wt]);
    const before = readFileSync(join(wt, 'base.txt'), 'utf8');
    assert.throws(
      () => cutWorktree(s.A, slug, { push: false, installDeps: false, reap: () => {} }),
      (e) => {
        assert.ok(e.message.includes(wt));
        assert.match(e.message, /reclaim could not remove/);
        assert.match(e.message, /Heartbeat re-cut/);
        return true;
      },
    );
    assert.equal(readFileSync(join(wt, 'base.txt'), 'utf8'), before);
    assert.equal(
      execFileSync('git', ['-C', wt, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
      'unrelated-sibling',
    );
  } finally {
    s.cleanup();
  }
});

test('plan 5870: finding the same branch elsewhere never reclaims the main checkout', () => {
  const s = makeOriginAndClones();
  try {
    const slug = 'main-checkout';
    execFileSync('git', ['-C', s.A, 'checkout', '-q', '-b', branchFor(slug)]);
    assert.throws(
      () => cutWorktree(s.A, slug, { push: false, installDeps: false, reap: () => {} }),
      /the branch is checked out in the main checkout/,
    );
    assert.equal(readFileSync(join(s.A, 'base.txt'), 'utf8').trim(), 'base');
    assert.ok(existsSync(join(s.A, '.git')));
  } finally {
    s.cleanup();
  }
});

// plan 3233: a leftover `worktree-<slug>` branch with ZERO commits of its own (a heartbeat
// plan's stable slug reusing a tick-after-tick-old base, or a torn teardown that died before
// its `branch -D` step) must NOT be reused as-is when it is behind the freshly-fetched
// origin/master — that silently runs the whole plan against a stale (possibly weeks-old)
// baseline. Lossless-by-construction: `origin/master..branch` is empty by the very condition,
// so re-pointing the ref loses nothing.
test('cutWorktree: re-points a stale ZERO-own-commit leftover branch onto the current origin/master (plan 3233)', () => {
  const s = makeOriginAndClones();
  try {
    const slug = 'stale-heartbeat';
    const branch = branchFor(slug);
    // Simulate the leftover branch sitting at an OLD base — created before the sibling's
    // newer commits land on origin. This is the shape a heartbeat plan's stable branch name
    // produces tick after tick, and the shape a torn teardown (died before `branch -D`) leaves.
    execFileSync('git', ['-C', s.A, 'branch', branch, 'master']);
    // A sibling session lands MULTIPLE new commits on origin AFTER the leftover branch's base.
    s.commitPush(s.B, 'newer.txt', 'newer-tick');
    s.commitPush(s.B, 'newer2.txt', 'newer-tick-2');
    // Sanity: the leftover branch truly has zero commits of its own relative to the fresh tip.
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', 'master']);
    const ownCount = execFileSync(
      'git',
      ['-C', s.A, 'rev-list', '--count', `origin/master..${branch}`],
      { encoding: 'utf8' },
    ).trim();
    assert.equal(ownCount, '0', 'sanity: the leftover branch has no commits of its own');
    const behindCount = execFileSync(
      'git',
      ['-C', s.A, 'rev-list', '--count', `${branch}..origin/master`],
      { encoding: 'utf8' },
    ).trim();
    assert.notEqual(behindCount, '0', 'sanity: the leftover branch is behind origin/master');

    cutWorktree(s.A, slug, { push: false, installDeps: false });

    const wt = join(s.A, '.claude', 'worktrees', slug);
    assert.ok(existsSync(wt), 'worktree created');
    assert.ok(
      existsSync(join(wt, 'newer.txt')) && existsSync(join(wt, 'newer2.txt')),
      'the cut lands on the CURRENT origin/master, not the stale old base',
    );
    const wtHead = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    const originMasterSha = execFileSync('git', ['-C', s.A, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(wtHead, originMasterSha, 'worktree HEAD == the fresh origin/master tip');
  } finally {
    s.cleanup();
  }
});

// plan 3233: the AMBIGUOUS case — a leftover branch that is BOTH behind origin/master AND
// carries its own commit(s) (the authored torn-teardown-with-unpushed-work shape) must never
// be silently reset (that would destroy real work). It must REFUSE with the `--adopt`
// remediation instead.
test('cutWorktree: REFUSES an ambiguous leftover branch (own commits AND behind origin/master) rather than resetting it (plan 3233)', () => {
  const s = makeOriginAndClones();
  try {
    const slug = 'ambiguous-heartbeat';
    const branch = branchFor(slug);
    execFileSync('git', ['-C', s.A, 'branch', branch, 'master']);
    // Give the leftover branch its OWN unpushed commit (torn-teardown-with-work shape).
    execFileSync('git', ['-C', s.A, 'checkout', '-q', branch]);
    writeFileSync(join(s.A, 'own.txt'), 'unpushed work\n');
    execFileSync('git', ['-C', s.A, 'add', '-A']);
    execFileSync('git', ['-C', s.A, 'commit', '-qm', 'own-unpushed-work']);
    execFileSync('git', ['-C', s.A, 'checkout', '-q', 'master']);
    // A sibling session lands a new commit on origin — the leftover branch is now BOTH
    // ahead (its own commit) and behind (the sibling's) — the ambiguous case.
    s.commitPush(s.B, 'newer.txt', 'newer-tick');

    assert.throws(
      () => cutWorktree(s.A, slug, { push: false, installDeps: false }),
      (e) => {
        assert.match(e.message, /--adopt/, 'refusal points at the --adopt remediation');
        return true;
      },
    );
    // Nothing was reset or touched — the branch still carries its own commit.
    const stillHasOwnWork = execFileSync(
      'git',
      ['-C', s.A, 'log', branch, '--oneline', '--grep=own-unpushed-work'],
      { encoding: 'utf8' },
    ).trim();
    assert.notEqual(stillHasOwnWork, '', 'the ambiguous branch was NOT reset — own work is intact');
  } finally {
    s.cleanup();
  }
});

// idempotency: re-running the exclude-append (two cuts touching the same shared exclude)
// must not duplicate the `.owner` line.
test('cutWorktree: exclude-append is idempotent (no duplicate `.owner` lines)', () => {
  const s = makeOriginAndClones();
  try {
    cutWorktree(s.A, 'owner-one', { push: false, installDeps: false });
    cutWorktree(s.A, 'owner-two', { push: false, installDeps: false });
    // both worktrees share the common-dir info/exclude
    const exclude = execFileSync(
      'git',
      [
        '-C',
        join(s.A, '.claude', 'worktrees', 'owner-one'),
        'rev-parse',
        '--git-path',
        'info/exclude',
      ],
      { encoding: 'utf8' },
    ).trim();
    const body = readFileSync(exclude, 'utf8');
    const count = body.split('\n').filter((l) => l.trim() === '/.owner').length;
    assert.equal(count, 1, 'exactly one `/.owner` line after two cuts');
  } finally {
    s.cleanup();
  }
});

// ── plan 1723 E1: cut-worktree installs deps automatically ──────────────────────
test('plan 1723: cutWorktree installs deps by default → depsInstalled:true, install runs in the worktree dir', () => {
  const installCwds = [];
  // A drive-QUALIFIED anchor (plan 2552): `/main` is rooted but drive-LESS, so `join('/main', x)`
  // stays `\main\x` while a `resolve`-shaped implementation yields `C:\main\x` — the fixture would
  // silently track whichever primitive cutWorktree uses today and red on Windows the day it
  // migrates. Feeding the same anchor to BOTH sides makes join and resolve agree everywhere.
  const mainDir = resolve('/main');
  const r = cutWorktree(mainDir, 'e1-slug', {
    run: () => '',
    push: false,
    runInstall: (cwd) => installCwds.push(cwd),
  });
  assert.equal(r.depsInstalled, true, 'a successful install sets depsInstalled:true');
  assert.deepEqual(
    installCwds,
    [join(mainDir, '.claude/worktrees/e1-slug')],
    'install runs once, in the new worktree directory',
  );
});

test('plan 1723: a FAILING install is NON-FATAL — depsInstalled:false, the cut still returns', () => {
  const r = cutWorktree('/main', 'e1-fail', {
    run: () => '',
    push: false,
    runInstall: () => {
      throw new Error('pnpm store unreachable');
    },
  });
  // the cut succeeded (branch + path returned); only depsInstalled flags the failure
  assert.equal(r.branch, 'worktree-e1-fail');
  assert.equal(r.worktreePath, '.claude/worktrees/e1-fail');
  assert.equal(r.depsInstalled, false, 'a failed install is reported, never thrown');
});

test('plan 1723: installDeps:false skips the install entirely (pure-docs/pure-Python escape hatch)', () => {
  let called = false;
  const r = cutWorktree('/main', 'e1-skip', {
    run: () => '',
    push: false,
    installDeps: false,
    runInstall: () => {
      called = true;
    },
  });
  assert.equal(called, false, 'runInstall is never called when installDeps:false');
  assert.equal(r.depsInstalled, false);
});

test('plan 1723: the install happens AFTER the branch publish (deps never block the empty-branch push)', () => {
  const order = [];
  cutWorktree('/main', 'e1-order', {
    run: (args) => {
      if (args[0] === 'push') order.push('push');
      return '';
    },
    runInstall: () => order.push('install'),
  });
  assert.deepEqual(order, ['push', 'install'], 'publish the empty branch first, then install deps');
});

// ── plan 1957: --adopt takes over a dead cloud session's pushed branch ──────────
// Three acceptance branches: (1) released claim + existing origin branch → worktree
// HEAD == origin/worktree-<slug> with `.owner.takenOverFrom`; (2) claim held by
// ANOTHER session → refuse (never steals, at any age) printing the release-claim
// remediation with the holder's provenance PRE-FILLED; (3) no origin branch →
// refuse pointing at the plain fresh-cut path.

const FREE = () => ({ planId: 'x', held: false });
// plan 5741 task 3: an unheld plan is acquired by the cut itself; the mocked tests win it.
const WIN_SHA = 'c'.repeat(40);
const WIN = (_dir, { claims }) => ({
  won: true,
  claims: claims.map(({ planId }) => ({
    planId,
    ref: `refs/heads/coord/claims/${planId}`,
    sha: WIN_SHA,
  })),
});

// plan 8296: a plain cut continues the plan's pushed unlanded branch by itself.
const stamped = (branch) =>
  SPECCED_TEXT.replace('stage: specced\n', `stage: specced\nadoptBranch: ${branch}\n`);
const HELD_BY_ME = (_dir, planId) => ({
  planId,
  held: true,
  youAreHolder: true,
  sha: WIN_SHA,
  holder: { sessionUuid: 'S-cut-test' },
});
const RESUME_OPTS = {
  installDeps: false,
  selfId: 'S-cut-test',
  ownerEnv: {},
  planStatusFn: FREE,
  acquireAllFn: WIN,
  releaseOwnFn: () => {},
};
const rev = (dir, ...args) => gitIn(dir, 'rev-parse', ...args).trim();
// B leaves `branch` on origin with one commit of its own, and returns that tip.
function pushBranch(s, branch) {
  gitIn(s.B, 'fetch', '-q', 'origin');
  gitIn(s.B, 'checkout', '-q', '-b', branch, 'origin/master');
  writeFileSync(join(s.B, 'earlier.txt'), 'earlier work\n');
  gitIn(s.B, 'add', '-A');
  gitIn(s.B, 'commit', '-qm', 'earlier work');
  gitIn(s.B, 'push', '-q', 'origin', branch);
  return rev(s.B, 'HEAD');
}
function withOrigin(body) {
  const s = makeOriginAndClones();
  try {
    body(s);
  } finally {
    s.cleanup();
  }
}

for (const [name, slug, opts] of [
  [
    'stamped, claim already held',
    '8296-Coord-resume-held',
    {
      planStatusFn: HELD_BY_ME,
      planTextFn: () => stamped('worktree-8296-Coord-resume-held'),
      acquireAllFn: () => assert.fail('a held claim is not acquired again'),
    },
  ],
  [
    'stamped, claim taken by the cut',
    '8297-Coord-resume-free',
    { planTextFn: () => stamped('worktree-8297-Coord-resume-free') },
  ],
  ['no stamp, branch on origin', '8298-Coord-resume-bare', { planTextFn: () => SPECCED_TEXT }],
]) {
  test(`plan 8296: a plain cut continues the pushed branch (${name})`, () =>
    withOrigin((s) => {
      const tip = pushBranch(s, `worktree-${slug}`);
      const r = cutWorktree(s.A, slug, { ...RESUME_OPTS, ...opts });
      const wt = resolve(s.A, worktreePathFor(slug));
      assert.equal(rev(wt, 'HEAD'), tip);
      assert.equal(r.adopted, true);
      writeFileSync(join(wt, 'next.txt'), 'next\n');
      gitIn(wt, 'add', '-A');
      gitIn(wt, 'commit', '-qm', 'next');
      gitIn(wt, 'push', '-q', 'origin', `worktree-${slug}`);
    }));
}

test('plan 8296: a stamp naming an older name of the plan is followed onto worktree-<slug>', () =>
  withOrigin((s) => {
    const slug = '8296-Coord-new-name';
    const tip = pushBranch(s, 'worktree-8296-Coord-old-name');
    const r = cutWorktree(s.A, slug, {
      ...RESUME_OPTS,
      planTextFn: () => stamped('worktree-8296-Coord-old-name'),
    });
    assert.equal(rev(resolve(s.A, worktreePathFor(slug)), 'HEAD'), tip);
    assert.equal(r.adopted, true);
    assert.equal(r.adoptedFrom, 'origin/worktree-8296-Coord-old-name');
    const remote = gitIn(s.A, 'ls-remote', 'origin', `refs/heads/worktree-${slug}`);
    assert.ok(remote.startsWith(tip), 'the work is on worktree-<slug>');
  }));

for (const [name, text, setup] of [
  ['a stamp with no branch on origin', stamped('worktree-8296-Coord-gone'), () => {}],
  [
    'a published branch with no commit of its own',
    SPECCED_TEXT,
    (s, branch) => gitIn(s.A, 'push', '-q', 'origin', `master:refs/heads/${branch}`),
  ],
  [
    'a branch already merged into master',
    stamped('worktree-8296-Coord-fresh'),
    (s, branch) => {
      pushBranch(s, branch);
      gitIn(s.B, 'push', '-q', 'origin', `${branch}:master`);
    },
  ],
]) {
  test(`plan 8296: ${name} is cut fresh from master`, () =>
    withOrigin((s) => {
      const slug = '8296-Coord-fresh';
      setup(s, `worktree-${slug}`);
      gitIn(s.B, 'fetch', '-q', 'origin');
      gitIn(s.B, 'checkout', '-q', '-B', 'master', 'origin/master');
      s.commitPush(s.B, 'later.txt', 'later');
      const r = cutWorktree(s.A, slug, { ...RESUME_OPTS, planTextFn: () => text });
      assert.equal(rev(resolve(s.A, worktreePathFor(slug)), 'HEAD'), rev(s.B, 'HEAD'));
      assert.equal('adopted' in r, false);
    }));
}

function assertCutStops(mainDir, slug, opts, expected) {
  assert.throws(() => cutWorktree(mainDir, slug, { ...RESUME_OPTS, ...opts }), expected);
  assert.equal(existsSync(resolve(mainDir, worktreePathFor(slug))), false);
}

test('plan 8296: an unreachable origin stops the cut', () =>
  withOrigin((s) => {
    gitIn(s.A, 'remote', 'set-url', 'origin', join(s.root, 'no-such.git'));
    assertCutStops(
      s.A,
      '8296-Coord-offline',
      { planTextFn: () => SPECCED_TEXT },
      /does not appear to be a git repository/,
    );
  }));

test('plan 8296: a held plan whose text cannot be read stops the cut', () =>
  withOrigin((s) => {
    assertCutStops(
      s.A,
      '8296-Coord-unreadable',
      {
        planStatusFn: HELD_BY_ME,
        planTextFn: () => {
          throw new Error('store is broken');
        },
      },
      /plan 8296.*store is broken/s,
    );
  }));

test('plan 8296: a shallow clone with a branch that looks unlanded stops the cut', () =>
  withOrigin((s) => {
    const slug = '8296-Coord-shallow';
    // Merged, then buried: only the short history makes it look unlanded.
    pushBranch(s, `worktree-${slug}`);
    gitIn(s.B, 'push', '-q', 'origin', `worktree-${slug}:master`);
    gitIn(s.B, 'checkout', '-q', 'master');
    gitIn(s.B, 'pull', '-q', '--ff-only', 'origin', 'master');
    s.commitPush(s.B, 'later.txt', 'later');
    const shallow = join(s.root, 'shallow');
    const url = pathToFileURL(join(s.root, 'origin.git')).href;
    execFileSync('git', ['clone', '-q', '--depth', '1', '--no-single-branch', url, shallow]);
    gitIn(shallow, 'config', 'extensions.worktreeConfig', 'true');
    assertCutStops(
      shallow,
      slug,
      { planTextFn: () => SPECCED_TEXT },
      /shallow.*git fetch --unshallow origin.*--adopt=worktree-8296-Coord-shallow/s,
    );
  }));

// ── plan 4533: publish failures still install, with one retry and an adopt-time refusal ────────
test('plan 4533: a thrown push still installs once before rethrowing the original error', () => {
  const mainDir = resolve('/main');
  const pushError = new Error('board drift rejected the push');
  pushError.status = 1;
  const installCalls = [];
  const order = [];
  assert.throws(
    () =>
      cutWorktree(mainDir, '4533-Coord-push-fail', {
        run: (args) => {
          if (args[0] === 'push') {
            order.push('push');
            throw pushError;
          }
          return '';
        },
        runInstall: (...args) => {
          order.push('install');
          installCalls.push(args);
        },
      }),
    (e) => {
      assert.equal(e, pushError, 'the original error object is preserved');
      assert.equal(e.status, 1);
      assert.match(e.message, /board drift rejected the push/);
      assert.match(e.message, /Worktree ".claude\/worktrees\/4533-Coord-push-fail"/);
      assert.match(e.message, /depsInstalled=true/);
      return true;
    },
  );
  assert.deepEqual(order, ['push', 'install']);
  assert.deepEqual(installCalls, [[join(mainDir, '.claude/worktrees/4533-Coord-push-fail')]]);
});

for (const installFails of [false, true]) {
  test(`plan 4533: a rejected override-adopt push skips retirement and preserves its error (installFails=${installFails})`, () => {
    const mainDir = resolve('/main');
    const pushError = new Error('adopt normalization push rejected');
    const calls = [];
    const installCalls = [];
    assert.throws(
      () =>
        cutWorktree(mainDir, '4533-Coord-adopt-push', {
          adopt: true,
          adoptBranch: 'claude/drain-4533',
          planTextFn: () => SPECCED_TEXT,
          planStatusFn: FREE,
          acquireAllFn: WIN,
          run: (args) => {
            calls.push(args);
            if (args[0] === 'ls-remote') {
              return args
                .slice(2)
                .map((ref) => `abc\t${ref}`)
                .join('\n');
            }
            if (args[0] === 'push') throw pushError;
            return '';
          },
          runInWorktree: () => assert.fail('a failed push must skip the adopt diff assertion'),
          runInstall: (...args) => {
            installCalls.push(args);
            if (installFails) throw new Error('registry unavailable');
          },
        }),
      (e) => {
        assert.equal(e, pushError);
        assert.match(e.message, /adopt normalization push rejected/);
        assert.ok(e.message.includes(`depsInstalled=${!installFails}`));
        assert.doesNotMatch(e.message, /ADOPT_DEPS_MISSING/);
        return true;
      },
    );
    const cwd = join(mainDir, '.claude/worktrees/4533-Coord-adopt-push');
    assert.deepEqual(installCalls, installFails ? [[cwd], [cwd, { retry: true }]] : [[cwd]]);
    assert.equal(
      calls.filter((args) => args[0] === 'ls-remote').length,
      2,
      'only the adopt gates probe refs',
    );
    assert.equal(calls.filter((args) => args[0] === 'push').length, 1, 'no source-retire push');
    assert.ok(
      !calls.some((args) => args[0] === 'merge-base'),
      'no retirement proof after rejection',
    );
  });
}

test('plan 4533: one failed install gets exactly one retry and a successful retry sets depsInstalled:true', (t) => {
  const mainDir = resolve('/main');
  const calls = [];
  let stderr = '';
  t.mock.method(process.stderr, 'write', (s) => {
    stderr += String(s);
    return true;
  });
  const r = cutWorktree(mainDir, '4533-Coord-retry', {
    run: () => '',
    push: false,
    runInstall: (...args) => {
      calls.push(args);
      if (calls.length === 1) throw new Error('offline store unavailable');
    },
  });
  const cwd = join(mainDir, '.claude/worktrees/4533-Coord-retry');
  assert.deepEqual(calls, [[cwd], [cwd, { retry: true }]]);
  assert.equal(r.depsInstalled, true);
  assert.doesNotMatch(stderr, /WARN/, 'only a failed retry emits the install WARN');
});

test('plan 4533: two failed installs remain non-fatal for a normal cut and WARN names the scripted heal', (t) => {
  const mainDir = resolve('/main');
  const calls = [];
  let stderr = '';
  t.mock.method(process.stderr, 'write', (s) => {
    stderr += String(s);
    return true;
  });
  const r = cutWorktree(mainDir, '4533-Coord-fail', {
    run: () => '',
    push: false,
    runInstall: (...args) => {
      calls.push(args);
      throw new Error('registry unavailable');
    },
  });
  const cwd = join(mainDir, '.claude/worktrees/4533-Coord-fail');
  assert.deepEqual(calls, [[cwd], [cwd, { retry: true }]]);
  assert.equal(r.depsInstalled, false);
  assert.equal(r.branch, 'worktree-4533-Coord-fail');
  assert.equal((stderr.match(/WARN/g) || []).length, 1);
  assert.match(stderr, /registry unavailable/);
  assert.ok(stderr.includes(`node scripts/worktree-install.mjs "${cwd}"`));
  assert.match(stderr, /\(worker time\), then re-invoke done-worktree/);
  assert.doesNotMatch(stderr, /[Rr]un `pnpm install`/);
});

test('plan 4533: an adopted scripts diff with two failed installs throws ADOPT_DEPS_MISSING', () => {
  const installCalls = [];
  const diffCalls = [];
  assert.throws(
    () =>
      cutWorktree(resolve('/main'), '4533-Coord-adopt-deps', {
        adopt: true,
        push: false,
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: FREE,
        acquireAllFn: WIN,
        run: (args) => (args[0] === 'ls-remote' ? `abc\t${args[2]}\n` : ''),
        runInstall: (...args) => {
          installCalls.push(args);
          throw new Error('registry unavailable');
        },
        runInWorktree: (args) => {
          diffCalls.push(args);
          return 'docs/readme.md\0scripts/x.mjs\0';
        },
      }),
    (e) => {
      assert.match(e.message, /^ADOPT_DEPS_MISSING/);
      assert.match(e.message, /node scripts\/worktree-install\.mjs/);
      assert.match(e.message, /\(worker time\), then re-invoke done-worktree/);
      return true;
    },
  );
  assert.equal(installCalls.length, 2);
  assert.deepEqual(installCalls[1][1], { retry: true });
  assert.deepEqual(diffCalls, [
    ['diff', '--name-only', '-z', '--no-renames', 'origin/master...HEAD'],
  ]);
});

test('plan 4533: an adopted docs-only diff with two failed installs returns depsInstalled:false', () => {
  let installs = 0;
  const diffCalls = [];
  const r = cutWorktree(resolve('/main'), '4533-Coord-adopt-docs', {
    adopt: true,
    push: false,
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
    run: (args) => (args[0] === 'ls-remote' ? `abc\t${args[2]}\n` : ''),
    runInstall: () => {
      installs++;
      throw new Error('registry unavailable');
    },
    runInWorktree: (args) => {
      diffCalls.push(args);
      return 'docs/readme.md\0.claude/settings.json\0';
    },
  });
  assert.equal(installs, 2);
  assert.equal(r.depsInstalled, false);
  assert.equal(r.adopted, true);
  assert.deepEqual(diffCalls, [
    ['diff', '--name-only', '-z', '--no-renames', 'origin/master...HEAD'],
  ]);
});

// plan 4533 (review round 1): refresh the adopt baseline without making git errors fatal.
for (const fetchFails of [false, true]) {
  test(`plan 4533 review round 1: adopt deps check fetches master immediately before the diff (fetchFails=${fetchFails})`, (t) => {
    const calls = [];
    let installs = 0;
    let stderr = '';
    t.mock.method(process.stderr, 'write', (s) => {
      stderr += String(s);
      return true;
    });
    const r = cutWorktree(resolve('/main'), '4533-Coord-adopt-refresh', {
      adopt: true,
      push: false,
      planTextFn: () => SPECCED_TEXT,
      planStatusFn: FREE,
      acquireAllFn: WIN,
      run: (args) => {
        calls.push(args);
        if (args[0] === 'ls-remote') return `abc\t${args[2]}\n`;
        if (fetchFails && args[0] === 'fetch' && args[2] === 'master') {
          throw new Error('master fetch unavailable');
        }
        return '';
      },
      runInstall: () => {
        installs++;
        throw new Error('registry unavailable');
      },
      runInWorktree: (args) => {
        calls.push(args);
        return 'docs/readme.md\0';
      },
    });
    assert.equal(installs, 2);
    assert.equal(r.depsInstalled, false);
    assert.equal(r.adopted, true);
    if (fetchFails) {
      // plan 4533 review round 2 (46283b): a stale baseline skips the diff, loudly.
      assert.deepEqual(calls.at(-1), ['fetch', 'origin', 'master']);
      assert.match(stderr, /could not refresh origin\/master \(master fetch unavailable\)/);
    } else {
      assert.deepEqual(calls.slice(-2), [
        ['fetch', 'origin', 'master'],
        ['diff', '--name-only', '-z', '--no-renames', 'origin/master...HEAD'],
      ]);
      assert.doesNotMatch(stderr, /could not refresh origin\/master/);
    }
  });
}

// plan 4533 review round 2 (46283b): a stale baseline never refuses an adopt, even a scripts diff.
test('plan 4533 review round 2: a failed master refresh skips ADOPT_DEPS_MISSING for a scripts diff', (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const r = cutWorktree(resolve('/main'), '4533-Coord-adopt-stale', {
    adopt: true,
    push: false,
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
    run: (args) => {
      if (args[0] === 'ls-remote') return `abc\t${args[2]}\n`;
      if (args[0] === 'fetch' && args[2] === 'master') throw new Error('offline');
      return '';
    },
    runInstall: () => {
      throw new Error('registry unavailable');
    },
    runInWorktree: () => 'scripts/x.mjs\0',
  });
  assert.equal(r.depsInstalled, false);
});

for (const injectedWorktreeRun of [false, true]) {
  test(`plan 4533 review round 1: an unreadable adopt diff stays non-fatal (injectedWorktreeRun=${injectedWorktreeRun})`, (t) => {
    let installs = 0;
    const diffCalls = [];
    let stderr = '';
    t.mock.method(process.stderr, 'write', (s) => {
      stderr += String(s);
      return true;
    });
    const runDiff = (args) => {
      diffCalls.push(args);
      throw new Error('unknown revision origin/master');
    };
    let r;
    assert.doesNotThrow(() => {
      r = cutWorktree(resolve('/main'), '4533-Coord-adopt-unreadable', {
        adopt: true,
        push: false,
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: FREE,
        acquireAllFn: WIN,
        run: (args) => {
          if (args[0] === 'ls-remote') return `abc\t${args[2]}\n`;
          if (args[0] === '-C' && args[2] === 'diff') return runDiff(args.slice(2));
          return '';
        },
        runInstall: () => {
          installs++;
          throw new Error('registry unavailable');
        },
        runInWorktree: injectedWorktreeRun ? runDiff : undefined,
      });
    });
    assert.equal(installs, 2);
    assert.equal(r.depsInstalled, false);
    assert.equal(r.adopted, true);
    assert.deepEqual(diffCalls, [
      ['diff', '--name-only', '-z', '--no-renames', 'origin/master...HEAD'],
    ]);
    assert.match(stderr, /WARN.*FAILED twice: registry unavailable/);
    assert.deepEqual(
      stderr.split('\n').filter((line) => line.includes('adopt diff')),
      ['cut-worktree: NOTE — adopt diff could not be read; land preflight remains the safety net.'],
    );
    assert.doesNotMatch(stderr, /unknown revision|ADOPT_DEPS_MISSING/);
  });
}

test('plan 4533: the adopt diff falls back to the injected git runner with the worktree cwd', () => {
  const calls = [];
  assert.throws(
    () =>
      cutWorktree(resolve('/main'), '4533-Coord-adopt-run', {
        adopt: true,
        push: false,
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: FREE,
        acquireAllFn: WIN,
        run: (args) => {
          calls.push(args);
          if (args[0] === 'ls-remote') return `abc\t${args[2]}\n`;
          if (args[0] === '-C' && args[2] === 'diff') return 'scripts/x.mjs\0';
          return '';
        },
        runInstall: () => {
          throw new Error('registry unavailable');
        },
      }),
    /^Error: ADOPT_DEPS_MISSING/,
  );
  assert.ok(
    calls.some(
      (args) =>
        JSON.stringify(args) ===
        JSON.stringify([
          '-C',
          '.claude/worktrees/4533-Coord-adopt-run',
          'diff',
          '--name-only',
          '-z',
          '--no-renames',
          'origin/master...HEAD',
        ]),
    ),
  );
});

test('plan 4533: an adopt with installed deps never probes the dependency-required diff', () => {
  const r = cutWorktree(resolve('/main'), '4533-Coord-adopt-ok', {
    adopt: true,
    push: false,
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
    run: (args) => (args[0] === 'ls-remote' ? `abc\t${args[2]}\n` : ''),
    runInstall: () => {},
    runInWorktree: () => assert.fail('installed deps need no adopt refusal'),
  });
  assert.equal(r.depsInstalled, true);
  assert.equal(r.adopted, true);
});

test('adopt (mocked): gates then fetch/add/push run against origin/worktree-<slug>', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    // the branch-existence gate reads ls-remote output; anything non-empty = exists
    return args[0] === 'ls-remote' ? 'abc\trefs/heads/worktree-901-Infra-dead-cloud\n' : '';
  };
  const r = cutWorktree('/main', '901-Infra-dead-cloud', {
    run,
    installDeps: false,
    adopt: true,
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.deepEqual(calls[0], ['ls-remote', 'origin', 'refs/heads/worktree-901-Infra-dead-cloud']);
  assert.deepEqual(calls[1], ['fetch', 'origin', 'worktree-901-Infra-dead-cloud']);
  assert.deepEqual(calls[2], [
    'worktree',
    'add',
    '-b',
    'worktree-901-Infra-dead-cloud',
    '.claude/worktrees/901-Infra-dead-cloud',
    'origin/worktree-901-Infra-dead-cloud',
  ]);
  assert.deepEqual(calls[6], ['push', '-u', 'origin', 'worktree-901-Infra-dead-cloud']);
  assert.equal(r.adopted, true);
  assert.equal(r.adoptedFrom, 'origin/worktree-901-Infra-dead-cloud');
  assert.equal(r.takenOverFrom, 'unknown');
});

test('adopt (mocked): --adopt=<branch> override cuts from the override, local branch stays worktree-<slug>', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    return args[0] === 'ls-remote' ? 'abc\trefs/heads/claude/drain-901\n' : '';
  };
  const r = cutWorktree('/main', '901-Infra-dead-cloud', {
    run,
    installDeps: false,
    adopt: true,
    adoptBranch: 'claude/drain-901',
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.deepEqual(calls[0], ['ls-remote', 'origin', 'refs/heads/claude/drain-901']);
  // an override adopt ALSO probes the spine branch for the divergence gate; the mock
  // returns the same sha for both, so equal-tips passes without an ancestry fetch
  assert.deepEqual(calls[1], ['ls-remote', 'origin', 'refs/heads/worktree-901-Infra-dead-cloud']);
  assert.deepEqual(calls[2], ['fetch', 'origin', 'claude/drain-901']);
  const addCall = calls.find((a) => a[0] === 'worktree');
  assert.equal(addCall[3], 'worktree-901-Infra-dead-cloud', 'local branch is the spine name');
  assert.equal(addCall[5], 'origin/claude/drain-901', 'source is the override branch');
  // the publish step NORMALIZES the work onto the canonical worktree-<slug> origin branch
  assert.deepEqual(calls[7], ['push', '-u', 'origin', 'worktree-901-Infra-dead-cloud']);
  assert.equal(r.adoptedFrom, 'origin/claude/drain-901');
});

// ── plan 3767: an override adopt retires its now-normalized source branch ──────────
test('adopt (mocked): override retires the source branch after the spine push, guarded by an ancestor check', () => {
  const calls = [];
  const TIP = 'aaaa1111';
  const run = (args) => {
    calls.push(args);
    // one fixed tip for every ref probed — the source and the spine agree throughout,
    // so the divergence gate's own equal-tip check passes without a fetch/merge-base.
    // Echo one line PER requested ref: the retire probe (plan 3767 r2) reads both refs in
    // ONE ls-remote and matches the tips up by refname.
    if (args[0] === 'ls-remote')
      return args
        .slice(2)
        .map((ref) => `${TIP}\t${ref}`)
        .join('\n');
    return '';
  };
  const r = cutWorktree('/main', '901-Infra-dead-cloud', {
    run,
    installDeps: false,
    adopt: true,
    adoptBranch: 'claude/drain-901',
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.equal(r.sourceRetired, true, 'the retirement succeeded');
  // the normalization push happens FIRST, the retire delete only after.
  // gpt-review fix (plan 3767): the delete carries a --force-with-lease pinned to the tip
  // this call actually VERIFIED. Without it the two tip probes and the delete are a TOCTOU
  // window — a concurrent push to the source lands a commit the spine does not have, and an
  // unconditional delete-by-name then destroys it while reporting sourceRetired: true.
  // round 3 widened the lease to BOTH refs in one --atomic push (its own test below); what
  // this one pins is the ORDER — the normalization push first, the retirement only after.
  const pushCalls = calls.filter((a) => a[0] === 'push');
  assert.equal(pushCalls.length, 2, 'exactly two pushes: normalize, then retire');
  assert.deepEqual(pushCalls[0], ['push', '-u', 'origin', 'worktree-901-Infra-dead-cloud']);
  assert.ok(pushCalls[1].includes(':refs/heads/claude/drain-901'), 'the second push retires');
  assert.ok(
    pushCalls[1].includes(`--force-with-lease=refs/heads/claude/drain-901:${TIP}`),
    'leased to the verified tip',
  );
  // never the spine branch — only the named source is ever a delete candidate
  assert.ok(
    !calls.some((a) => a[0] === 'push' && a.includes(':refs/heads/worktree-901-Infra-dead-cloud')),
    'the spine branch is never a DELETE refspec — only written back to its own verified tip',
  );
  // gpt-review fix (plan 3767): the ancestor guard runs on the SHAS the live ls-remote probes
  // just returned, never on the `origin/<branch>` local tracking refs. Those refs are a
  // SNAPSHOT: adopt mode fetches only the SOURCE ref, so `origin/<spine>` can be absent or
  // stale in this checkout even while the two remote tips genuinely match — and merge-base
  // would then throw, the catch would report sourceRetired: false, and the duplicate branch
  // this plan exists to retire would survive.
  assert.ok(
    calls.some(
      (a) => a[0] === 'merge-base' && a[1] === '--is-ancestor' && a[2] === TIP && a[3] === TIP,
    ),
    'the ancestor-or-equal guard runs on the verified remote SHAs, not local tracking refs',
  );
  assert.ok(
    !calls.some((a) => a[0] === 'merge-base' && String(a[2]).startsWith('origin/')),
    'no merge-base call reads a local origin/* tracking ref',
  );
});

test('adopt (mocked): a refused delete (cloud proxy 403-by-verb, plan 3756) is non-fatal — sourceRetired:false, cut still succeeds, WARN names the manual command', () => {
  const calls = [];
  const TIP = 'aaaa1111';
  const run = (args) => {
    calls.push(args);
    if (args[0] === 'ls-remote')
      return args
        .slice(2)
        .map((ref) => `${TIP}\t${ref}`)
        .join('\n');
    // gpt-review rounds 2-3 (plan 3767): the retirement is an --atomic push carrying two
    // leases and a `:refs/heads/<src>` DELETE REFSPEC — no `--delete` flag at all, and no fixed
    // argv slot. Identify it by the refspec that does the removing.
    if (args[0] === 'push' && args.includes(':refs/heads/claude/drain-901')) {
      throw new Error('403: refs/heads/* delete refused by proxy');
    }
    return '';
  };
  let stderr = '';
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => {
    stderr += String(s);
    return true;
  };
  let r;
  try {
    r = cutWorktree('/main', '901-Infra-dead-cloud', {
      run,
      installDeps: false,
      adopt: true,
      adoptBranch: 'claude/drain-901',
      planTextFn: () => SPECCED_TEXT,
      planStatusFn: FREE,
      acquireAllFn: WIN,
    });
  } finally {
    process.stderr.write = orig;
  }
  assert.equal(r.sourceRetired, false, 'non-fatal — the outcome is reported, never thrown');
  assert.equal(r.adopted, true, 'the cut itself still succeeded');
  assert.match(stderr, /WARN/);
  // rounds 2-3: the advertised remediation is the SAME atomic two-ref leased push the code
  // issues — a bare delete-by-name would be the one piece of advice capable of destroying work
  // the code's own guards had just refused to destroy.
  assert.match(stderr, /git push origin --atomic/);
  assert.match(stderr, new RegExp(`--force-with-lease=refs/heads/claude/drain-901:${TIP}`));
  assert.match(
    stderr,
    new RegExp(`--force-with-lease=refs/heads/worktree-901-Infra-dead-cloud:${TIP}`),
  );
  assert.ok(!stderr.includes('git push origin --delete'), 'never an unguarded delete-by-name');
  // gpt-review round 4 (plan 3767): the assertion above is the real one — this used to be an
  // `assert.ok(true, …)` left behind by an edit, which can never fail and so guaranteed nothing.
  assert.match(
    stderr,
    new RegExp(`${TIP}:refs/heads/worktree-901-Infra-dead-cloud`),
    'the advertised command writes the spine back to the verified tip, as the code does',
  );
});

// ── plan 6307: only a SAME-PLAN source is retired; another plan's branch is kept ──────
function tipEchoRun(calls, tip = 'aaaa1111') {
  return (args) => {
    calls.push(args);
    if (args[0] === 'ls-remote')
      return args
        .slice(2)
        .map((ref) => `${tip}\t${ref}`)
        .join('\n');
    return '';
  };
}

function captureStderr(t) {
  const out = { text: '' };
  t.mock.method(process.stderr, 'write', (s) => {
    out.text += String(s);
    return true;
  });
  return out;
}

test('adopt (mocked): a source branch of ANOTHER plan is kept — no delete refspec, no sourceRetired, kept line names its plan', (t) => {
  const calls = [];
  const err = captureStderr(t);
  const r = cutWorktree('/main', '6281-x', {
    run: tipEchoRun(calls),
    installDeps: false,
    adopt: true,
    adoptBranch: 'worktree-6195-y',
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.ok(
    !calls.some(
      (a) => a[0] === 'push' && a.some((x) => String(x).includes(':refs/heads/worktree-6195-y')),
    ),
    "no push carries a delete of the other plan's branch",
  );
  assert.ok(!('sourceRetired' in r), 'a kept source leaves sourceRetired absent');
  assert.match(
    err.text,
    /kept source branch "worktree-6195-y" on origin: it belongs to plan 6195, not plan 6281/,
  );
});

test('adopt (mocked): a SAME-PLAN worktree-prefixed source is still retired (plan 3767 behaviour)', (t) => {
  const calls = [];
  captureStderr(t);
  const r = cutWorktree('/main', '901-x', {
    run: tipEchoRun(calls),
    installDeps: false,
    adopt: true,
    adoptBranch: 'worktree-901-old',
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.equal(r.sourceRetired, true);
  assert.ok(
    calls.some((a) => a[0] === 'push' && a.includes(':refs/heads/worktree-901-old')),
    'the same-plan source is deleted',
  );
});

test('adopt (mocked): a source branch with no plan id in its name is kept', (t) => {
  const calls = [];
  const err = captureStderr(t);
  const r = cutWorktree('/main', '901-x', {
    run: tipEchoRun(calls),
    installDeps: false,
    adopt: true,
    adoptBranch: 'claude/foo',
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.ok(
    !calls.some(
      (a) => a[0] === 'push' && a.some((x) => String(x).includes(':refs/heads/claude/foo')),
    ),
    'no delete of an unowned source',
  );
  assert.ok(!('sourceRetired' in r));
  assert.match(err.text, /kept source branch "claude\/foo" on origin: its name carries no plan id/);
});

test('adopt (mocked): a date-named drain branch is not read as a plan id — kept, not retired', (t) => {
  const calls = [];
  const err = captureStderr(t);
  const r = cutWorktree('/main', '2026-x', {
    run: tipEchoRun(calls),
    installDeps: false,
    adopt: true,
    adoptBranch: 'claude/drain-2026-05-23-record-split',
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.ok(
    !calls.some(
      (a) =>
        a[0] === 'push' && a.some((x) => String(x).includes(':refs/heads/claude/drain-2026-05-23')),
    ),
    'a date-named source is never deleted on a plan-id coincidence',
  );
  assert.ok(!('sourceRetired' in r));
  assert.match(err.text, /its name carries no plan id/);
});

test('adopt (mocked): plain --adopt (source IS the spine) issues NO delete — sourceRetired stays absent', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    return args[0] === 'ls-remote' ? 'abc\trefs/heads/worktree-901-Infra-dead-cloud\n' : '';
  };
  const r = cutWorktree('/main', '901-Infra-dead-cloud', {
    run,
    installDeps: false,
    adopt: true,
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.ok(!('sourceRetired' in r), 'no retirement is attempted for the plain adopt path');
  assert.ok(!calls.some((a) => a[0] === 'push' && a.includes('--delete')), 'nothing was deleted');
});

test('adopt (mocked): override with a DIVERGENT origin/worktree-<slug> refuses BEFORE the worktree add (review 1957 [0])', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    if (args[0] === 'ls-remote') {
      // different tips for the override branch vs the spine branch
      return args[2] === 'refs/heads/claude/drain-901'
        ? 'aaaa111\trefs/heads/claude/drain-901\n'
        : 'bbbb222\trefs/heads/worktree-901-Infra-dead-cloud\n';
    }
    if (args[0] === 'merge-base') {
      const err = new Error('not an ancestor');
      err.status = 1; // merge-base's REAL not-an-ancestor answer is exit 1
      throw err;
    }
    return '';
  };
  assert.throws(
    () =>
      cutWorktree('/main', '901-Infra-dead-cloud', {
        run,
        installDeps: false,
        adopt: true,
        adoptBranch: 'claude/drain-901',
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: FREE,
        acquireAllFn: WIN,
      }),
    /NOT an ancestor|non-fast-forward/,
  );
  assert.ok(
    !calls.some((a) => a[0] === 'worktree'),
    'no worktree was created — the divergence gate fired first',
  );
  assert.ok(!calls.some((a) => a[0] === 'push'), 'nothing was pushed');
});

test('adopt (mocked): override with a fast-forwardable origin/worktree-<slug> proceeds (spine tip is an ancestor)', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    if (args[0] === 'ls-remote') {
      return args[2] === 'refs/heads/claude/drain-901'
        ? 'aaaa111\trefs/heads/claude/drain-901\n'
        : 'bbbb222\trefs/heads/worktree-901-Infra-dead-cloud\n';
    }
    return ''; // merge-base --is-ancestor succeeds (exit 0) → ff-safe
  };
  const r = cutWorktree('/main', '901-Infra-dead-cloud', {
    run,
    installDeps: false,
    adopt: true,
    adoptBranch: 'claude/drain-901',
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.equal(r.adopted, true, 'an ff-safe spine tip does not block the adopt');
  assert.ok(
    calls.some((a) => a[0] === 'merge-base' && a[1] === '--is-ancestor'),
    'ancestry was actually checked',
  );
  // review r2 [3]: the gate's ancestry fetch covers srcBranch, so the main flow must not
  // fetch it a second time — exactly one fetch call in the whole adopt
  const fetches = calls.filter((a) => a[0] === 'fetch');
  assert.deepEqual(
    fetches,
    [['fetch', 'origin', 'claude/drain-901', 'worktree-901-Infra-dead-cloud']],
    'no duplicate fetch after the gate already fetched both tips',
  );
});

test('adopt (mocked): a TRANSIENT merge-base failure rethrows the real error, never a divergence verdict (review r2 [0])', () => {
  const run = (args) => {
    if (args[0] === 'ls-remote') {
      return args[2] === 'refs/heads/claude/drain-901'
        ? 'aaaa111\trefs/heads/claude/drain-901\n'
        : 'bbbb222\trefs/heads/worktree-901-Infra-dead-cloud\n';
    }
    if (args[0] === 'merge-base') {
      const err = new Error('blocked by index.lock after 10 attempts');
      err.status = 128; // NOT the exit-1 not-an-ancestor answer — a genuine failure
      throw err;
    }
    return '';
  };
  assert.throws(
    () =>
      cutWorktree('/main', '901-Infra-dead-cloud', {
        run,
        installDeps: false,
        adopt: true,
        adoptBranch: 'claude/drain-901',
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: FREE,
        acquireAllFn: WIN,
      }),
    (e) => {
      assert.match(e.message, /index\.lock/, 'the REAL error surfaces');
      assert.doesNotMatch(e.message, /NOT an ancestor/, 'never misreported as divergence');
      return true;
    },
  );
});

test('adopt (mocked): the held-claim re-run line carries the --adopt=<branch> override (review 1957 [1])', () => {
  const heldByOther = () => ({
    planId: '901',
    held: true,
    youAreHolder: false,
    sha: 'a'.repeat(40),
    holder: { sessionUuid: 'S-dead', host: 'cloudbox', iso: '2026-07-16T02:00:00Z', ageSec: 93600 },
  });
  assert.throws(
    () =>
      cutWorktree('/main', '901-Infra-dead-cloud', {
        run: () => '',
        installDeps: false,
        adopt: true,
        adoptBranch: 'claude/drain-901',
        planStatusFn: heldByOther,
      }),
    (e) => {
      assert.match(
        e.message,
        /--adopt=claude\/drain-901 --taken-over-from/,
        'the override branch survives into the suggested re-run',
      );
      return true;
    },
  );
});

test('adopt (mocked): a claim held by ANOTHER session REFUSES before any git op, with provenance pre-filled', () => {
  const calls = [];
  const heldByOther = () => ({
    planId: '901',
    held: true,
    youAreHolder: false,
    sha: 'a'.repeat(40),
    holder: { sessionUuid: 'S-dead', host: 'cloudbox', iso: '2026-07-16T02:00:00Z', ageSec: 93600 },
  });
  assert.throws(
    () =>
      cutWorktree('/main', '901-Infra-dead-cloud', {
        run: (a) => {
          calls.push(a);
          return '';
        },
        installDeps: false,
        adopt: true,
        planStatusFn: heldByOther,
      }),
    (e) => {
      assert.match(e.message, /REFUSED/);
      // plan 5741: the hint names the holder's claim sha this refusal judged
      assert.match(e.message, /release-claim\.mjs release 901 --force --expect-holder a{40}/);
      // spec pin 3: the prior holder is read BEFORE the release remediation is printed,
      // and the re-run line carries it so the operator's release doesn't lose it
      assert.match(
        e.message,
        /--taken-over-from "session=S-dead host=cloudbox iso=2026-07-16T02:00:00Z"/,
      );
      return true;
    },
  );
  assert.deepEqual(calls, [], 'no git op ran — the claim gate fired first');
});

test('adopt (mocked): a claim held by YOURSELF proceeds (the plan-1830 --lock-only takeover flow)', () => {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    return args[0] === 'ls-remote' ? 'abc\trefs/heads/worktree-901-Infra-dead-cloud\n' : '';
  };
  const r = cutWorktree('/main', '901-Infra-dead-cloud', {
    run,
    installDeps: false,
    adopt: true,
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: () => ({ planId: '901', held: true, youAreHolder: true, holder: {} }),
  });
  assert.equal(r.adopted, true, 'self-held claim is the sanctioned takeover, not a steal');
});

test('adopt (mocked): an UNPARSEABLE held claim record still refuses (never guesses)', () => {
  assert.throws(
    () =>
      cutWorktree('/main', '901-Infra-dead-cloud', {
        run: () => '',
        installDeps: false,
        adopt: true,
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: () => ({ planId: '901', held: true, youAreHolder: false, holder: null }),
      }),
    /UNPARSEABLE/,
  );
});

test('adopt (mocked): no origin branch → refuse pointing at the plain fresh-cut path', () => {
  const calls = [];
  assert.throws(
    () =>
      cutWorktree('/main', '901-Infra-dead-cloud', {
        run: (args) => {
          calls.push(args);
          return ''; // ls-remote empty = branch absent
        },
        installDeps: false,
        adopt: true,
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: FREE,
        acquireAllFn: WIN,
      }),
    /nothing to adopt|fresh-cut/,
  );
  assert.equal(calls.length, 1, 'only the ls-remote probe ran — no fetch/add/push');
});

test('adopt (mocked): a slug with no leading plan id refuses (claim gate is keyed on refs/claims/<id>)', () => {
  assert.throws(
    () =>
      cutWorktree('/main', 'no-id-slug', {
        run: () => '',
        installDeps: false,
        adopt: true,
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: FREE,
        acquireAllFn: WIN,
      }),
    /plan slug with a leading numeric id/,
  );
});

// ── real-git adopt: the acceptance criteria against a throwaway bare origin ─────
test('adopt (real git): worktree HEAD == origin/worktree-<slug>, pushed work present, .owner carries takenOverFrom', () => {
  const s = makeOriginAndClones();
  try {
    // B is the "dead cloud session": it pushed real work on worktree-<slug>, then died.
    const slug = '901-Infra-dead-cloud';
    execFileSync('git', ['-C', s.B, 'checkout', '-q', '-b', `worktree-${slug}`]);
    writeFileSync(join(s.B, 'cloud-work.txt'), 'pushed by the dead cloud session\n');
    execFileSync('git', ['-C', s.B, 'add', '-A']);
    execFileSync('git', ['-C', s.B, 'commit', '-qm', 'wip(cloud): real pushed work']);
    execFileSync('git', ['-C', s.B, 'push', '-q', 'origin', `worktree-${slug}`]);
    const cloudTip = execFileSync('git', ['-C', s.B, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();

    // A adopts. The claim gate runs the REAL planStatus — plan 901's claim is unheld on
    // origin, so this also exercises the released-claim happy path end-to-end, and (plan 5741
    // task 3) the cut ACQUIRES that claim itself through ref-lease.
    const r = cutWorktree(s.A, slug, {
      planTextFn: () => SPECCED_TEXT,
      installDeps: false,
      adopt: true,
      takenOverFrom: 'session=S-dead host=cloudbox iso=2026-07-16T02:00:00Z',
      selfId: 'S-adopter',
      ownerEnv: { CLAUDE_CODE_SESSION_ID: 'S-adopter' },
    });
    const wt = join(s.A, '.claude', 'worktrees', slug);
    const wtHead = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(
      wtHead,
      cloudTip,
      'worktree HEAD == the cloud branch tip (NOT an origin/master cut)',
    );
    assert.ok(existsSync(join(wt, 'cloud-work.txt')), 'the pushed work is present');
    const owner = JSON.parse(readFileSync(join(wt, '.owner'), 'utf8'));
    assert.equal(owner.takenOverFrom, 'session=S-dead host=cloudbox iso=2026-07-16T02:00:00Z');
    // plan 5741 task 3: the adopt ends HOLDING the claim, and `.owner` names it.
    const tip = execFileSync('git', ['-C', s.A, 'ls-remote', 'origin', claimRef('901')], {
      encoding: 'utf8',
    })
      .trim()
      .split(/\s+/)[0];
    assert.ok(tip, 'the claim ref now exists on origin');
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', claimRef('901')]);
    const body = execFileSync('git', ['-C', s.A, 'cat-file', 'commit', tip], { encoding: 'utf8' });
    assert.match(body, /^claim plan=901$/m);
    assert.match(body, /^session=S-adopter$/m);
    assert.deepEqual(r.claims, [{ planId: '901', sha: tip, acquiredHere: true }]);
    assert.deepEqual(owner.claims, [{ planId: '901', sha: tip, sessionUuid: 'S-adopter' }]);
    assert.equal(
      owner.sessionUuid,
      'S-adopter',
      'the claim session is this Claude Code session, so .owner binds to it up front',
    );
    assert.equal(r.adopted, true);
  } finally {
    s.cleanup();
  }
});

for (const native of [true, false])
  test('adopt (real git): bind only a matching native Codex session, present=' + native, () => {
    const s = makeOriginAndClones();
    try {
      const slug = '904-Infra-dead-cloud';
      execFileSync('git', ['-C', s.B, 'checkout', '-q', '-b', `worktree-${slug}`]);
      writeFileSync(join(s.B, 'x.txt'), 'x\n');
      execFileSync('git', ['-C', s.B, 'add', '-A']);
      execFileSync('git', ['-C', s.B, 'commit', '-qm', 'wip']);
      execFileSync('git', ['-C', s.B, 'push', '-q', 'origin', `worktree-${slug}`]);
      cutWorktree(s.A, slug, {
        planTextFn: () => SPECCED_TEXT,
        installDeps: false,
        adopt: true,
        selfId: 'codex-thread-1',
        ownerEnv: native ? { CODEX_THREAD_ID: 'codex-thread-1' } : {},
      });
      const owner = JSON.parse(
        readFileSync(join(s.A, '.claude', 'worktrees', slug, '.owner'), 'utf8'),
      );
      assert.equal(owner.sessionUuid, native ? 'codex-thread-1' : null);
      assert.equal(owner.claims[0].sessionUuid, 'codex-thread-1');
    } finally {
      s.cleanup();
    }
  });

test('cut (real git): a fresh cut of a plan held by ANOTHER session refuses before any worktree exists', () => {
  const s = makeOriginAndClones();
  try {
    const slug = '905-Infra-held';
    const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
    const claimSha = execFileSync('git', ['-C', s.B, 'commit-tree', EMPTY_TREE], {
      encoding: 'utf8',
      input: 'claim plan=905\nsession=S-live\nhost=otherbox\niso=2026-11-07T02:00:00Z\n',
    }).trim();
    execFileSync('git', ['-C', s.B, 'push', '-q', 'origin', `${claimSha}:${claimRef('905')}`]);
    assert.throws(
      () => cutWorktree(s.A, slug, { installDeps: false, selfId: 'S-me' }),
      (e) => {
        assert.match(e.message, /cut-worktree REFUSED/);
        assert.match(e.message, /plan 905 — claimed by \[session=S-live/);
        return true;
      },
    );
    assert.ok(!existsSync(join(s.A, '.claude', 'worktrees', slug)), 'no worktree on refusal');
  } finally {
    s.cleanup();
  }
});

test('cut (real git): a fresh cut of an unheld plan ends holding the claim it reports', () => {
  const s = makeOriginAndClones();
  try {
    const ok = cutWorktree(s.A, '906-Infra-unheld', {
      planTextFn: () => SPECCED_TEXT,
      installDeps: false,
      selfId: 'S-me',
      ownerEnv: {},
    });
    assert.equal(ok.claims.length, 1);
    assert.equal(ok.claims[0].acquiredHere, true);
    const held = execFileSync('git', ['-C', s.A, 'ls-remote', 'origin', claimRef('906')], {
      encoding: 'utf8',
    }).trim();
    assert.ok(held.startsWith(ok.claims[0].sha), 'origin holds the claim the cut reported');
  } finally {
    s.cleanup();
  }
});

function failingAddRun(addError, calls = []) {
  return (args) => {
    calls.push(args);
    if (args[0] === 'worktree' && args[1] === 'add') throw addError;
    return '';
  };
}

test('cut (mocked): a failed worktree add hands back the claim the cut acquired', () => {
  const released = [];
  const addError = new Error('worktree add failed');
  assert.throws(
    () =>
      cutWorktree('/main', '7002-Infra-unheld', {
        run: failingAddRun(addError),
        installDeps: false,
        selfId: 'S-me',
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: (_dir, planId) => ({ planId, held: false }),
        acquireAllFn: WIN,
        releaseOwnFn: (_dir, opts) => released.push(opts),
      }),
    (e) => e === addError,
  );
  assert.deepEqual(released, [
    { planId: '7002', expectedSha: WIN_SHA, reason: 'cut-worktree: worktree add failed' },
  ]);
});

test('cut (mocked): a failed worktree add never releases a claim the cut did not take', () => {
  const released = [];
  const addError = new Error('worktree add failed');
  assert.throws(
    () =>
      cutWorktree('/main', '7003-Infra-mine', {
        run: failingAddRun(addError),
        installDeps: false,
        selfId: 'S-me',
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: (_dir, planId) => ({
          planId,
          held: true,
          youAreHolder: true,
          sha: 'b'.repeat(40),
          holder: { sessionUuid: 'S-me' },
        }),
        acquireAllFn: () => assert.fail('a self-held claim is never re-acquired'),
        releaseOwnFn: (_dir, opts) => released.push(opts),
      }),
    (e) => e === addError,
  );
  assert.deepEqual(released, []);
});

test('cut (mocked): an acquire that loses a race refuses naming the live holder, before any add', () => {
  const calls = [];
  assert.throws(
    () =>
      cutWorktree('/main', '7004-Infra-raced', {
        run: failingAddRun(new Error('unreachable'), calls),
        installDeps: false,
        selfId: 'S-me',
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: (_dir, planId) => ({ planId, held: false }),
        acquireAllFn: () => ({
          won: false,
          lost: true,
          lostOn: '7004',
          holder: { sessionUuid: 'S-rival', host: 'box', iso: '2026-11-07T10:00:00Z' },
        }),
      }),
    /claim acquire lost: plan 7004 was claimed by another session \[session=S-rival host=box/,
  );
  assert.ok(
    !calls.some((a) => a[0] === 'worktree' && a[1] === 'add'),
    'no worktree add after a lost acquire',
  );
});

test('cut (mocked): a fresh cut with no session id cuts under an existing claim without acquiring', () => {
  const r = cutWorktree('/main', '7005-Infra-headless', {
    run: () => '',
    installDeps: false,
    selfId: null,
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: (_dir, planId) => ({
      planId,
      held: true,
      youAreHolder: false,
      sha: 'd'.repeat(40),
      holder: { sessionUuid: 'random-uuid' },
    }),
    acquireAllFn: () => assert.fail('nothing to acquire'),
  });
  assert.deepEqual(r.claims, [{ planId: '7005', sha: 'd'.repeat(40), acquiredHere: false }]);
});

test('adopt (real git): a REAL held refs/claims/<id> refuses with the holder in the message', () => {
  const s = makeOriginAndClones();
  try {
    const slug = '902-Infra-dead-cloud';
    // the dead session's branch…
    execFileSync('git', ['-C', s.B, 'checkout', '-q', '-b', `worktree-${slug}`]);
    writeFileSync(join(s.B, 'w.txt'), 'w\n');
    execFileSync('git', ['-C', s.B, 'add', '-A']);
    execFileSync('git', ['-C', s.B, 'commit', '-qm', 'wip']);
    execFileSync('git', ['-C', s.B, 'push', '-q', 'origin', `worktree-${slug}`]);
    // …and its still-held claim ref (a parentless commit on the empty tree, the
    // claim-plan.mjs shape) pushed to the claim ref for plan 902.
    const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
    const claimSha = execFileSync('git', ['-C', s.B, 'commit-tree', EMPTY_TREE], {
      encoding: 'utf8',
      input: 'claim plan=902\nsession=S-dead\nhost=cloudbox\niso=2026-07-16T02:00:00Z\n',
    }).trim();
    execFileSync('git', ['-C', s.B, 'push', '-q', 'origin', `${claimSha}:${claimRef('902')}`]);

    assert.throws(
      () => cutWorktree(s.A, slug, { installDeps: false, adopt: true }),
      (e) => {
        assert.match(e.message, /REFUSED/);
        assert.match(e.message, /session=S-dead/);
        assert.ok(
          e.message.includes(`release-claim.mjs release 902 --force --expect-holder ${claimSha}`),
          'the release hint names the real claim sha',
        );
        return true;
      },
    );
    assert.ok(
      !existsSync(join(s.A, '.claude', 'worktrees', slug)),
      'no worktree was created on refusal',
    );
  } finally {
    s.cleanup();
  }
});

test('adopt (real git): --adopt=<override> normalizes the work onto origin/worktree-<slug>', () => {
  const s = makeOriginAndClones();
  try {
    const slug = '903-Infra-drain-branch';
    execFileSync('git', ['-C', s.B, 'checkout', '-q', '-b', `claude/drain-${slug}`]);
    writeFileSync(join(s.B, 'drain.txt'), 'pushed to the fallback branch\n');
    execFileSync('git', ['-C', s.B, 'add', '-A']);
    execFileSync('git', ['-C', s.B, 'commit', '-qm', 'wip(drain): fallback-branch work']);
    execFileSync('git', ['-C', s.B, 'push', '-q', 'origin', `claude/drain-${slug}`]);
    const drainTip = execFileSync('git', ['-C', s.B, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();

    cutWorktree(s.A, slug, {
      planTextFn: () => SPECCED_TEXT,
      installDeps: false,
      adopt: true,
      adoptBranch: `claude/drain-${slug}`,
    });
    // the adopt's publish step created the canonical spine branch on origin, at the drain tip
    const originRef = execFileSync(
      'git',
      ['-C', s.A, 'ls-remote', 'origin', `refs/heads/worktree-${slug}`],
      { encoding: 'utf8' },
    ).trim();
    assert.ok(originRef.startsWith(drainTip), 'origin/worktree-<slug> now exists at the drain tip');
  } finally {
    s.cleanup();
  }
});

test('adopt (real git): override refuses when a genuinely divergent origin/worktree-<slug> exists', () => {
  const s = makeOriginAndClones();
  try {
    const slug = '904-Infra-divergent';
    // the spine branch diverges: one commit off master…
    execFileSync('git', ['-C', s.B, 'checkout', '-q', '-b', `worktree-${slug}`, 'master']);
    writeFileSync(join(s.B, 'spine.txt'), 'spine-only commit\n');
    execFileSync('git', ['-C', s.B, 'add', '-A']);
    execFileSync('git', ['-C', s.B, 'commit', '-qm', 'spine work']);
    execFileSync('git', ['-C', s.B, 'push', '-q', 'origin', `worktree-${slug}`]);
    // …and the drain branch carries a DIFFERENT commit off master (neither is an ancestor)
    execFileSync('git', ['-C', s.B, 'checkout', '-q', '-b', `claude/drain-${slug}`, 'master']);
    writeFileSync(join(s.B, 'drain.txt'), 'drain-only commit\n');
    execFileSync('git', ['-C', s.B, 'add', '-A']);
    execFileSync('git', ['-C', s.B, 'commit', '-qm', 'drain work']);
    execFileSync('git', ['-C', s.B, 'push', '-q', 'origin', `claude/drain-${slug}`]);

    assert.throws(
      () =>
        cutWorktree(s.A, slug, {
          planTextFn: () => SPECCED_TEXT,
          installDeps: false,
          adopt: true,
          adoptBranch: `claude/drain-${slug}`,
        }),
      /NOT an ancestor/,
    );
    assert.ok(
      !existsSync(join(s.A, '.claude', 'worktrees', slug)),
      'no worktree was created on the divergence refusal',
    );
  } finally {
    s.cleanup();
  }
});

// ── plan 2599: --adopt is batch-aware — adoptGates() reads the batch's members and runs the
// SAME held-claim gate once per member instead of once for planIdOf(slug). plan 5741 task 4: the
// members are read off the claims (every claim whose `batch` field names the slug), through the
// `batchMembersFn` seam these tests fill; there is no manifest file any more.

// A throwaway mainDir plus the member list its batch claims would report. `members` null means
// no claim names the batch; `released` is what the released-claims read returns.
const batchSeams = new Map();
function makeBatchMainDir(slug, members, { released = [] } = {}) {
  const mainDir = mkdtempSync(join(tmpdir(), 'cut-wt-batch-'));
  batchSeams.set(mainDir, (dir, s, opts = {}) => {
    assert.equal(s, slug, 'the members are read for the slug being cut');
    return opts.released ? released : (members ?? []);
  });
  return mainDir;
}
const cutBatch = (mainDir, slug, opts) =>
  cutWorktree(mainDir, slug, { batchMembersFn: batchSeams.get(mainDir), ...opts });

test('adopt (mocked, batch): no claim, live or released, names the batch ⇒ refuses, no git mutation', () => {
  const slug = 'batch-2026-07-27-sonnet-smalls-2';
  const mainDir = makeBatchMainDir(slug, null);
  try {
    const calls = [];
    assert.throws(
      () =>
        cutBatch(mainDir, slug, {
          run: (a) => {
            calls.push(a);
            return '';
          },
          installDeps: false,
          adopt: true,
        }),
      /--adopt REFUSED — no claim, live or released, names batch/,
    );
    assert.deepEqual(calls, [], 'no git op ran — the member read fired before any exec()');
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

test('adopt (mocked, batch): a dead batch whose member claims were RELEASED re-takes exactly those members', () => {
  const slug = 'batch-2026-07-27-sonnet-smalls-2';
  const mainDir = makeBatchMainDir(slug, [], { released: ['2550', '2553'] });
  try {
    const statusCalls = [];
    const taken = [];
    const run = (args) => (args[0] === 'ls-remote' ? `abc\trefs/heads/worktree-${slug}\n` : '');
    const r = cutBatch(mainDir, slug, {
      run,
      installDeps: false,
      adopt: true,
      planTextFn: () => SPECCED_TEXT,
      planStatusFn: (dir, planId) => {
        statusCalls.push(planId);
        return { planId, held: false };
      },
      acquireAllFn: (dir, { claims }) => {
        taken.push(...claims);
        return WIN(dir, { claims });
      },
    });
    assert.equal(r.adopted, true);
    assert.deepEqual(statusCalls, ['2550', '2553']);
    assert.deepEqual(
      taken.map((c) => c.planId),
      ['2550', '2553'],
    );
    for (const c of taken) {
      assert.match(
        c.message,
        new RegExp(`^batch=${slug}$`, 'm'),
        'the re-taken claim records its batch',
      );
    }
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

test('adopt (mocked, batch): an unreadable claim namespace refuses as itself, no git mutation', () => {
  const slug = 'batch-2026-07-27-sonnet-smalls-2';
  const mainDir = mkdtempSync(join(tmpdir(), 'cut-wt-batch-'));
  try {
    const calls = [];
    assert.throws(
      () =>
        cutWorktree(mainDir, slug, {
          run: (a) => {
            calls.push(a);
            return '';
          },
          installDeps: false,
          adopt: true,
          batchMembersFn: () => {
            throw new Error('ls-remote timed out');
          },
        }),
      /--adopt REFUSED — the member claims of batch .* could not be read from origin \(ls-remote timed out\)/,
    );
    assert.deepEqual(calls, []);
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

test('adopt (mocked, batch): all member claims unheld ⇒ gates pass, proceeds like a solo adopt', () => {
  const slug = 'batch-2026-07-27-sonnet-smalls-2';
  const mainDir = makeBatchMainDir(slug, ['2550', '2553']);
  try {
    const calls = [];
    const statusCalls = [];
    const run = (args) => {
      calls.push(args);
      return args[0] === 'ls-remote' ? `abc\trefs/heads/worktree-${slug}\n` : '';
    };
    const r = cutBatch(mainDir, slug, {
      run,
      installDeps: false,
      adopt: true,
      planTextFn: () => SPECCED_TEXT,
      planStatusFn: (dir, planId) => {
        statusCalls.push(planId);
        return { planId, held: false };
      },
      acquireAllFn: WIN,
    });
    assert.deepEqual(statusCalls, ['2550', '2553'], 'gated every member, in claim order');
    assert.equal(r.adopted, true);
    assert.equal(r.adoptedFrom, `origin/worktree-${slug}`);
    assert.deepEqual(calls[0], ['ls-remote', 'origin', `refs/heads/worktree-${slug}`]);
    assert.ok(
      calls.some((a) => a[0] === 'worktree' && a[1] === 'add'),
      'the worktree was actually created',
    );
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

test('adopt (mocked, batch): a member held by ANOTHER session refuses, naming EVERY held member, no git mutation', () => {
  const slug = 'batch-2026-07-27-sonnet-smalls-2';
  const mainDir = makeBatchMainDir(slug, ['2550', '2553']);
  try {
    const calls = [];
    const holders = {
      2550: { held: true, youAreHolder: false, sha: 'b'.repeat(40), holder: null }, // unparseable
      2553: {
        held: true,
        youAreHolder: false,
        sha: 'c'.repeat(40),
        holder: {
          sessionUuid: 'S-dead',
          host: 'cloudbox',
          iso: '2026-07-27T02:00:00Z',
          ageSec: 75600,
        },
      },
    };
    assert.throws(
      () =>
        cutBatch(mainDir, slug, {
          run: (a) => {
            calls.push(a);
            return '';
          },
          installDeps: false,
          adopt: true,
          planTextFn: () => SPECCED_TEXT,
          planStatusFn: (dir, planId) => ({ planId, ...holders[planId] }),
        }),
      (e) => {
        assert.match(e.message, /REFUSED/);
        // both members named — one UNPARSEABLE, one with full holder provenance
        assert.match(e.message, /plan 2550 — HELD by \[UNPARSEABLE/);
        assert.match(
          e.message,
          /plan 2553 — HELD by \[session=S-dead host=cloudbox iso=2026-07-27T02:00:00Z/,
        );
        // a release-claim line PER held member
        assert.match(e.message, /release-claim\.mjs release 2550 --force --expect-holder b{40}/);
        assert.match(e.message, /release-claim\.mjs release 2553 --force --expect-holder c{40}/);
        // ONE combined re-run line carrying --taken-over-from
        assert.match(e.message, new RegExp(`cut-worktree\\.mjs ${slug} --adopt --taken-over-from`));
        // plan 5741 task 3: the adopt claims the members itself, so no by-hand --lock-only step
        assert.doesNotMatch(e.message, /--lock-only/);
        return true;
      },
    );
    assert.deepEqual(calls, [], 'no git op ran — the batch claim gate fired before any exec()');
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

test('adopt (mocked, batch): a batch member held by YOURSELF proceeds (no refusal for that member)', () => {
  const slug = 'batch-2026-07-27-sonnet-smalls-2';
  const mainDir = makeBatchMainDir(slug, ['2550', '2553']);
  try {
    const run = (args) => (args[0] === 'ls-remote' ? `abc\trefs/heads/worktree-${slug}\n` : '');
    const r = cutBatch(mainDir, slug, {
      run,
      installDeps: false,
      adopt: true,
      planTextFn: () => SPECCED_TEXT,
      planStatusFn: (dir, planId) => ({ planId, held: true, youAreHolder: true, holder: {} }),
    });
    assert.equal(r.adopted, true, 'every member self-held is the sanctioned takeover, not a steal');
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

test('adopt (mocked, batch): --taken-over-from pre-fills from the first READABLE holder, not held[0] [review 2599 [2]]', () => {
  const slug = 'batch-2026-07-27-sonnet-smalls-2';
  const mainDir = makeBatchMainDir(slug, ['2550', '2553']);
  try {
    const holders = {
      2550: { held: true, youAreHolder: false, holder: null }, // unparseable — first in order
      2553: {
        held: true,
        youAreHolder: false,
        holder: { sessionUuid: 'S-dead', host: 'cloudbox', iso: '2026-07-27T02:00:00Z' },
      },
    };
    assert.throws(
      () =>
        cutBatch(mainDir, slug, {
          run: () => '',
          installDeps: false,
          adopt: true,
          planTextFn: () => SPECCED_TEXT,
          planStatusFn: (dir, planId) => ({ planId, ...holders[planId] }),
        }),
      (e) => {
        assert.match(
          e.message,
          /--taken-over-from "session=S-dead host=cloudbox iso=2026-07-27T02:00:00Z"/,
          'carried 2553\'s readable provenance rather than degrading to "unknown"',
        );
        assert.doesNotMatch(e.message, /--taken-over-from "unknown"/);
        return true;
      },
    );
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

test('adopt (mocked, batch): the release lines cover ONLY the held members [review 2599 [3]]', () => {
  const slug = 'batch-2026-07-27-sonnet-smalls-2';
  const mainDir = makeBatchMainDir(slug, ['2550', '2553', '2560']);
  try {
    assert.throws(
      () =>
        cutBatch(mainDir, slug, {
          run: () => '',
          installDeps: false,
          adopt: true,
          planTextFn: () => SPECCED_TEXT,
          planStatusFn: (dir, planId) =>
            planId === '2553'
              ? {
                  planId,
                  held: true,
                  youAreHolder: false,
                  holder: { sessionUuid: 'S-dead', host: 'vm', iso: '2026-07-27T02:00:00Z' },
                }
              : { planId, held: false },
        }),
      (e) => {
        assert.match(e.message, /release-claim\.mjs release 2553 --force/);
        assert.doesNotMatch(e.message, /release 2550 /, 'unheld member got no release line');
        assert.doesNotMatch(e.message, /release 2560 /, 'unheld member got no release line');
        return true;
      },
    );
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

test('adopt (mocked, batch): a transient claim-probe failure surfaces as ITSELF, not as a torn manifest [review 2599 r2 [0]]', () => {
  const slug = 'batch-2026-07-27-sonnet-smalls-2';
  const mainDir = makeBatchMainDir(slug, ['2550', '2553']);
  try {
    assert.throws(
      () =>
        cutBatch(mainDir, slug, {
          run: () => '',
          installDeps: false,
          adopt: true,
          // The member ids are perfectly valid; the ls-remote behind planStatus blipped.
          planTextFn: () => SPECCED_TEXT,
          planStatusFn: () => {
            throw new Error('fatal: unable to access origin: Could not resolve host');
          },
        }),
      (e) => {
        assert.match(e.message, /Could not resolve host/, 'the real cause reached the operator');
        assert.doesNotMatch(e.message, /unusable member entry/);
        assert.doesNotMatch(e.message, /coord state is torn/);
        return true;
      },
    );
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

// ── plan 3767, gpt-review round 2: the retirement's remaining sharp edges ──────────
// Round 1 shipped the retire block with three defects five review angles converged on: two
// SEPARATE tip probes (not a coherent snapshot, so a force-push between them can make an
// unequal pair look equal), and a WARN whose manual command dropped the lease the code itself
// had just relied on.

test('adopt (mocked): both tips are read in ONE ls-remote — two reads are not a coherent snapshot', () => {
  const calls = [];
  const TIP = 'aaaa1111';
  const run = (args) => {
    calls.push(args);
    if (args[0] === 'ls-remote')
      return args
        .slice(2)
        .map((ref) => `${TIP}\t${ref}`)
        .join('\n');
    return '';
  };
  const r = cutWorktree('/main', '901-Infra-dead-cloud', {
    run,
    installDeps: false,
    adopt: true,
    adoptBranch: 'claude/drain-901',
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.equal(r.sourceRetired, true);
  const retireProbe = calls.filter(
    (a) =>
      a[0] === 'ls-remote' &&
      a.includes('refs/heads/claude/drain-901') &&
      a.includes('refs/heads/worktree-901-Infra-dead-cloud'),
  );
  assert.equal(retireProbe.length, 1, 'exactly ONE probe carries BOTH refs');
});

test('adopt (mocked): a LEASE-rejected delete prints a manual command that KEEPS the lease', () => {
  // The lease refusing is the case where an unleased manual command is most dangerous: it
  // rejected precisely because the source advanced, so `--delete` by name would destroy the
  // commit the lease just saved.
  const TIP = 'aaaa1111';
  const run = (args) => {
    if (args[0] === 'ls-remote')
      return args
        .slice(2)
        .map((ref) => `${TIP}\t${ref}`)
        .join('\n');
    if (args[0] === 'push' && args.includes(':refs/heads/claude/drain-901'))
      throw new Error('! [rejected] (delete) -> claude/drain-901 (stale info)');
    return '';
  };
  let stderr = '';
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => {
    stderr += String(s);
    return true;
  };
  let r;
  try {
    r = cutWorktree('/main', '901-Infra-dead-cloud', {
      run,
      installDeps: false,
      adopt: true,
      adoptBranch: 'claude/drain-901',
      planTextFn: () => SPECCED_TEXT,
      planStatusFn: FREE,
      acquireAllFn: WIN,
    });
  } finally {
    process.stderr.write = orig;
  }
  assert.equal(r.sourceRetired, false);
  // rounds 2-3: the advertised remediation is the SAME atomic two-ref leased push the code
  // issues — a bare delete-by-name would be the one piece of advice capable of destroying work
  // the code's own guards had just refused to destroy.
  assert.match(stderr, /git push origin --atomic/);
  assert.match(stderr, new RegExp(`--force-with-lease=refs/heads/claude/drain-901:${TIP}`));
  assert.match(
    stderr,
    new RegExp(`--force-with-lease=refs/heads/worktree-901-Infra-dead-cloud:${TIP}`),
  );
  assert.ok(!stderr.includes('git push origin --delete'), 'never an unguarded delete-by-name');
  assert.match(
    stderr,
    new RegExp(`${TIP}:refs/heads/worktree-901-Infra-dead-cloud`),
    'the remediation the operator is handed is the same shape the code issues',
  );
  assert.doesNotMatch(
    stderr,
    /git push origin --delete claude\/drain-901/,
    'never an unguarded delete-by-name',
  );
});

// ── plan 3767, gpt-review round 3 ─────────────────────────────────────────────────
// Round 2's lease covered the SOURCE ref only, and its WARN printed a runnable command in a
// state where running it would destroy the adopted work.

test('adopt (mocked): the retire push is ONE atomic push leasing BOTH refs, not a delete by name', () => {
  const calls = [];
  const TIP = 'aaaa1111';
  const run = (args) => {
    calls.push(args);
    if (args[0] === 'ls-remote')
      return args
        .slice(2)
        .map((ref) => `${TIP}\t${ref}`)
        .join('\n');
    return '';
  };
  const r = cutWorktree('/main', '901-Infra-dead-cloud', {
    run,
    installDeps: false,
    adopt: true,
    adoptBranch: 'claude/drain-901',
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
  });
  assert.equal(r.sourceRetired, true);
  const retire = calls.find((a) => a[0] === 'push' && a.includes(':refs/heads/claude/drain-901'));
  assert.ok(retire, 'the source is removed by a delete REFSPEC, so it can ride a value refspec');
  assert.ok(retire.includes('--atomic'), 'all-or-nothing: either lease going stale rejects both');
  assert.ok(
    retire.includes(`--force-with-lease=refs/heads/claude/drain-901:${TIP}`),
    'the SOURCE is leased to the verified tip',
  );
  assert.ok(
    retire.includes(`--force-with-lease=refs/heads/worktree-901-Infra-dead-cloud:${TIP}`),
    'and so is the SPINE — a spine force-pushed away must not let the source be deleted',
  );
  assert.ok(
    retire.includes(`${TIP}:refs/heads/worktree-901-Infra-dead-cloud`),
    'the spine no-op write is what gives its lease something to guard',
  );
  assert.ok(!retire.includes('--delete'), 'git refuses --delete beside a value refspec');
});

test('adopt (mocked): a FAILED equality proof prints NO runnable retire command', () => {
  // The dangerous shape round 2 shipped: the spine does not carry the source, `srcTip` is
  // nonetheless known, and the advertised lease matches the live remote — so an operator running
  // the printed command would succeed at deleting the only copy of the adopted work.
  const run = (args) => {
    if (args[0] === 'ls-remote')
      return args
        .slice(2)
        .map((ref) => `${ref.includes('claude/drain-901') ? 'aaaa1111' : 'bbbb2222'}\t${ref}`)
        .join('\n');
    return '';
  };
  let stderr = '';
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (s) => {
    stderr += String(s);
    return true;
  };
  let r;
  try {
    r = cutWorktree('/main', '901-Infra-dead-cloud', {
      run,
      installDeps: false,
      adopt: true,
      adoptBranch: 'claude/drain-901',
      planTextFn: () => SPECCED_TEXT,
      planStatusFn: FREE,
      acquireAllFn: WIN,
    });
  } finally {
    process.stderr.write = orig;
  }
  assert.equal(r.sourceRetired, false);
  assert.equal(r.adopted, true, 'the cut itself still succeeded');
  assert.doesNotMatch(stderr, /git push origin/, 'no shell command is advertised at all');
  assert.match(stderr, /was NOT shown to carry/, 'it says what is wrong instead');
  assert.doesNotMatch(stderr, /</, 'and never a `<placeholder>` — angle brackets are redirections');
});

// ── plan 3956: sparse plan worktrees ─────────────────────────────────────────────────────────

const SPARSE_BODY = sw(
  '# Infra: a plan\n\n> 🟩 **SEED-WRITE: NO** — tooling only.\n\nSome body.\n',
);

test('planWorktreeMode: every dense rule names itself; the sparse default names the excluded folder', () => {
  // --dense wins over everything, including a plan that would otherwise be sparse.
  assert.deepEqual(
    planWorktreeMode({ planText: SPARSE_BODY, basename: '101-Infra-x.md', dense: true }),
    {
      dense: true,
      rule: '--dense',
    },
  );
  // No plan text at all (batch slug, non-plan worktree, unreadable file) → DENSE, never sparse.
  assert.equal(planWorktreeMode({}).dense, true);
  assert.match(planWorktreeMode({ planText: null, basename: 'batch-x' }).rule, /not resolved/);
  // 🟥 and MAYBE keep the worktree dense, and so does NO BANNER AT ALL: a bannerless plan can
  // reach in-progress/ (the mint only warns), and readSeedMarker's 🟩-on-missing default is
  // display-side only -- here, as in queue-drain's mutex, unknown is the seed-write side.
  assert.match(
    planWorktreeMode({ planText: sw('> 🟥 **SEED-WRITE: YES**\n'), basename: '102-Infra-x.md' })
      .rule,
    /SEED-WRITE banner is yes/,
  );
  assert.match(
    planWorktreeMode({ planText: sw('> 🟥 **SEED-WRITE: MAYBE**\n'), basename: '102-Infra-x.md' })
      .rule,
    /SEED-WRITE banner is maybe/,
  );
  assert.deepEqual(
    planWorktreeMode({
      planText: '# Infra: no banner\n\nSome body.\n',
      basename: '102-Infra-x.md',
    }),
    // NOT run through sw(): this is the module's own hardcoded prose (cut-worktree.mjs line
    // ~179), which never varies with the configured label — only the fixture BANNER TEXT the
    // module reads needs to track MUTATION_BANNER_LABEL, not its own output strings.
    { dense: true, rule: 'no SEED-WRITE banner (unknown is dense)' },
  );
  // The store names are DERIVED from the exclude list, so a store added there is a dense term
  // in the same edit.
  for (const p of PLAN_WORKTREE_EXCLUDED_PATHS)
    assert.ok(DENSE_BODY_TERMS.includes(p.split('/').pop()), `${p} must be a dense body term`);
  // Category Pipe / DQ, with or without a lane marker; the retired `Price` is NOT a rule.
  for (const b of ['103-Pipe-extract-se-x.md', '103-FABLE-DQ-x.md', '103-SOL-Pipe-x.md'])
    assert.match(
      planWorktreeMode({ planText: SPARSE_BODY, basename: b }).rule,
      /^category (Pipe|DQ)$/,
    );
  assert.equal(
    planWorktreeMode({
      planText: SPARSE_BODY,
      basename: '103-Price-x.md',
      excludes: PLAN_WORKTREE_EXCLUDED_PATHS,
    }).dense,
    false,
  );
  // Body vocabulary.
  for (const term of DENSE_BODY_TERMS)
    assert.equal(
      planWorktreeMode({
        planText: `${SPARSE_BODY}\nreads ${term} at land time`,
        basename: '104-Infra-x.md',
        excludes: PLAN_WORKTREE_EXCLUDED_PATHS,
      }).rule,
      `body mentions "${term}"`,
    );
  // The sparse default: Infra/Coord/Biz/UI/App/SEO/Other, 🟩, no vocabulary.
  for (const b of [
    '105-Infra-x.md',
    '105-Coord-x.md',
    '105-FABLE-Biz-x.md',
    '105-UI-x.md',
    '105-Other-x.md',
  ])
    assert.deepEqual(
      planWorktreeMode({
        planText: SPARSE_BODY,
        basename: b,
        excludes: PLAN_WORKTREE_EXCLUDED_PATHS,
      }),
      {
        dense: false,
        rule: `sparse cone (${PLAN_WORKTREE_EXCLUDED_PATHS.join(', ')} left off disk)`,
      },
    );
  // A malformed / legacy basename has no category rule but still gets the body + banner rules.
  assert.equal(
    planWorktreeMode({
      planText: SPARSE_BODY,
      basename: '2026-05-17-legacy.md',
      excludes: PLAN_WORKTREE_EXCLUDED_PATHS,
    }).dense,
    false,
  );
  assert.ok(Object.isFrozen(DENSE_CATEGORIES) && Object.isFrozen(DENSE_BODY_TERMS));
});

test('plan 4172 planWorktreeMode: extraBasenames (coord.config.json worktreeExcludeBasenames) are dense body terms too; absent, they are not', () => {
  const body = `${SPARSE_BODY}\nTouches the data-pipeline folder and the weekly-sweep job.\n`;
  const withExtras = planWorktreeMode({
    planText: body,
    basename: '106-Infra-x.md',
    excludes: [],
    extraBasenames: ['weekly-sweep'],
  });
  assert.deepEqual(withExtras, { dense: true, rule: 'body mentions "weekly-sweep"' });
  assert.equal(
    planWorktreeMode({ planText: body, basename: '106-Infra-x.md', excludes: [] }).dense,
    false,
  );
  assert.deepEqual(denseBodyTermsFor(['a/b/store'], ['extra']), ['store', 'extra']);
});

test('planWorktreeMode: an omitted `excludes` defaults to [] (empty = no exclusions), never a TypeError (plan 4071 review round 1, finding c76ab7)', () => {
  // A sparse-eligible plan with NO excludes argument at all must not throw reaching
  // denseBodyTermsFor([]) / the sparse-default message's `excludes.join`.
  assert.deepEqual(planWorktreeMode({ planText: SPARSE_BODY, basename: '105-Infra-x.md' }), {
    dense: false,
    rule: 'sparse cone ( left off disk)',
  });
  // An explicit empty array is the same as omitting the key.
  assert.deepEqual(
    planWorktreeMode({ planText: SPARSE_BODY, basename: '105-Infra-x.md', excludes: [] }),
    { dense: false, rule: 'sparse cone ( left off disk)' },
  );
});

test('resolvePlanForSlug: a batch slug, a slug with no id, and an untracked plan all resolve to null (→ dense)', () => {
  const s = makeOriginAndClones();
  try {
    assert.equal(resolvePlanForSlug(s.A, 'batch-2026-09-12-abc'), null);
    assert.equal(resolvePlanForSlug(s.A, 'no-numeric-id'), null);
    assert.equal(resolvePlanForSlug(s.A, '9999-Infra-not-filed'), null);
    // A tracked in-progress plan resolves, with its basename and body.
    landNested(s, s.A, 'docs/superpowers/plans/in-progress/1234-Infra-x.md', SPARSE_BODY.trim());
    const r = resolvePlanForSlug(s.A, '1234-Infra-x');
    assert.equal(r.rel, 'docs/superpowers/plans/in-progress/1234-Infra-x.md');
    assert.equal(r.basename, '1234-Infra-x.md');
    assert.match(r.text, new RegExp(`${MUTATION_BANNER_LABEL}: NO`));
  } finally {
    s.cleanup();
  }
});

test('resolvePlanForSlug: reads the plan text from the store, not the main checkout disk (plan 6903)', () => {
  const s = makeOriginAndClones();
  try {
    landNested(s, s.A, 'docs/superpowers/plans/in-progress/1234-Infra-x.md', SPARSE_BODY.trim());
    // An epic task's viewed file sits one folder deeper, so its store path has no file on disk.
    rmSync(join(s.A, 'docs/superpowers/plans/in-progress/1234-Infra-x.md'), { force: true });
    const r = resolvePlanForSlug(s.A, '1234-Infra-x');
    assert.ok(r, 'a plan with no file at its store path on disk still resolves');
    assert.equal(r.basename, '1234-Infra-x.md');
    assert.match(r.text, new RegExp(`${MUTATION_BANNER_LABEL}: NO`));
  } finally {
    s.cleanup();
  }
});

test('cutWorktree (mocked): a SPARSE cut adds --no-checkout, applies the cone, then populates with one checkout; DENSE argv is byte-identical to before', () => {
  const calls = [];
  const wtCalls = [];
  const applied = [];
  const run = (args) => {
    calls.push(args);
    return '';
  };
  const r = cutWorktree('/main', '1234-Infra-x', {
    run,
    installDeps: false,
    resolvePlan: () => ({
      rel: 'docs/superpowers/plans/in-progress/1234-Infra-x.md',
      basename: '1234-Infra-x.md',
      text: SPARSE_BODY,
    }),
    applySparse: (dir) => {
      applied.push(dir);
      return true;
    },
    runInWorktree: (args) => wtCalls.push(args),
  });
  assert.deepEqual(calls[0], ['fetch', 'origin', 'master']);
  assert.deepEqual(calls[1], [
    'worktree',
    'add',
    '--no-checkout',
    '-b',
    'worktree-1234-Infra-x',
    '.claude/worktrees/1234-Infra-x',
    'origin/master',
  ]);
  assert.deepEqual(calls[5], ['push', '-u', 'origin', 'worktree-1234-Infra-x']);
  assert.equal(applied.length, 1, 'the cone is applied exactly once');
  assert.equal(resolve(applied[0]), resolve('/main/.claude/worktrees/1234-Infra-x'));
  assert.deepEqual(wtCalls, [['checkout']], 'one populating checkout, in the worktree');
  assert.equal(r.sparse, true);
  assert.match(r.modeRule, /^sparse cone/);

  // Same plan, `--dense`: no --no-checkout, no cone, no checkout -- the pre-3956 argv exactly.
  calls.length = 0;
  wtCalls.length = 0;
  applied.length = 0;
  const d = cutWorktree('/main', '1234-Infra-x', {
    run,
    installDeps: false,
    dense: true,
    resolvePlan: () => ({ rel: 'x', basename: '1234-Infra-x.md', text: SPARSE_BODY }),
    applySparse: (dir) => applied.push(dir),
    runInWorktree: (args) => wtCalls.push(args),
  });
  assert.deepEqual(calls[1], [
    'worktree',
    'add',
    '-b',
    'worktree-1234-Infra-x',
    '.claude/worktrees/1234-Infra-x',
    'origin/master',
  ]);
  assert.equal(applied.length, 0);
  assert.equal(wtCalls.length, 0);
  assert.deepEqual([d.sparse, d.modeRule], [false, '--dense']);

  // A Pipe plan is dense by class even without the flag.
  calls.length = 0;
  const p = cutWorktree('/main', '1235-Pipe-extract-se-x', {
    run,
    installDeps: false,
    resolvePlan: () => ({ rel: 'x', basename: '1235-Pipe-extract-se-x.md', text: SPARSE_BODY }),
    applySparse: (dir) => applied.push(dir),
    runInWorktree: (args) => wtCalls.push(args),
  });
  assert.equal(calls[1][2], '-b', 'no --no-checkout on a dense-by-class cut');
  assert.deepEqual([p.sparse, p.modeRule], [false, 'category Pipe']);
});

test('cutWorktree (mocked): a cone that cannot be applied leaves the worktree DENSE and says so -- never a failed cut', () => {
  const calls = [];
  const wtCalls = [];
  const r = cutWorktree('/main', '1234-Infra-x', {
    run: (args) => {
      calls.push(args);
      return '';
    },
    installDeps: false,
    resolvePlan: () => ({ rel: 'x', basename: '1234-Infra-x.md', text: SPARSE_BODY }),
    applySparse: () => false, // the helper already forced the checkout dense
    runInWorktree: (args) => wtCalls.push(args),
  });
  assert.ok(calls[1].includes('--no-checkout'));
  assert.deepEqual(
    wtCalls,
    [['sparse-checkout', 'disable'], ['checkout']],
    '"left DENSE" is enforced by the cut itself (the helper\'s fallback is best-effort), then the populating checkout runs → full tree',
  );
  assert.equal(r.sparse, false);
  assert.match(r.modeRule, /cone could not be applied, checkout left DENSE/);
});

// commitPush with a nested path, from a clone that first syncs to origin (B lands "sibling" work).
function landNested(s, dir, rel, body) {
  execFileSync('git', ['-C', dir, 'pull', '-q', '--rebase', 'origin', 'master']);
  mkdirSync(join(dir, rel, '..'), { recursive: true });
  writeFileSync(join(dir, rel), `${body}\n`);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-qm', rel]);
  execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master']);
}

// A scratch origin with the shapes the sparse cut must handle: a tracked plan file per class,
// files under the excluded folder, and files in every ancestor of it.
function makeSparseOrigin() {
  const s = makeOriginAndClones();
  const put = (rel, body) => {
    mkdirSync(join(s.A, rel, '..'), { recursive: true });
    writeFileSync(join(s.A, rel), body);
  };
  // plan 4071 T2: cutWorktree/widenWorktree/narrowWorktree resolve their exclude list from
  // <mainDir>/coord.config.json (empty core default) rather than a coord-git.mjs module constant,
  // so this synthetic origin needs its own copy of the real vetapp list for the sparse cone to
  // apply here exactly as it did when the list was a literal.
  put(
    'coord.config.json',
    `${JSON.stringify({ planWorktreeExcludedPaths: PLAN_WORKTREE_EXCLUDED_PATHS }, null, 2)}\n`,
  );
  // plan 6924: a real cut now runs the stub check on an unheld claim, so these plans are specced.
  const SPECCED = `---\nstage: specced\nspecReview: ${'a'.repeat(40)}\nspecReviewBy: opus-5-5/xhigh\n---\n`;
  put('docs/superpowers/plans/in-progress/1234-Infra-x.md', `${SPECCED}${SPARSE_BODY}`);
  put('docs/superpowers/plans/in-progress/1235-DQ-y.md', `${SPECCED}${SPARSE_BODY}`);
  put(
    'docs/superpowers/plans/in-progress/1236-Coord-z.md',
    `${SPECCED}${SPARSE_BODY}\nreads fetch-store rows.\n`,
  );
  put('backend/package.json', '{"name":"backend"}\n');
  put('backend/src/data/shards/SE/order.json', '[]\n');
  put('backend/data/README.md', '# data\n');
  put('backend/data/other-study/rows.json', '[]\n');
  for (let i = 0; i < 20; i++) put(`backend/data/data-pipeline/fetch-store/r${i}.json`, '{}\n');
  put('backend/data/data-pipeline/observations/o.jsonl', '{}\n');
  put('frontend/src/page.tsx', '// page\n');
  execFileSync('git', ['-C', s.A, 'add', '-A']);
  execFileSync('git', ['-C', s.A, 'commit', '-qm', 'shapes']);
  execFileSync('git', ['-C', s.A, 'push', '-q', 'origin', 'master']);
  execFileSync('git', ['-C', s.A, 'config', 'extensions.worktreeConfig', 'true']);
  return s;
}

test('cutWorktree (real git): an Infra plan is cut SPARSE -- excluded folder absent, ancestors and seed present, clean, .owner stamped; --widen brings the folder back', () => {
  const s = makeSparseOrigin();
  try {
    const r = cutWorktree(s.A, '1234-Infra-x', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', '1234-Infra-x');
    assert.equal(r.sparse, true, r.modeRule);
    assert.ok(
      !existsSync(join(wt, 'backend', 'data', 'data-pipeline', 'fetch-store')),
      'excluded store off disk',
    );
    for (const kept of [
      'base.txt',
      'backend/package.json',
      'backend/src/data/shards/SE/order.json',
      'backend/data/README.md',
      'backend/data/other-study/rows.json',
      // the excluded stores' parent keeps its contract files and small siblings on disk
      'backend/data/data-pipeline/observations/o.jsonl',
      'frontend/src/page.tsx',
      'docs/superpowers/plans/in-progress/1234-Infra-x.md',
      '.owner',
    ])
      assert.ok(existsSync(join(wt, kept)), `expected ${kept} on disk`);
    const g = (...a) => execFileSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
    assert.equal(g('status', '--porcelain').trim(), '', 'sparse worktree is clean');
    assert.equal(g('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'worktree-1234-Infra-x');
    assert.match(g('config', '--worktree', '--get', 'core.sparseCheckoutCone'), /true/);
    // Index and commit still carry the excluded files (skip-worktree), only the disk differs.
    assert.match(g('ls-files', '-v', '--', 'backend/data/data-pipeline/fetch-store'), /^S /m);
    assert.equal(
      g('ls-tree', '-r', '--name-only', 'HEAD', '--', 'backend/data/data-pipeline')
        .trim()
        .split('\n').length,
      21,
    );
    // A commit on the sparse branch is an ordinary commit.
    writeFileSync(join(wt, 'docs', 'note.md'), 'note\n');
    g('add', 'docs/note.md');
    g('commit', '-qm', 'note');
    assert.equal(g('status', '--porcelain').trim(), '');
    // Widen: one call, folder back, marker gone, still clean.
    const w = widenWorktree(s.A, '1234-Infra-x');
    assert.deepEqual(w, {
      branch: 'worktree-1234-Infra-x',
      worktreePath: '.claude/worktrees/1234-Infra-x',
      widened: true,
    });
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/fetch-store/r0.json')));
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/observations/o.jsonl')));
    assert.equal(g('status', '--porcelain').trim(), '');
    assert.equal(widenWorktree(s.A, '1234-Infra-x').widened, false, 'idempotent');
    assert.throws(() => widenWorktree(s.A, '4321-Infra-never-cut'), /found no worktree/);
  } finally {
    s.cleanup();
  }
});

test('widenWorktree (real git): a MALFORMED coord.config.json in the worktree still widens -- the config read is message-only, not a precondition (plan 4071 review round 1, finding 18eb34)', () => {
  const s = makeSparseOrigin();
  try {
    cutWorktree(s.A, '1234-Infra-x', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', '1234-Infra-x');
    assert.ok(
      !existsSync(join(wt, 'backend', 'data', 'data-pipeline', 'fetch-store')),
      'still sparse before the widen',
    );
    // Corrupt the worktree's OWN coord.config.json (widenWorktree resolves it from `absWt`,
    // not mainDir) -- loadCoordConfig's JSON.parse throws on this.
    writeFileSync(join(wt, 'coord.config.json'), '{ not valid json');
    const w = widenWorktree(s.A, '1234-Infra-x');
    // The widen itself must have happened despite the unreadable config.
    assert.equal(w.widened, true);
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/fetch-store/r0.json')),
      'the excluded store landed on disk even though the config could not be read for the message',
    );
  } finally {
    s.cleanup();
  }
});

// ── plan 4020: narrowWorktree -- the missing half of widenWorktree ────────────────────────────

test('narrowWorktree (real git): a worktree cut DENSE gets narrowed on demand -- stores leave disk, freedBytes > 0, a second call is a no-op', () => {
  const s = makeSparseOrigin();
  try {
    // '1235-DQ-y' is cut DENSE by class (category DQ) -- no cone at all, not a widened sparse one.
    cutWorktree(s.A, '1235-DQ-y', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', '1235-DQ-y');
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/fetch-store/r0.json')),
      'dense: store on disk before narrowing',
    );
    const n = narrowWorktree(s.A, '1235-DQ-y');
    assert.equal(n.branch, 'worktree-1235-DQ-y');
    assert.equal(n.worktreePath, '.claude/worktrees/1235-DQ-y');
    assert.equal(n.narrowed, true);
    assert.ok(n.freedBytes > 0, 'freed nonzero bytes');
    assert.deepEqual(n.untracked, []);
    assert.ok(
      !existsSync(join(wt, 'backend/data/data-pipeline/fetch-store')),
      'excluded store off disk',
    );
    const g = (...a) => execFileSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
    assert.equal(g('status', '--porcelain').trim(), '');
    assert.equal(narrowWorktree(s.A, '1235-DQ-y').narrowed, false, 'idempotent');
  } finally {
    s.cleanup();
  }
});

test('narrowWorktree (real git): the slug-less {dir} entry point works with no main checkout, mirroring --narrow --dir', () => {
  const s = makeSparseOrigin();
  try {
    cutWorktree(s.A, '1235-DQ-y', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', '1235-DQ-y');
    const n = narrowWorktree(null, null, { dir: wt });
    assert.equal(n.branch, null);
    assert.equal(n.worktreePath, wt);
    assert.equal(n.narrowed, true);
    assert.ok(!existsSync(join(wt, 'backend/data/data-pipeline/fetch-store')));
  } finally {
    s.cleanup();
  }
});

test('narrowWorktree (real git): throws /found no worktree/ for a slug that was never cut', () => {
  const s = makeSparseOrigin();
  try {
    assert.throws(() => narrowWorktree(s.A, '9999-Infra-never-cut'), /found no worktree/);
  } finally {
    s.cleanup();
  }
});

test('narrowWorktree (real git): round-trips with widenWorktree -- narrow then widen restores the folder, clean throughout', () => {
  const s = makeSparseOrigin();
  try {
    // '1234-Infra-x' is cut SPARSE by class; widen it first so this test starts from dense.
    cutWorktree(s.A, '1234-Infra-x', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', '1234-Infra-x');
    const g = (...a) => execFileSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
    assert.equal(widenWorktree(s.A, '1234-Infra-x').widened, true);
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/fetch-store/r0.json')));
    assert.equal(g('status', '--porcelain').trim(), '');
    assert.equal(narrowWorktree(s.A, '1234-Infra-x').narrowed, true);
    assert.ok(!existsSync(join(wt, 'backend/data/data-pipeline/fetch-store')));
    assert.equal(g('status', '--porcelain').trim(), '');
    const w = widenWorktree(s.A, '1234-Infra-x');
    assert.equal(w.widened, true);
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/fetch-store/r0.json')));
    assert.equal(g('status', '--porcelain').trim(), '');
  } finally {
    s.cleanup();
  }
});

// The mutual-exclusion guard lives in main()'s flag parsing, which is not exported (it runs only
// under the import.meta.url === argv[1] entry guard), so this one asserts through the CLI -- the
// same `spawnSync` shape batches-view.test.mjs and the other CLI-surface tests in this battery
// use. The guard is checked BEFORE either door runs, so a `--widen --narrow` can never leave a
// worktree half-applied; asserting the exit code is what pins that it refuses rather than picking
// one silently.
test('CLI: --widen and --narrow together is a flag error (exit 2), never a silent pick of one', () => {
  // Resolved from THIS file's own location, never from process.cwd(): which directory the test
  // runner happens to sit in is a property of the machine, not of the code under test.
  const script = join(dirname(fileURLToPath(import.meta.url)), 'cut-worktree.mjs');
  const res = spawnSync('node', [script, '--widen', '--narrow', '--dir', '.'], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--widen and --narrow are opposites/);
  // The usage line advertises both doors and both of their slug-less forms.
  assert.match(res.stderr, /--narrow --dir <worktree-path>/);
});

test('cutWorktree (real git): a DQ plan, a body naming fetch-store, --dense and a batch slug are all cut DENSE and byte-identical to a plain worktree add', () => {
  const s = makeSparseOrigin();
  try {
    const cases = [
      ['1235-DQ-y', {}, 'category DQ'],
      ['1236-Coord-z', {}, 'body mentions "fetch-store"'],
      ['1234-Infra-x', { dense: true }, '--dense'],
      ['batch-2026-09-12-abc', {}, /not resolved/],
    ];
    for (const [slug, opts, rule] of cases) {
      const r = cutWorktree(s.A, slug, { push: false, installDeps: false, ...opts });
      const wt = join(s.A, '.claude', 'worktrees', slug);
      assert.equal(r.sparse, false, slug);
      if (rule instanceof RegExp) assert.match(r.modeRule, rule);
      else assert.equal(r.modeRule, rule);
      assert.ok(
        existsSync(join(wt, 'backend/data/data-pipeline/fetch-store/r0.json')),
        `${slug}: dense tree on disk`,
      );
      const g = (...a) => execFileSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
      assert.equal(g('status', '--porcelain').trim(), '');
      // No cone config at all -- not "a cone that happens to include everything".
      assert.throws(
        () => g('config', '--worktree', '--get', 'core.sparseCheckout'),
        /./,
        `${slug}: no sparse config`,
      );
      assert.equal(widenWorktree(s.A, slug).widened, false);
    }
  } finally {
    s.cleanup();
  }
});

test('cutWorktree (real git): a sparse worktree survives a rebase onto a master that changed the EXCLUDED folder, including a conflict there', () => {
  const s = makeSparseOrigin();
  try {
    cutWorktree(s.A, '1234-Infra-x', { push: false, installDeps: false });
    const wt = join(s.A, '.claude', 'worktrees', '1234-Infra-x');
    const g = (...a) => execFileSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
    // Our branch commits a docs file; a sibling lands a NEW folder plus a change under the
    // excluded path on origin/master.
    writeFileSync(join(wt, 'docs', 'ours.md'), 'ours\n');
    g('add', 'docs/ours.md');
    g('commit', '-qm', 'ours');
    s.B && landNested(s, s.B, 'backend/data/data-pipeline/fetch-store/r0.json', '{"sibling":1}');
    s.B && landNested(s, s.B, 'backend/data/new-study/x.json', '[]');
    g('fetch', '-q', 'origin');
    g('rebase', '-q', 'origin/master');
    assert.equal(g('status', '--porcelain').trim(), '', 'clean after a non-conflicting rebase');
    assert.ok(
      !existsSync(join(wt, 'backend', 'data', 'data-pipeline', 'fetch-store')),
      'excluded store still off disk',
    );
    assert.ok(
      !existsSync(join(wt, 'backend', 'data', 'new-study')),
      'a new dir under an ancestor stays skip-worktree',
    );
    assert.match(
      g('ls-files', '-v', '--', 'backend/data/new-study'),
      /^S /m,
      '...but is in the index',
    );
    // Now a CONFLICT inside the EXCLUDED store: our branch edits a store file (hand-widened for
    // the edit, then re-narrowed by re-applying the cone -- the marker still matches, but the
    // helper checks git's own pattern list, so the hand widening is seen and undone), the sibling
    // edits the same file. git materialises the conflicted path outside the cone; the resolution
    // is ordinary; the rest of the store never comes in.
    g('sparse-checkout', 'add', 'backend/data/data-pipeline/fetch-store');
    writeFileSync(join(wt, 'backend/data/data-pipeline/fetch-store/r1.json'), '{"ours":1}\n');
    g('add', 'backend/data/data-pipeline/fetch-store/r1.json');
    g('commit', '-qm', 'ours-r1');
    const admin = g('rev-parse', '--absolute-git-dir').trim();
    assert.ok(existsSync(join(admin, PLAN_SPARSE_MARKER)), 'marker untouched by the hand widen');
    assert.equal(
      ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      true,
      're-narrowed after the hand widen',
    );
    assert.ok(
      !existsSync(join(wt, 'backend/data/data-pipeline/fetch-store')),
      'store off disk again',
    );
    s.B && landNested(s, s.B, 'backend/data/data-pipeline/fetch-store/r1.json', '{"theirs":1}');
    g('fetch', '-q', 'origin');
    assert.throws(() => g('rebase', 'origin/master'), /CONFLICT|conflict/i);
    // The conflicted file is on disk and resolvable; the rest of the cone holds. The ONE
    // difference from a dense resolution: staging a path outside the cone needs `add --sparse`
    // (a plain `add` refuses it) -- the runbook's resolution recipe carries that flag.
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/fetch-store/r1.json')));
    writeFileSync(join(wt, 'backend/data/data-pipeline/fetch-store/r1.json'), '{"merged":1}\n');
    assert.throws(
      () => g('add', 'backend/data/data-pipeline/fetch-store/r1.json'),
      /sparse/i,
      'a plain add refuses an out-of-cone path',
    );
    g('add', '--sparse', 'backend/data/data-pipeline/fetch-store/r1.json');
    execFileSync('git', ['-C', wt, '-c', 'core.editor=true', 'rebase', '--continue'], {
      encoding: 'utf8',
    });
    g('sparse-checkout', 'reapply');
    assert.equal(g('status', '--porcelain').trim(), '');
    assert.ok(
      !existsSync(join(wt, 'backend/data/data-pipeline/fetch-store/r0.json')),
      'the rest of the store never came in',
    );
    assert.ok(
      !existsSync(join(wt, 'backend/data/data-pipeline/fetch-store/r1.json')),
      'reapply drops the resolved file off disk again',
    );
  } finally {
    s.cleanup();
  }
});

test('cloud-landed reaper is skipped when git run is injected (4810)', () => {
  let reaps = 0;
  cutWorktree('/main', '4810-test', {
    run: () => '',
    reap: () => {
      reaps++;
    },
    push: false,
    installDeps: false,
  });
  assert.equal(reaps, 0, 'mocked cuts must never touch real worktrees');
});

// plan 5385: real refs cover case-sensitive origins and existing local branches.
for (const scenario of [
  'plain collision',
  'tag plain',
  'tag adopt',
  'local old ahead',
  'local old equal',
  'local old checked out',
  'normalise',
  'delete refused',
  'other collision',
  'equal',
  'ancestor',
  'ahead',
]) {
  test(`plan 5385 (real git): ${scenario}`, () => {
    const s = makeOriginAndClones();
    const g = (dir, ...args) =>
      execFileSync('git', ['-C', dir, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    try {
      const slug = '953-SOL-Coord-identity';
      const branch = `worktree-${slug}`;
      const old = branch.toLowerCase();
      const reuse = ['equal', 'ancestor', 'ahead', 'tag plain', 'tag adopt'].includes(scenario);
      const source = reuse ? branch : old;
      g(s.B, 'checkout', '-q', '-b', source);
      if (scenario === 'ancestor') g(s.A, 'branch', branch);
      writeFileSync(join(s.B, 'work.txt'), 'adopted work\n');
      g(s.B, 'add', 'work.txt');
      g(s.B, 'commit', '-qm', 'source work');
      g(s.B, 'push', '-q', 'origin', source);
      if (['equal', 'ahead', 'tag plain', 'tag adopt'].includes(scenario)) {
        g(s.A, 'fetch', 'origin', source);
        g(s.A, 'branch', branch, `origin/${source}`);
      }
      if (scenario.startsWith('local old ')) {
        g(s.A, 'fetch', 'origin', old);
        g(s.A, 'branch', old, `origin/${old}`);
        if (scenario === 'local old checked out')
          g(s.A, 'worktree', 'add', join(s.root, 'live'), old);
      }
      if (scenario.startsWith('tag ')) g(s.A, 'tag', branch, branch);
      if (['ahead', 'local old ahead'].includes(scenario)) {
        const tip = execFileSync('git', ['-C', s.A, 'commit-tree', 'HEAD^{tree}', '-p', source], {
          input: 'local work\n',
          encoding: 'utf8',
        }).trim();
        g(s.A, 'update-ref', `refs/heads/${source}`, tip);
      }
      if (scenario === 'other collision')
        g(s.B, 'push', 'origin', `${old}:refs/heads/claude/drain-953`);
      if (scenario === 'delete refused') {
        writeFileSync(
          join(s.root, 'origin.git', 'hooks', 'pre-receive'),
          '#!/bin/sh\nwhile read old new ref; do\n  case "$new" in 0000000000000000000000000000000000000000) exit 1;; esac\ndone\n',
          { mode: 0o755 },
        );
      }
      if (scenario === 'normalise') {
        writeFileSync(
          join(s.root, 'origin.git', 'hooks', 'pre-receive'),
          '#!/bin/sh\necho transaction >> updates\ncat >> updates\n',
          { mode: 0o755 },
        );
        g(s.A, 'fetch', 'origin', old);
      }
      const before = g(s.A, 'ls-remote', 'origin', 'refs/heads/*');
      let installs = 0;
      const options = {
        push: !scenario.startsWith('tag '),
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: FREE,
        acquireAllFn: WIN,
        adopt: !['plain collision', 'tag plain'].includes(scenario),
        adoptBranch: scenario === 'other collision' ? 'claude/drain-953' : source,
        runInstall: () => {
          installs++;
        },
      };
      if (
        [
          'plain collision',
          'delete refused',
          'other collision',
          'ahead',
          'local old ahead',
          'local old checked out',
        ].includes(scenario)
      ) {
        assert.throws(
          () => cutWorktree(s.A, slug, options),
          (e) => {
            if (['ahead', 'local old ahead'].includes(scenario)) {
              assert.match(e.message, /--adopt.*REFUSED/);
              assert.match(e.message, /1 commit.*ahead/);
              assert.match(e.message, /push/i);
              assert.ok(e.message.includes(`git -C "${s.A}" branch -D ${source}`));
              assert.doesNotMatch(e.message, /--adopt=/);
            } else if (scenario === 'local old checked out') {
              assert.match(e.message, /--adopt.*REFUSED/);
              assert.match(e.message, /checked out/);
            } else {
              assert.ok(e.message.includes(old));
              assert.ok(e.message.includes(branch));
              assert.match(e.message, /--adopt=/);
              if (scenario === 'delete refused')
                assert.match(e.message, /delete.*local|local.*delete/s);
            }
            return true;
          },
        );
        assert.equal(g(s.A, 'ls-remote', 'origin', 'refs/heads/*'), before);
        assert.equal(existsSync(join(s.A, worktreePathFor(slug))), false);
      } else {
        const result = cutWorktree(s.A, slug, options);
        assert.equal(result.depsInstalled, true);
        assert.equal(installs, 1);
        assert.equal(
          g(join(s.A, worktreePathFor(slug)), 'symbolic-ref', 'HEAD'),
          `refs/heads/${branch}`,
        );
        assert.equal(g(s.A, 'rev-parse', branch), g(s.B, 'rev-parse', source));
        if (scenario === 'local old equal') {
          assert.equal(g(s.A, 'for-each-ref', '--format=%(refname)', `refs/heads/${old}`), '');
          g(s.A, 'worktree', 'remove', '--force', join(s.A, worktreePathFor(slug)));
          cutWorktree(s.A, slug, {
            push: false,
            installDeps: false,
            planTextFn: () => SPECCED_TEXT,
          });
        }
        if (scenario === 'normalise') {
          const updates = readFileSync(join(s.root, 'origin.git', 'updates'), 'utf8');
          assert.equal(
            updates.split('transaction').length - 1,
            1,
            'one atomic publish/delete transaction',
          );
          assert.ok(updates.includes(`refs/heads/${old}`));
          assert.ok(updates.includes(`refs/heads/${branch}`));
          assert.equal(g(s.A, 'ls-remote', 'origin', `refs/heads/${old}`), '');
          assert.ok(g(s.A, 'ls-remote', 'origin', `refs/heads/${branch}`));
          const refs = g(s.A, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin').split(
            '\n',
          );
          assert.ok(!refs.includes(`refs/remotes/origin/${old}`));
          assert.ok(refs.includes(`refs/remotes/origin/${branch}`));
          assert.equal(
            g(s.A, 'rev-parse', `refs/remotes/origin/${branch}`),
            g(s.B, 'rev-parse', source),
            'plan 5385: tracking ref uses the published source tip',
          );
        }
      }
    } finally {
      s.cleanup();
    }
  });
}

// plan 5385: a successful rename must not depend on another network fetch.
test('plan 5385: normalise refreshes tracking locally without fetch', () => {
  const branch = 'worktree-953-SOL-identity';
  const old = branch.toLowerCase();
  const tip = 'a'.repeat(40);
  const calls = [];
  cutWorktree('/main', '953-SOL-identity', {
    adopt: true,
    adoptBranch: old,
    planTextFn: () => SPECCED_TEXT,
    planStatusFn: FREE,
    acquireAllFn: WIN,
    installDeps: false,
    run: (args) => {
      calls.push(args);
      if (args[0] === 'ls-remote') return `${tip}\trefs/heads/${old}`;
      if (args[0] === 'rev-parse') return tip;
      if (args[0] === 'fetch' && args[2] !== old) throw new Error('no further fetch available');
      return '';
    },
  });
  assert.deepEqual(
    calls.filter((a) => a[0] === 'update-ref'),
    [
      ['update-ref', '-d', `refs/remotes/origin/${old}`],
      ['update-ref', `refs/remotes/origin/${branch}`, tip],
    ],
  );
});

// plan 5385: cleanup failures after publication explain both recovery steps.
test('plan 5385: normalise reports recovery after tracking cleanup failure', () => {
  const branch = 'worktree-953-SOL-identity';
  const old = branch.toLowerCase();
  const tip = 'a'.repeat(40);
  const calls = [];
  assert.throws(
    () =>
      cutWorktree('/main checkout', '953-SOL-identity', {
        adopt: true,
        adoptBranch: old,
        planTextFn: () => SPECCED_TEXT,
        planStatusFn: FREE,
        acquireAllFn: WIN,
        installDeps: false,
        run: (args) => {
          calls.push(args);
          if (args[0] === 'ls-remote') return `${tip}\trefs/heads/${old}`;
          if (args[0] === 'rev-parse') return tip;
          if (args[0] === 'update-ref') throw new Error('cleanup failed');
          return '';
        },
      }),
    (e) => {
      assert.ok(e.message.includes(`git -C "/main checkout" branch -D ${old}`));
      assert.ok(e.message.includes(`if it still exists, then retry with --adopt=${branch}`));
      assert.ok(calls.some((args) => args[0] === 'push'));
      return true;
    },
  );
});

const updateScript = fileURLToPath(new URL('../cut-worktree.mjs', import.meta.url));
const excludedStore = 'backend/data/data-pipeline/fetch-store';
const firstStudy = 'backend/data/new-study/nested/rows.json';

function gitIn(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}

function updateFixture(t, slug = '1234-Infra-x') {
  const s = makeSparseOrigin();
  t.after(s.cleanup);
  cutWorktree(s.A, slug, { push: false, installDeps: false });
  const wt = join(s.A, '.claude', 'worktrees', slug);
  return {
    ...s,
    wt,
    g: (...args) => gitIn(wt, ...args),
    land: (path, content = '[]') => landNested(s, s.B, path, content),
  };
}

function updateCli(...args) {
  // Local fixture commands take under a second after setup. Bound child Git startup as well.
  const run = spawnSync(process.execPath, [updateScript, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (run.error) throw run.error;
  return run;
}

function updateOk(wt) {
  const run = updateCli('--update', '--dir', wt);
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

function updateRefused(args, diagnostic) {
  const run = updateCli('--update', ...args);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, diagnostic);
  return run.stderr;
}

test('plan 7255: refresh repairs a sibling omitted by a raw merge', (t) => {
  const { wt, g, land } = updateFixture(t);
  land(firstStudy);
  g('fetch', 'origin');
  g('merge', 'origin/master');
  assert.ok(!existsSync(join(wt, firstStudy)));
  const head = g('rev-parse', 'HEAD').trim();
  assert.deepEqual(updateOk(wt), { updated: true, merged: false, head, sparse: 'refreshed' });
  assert.equal(readFileSync(join(wt, firstStudy), 'utf8'), '[]\n');
});

test('plan 7255: successive updates include incoming and branch-only siblings', (t) => {
  const { wt, g, land } = updateFixture(t);
  const branchOnly = 'backend/data/branch-only/rows.json';
  mkdirSync(dirname(join(wt, branchOnly)));
  writeFileSync(join(wt, branchOnly), '[]\n');
  g('add', '--sparse', branchOnly);
  g('commit', '-qm', 'branch-only study');
  const branchHead = g('rev-parse', 'HEAD').trim();
  const secondStudy = 'backend/data/data-pipeline/new-study/nested/rows.json';
  for (const path of [firstStudy, secondStudy]) {
    land(path);
    assert.equal(updateOk(wt).merged, true);
    assert.ok(existsSync(join(wt, path)));
    assert.ok(existsSync(join(wt, branchOnly)));
    assert.ok(!existsSync(join(wt, excludedStore)));
    const storeEntries = g('ls-files', '-t', '--', excludedStore).trim().split('\n');
    assert.equal(storeEntries.length, 20);
    assert.ok(storeEntries.every((entry) => entry.startsWith('S ')));
  }
  assert.ok(existsSync(join(wt, firstStudy)));
  g('merge-base', '--is-ancestor', branchHead, 'HEAD');
});

test('plan 7255: widened worktrees update and keep the store on disk', (t) => {
  const { wt, g, land } = updateFixture(t);
  const widen = updateCli('--widen', '--dir', wt);
  assert.equal(widen.status, 0, widen.stderr);
  land(firstStudy);
  assert.equal(updateOk(wt).sparse, 'widened');
  assert.equal(g('config', '--worktree', '--get', 'core.sparseCheckout').trim(), 'false');
  assert.ok(existsSync(join(wt, excludedStore, 'r0.json')));
  assert.ok(existsSync(join(wt, firstStudy)));
});

test('plan 7255: dense and unmanaged worktrees update without refreshing a cone', (t) => {
  const { wt, g, land } = updateFixture(t, '1235-DQ-y');
  land(firstStudy);
  assert.equal(updateOk(wt).sparse, 'dense');
  assert.ok(existsSync(join(wt, excludedStore, 'r0.json')));
  g('sparse-checkout', 'set', '--cone', 'frontend');
  const cone = g('sparse-checkout', 'list');
  land('backend/data/later-study/rows.json');
  const updated = updateOk(wt);
  assert.equal(updated.merged, true);
  assert.equal(updated.sparse, 'unmanaged');
  assert.equal(g('sparse-checkout', 'list'), cone);
  assert.ok(!existsSync(join(wt, firstStudy)));
});

test('plan 7255: staged and unstaged kept-path edits survive a refresh', (t) => {
  const { wt, g, land } = updateFixture(t);
  const file = join(wt, 'backend/data/README.md');
  writeFileSync(file, 'staged\n');
  g('add', 'backend/data/README.md');
  writeFileSync(file, 'unstaged\n');
  const snapshot = () => [g('diff'), g('diff', '--cached'), readFileSync(file, 'utf8')];
  const before = snapshot();
  land(firstStudy);
  assert.equal(updateOk(wt).sparse, 'refreshed');
  assert.deepEqual(snapshot(), before);
});

test('plan 7255: an unrelated staged edit never rides into the update merge commit', (t) => {
  const { wt, g, land } = updateFixture(t);
  writeFileSync(join(wt, 'branch-only.txt'), 'ours\n');
  g('add', 'branch-only.txt');
  g('commit', '-qm', 'diverge');
  const head = g('rev-parse', 'HEAD');
  const path = 'backend/data/README.md';
  writeFileSync(join(wt, path), 'staged\n');
  g('add', path);
  land(firstStudy);

  const run = updateCli('--update', '--dir', wt);
  assert.equal(g('rev-parse', 'HEAD'), head);
  assert.equal(g('show', `:${path}`), 'staged\n');
  assert.match(g('diff', '--cached', '--', path), /^\+staged$/m);
  assert.notEqual(run.status, 0);
  assert.ok(!existsSync(join(g('rev-parse', '--absolute-git-dir').trim(), 'MERGE_HEAD')));
  assert.match(
    run.stderr,
    /Your local changes to the following files would be overwritten by merge/,
  );
});

test('plan 7255: a fast-forward leaves an unrelated edit staged', (t) => {
  const { wt, g, land } = updateFixture(t);
  const path = 'backend/data/README.md';
  const committed = g('show', `HEAD:${path}`);
  writeFileSync(join(wt, path), 'staged\n');
  g('add', path);
  land(firstStudy);

  assert.equal(updateOk(wt).merged, true);
  assert.equal(g('rev-parse', 'HEAD'), g('rev-parse', 'origin/master'));
  assert.equal(g('show', `HEAD:${path}`), committed);
  assert.equal(g('show', `:${path}`), 'staged\n');
  assert.match(g('diff', '--cached', '--', path), /^\+staged$/m);
});

test('plan 7255: conflict survives refusal and resolution can retry the refresh', (t) => {
  const { wt, g, land } = updateFixture(t);
  const path = 'backend/data/README.md';
  const file = join(wt, path);
  writeFileSync(file, 'ours\n');
  g('commit', '-qam', 'ours');
  land(path, 'theirs');
  land(firstStudy);
  const message = updateRefused(['--dir', wt], /resolve.*commit.*rerun/is);
  assert.ok(message.includes(wt));
  const mergeHead = g('rev-parse', 'MERGE_HEAD');
  assert.match(readFileSync(file, 'utf8'), /<<<<<<< /);
  land('origin-advanced.txt');
  updateRefused(['--dir', wt], /MERGE_HEAD.*in progress/i);
  assert.equal(g('rev-parse', 'MERGE_HEAD'), mergeHead);
  assert.equal(g('rev-parse', 'origin/master'), mergeHead, 'refusal happens before fetch');
  writeFileSync(file, 'resolved\n');
  g('add', path);
  g('commit', '-qm', 'resolve');
  assert.equal(updateOk(wt).sparse, 'refreshed');
  assert.ok(existsSync(join(wt, firstStudy)));
});

test('plan 7255: an emptied exclude list turns a sparse worktree dense on update', (t) => {
  const { wt, g, land } = updateFixture(t);
  const storeFile = join(wt, excludedStore, 'r0.json');
  assert.ok(!existsSync(storeFile));
  land('coord.config.json', JSON.stringify({ planWorktreeExcludedPaths: [] }));

  assert.equal(updateOk(wt).sparse, 'widened');
  assert.equal(g('config', '--worktree', '--get', 'core.sparseCheckout').trim(), 'false');
  assert.ok(existsSync(storeFile));
  const head = g('rev-parse', 'HEAD').trim();
  assert.deepEqual(updateOk(wt), { updated: true, merged: false, head, sparse: 'widened' });
});

test('plan 7255: an emptied exclude list reports a failed dense switch and retries', async (t) => {
  const { wt, g, land } = updateFixture(t);
  // front-door-ok: simulating a Git disable failure needs the _git seam, which the CLI cannot reach.
  const { updateWorktree } = await import('./cut-worktree.mjs');
  const { git } = await import('./coord-git.mjs');
  const storeFile = join(wt, excludedStore, 'r0.json');
  land('coord.config.json', JSON.stringify({ planWorktreeExcludedPaths: [] }));

  assert.throws(
    () =>
      updateWorktree(wt, {
        attempts: 1,
        delayMs: 1,
        _git(dir, args, opts) {
          if (args[0] === 'sparse-checkout' && args[1] === 'disable') {
            throw Object.assign(new Error('fatal: simulated disable failure'), {
              stderr: 'fatal: simulated disable failure',
            });
          }
          return git(dir, args, opts);
        },
      }),
    /merge succeeded.*HEAD advanced.*sparse refresh failed.*dense/is,
  );
  assert.equal(g('config', '--worktree', '--get', 'core.sparseCheckout').trim(), 'true');
  assert.ok(!existsSync(storeFile));

  const retry = updateOk(wt);
  assert.equal(retry.sparse, 'widened');
  assert.equal(retry.merged, false);
  assert.ok(existsSync(storeFile));
});

test('plan 7255: new excludes cannot narrow away a tracked edit', (t) => {
  const { wt, g, land } = updateFixture(t);
  const file = join(wt, 'backend/data/other-study/rows.json');
  writeFileSync(file, '[1]\n');
  const before = g('rev-parse', 'HEAD').trim();
  land(
    'coord.config.json',
    JSON.stringify({
      planWorktreeExcludedPaths: [...PLAN_WORKTREE_EXCLUDED_PATHS, 'backend/data/other-study'],
    }),
  );
  const diagnostic = updateRefused(
    ['--dir', wt],
    /merge succeeded.*HEAD advanced.*sparse refresh failed.*rerun/is,
  );
  const after = g('rev-parse', 'HEAD').trim();
  assert.notEqual(after, before);
  assert.ok(diagnostic.includes(after));
  assert.match(diagnostic, /other-study/);
  assert.equal(readFileSync(file, 'utf8'), '[1]\n');
  assert.equal(g('config', '--worktree', '--get', 'core.sparseCheckout').trim(), 'true');
  assert.match(g('sparse-checkout', 'list'), /other-study/);
});

test('plan 7255: index lock preserves sparse mode and retry keeps the same HEAD', async (t) => {
  const { wt, g, land } = updateFixture(t);
  // front-door-ok: injecting an index lock at sparse refresh needs the _git seam, which the CLI cannot reach.
  const { updateWorktree } = await import('./cut-worktree.mjs');
  const { git } = await import('./coord-git.mjs');
  const admin = g('rev-parse', '--absolute-git-dir').trim();
  const marker = join(admin, PLAN_SPARSE_MARKER);
  const lock = join(admin, 'index.lock');
  const oldMarker = readFileSync(marker, 'utf8');
  writeFileSync(join(wt, 'branch-only.txt'), 'ours\n');
  g('add', 'branch-only.txt');
  g('commit', '-qm', 'diverge');
  const before = g('rev-parse', 'HEAD').trim();
  land(firstStudy);
  const sets = [];
  assert.throws(
    () =>
      updateWorktree(wt, {
        attempts: 2,
        delayMs: 1,
        _git(dir, args, opts) {
          if (args[0] === 'sparse-checkout' && args[1] === 'set') {
            sets.push(args);
            if (sets.length === 1) writeFileSync(lock, '');
          }
          return git(dir, args, opts);
        },
      }),
    /merge succeeded.*HEAD advanced.*sparse refresh failed.*index\.lock/is,
  );
  assert.equal(sets.length, 2);
  assert.ok(sets.every((args) => args.includes('--sparse-index')));
  const head = g('rev-parse', 'HEAD').trim();
  const count = g('rev-list', '--count', 'HEAD');
  assert.notEqual(head, before);
  assert.equal(g('config', '--worktree', '--get', 'core.sparseCheckout').trim(), 'true');
  assert.equal(readFileSync(marker, 'utf8'), oldMarker);
  unlinkSync(lock);
  assert.deepEqual(updateOk(wt), { updated: true, merged: false, head, sparse: 'refreshed' });
  assert.equal(g('rev-list', '--count', 'HEAD'), count);
  assert.ok(existsSync(join(wt, firstStudy)));
});

test('plan 7255: older Git falls back to plain cone mode', async (t) => {
  const { wt, land } = updateFixture(t);
  // front-door-ok: simulating older Git needs the _git seam, which the CLI cannot reach.
  const { updateWorktree } = await import('./cut-worktree.mjs');
  const { git } = await import('./coord-git.mjs');
  land(firstStudy);
  const sets = [];
  const result = updateWorktree(wt, {
    _git(dir, args, opts) {
      if (args[0] === 'sparse-checkout' && args[1] === 'set') {
        sets.push(args.includes('--sparse-index'));
        if (args.includes('--sparse-index')) throw new Error('error: unknown option sparse-index');
      }
      return git(dir, args, opts);
    },
  });
  assert.deepEqual(sets, [true, false]);
  assert.equal(result.sparse, 'refreshed');
  assert.ok(existsSync(join(wt, firstStudy)));
});

test('plan 7255: update refuses invalid directories, branches and flags', (t) => {
  const { A, wt, g, land } = updateFixture(t);
  const originBefore = g('rev-parse', 'origin/master');
  land(firstStudy);
  updateRefused(['--dir', A], /linked worktree/i);
  updateRefused(['--dir', join(wt, 'backend')], /worktree root/i);
  g('switch', '-qc', 'ordinary');
  updateRefused(['--dir', wt], /worktree-\*/);
  g('switch', '-q', '--detach');
  updateRefused(['--dir', wt], /detached/i);
  updateRefused([], /--update requires --dir/);
  for (const flag of [
    '--widen',
    '--narrow',
    '--dense',
    '--no-install',
    '--adopt',
    '--taken-over-from=who',
  ]) {
    updateRefused(['--dir', wt, flag], /--update takes no other flag/);
  }
  assert.equal(g('rev-parse', 'origin/master'), originBefore, 'invalid requests never fetched');
});

test('plan 7255: native dirty-overwrite refusal preserves the edit', (t) => {
  const { wt, g, land } = updateFixture(t);
  const path = 'backend/data/README.md';
  const file = join(wt, path);
  writeFileSync(file, 'uncommitted\n');
  const head = g('rev-parse', 'HEAD');
  land(path, 'incoming');
  const message = updateRefused(['--dir', wt], /local changes.*overwritten by merge/is);
  assert.doesNotMatch(message, /resolve.*commit.*rerun/is);
  assert.equal(g('rev-parse', 'HEAD'), head);
  assert.ok(!existsSync(join(g('rev-parse', '--absolute-git-dir').trim(), 'MERGE_HEAD')));
  assert.equal(readFileSync(file, 'utf8'), 'uncommitted\n');
});
test('recovery follows a fresh cut and its last ordinary push without republishing', () => {
  const order = [];
  const r = cutWorktree('/main', '9206-test', {
    installDeps: false,
    run: (args) => {
      order.push(args[0]);
      return '';
    },
    recover: () => {
      order.push('recover');
      return { status: 'restored', head: 'a'.repeat(40) };
    },
  });
  assert.deepEqual(order.slice(-2), ['push', 'recover']);
  assert.equal(r.recovery.status, 'restored');
});
