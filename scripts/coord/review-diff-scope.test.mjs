import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/review-diff-scope.test.mjs — name-paired tests for the genuinely new module
// scripts/coord/review-diff-scope.mjs (plan 3093). That name-pair IS the one-line justification
// the repo requires for a new `scripts/*.test.mjs` file; there is no existing test file
// whose module owns the review diff-scope rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { cleanGitEnv } from '../test-helpers/clean-git-env.mjs';
import { applyDispositions, buildReviewRecord } from './review-record-store.mjs';
import { isReviewablePath } from './reviewable-paths.mjs';
import { recordLaunch, readLaunchCount } from './review-round-cap.mjs';
import {
  CORE_REVIEW_DIFF_EXCLUDES,
  MANDATORY_REVIEW_SOURCE_ROOTS,
  reviewDiffExcludesFor,
  excludePathspecs,
  scopedPathspecs,
  scopedDiffArgs,
  diffArgvs,
  runPathspecDiff,
  resolveReviewExcludes,
  MAX_GIT_ARGV_CHARS,
  scopedDiffCommand,
  isExcludedPath,
  partitionPaths,
  excludedNote,
  excludedCountFor,
  materializeScopedDiff,
  main,
  resolveReviewLaunch,
  reviewLaunchCapDecision,
  parkReviewFindings,
} from './review-diff-scope.mjs';

const mkdtempSync = trackedMkdtempSync();

// plan 4071 T2 / plan 3958: vetapp's own row (coord.config.json's `reviewDiffExcludes`), merged
// with the core list. A fixed, portable literal matching today's real vetapp value — rather than
// a live read of coord.config.json: the public coord-kit's own config carries no
// reviewDiffExcludes at all, so a self-resolved read degrades to CORE_REVIEW_DIFF_EXCLUDES alone
// and every test below that exercises the vetapp-scoped (backend/data, backend/src/data/seed)
// behaviour goes stale.
const VETAPP_EXCLUDES = reviewDiffExcludesFor(['backend/data', 'backend/src/data/seed']);

// A seed shard path, built SEGMENT-WISE on purpose. Spelled as one quoted literal it
// would trip `scripts/assert-seed-io-seam.mjs`, which cannot tell a throwaway fixture
// path from a real direct seed open — and it is right not to try. The guard's own header
// names segment-wise builds as the sanctioned form, so this stays a fixture without
// weakening the gate or growing its grandfather list (which may only shrink).
const SEED_SHARD = ['backend', 'src', 'data', 'seed', 'records', 'SE', 'rec-001.json'].join('/');

// ─── The core list + the merge ──────────────────────────────────────────────
test('CORE_REVIEW_DIFF_EXCLUDES: exactly the three project-agnostic data-artifact roots', () => {
  assert.deepEqual(CORE_REVIEW_DIFF_EXCLUDES, ['output', 'input', 'pnpm-lock.yaml']);
});

test('reviewDiffExcludesFor: merges core + config, core first, deduplicated', () => {
  assert.deepEqual(reviewDiffExcludesFor([]), CORE_REVIEW_DIFF_EXCLUDES);
  assert.deepEqual(reviewDiffExcludesFor(['backend/data']), [
    ...CORE_REVIEW_DIFF_EXCLUDES,
    'backend/data',
  ]);
  // A config entry that duplicates a core one must not appear twice.
  assert.deepEqual(reviewDiffExcludesFor(['output', 'backend/data']), [
    ...CORE_REVIEW_DIFF_EXCLUDES,
    'backend/data',
  ]);
});

test('configured exclusions normalise human path spellings before root refusal and deduplication', () => {
  for (const entry of ['scripts/', './scripts', './scripts///', 'backend/src/']) {
    assert.throws(
      () => reviewDiffExcludesFor([entry]),
      /would hide the mandatory review root/,
      entry,
    );
  }
  assert.deepEqual(
    reviewDiffExcludesFor(['backend/src/data/seed/', './backend/src/data/seed', './output/']),
    [...CORE_REVIEW_DIFF_EXCLUDES, 'backend/src/data/seed'],
  );
  assert.deepEqual(reviewDiffExcludesFor(['./backend/src/data/seed/']), [
    ...CORE_REVIEW_DIFF_EXCLUDES,
    'backend/src/data/seed',
  ]);
});

test('reviewDiffExcludesFor refuses non-canonical exclusions', () => {
  for (const entry of [
    '/scripts',
    'scripts/.',
    'a/../scripts',
    'C:/repo/backend/data',
    'c:\\repo',
    'backend\\data',
  ]) {
    assert.throws(
      () => reviewDiffExcludesFor([entry]),
      (error) => {
        assert.match(error.message, /^review-diff-scope:/);
        assert.ok(error.message.includes(`"${entry}"`));
        assert.match(error.message, /repo-relative path like "backend\/src\/data\/seed"/);
        return true;
      },
    );
  }
});

test('CLI launch refuses a configured mandatory root with a trailing slash', async () => {
  const dir = initRepo();
  write(dir, 'coord.config.json', JSON.stringify({ reviewDiffExcludes: ['scripts/'] }));
  write(dir, 'scripts/a.mjs', 'export const a = 1;\n');
  const base = commit(dir, 'base');
  execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/master', base], {
    env: cleanGitEnv(),
  });
  write(dir, 'scripts/a.mjs', 'export const a = 2;\n');
  commit(dir, 'tip');
  const result = await runCliInProcess(
    ['launch', '--out', join(dir, 'review.patch'), '--repo', dir],
    dir,
  );
  assert.equal(result.status, 2);
  assert.match(result.stderr, /entry "scripts" would hide the mandatory review root "scripts"/);
});

// plan 4071 review round 1 (finding e26400): a configured reviewDiffExcludes entry can never
// hide a mandatory review source root wholesale -- see the header comment on
// MANDATORY_REVIEW_SOURCE_ROOTS in review-diff-scope.mjs for why this must be a loud refusal
// rather than a silent drop.
test('reviewDiffExcludesFor: an entry equal to, or an ancestor of, a mandatory review root is REFUSED', () => {
  assert.throws(() => reviewDiffExcludesFor(['scripts']), /mandatory review root "scripts"/);
  assert.throws(
    () => reviewDiffExcludesFor(['backend/src']),
    /mandatory review root "backend\/src"/,
  );
  // An ancestor of the root (not the root itself) is refused too -- it would hide the whole
  // root beneath it just as completely.
  assert.throws(() => reviewDiffExcludesFor(['backend']), /mandatory review root "backend\/src"/);
  assert.throws(
    () => reviewDiffExcludesFor(['frontend/src']),
    /mandatory review root "frontend\/src"/,
  );
  assert.throws(() => reviewDiffExcludesFor(['shared/src']), /mandatory review root "shared\/src"/);
});

test('reviewDiffExcludesFor: an entry NESTED inside a mandatory review root is accepted -- it narrows the hidden set, it does not cover the root', () => {
  assert.deepEqual(reviewDiffExcludesFor(['backend/src/data/seed']), [
    ...CORE_REVIEW_DIFF_EXCLUDES,
    'backend/src/data/seed',
  ]);
  // The vetapp row (`backend/data`, `backend/src/data/seed`) reproduces exactly, unchanged.
  assert.deepEqual(reviewDiffExcludesFor(['backend/data', 'backend/src/data/seed']), [
    ...CORE_REVIEW_DIFF_EXCLUDES,
    'backend/data',
    'backend/src/data/seed',
  ]);
});

test('reviewDiffExcludesFor: an empty string entry is refused', () => {
  assert.throws(() => reviewDiffExcludesFor(['']), /empty string/);
});

// The equal-or-ancestor guard still applies to the LITERAL form of a protected root -- these
// entries pass the literal check (no glob, no decoration) and are refused by the root check.
test('reviewDiffExcludesFor: a literal entry equal to, or an ancestor of, a mandatory review root is still refused', () => {
  assert.throws(() => reviewDiffExcludesFor(['scripts']), /mandatory review root "scripts"/);
  assert.throws(
    () => reviewDiffExcludesFor(['backend/src']),
    /mandatory review root "backend\/src"/,
  );
  assert.throws(() => reviewDiffExcludesFor(['backend']), /mandatory review root "backend\/src"/);
});

// Round-3's own regression guard: the JS partition (`isExcludedPath`) and git's pathspec
// must agree by construction now that every exclude entry is literal -- pinned against a
// REAL git diff on a fixture repo, not just against each other's logic.
test('reviewDiffExcludesFor + isExcludedPath: the JS partition and a real git pathspec diff agree exactly, for excludes that used to slip past the old glob normalizer', () => {
  const dir = initRepo();
  write(dir, 'scripts/keep.mjs', 'a\n');
  write(dir, 'scripts/data/nested.mjs', 'a\n');
  write(dir, 'backend/src/app.ts', 'a\n');
  write(dir, 'backend/src/data/seed/rec-001.json', 'a\n');
  write(dir, 'backend/data/big.json', 'a\n');
  const base = commit(dir, 'base');
  write(dir, 'scripts/keep.mjs', 'b\n');
  write(dir, 'scripts/data/nested.mjs', 'b\n');
  write(dir, 'backend/src/app.ts', 'b\n');
  write(dir, 'backend/src/data/seed/rec-001.json', 'b\n');
  write(dir, 'backend/data/big.json', 'b\n');
  const head = commit(dir, 'head');

  const excludes = reviewDiffExcludesFor(['backend/data', 'backend/src/data/seed']);
  const allFiles = execFileSync('git', ['-C', dir, 'diff', '--name-only', base, head], {
    env: cleanGitEnv(),
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .filter(Boolean);
  const { included: jsIncluded } = partitionPaths(allFiles, excludes);

  const gitIncluded = execFileSync(
    'git',
    ['-C', dir, 'diff', '--name-only', base, head, '--', ...scopedPathspecs(excludes)],
    { env: cleanGitEnv(), encoding: 'utf8' },
  )
    .split(/\r?\n/)
    .filter(Boolean);

  assert.deepEqual(jsIncluded.sort(), gitIncluded.sort());
  assert.deepEqual(jsIncluded.sort(), [
    'backend/src/app.ts',
    'scripts/data/nested.mjs',
    'scripts/keep.mjs',
  ]);
});

test('MANDATORY_REVIEW_SOURCE_ROOTS: the four CLAUDE.md-mandated review roots, frozen', () => {
  assert.deepEqual(MANDATORY_REVIEW_SOURCE_ROOTS, [
    'frontend/src',
    'backend/src',
    'shared/src',
    'scripts',
  ]);
  assert.ok(Object.isFrozen(MANDATORY_REVIEW_SOURCE_ROOTS));
});

// ─── Pathspec assembly ──────────────────────────────────────────────────────
test('excludePathspecs: every entry gets git top+exclude magic', () => {
  assert.deepEqual(excludePathspecs(VETAPP_EXCLUDES), [
    ':(top,exclude,literal)output',
    ':(top,exclude,literal)input',
    ':(top,exclude,literal)pnpm-lock.yaml',
    ':(top,exclude,literal)backend/data',
    ':(top,exclude,literal)backend/src/data/seed',
  ]);
});

// The pathspec tail must be EXCLUDE-ONLY. A leading `:/` ("match everything") would be a
// no-op for the default whole-repo diff but would silently WIDEN an explicit-target diff
// the claude-review lane had already narrowed to one file — the round-1 review's
// highest-count finding. Pinning the absence is the regression guard.
test('scopedPathspecs: exclude-only, never a `:/` match-everything pathspec', () => {
  const specs = scopedPathspecs(VETAPP_EXCLUDES);
  assert.deepEqual(specs, excludePathspecs(VETAPP_EXCLUDES));
  assert.ok(!specs.includes(':/'), 'a `:/` here would widen an already-narrowed target');
});

test('scopedDiffArgs: options precede the commits, and `--` precedes the pathspecs', () => {
  const args = scopedDiffArgs(['base', 'head'], ['--name-only'], VETAPP_EXCLUDES);
  assert.deepEqual(args.slice(0, 4), ['diff', '--name-only', 'base', 'head']);
  // Without the separator git would try to resolve a leading `:` pathspec as a revision.
  assert.equal(args[4], '--');
  assert.deepEqual(args.slice(5), scopedPathspecs(VETAPP_EXCLUDES));
});

test('scopedPathspecs: appending to a narrowed pathspec keeps it narrowed', () => {
  const dir = initRepo();
  write(dir, 'scripts/keep.mjs', 'a\n');
  write(dir, 'frontend/src/app.tsx', 'a\n');
  write(dir, 'backend/data/big.json', '{}\n');
  const base = commit(dir, 'base');
  write(dir, 'scripts/keep.mjs', 'b\n');
  write(dir, 'frontend/src/app.tsx', 'b\n');
  write(dir, 'backend/data/big.json', '{"x":1}\n');
  const head = commit(dir, 'head');

  // Exactly what the claude-review explicit-target branch now builds: an existing narrow
  // pathspec, with the exclusion appended to the SAME list.
  const out = execFileSync(
    'git',
    [
      '-C',
      dir,
      'diff',
      '--name-only',
      base,
      head,
      '--',
      'scripts',
      ...scopedPathspecs(VETAPP_EXCLUDES),
    ],
    { env: cleanGitEnv(), encoding: 'utf8' },
  );
  assert.deepEqual(out.split(/\r?\n/).filter(Boolean), ['scripts/keep.mjs']);
});

test('scopedDiffArgs: a single range string is passed through unsplit', () => {
  const args = scopedDiffArgs(['origin/master...HEAD']);
  assert.deepEqual(args.slice(0, 3), ['diff', 'origin/master...HEAD', '--']);
});

test('scopedDiffCommand: quotes the pathspecs and leaves refs bare', () => {
  const cmd = scopedDiffCommand(['base', 'head'], [], VETAPP_EXCLUDES);
  assert.ok(cmd.startsWith('git diff base head -- '), cmd);
  // The pathspecs carry `:`, `(`, `)` and `!` — a shell would mangle them unquoted, and
  // this string is the fallback command a downstream agent is told to paste and run.
  assert.ok(cmd.includes(`':(top,exclude,literal)backend/data'`), cmd);
  assert.ok(!cmd.includes(`':/'`), cmd);
});

// ─── Path membership ────────────────────────────────────────────────────────
test('isExcludedPath: matches whole path components, never bare prefixes', () => {
  assert.equal(isExcludedPath('backend/data/regression-study-2141/x.json', VETAPP_EXCLUDES), true);
  assert.equal(isExcludedPath('backend/data', VETAPP_EXCLUDES), true);
  // The trap this rule exists for: a sibling directory whose name STARTS with an
  // excluded one is reviewable source and must survive.
  assert.equal(isExcludedPath('backend/database/pool.ts', VETAPP_EXCLUDES), false);
  assert.equal(isExcludedPath('backend/data-loader.ts', VETAPP_EXCLUDES), false);
});

test('isExcludedPath: excludes are anchored at the repo root', () => {
  assert.equal(isExcludedPath('pnpm-lock.yaml', VETAPP_EXCLUDES), true);
  assert.equal(isExcludedPath('output/reports/a.md', VETAPP_EXCLUDES), true);
  // Same basename, different subtree — `top` magic means these are NOT excluded.
  assert.equal(isExcludedPath('frontend/pnpm-lock.yaml', VETAPP_EXCLUDES), false);
  assert.equal(isExcludedPath('scripts/output/x.mjs', VETAPP_EXCLUDES), false);
});

test('isExcludedPath: app source and docs stay in scope', () => {
  for (const p of [
    'scripts/gpt-review.mjs',
    'backend/src/routes/slots.ts',
    'frontend/src/app/page.tsx',
    'shared/src/schemas.ts',
    'docs/runbooks/review-calibration.md',
    'backend/src/data/chains.ts',
  ]) {
    assert.equal(isExcludedPath(p, VETAPP_EXCLUDES), false, p);
  }
});

test('isExcludedPath: normalizes backslashes and a leading ./', () => {
  assert.equal(isExcludedPath('backend\\data\\x.json', VETAPP_EXCLUDES), true);
  assert.equal(isExcludedPath('./output/reports/a.md', VETAPP_EXCLUDES), true);
});

test('isExcludedPath: defaults to the CORE list when no project excludes are given', () => {
  assert.equal(isExcludedPath('output/reports/a.md'), true);
  assert.equal(isExcludedPath('backend/data/x.json'), false); // not core — needs the config row
});

test('partitionPaths: splits a mixed list, preserving order within each side', () => {
  const { included, excluded } = partitionPaths(
    ['scripts/a.mjs', 'backend/data/b.json', 'backend/src/c.ts', 'output/reports/d.md', SEED_SHARD],
    VETAPP_EXCLUDES,
  );
  assert.deepEqual(included, ['scripts/a.mjs', 'backend/src/c.ts']);
  assert.deepEqual(excluded, ['backend/data/b.json', 'output/reports/d.md', SEED_SHARD]);
});

// ─── The no-silent-truncation sentence ──────────────────────────────────────
test('excludedNote: empty when nothing was dropped', () => {
  assert.equal(excludedNote(0, VETAPP_EXCLUDES), '');
  assert.equal(excludedNote(undefined, VETAPP_EXCLUDES), '');
});

test('excludedNote: names the count and the excluded roots', () => {
  const note = excludedNote(612, VETAPP_EXCLUDES);
  assert.ok(note.includes('612'), note);
  for (const ex of VETAPP_EXCLUDES) assert.ok(note.includes(ex), `${ex} missing: ${note}`);
});

// Round-2 review, 6 findings across 5 angles: under --include-worktree an excluded file
// may be an uncommitted edit, so calling every exclusion "committed" gives the reviewer
// false provenance about what the range actually did.
test('excludedNote: never claims the excluded files were committed', () => {
  assert.ok(!/committed/i.test(excludedNote(3, VETAPP_EXCLUDES)), excludedNote(3, VETAPP_EXCLUDES));
});

test('excludedCountFor: counts what the exclusion drops from a caller-built diff command', () => {
  const dir = initRepo();
  write(dir, 'scripts/keep.mjs', 'a\n');
  write(dir, 'backend/data/one.json', '{}\n');
  write(dir, 'backend/data/two.json', '{}\n');
  const base = commit(dir, 'base');
  write(dir, 'scripts/keep.mjs', 'b\n');
  write(dir, 'backend/data/one.json', '{"x":1}\n');
  write(dir, 'backend/data/two.json', '{"x":1}\n');
  const head = commit(dir, 'head');

  assert.equal(excludedCountFor({ targets: [base, head], cwd: dir, excludes: VETAPP_EXCLUDES }), 2);
  // Honors the caller's own narrowing: a command already scoped to scripts/ drops nothing.
  assert.equal(
    excludedCountFor({
      targets: [base, head],
      pathspecs: ['scripts'],
      cwd: dir,
      excludes: VETAPP_EXCLUDES,
    }),
    0,
  );
});

test('CLI note-for: emits the finished sentence, empty when nothing was dropped', () => {
  const dir = initRepo();
  // This throwaway repo carries no coord.config.json of its own, so the CLI resolves the
  // CORE list only — the changed data file must be under a CORE-excluded root ('output/'),
  // not a config-only addition ('backend/data'), or the CLI would (correctly) not drop it.
  write(dir, 'scripts/keep.mjs', 'a\n');
  write(dir, 'output/reports/one.md', 'x\n');
  const base = commit(dir, 'base');
  write(dir, 'scripts/keep.mjs', 'b\n');
  write(dir, 'output/reports/one.md', 'y\n');
  const head = commit(dir, 'head');

  const lines = [];
  const orig = console.log;
  console.log = (m) => lines.push(m);
  try {
    assert.equal(main(['note-for', base, head], dir), 0);
    assert.equal(main(['note-for', base, head, '--', 'scripts'], dir), 0);
  } finally {
    console.log = orig;
  }
  assert.equal(lines[0], excludedNote(1, CORE_REVIEW_DIFF_EXCLUDES));
  assert.equal(lines[1], '', 'a caller-narrowed command that drops nothing prints nothing');
});

test('CLI note: prints the shared sentence so the explicit-target lane can emit it too', () => {
  const dir = initRepo();
  const lines = [];
  const orig = console.log;
  console.log = (m) => lines.push(m);
  try {
    assert.equal(main(['note', '7'], dir), 0);
  } finally {
    console.log = orig;
  }
  assert.equal(lines[0], excludedNote(7, CORE_REVIEW_DIFF_EXCLUDES));

  const errs = [];
  const origErr = console.error;
  console.error = (m) => errs.push(m);
  try {
    assert.equal(main(['note'], dir), 2);
    assert.equal(main(['note', 'abc'], dir), 2);
    assert.equal(main(['note', '-1'], dir), 2);
  } finally {
    console.error = origErr;
  }
});

// ─── End-to-end against a real git repo ─────────────────────────────────────
function initRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'review-diff-scope-'));
  const env = cleanGitEnv();
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'base'], { env });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 't@t'], { env });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 't'], { env });
  execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false'], { env });
  return dir;
}

function write(dir, rel, body) {
  const abs = join(dir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, body);
}

function commit(dir, message) {
  const env = cleanGitEnv();
  execFileSync('git', ['-C', dir, 'add', '-A'], { env });
  execFileSync('git', ['-C', dir, 'commit', '-qm', message], { env });
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).trim();
}

test('materializeScopedDiff: a range mixing app source with data artifacts yields only the source', () => {
  const dir = initRepo();
  write(dir, 'scripts/keep.mjs', 'export const a = 1;\n');
  write(dir, 'backend/data/big.json', '{"v":1}\n');
  write(dir, SEED_SHARD, '{"id":"rec-001"}\n');
  const base = commit(dir, 'base');

  write(dir, 'scripts/keep.mjs', 'export const a = 2;\n');
  write(dir, 'backend/data/big.json', '{"v":2}\n');
  write(dir, SEED_SHARD, '{"id":"rec-001","x":1}\n');
  write(dir, 'output/reports/report.md', '# report\n');
  write(dir, 'docs/runbooks/note.md', 'docs stay in scope\n');
  const head = commit(dir, 'head');

  const out = join(dir, '.scratch', 'diff.patch');
  const res = materializeScopedDiff({
    targets: [base, head],
    outPath: out,
    cwd: dir,
    excludes: VETAPP_EXCLUDES,
  });
  const patch = readFileSync(out, 'utf8');

  assert.ok(patch.includes('scripts/keep.mjs'), 'app source must be in the patch');
  assert.ok(patch.includes('docs/runbooks/note.md'), 'docs must stay in the patch');
  // The whole point: excluded hunks never exist in the artifact at any point, so a
  // reviewer's file read and the finder timeouts both see only reviewable bytes.
  assert.ok(!patch.includes('backend/data/big.json'), 'data artifact leaked into the patch');
  assert.ok(!patch.includes('output/reports/report.md'), 'output report leaked into the patch');
  assert.ok(!patch.includes('rec-001.json'), 'seed row leaked into the patch');

  assert.deepEqual(res.files.sort(), ['docs/runbooks/note.md', 'scripts/keep.mjs']);
  assert.equal(res.excludedFiles, 3);
  assert.ok(res.bytes > 0);
  assert.ok(res.note.includes('3'), res.note);
  assert.ok(res.diffCommand.startsWith(`git diff ${base} ${head} -- `), res.diffCommand);
});

test('materializeScopedDiff: --include-worktree appends uncommitted changes, still scoped', () => {
  const dir = initRepo();
  write(dir, 'scripts/keep.mjs', 'export const a = 1;\n');
  // Untouched by the committed range — its ONLY change is uncommitted, so it exists in the
  // patch solely because of --include-worktree. That is the case the round-1 finding was
  // about: a file the list omitted while the patch carried its hunks.
  write(dir, 'scripts/worktree-only.mjs', 'export const b = 1;\n');
  write(dir, 'backend/data/big.json', '{"v":1}\n');
  const base = commit(dir, 'base');
  write(dir, 'scripts/keep.mjs', 'export const a = 2;\n');
  const head = commit(dir, 'head');

  // Uncommitted on both sides of the rule.
  write(dir, 'scripts/keep.mjs', 'export const a = 3;\n');
  write(dir, 'scripts/worktree-only.mjs', 'export const b = 2;\n');
  write(dir, 'backend/data/big.json', '{"v":99}\n');

  const out = join(dir, '.scratch', 'diff.patch');
  const res = materializeScopedDiff({
    targets: [base, head],
    outPath: out,
    includeWorktree: true,
    cwd: dir,
    excludes: VETAPP_EXCLUDES,
  });
  const patch = readFileSync(out, 'utf8');
  assert.ok(patch.includes('export const a = 3;'), 'uncommitted source change must be appended');
  assert.ok(!patch.includes('"v":99'), 'uncommitted data change must stay excluded');
  // Round-1 review, 7 findings across 4 angles: the file LIST must cover the same commits
  // the PATCH does. A file present as hunks but absent from the list would show a finder a
  // diff for a file its own scope block says did not change.
  assert.deepEqual(res.files.sort(), ['scripts/keep.mjs', 'scripts/worktree-only.mjs']);
  assert.equal(res.excludedFiles, 1, 'the uncommitted data file counts as excluded too');
  // The fallback command must reproduce EVERYTHING the artifact covers, or a downstream
  // agent that falls back reviews strictly less than the artifact did.
  assert.ok(res.diffCommand.includes(' && git diff HEAD -- '), res.diffCommand);
});

test('materializeScopedDiff: a data-only range produces an empty patch and zero reviewable files', () => {
  const dir = initRepo();
  write(dir, 'backend/data/big.json', '{"v":1}\n');
  const base = commit(dir, 'base');
  write(dir, 'backend/data/big.json', '{"v":2}\n');
  const head = commit(dir, 'head');

  const res = materializeScopedDiff({
    targets: [base, head],
    outPath: join(dir, '.scratch', 'diff.patch'),
    cwd: dir,
    excludes: VETAPP_EXCLUDES,
  });
  assert.deepEqual(res.files, []);
  assert.equal(res.excludedFiles, 1);
  assert.equal(res.bytes, 0);
});

// ─── CLI surface (the claude-review lane's ONLY access to the list) ──────────
test('CLI pathspecs: prints the shell-quoted suffix', () => {
  const dir = initRepo();
  write(dir, 'output/report.md', 'report');
  commit(dir, 'report');
  const lines = [];
  const orig = console.log;
  console.log = (m) => lines.push(m);
  try {
    assert.equal(main(['pathspecs'], dir), 0);
  } finally {
    console.log = orig;
  }
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(`':(top,exclude,literal)output'`), lines[0]);
});

test('CLI materialize: writes the patch and prints one JSON line', () => {
  const dir = initRepo();
  // No coord.config.json in this throwaway repo ⇒ the CLI resolves the CORE list only,
  // which does not touch `backend/data` — reflects the CLI's own "cwd is the repo, read
  // its own config" contract rather than reusing this checkout's coord.config.json. Use a
  // CORE-excluded root ('output/') to exercise the drop.
  write(dir, 'scripts/keep.mjs', 'a\n');
  write(dir, 'output/reports/big.md', 'x\n');
  const base = commit(dir, 'base');
  write(dir, 'scripts/keep.mjs', 'b\n');
  write(dir, 'output/reports/big.md', 'y\n');
  const head = commit(dir, 'head');

  const out = join(dir, '.scratch', 'cli.patch');
  const lines = [];
  const orig = console.log;
  console.log = (m) => lines.push(m);
  try {
    assert.equal(main(['materialize', '--out', out, base, head], dir), 0);
  } finally {
    console.log = orig;
  }
  assert.equal(lines.length, 1);
  const res = JSON.parse(lines[0]);
  assert.deepEqual(res.files, ['scripts/keep.mjs']);
  assert.equal(res.excludedFiles, 1);
  assert.ok(res.bytes > 0);
  assert.ok(existsSync(out));
});

test('CLI materialize: a repo with its own coord.config.json picks up its reviewDiffExcludes row', () => {
  const dir = initRepo();
  writeFileSync(
    join(dir, 'coord.config.json'),
    JSON.stringify({ reviewDiffExcludes: ['backend/data'] }),
  );
  write(dir, 'scripts/keep.mjs', 'a\n');
  write(dir, 'backend/data/big.json', '{}\n');
  const base = commit(dir, 'base');
  write(dir, 'scripts/keep.mjs', 'b\n');
  write(dir, 'backend/data/big.json', '{"x":1}\n');
  const head = commit(dir, 'head');

  const out = join(dir, '.scratch', 'cli.patch');
  const lines = [];
  const orig = console.log;
  console.log = (m) => lines.push(m);
  try {
    assert.equal(main(['materialize', '--out', out, base, head], dir), 0);
  } finally {
    console.log = orig;
  }
  const res = JSON.parse(lines[0]);
  assert.deepEqual(res.files, ['scripts/keep.mjs']);
  assert.equal(res.excludedFiles, 1);
});

test('CLI: a missing subcommand or --out exits 2 rather than materializing nothing silently', () => {
  const dir = initRepo();
  const errs = [];
  const orig = console.error;
  console.error = (m) => errs.push(m);
  try {
    assert.equal(main([], dir), 2);
    assert.equal(main(['materialize', 'base', 'head'], dir), 2);
    assert.equal(main(['materialize', '--out', 'x.patch'], dir), 2);
  } finally {
    console.error = orig;
  }
  assert.equal(errs.length, 3);
});

// ─── Acceptance #3: ONE list, both lanes ────────────────────────────────────
// The exclude literal must exist in exactly one scripts/ module, gpt-review must import
// it, and the claude-review lane must reach it through the CLI. This is the drift guard —
// the same shape gpt-review.test.mjs uses for the byte-copied angle prompts, and the only
// thing standing between "one rule" and two lists that quietly disagree.

test('launcher keeps tests and fixtures visible without requiring a land verdict', () => {
  const dir = initRepo();
  const visible = [
    'scripts/foo.test.mjs',
    'scripts/fixtures/x.json',
    'docs/note.md',
    'config.json',
  ];
  for (const path of [...visible, 'output/report.json']) write(dir, path, 'before\n');
  const base = commit(dir, 'base');
  execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/master', base], {
    env: cleanGitEnv(),
  });
  for (const path of [...visible, 'output/report.json']) write(dir, path, 'after\n');
  commit(dir, 'changed tests and fixtures');
  const launch = resolveReviewLaunch({ repoRoot: dir });
  assert.equal(isReviewablePath('scripts/foo.test.mjs'), false);
  assert.equal(isReviewablePath('scripts/fixtures/helper.mjs'), false);
  assert.equal(isReviewablePath('scripts/foo.mjs'), true);
  assert.equal(isReviewablePath('output/generated.mjs'), false);
  assert.equal(isReviewablePath('input/raw.py'), false);
  assert.deepEqual(launch.files.sort(), [...visible].sort());
  const names = execFileSync(
    'git',
    ['-C', dir, 'diff', '--name-only', ...launch.diffTargets, '--', ...launch.pathspecs],
    { env: cleanGitEnv(), encoding: 'utf8' },
  )
    .trim()
    .split('\n');
  assert.deepEqual(names.sort(), [...visible].sort());
  const outPath = join(dir, '.scratch', 'finder.patch');
  const result = materializeScopedDiff({
    cwd: dir,
    targets: launch.diffTargets,
    excludes: launch.excludes,
    outPath,
  });
  assert.deepEqual(result.files.sort(), [...visible].sort());
  const patch = readFileSync(outPath, 'utf8');
  for (const path of visible) assert.ok(patch.includes(`diff --git a/${path} b/${path}`), path);
  assert.ok(!patch.includes('output/report.json'));
});

test('launcher resolves one git path set including deleted paths and literal pathspecs', () => {
  const dir = initRepo();
  write(dir, 'scripts/keep.mjs', 'a');
  write(dir, 'scripts/keep.test.mjs', 'a');
  write(dir, 'backend/data/source.py', 'a');
  write(dir, 'output/old.json', 'a');
  const base = commit(dir, 'base');
  execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/master', base], {
    env: cleanGitEnv(),
  });
  write(dir, 'scripts/keep.mjs', 'b');
  write(dir, 'scripts/keep.test.mjs', 'b');
  write(dir, 'backend/data/source.py', 'b');
  execFileSync('git', ['-C', dir, 'rm', 'output/old.json'], { env: cleanGitEnv() });
  const tip = commit(dir, 'tip');
  const launch = resolveReviewLaunch({ repoRoot: dir, configExcludes: ['backend/data'] });
  assert.equal(launch.status, 'ready');
  assert.deepEqual(launch.diffTargets, [base, tip]);
  assert.deepEqual([...launch.excludes].sort(), ['backend/data/source.py', 'output/old.json']);
  // The note is built from the configured roots, never from the per-file set above.
  assert.deepEqual(launch.excludeRoots, reviewDiffExcludesFor(['backend/data']));
  const note = excludedNote(launch.excludedCount, launch.excludeRoots);
  assert.ok(note.includes('backend/data') && !note.includes('source.py'), note);
  assert.deepEqual(launch.files.sort(), ['scripts/keep.mjs', 'scripts/keep.test.mjs']);
  assert.ok(launch.pathspecs.every((p) => p.startsWith(':(top,exclude,literal)')));
});

test('launcher owns empty and landed outcomes, while end-ref permits replay', () => {
  const dir = initRepo();
  write(dir, 'scripts/a.mjs', 'a');
  const base = commit(dir, 'base');
  execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/master', base], {
    env: cleanGitEnv(),
  });
  assert.equal(resolveReviewLaunch({ repoRoot: dir }).status, 'empty');
  write(dir, 'scripts/a.mjs', 'b');
  const tip = commit(dir, 'tip');
  execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/master', tip], {
    env: cleanGitEnv(),
  });
  assert.equal(resolveReviewLaunch({ repoRoot: dir, range: `${base}..${tip}` }).status, 'landed');
  assert.equal(
    resolveReviewLaunch({ repoRoot: dir, range: `${base}..${tip}`, endRef: tip }).status,
    'ready',
  );
});

// Windows cannot create a file whose name holds `*` (the write dies with ENOENT), so this
// test runs on Linux and macOS only; it failed on every Windows run before plan 5626.
const WILDCARD_NAME_SKIP =
  process.platform === 'win32' ? 'Windows cannot create a file named with *' : false;
test(
  'launcher treats wildcard filenames literally and preserves ordinary data directories',
  {
    skip: WILDCARD_NAME_SKIP,
  },
  () => {
    const dir = initRepo();
    for (const path of ['scripts/a.mjs', 'artifacts/a.json', 'artifacts/b*.json'])
      write(dir, path, 'a');
    const base = commit(dir, 'base');
    for (const path of ['scripts/a.mjs', 'artifacts/a.json', 'artifacts/b*.json'])
      write(dir, path, 'b');
    commit(dir, 'tip');
    execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/master', base], {
      env: cleanGitEnv(),
    });
    for (const [entry, files] of [
      ['artifacts/b*.json', ['artifacts/a.json', 'scripts/a.mjs']],
      ['artifacts', ['scripts/a.mjs']],
      ['artifacts/*.json', ['artifacts/a.json', 'artifacts/b*.json', 'scripts/a.mjs']],
    ]) {
      const scope = resolveReviewLaunch({ repoRoot: dir, configExcludes: [entry] });
      assert.deepEqual(scope.files, files, entry);
    }
    // Reuse the repository for literal source exclusions, with the same changed paths.
    for (const path of ['scripts/a.mjs', 'backend/src/a.ts']) write(dir, path, 'before\n');
    const sourceBase = commit(dir, 'base');
    execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/master', sourceBase], {
      env: cleanGitEnv(),
    });
    for (const path of ['scripts/a.mjs', 'backend/src/a.ts']) write(dir, path, 'after\n');
    commit(dir, 'tip');
    for (const entry of ['scripts/*', 'backend/src/**', ':(glob)scripts/**']) {
      const scope = resolveReviewLaunch({ repoRoot: dir, configExcludes: [entry] });
      assert.deepEqual(scope.files.sort(), ['backend/src/a.ts', 'scripts/a.mjs']);
      const patch = materializeScopedDiff({
        cwd: dir,
        targets: scope.diffTargets,
        excludes: scope.excludes,
        outPath: join(dir, 'diff.patch'),
      });
      assert.deepEqual(patch.files.sort(), ['backend/src/a.ts', 'scripts/a.mjs']);
    }
  },
);

for (const [ordinal, previousRecord] of [
  [2, null],
  [1, null],
  [2, { findings: [] }],
]) {
  test(`launcher missing-record warning: ordinal ${ordinal}, record ${previousRecord ? 'present' : 'absent'}`, (t) => {
    const warnings = [];
    t.mock.method(console, 'error', (message) => warnings.push(message));
    const result = reviewLaunchCapDecision(
      '/repo',
      { slug: '5817-Review', branch: 'worktree-5817-Review', markerRoundFloor: 0, previousRecord },
      {
        readRecordFn: () => assert.fail('must reuse the launcher record'),
        readLaneByIdFn: () => null,
        recordLaunchFn: (_repo, _id, { beforeCharge }) => {
          const refusal = beforeCharge({ ordinal });
          return refusal ? { ...refusal, ordinal } : ordinal;
        },
      },
    );
    assert.equal(result.denied, false);
    if (ordinal >= 2 && !previousRecord) {
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /review-round warning: no records\//);
      assert.match(warnings[0], /launch ledger shows launch 2/);
      assert.match(
        warnings[0],
        /a prior launch either recorded nothing or its record write failed/,
      );
    } else {
      assert.deepEqual(warnings, []);
    }
  });
}

for (const scenario of ['resume', 'cap', 'brief']) {
  test(`launcher orders resume then cap then brief: ${scenario}`, () => {
    const dir = initRepo();
    write(dir, 'scripts/a.mjs', 'export const a = 0;\n');
    const reviewedTip = commit(dir, 'base');
    write(
      dir,
      'scripts/a.mjs',
      Array.from({ length: 30 }, (_, n) => `export const a${n} = ${n};\n`).join(''),
    );
    const tip = commit(dir, 'fix');
    const slug = '5818-Review';
    const branch = `worktree-${slug}`;
    const launches = scenario === 'brief' ? 1 : 4;
    for (let n = 0; n < launches; n++)
      recordLaunch(dir, '5818', {
        branch,
        identityKey: n === launches - 1 ? 'same' : `prior-${n}`,
      });
    const result = reviewLaunchCapDecision(
      dir,
      {
        slug,
        branch,
        reviewedTip,
        tip,
        markerRoundFloor: 1,
        previousRecord: { findings: [{ verdict: 'CONFIRMED' }] },
        identityKey: scenario === 'resume' ? 'same' : 'new',
      },
      { readLaneByIdFn: () => null, recordLaunchFn: recordLaunch },
    );
    if (scenario === 'resume') {
      assert.deepEqual(result, { planId: '5818', launchOrdinal: 4, denied: false, resumed: true });
    } else if (scenario === 'cap') {
      assert.equal(result.denied, true);
      assert.equal(result.launchOrdinal, 5);
      assert.equal(Object.hasOwn(result, 'briefDenied'), false);
    } else {
      assert.equal(result.denied, true);
      assert.equal(result.briefDenied, true);
      assert.equal(result.launchOrdinal, 2);
    }
    assert.equal(readLaunchCount(dir, '5818'), scenario === 'cap' ? 5 : launches);
  });
}

for (const scenario of ['no-plan', 'factory-error', 'lookup-error', 'retry']) {
  test(`launcher plan lookup is lazy and fail-closed: ${scenario}`, () => {
    const dir = initRepo();
    write(dir, 'scripts/a.mjs', 'export const a = 0;\n');
    const reviewedTip = commit(dir, 'base');
    write(
      dir,
      'scripts/a.mjs',
      Array.from({ length: 30 }, (_, n) => `export const a${n} = ${n};\n`).join(''),
    );
    const tip = commit(dir, 'fix');
    let factoryCalls = 0;
    let lookupCalls = 0;
    const lookup = () => {
      lookupCalls++;
      if (scenario === 'lookup-error') throw new Error('lookup unavailable');
      return true;
    };
    const finding = { verdict: 'CONFIRMED' };
    if (scenario !== 'no-plan') finding.disposition = { type: 'plan', planId: '5819' };
    const result = reviewLaunchCapDecision(
      dir,
      {
        slug: '5818-Review',
        branch: 'worktree-5818-Review',
        reviewedTip,
        tip,
        markerRoundFloor: 1,
        previousRecord: { findings: [finding] },
      },
      {
        readLaneByIdFn: () => null,
        planExistsFn: scenario === 'lookup-error' ? lookup : null,
        createPlanExistsFn: (root) => {
          factoryCalls++;
          assert.equal(root, dir);
          if (scenario !== 'retry') throw new Error('plan store unavailable');
          return lookup;
        },
        recordLaunchFn: (_repo, _id, { beforeCharge }) => {
          assert.equal(factoryCalls, 0, 'lookup must not initialize before charging');
          const refusal = beforeCharge({ ordinal: 2 });
          // Model a CAS retry and another disposition: failures stay closed for every id.
          if (finding.disposition) finding.disposition.planId = '5820';
          assert.deepEqual(beforeCharge({ ordinal: 2 }), refusal);
          return refusal ? { ...refusal, ordinal: 2 } : 2;
        },
      },
    );
    assert.equal(result.denied, scenario !== 'retry');
    if (scenario !== 'retry') assert.equal(result.briefDenied, true);
    assert.equal(factoryCalls, ['factory-error', 'retry'].includes(scenario) ? 1 : 0);
    assert.equal(lookupCalls, scenario === 'retry' ? 2 : scenario === 'lookup-error' ? 1 : 0);
  });
}

for (const disposition of ['fixed', 'plan', 'open', 'advisory-plan-missing']) {
  test(`launcher brief gate respects must-fix disposition: ${disposition}`, () => {
    const dir = initRepo();
    write(dir, 'scripts/a.mjs', 'export const a = 0;\n');
    const reviewedTip = commit(dir, 'base');
    write(
      dir,
      'scripts/a.mjs',
      Array.from({ length: 30 }, (_, n) => `export const a${n} = ${n};\n`).join(''),
    );
    const tip = commit(dir, 'fix');
    const advisory = disposition === 'advisory-plan-missing';
    const finding = { verdict: 'CONFIRMED', blocksLand: !advisory };
    if (disposition !== 'open')
      finding.disposition =
        disposition === 'plan' || advisory ? { type: 'plan', planId: '5819' } : { type: 'fixed' };
    const result = reviewLaunchCapDecision(
      dir,
      {
        slug: '5818-Review',
        branch: 'worktree-5818-Review',
        reviewedTip,
        tip,
        markerRoundFloor: 1,
        previousRecord: { findings: [finding] },
      },
      {
        readLaneByIdFn: () => null,
        planExistsFn: (id) => {
          assert.equal(id, '5819');
          return !advisory;
        },
        recordLaunchFn: (_repo, _id, { beforeCharge }) => {
          const refusal = beforeCharge({ ordinal: 2 });
          return refusal ? { ...refusal, ordinal: 2 } : 2;
        },
      },
    );
    assert.equal(result.denied, disposition === 'open');
    if (disposition === 'open') assert.equal(result.briefDenied, true);
  });
}

test('launcher cap consumes only a brief bound to the previous reviewed round and sha', async () => {
  const { warnBeforeReviewLaunch } = await import('./gpt-review.mjs');
  const dir = initRepo();
  write(dir, 'scripts/a.mjs', 'a');
  const base = commit(dir, 'base');
  write(dir, 'scripts/a.mjs', Array.from({ length: 30 }, (_, n) => `${n}\n`).join(''));
  const tip = commit(dir, 'tip');
  const out = join(dir, 'review');
  mkdirSync(out);
  const file = join(out, 'review-fix-brief.md');
  for (const binding of ['valid', 'wrong-round', 'wrong-tip', 'legacy']) {
    writeFileSync(
      file,
      binding === 'legacy'
        ? '# old brief'
        : `<!-- review-fix-brief round=${binding === 'wrong-round' ? 2 : 1} tip=${binding === 'wrong-tip' ? tip : base} -->\n`,
    );
    let charged = 0;
    let reads = 0;
    const context = warnBeforeReviewLaunch(dir, {
      branchName: 'worktree-5800-test',
      returnContext: true,
      warn: () => {},
      readLaneByIdFn: () => null,
      readRecordFn: () => {
        reads++;
        return { record: { round: 1, tip: base, findings: [{ verdict: 'CONFIRMED' }] } };
      },
    });
    const verdict = reviewLaunchCapDecision(
      dir,
      {
        ...context,
        reviewedTip: base,
        tip,
        reviewOutDir: out,
      },
      {
        recordLaunchFn: (_repo, _id, { beforeCharge }) => {
          const refusal = beforeCharge({ ordinal: 2 });
          if (refusal) return { ...refusal, ordinal: 2 };
          charged++;
          return 2;
        },
        readLaneByIdFn: () => null,
        readRecordFn: () => assert.fail('must reuse the first read'),
      },
    );
    assert.equal(reads, 1);
    assert.equal(verdict.denied, binding !== 'valid', binding);
    assert.equal(charged, binding === 'valid' ? 1 : 0, `${binding}: refuse before charging`);
    if (binding !== 'valid') assert.equal(verdict.briefDenied, true, binding);
  }
});

test('launcher pins explicit range endpoints before later commits move the refs', () => {
  const dir = initRepo();
  write(dir, 'scripts/a.mjs', 'base\n');
  const base = commit(dir, 'base');
  execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/master', base], {
    env: cleanGitEnv(),
  });
  write(dir, 'scripts/a.mjs', 'reviewed\n');
  const tip = commit(dir, 'reviewed');
  const launch = resolveReviewLaunch({ repoRoot: dir, range: `${base}...HEAD` });
  assert.deepEqual(launch.diffTargets, [base, tip]);
  write(dir, 'scripts/a.mjs', 'later\n');
  commit(dir, 'later');
  const out = join(dir, 'diff.patch');
  materializeScopedDiff({
    cwd: dir,
    targets: launch.diffTargets,
    excludes: launch.excludes,
    outPath: out,
  });
  assert.match(readFileSync(out, 'utf8'), /\+reviewed/);
  assert.doesNotMatch(readFileSync(out, 'utf8'), /\+later/);
});

test('launcher path sets use unquoted git filenames', () => {
  const dir = initRepo();
  write(dir, 'scripts/å.mjs', 'a');
  write(dir, 'output/å.json', 'a');
  const base = commit(dir, 'base');
  execFileSync('git', ['-C', dir, 'update-ref', 'refs/remotes/origin/master', base], {
    env: cleanGitEnv(),
  });
  write(dir, 'scripts/å.mjs', 'b');
  write(dir, 'output/å.json', 'b');
  commit(dir, 'tip');
  const scope = resolveReviewLaunch({ repoRoot: dir });
  assert.deepEqual(scope.files, ['scripts/å.mjs']);
  assert.deepEqual([...scope.excludes], ['output/å.json']);
  assert.equal(scope.excludedCount, 1);
});

// Workflow CLI front door: one launch, the runner record, and invalid round/coverage refusals.
test('Workflow launch and finish bind coverage and round, derive verdict, and resume once', async () => {
  const { makeReviewStoreRepo } = await import('../test-helpers/record-review-test-helpers.mjs');
  const r = makeReviewStoreRepo('5800-Workflow');
  // In-process through the exported CLI entry point (plan 5816, review row 1w7vk6w).
  const call = (...args) => runCliInProcess(args, r.wtDir);
  try {
    const patch = join(r.root, 'review.patch');
    const skipped = await call(
      'finish',
      '--launch',
      patch + '.launch.json',
      '--result',
      join(r.root, 'missing.json'),
    );
    assert.notEqual(skipped.status, 0, 'finish without launch must refuse');
    assert.equal(r.reviewsTip(), '', 'skipping launch must not write a record');
    // plan 5816, review row evvvsy: one launch lists the changed files of its range once.
    const trace = join(r.root, 'git-trace.txt');
    const launched = await runCliInProcess(['launch', '--out', patch], r.wtDir, undefined, {
      GIT_TRACE: trace,
    });
    assert.equal(launched.status, 0, launched.stderr);
    const launch = JSON.parse(launched.stdout);
    const fullListing = `diff --name-only -z ${launch.diffTargets.join(' ')}`;
    const listings = readFileSync(trace, 'utf8')
      .split('\n')
      .filter((line) => / trace: built-in: git /.test(line))
      .map((line) => line.replace(/^.* trace: built-in: git /, '').replace(/'/g, ''))
      .filter((cmd) => cmd.endsWith(fullListing) || cmd.endsWith(`${fullListing} --`));
    assert.equal(listings.length, 1, listings.join('\n'));
    assert.equal(launch.round, 1);
    assert.deepEqual(launch.files, ['scripts/feature.mjs']);
    assert.ok(launch.range);
    const resumed = await call('launch', '--out', patch);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout).round, 1, 'launcher owns identity resume');
    const resultFile = join(r.root, 'result.json');
    const result = {
      round: launch.round,
      coverage: { range: launch.range, files: launch.files },
      findings: [
        { file: 'scripts/feature.mjs', line: 1, summary: 'wrong output', verdict: 'CONFIRMED' },
      ],
      stats: { finders: 10, verifierAgents: 1, escalated: 0 },
      verdict: 'PASS',
    };
    writeFileSync(resultFile, JSON.stringify({ ...result, round: 2 }));
    const wrongRound = await call('finish', '--launch', launch.launchPath, '--result', resultFile);
    assert.notEqual(wrongRound.status, 0);
    assert.match(wrongRound.stderr, /round/);
    writeFileSync(
      resultFile,
      JSON.stringify({ ...result, coverage: { ...result.coverage, files: [] } }),
    );
    const wrongCoverage = await call(
      'finish',
      '--launch',
      launch.launchPath,
      '--result',
      resultFile,
    );
    assert.notEqual(wrongCoverage.status, 0);
    assert.match(wrongCoverage.stderr, /coverage/);
    assert.equal(r.reviewsTip(), '');
    writeFileSync(resultFile, JSON.stringify({ ...result, round: launch.round + 1 }));
    writeFileSync(launch.launchPath, JSON.stringify({ ...launch, round: launch.round + 1 }));
    const reused = await call('finish', '--launch', launch.launchPath, '--result', resultFile);
    assert.notEqual(reused.status, 0, 'a receipt cannot authorize another round');
    assert.match(reused.stderr, /coverage changed/);
    assert.equal(r.reviewsTip(), '');
    writeFileSync(launch.launchPath, JSON.stringify(launch));
    writeFileSync(resultFile, JSON.stringify(result));
    const finished = await call('finish', '--launch', launch.launchPath, '--result', resultFile);
    assert.equal(finished.status, 0, finished.stderr);
    const stored = r.stored('5800');
    assert.equal(stored.verdict, 'BUGS-FOUND', 'caller verdict is ignored');
    assert.equal(stored.method.lane, 'claude-review');
    assert.equal(stored.method.counts.finders, 10);
    assert.equal(stored.writer.kind, 'runner');
    assert.deepEqual(stored.coverage, result.coverage);
    assert.match(stored.contentFingerprint, /^[a-f0-9]{64}$/);
    // A changed patch cannot finish the old scope under a moved HEAD.
    r.commitWt({ 'scripts/feature.mjs': 'export const feature = 2;\n' });
    const stale = await call('finish', '--launch', launch.launchPath, '--result', resultFile);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /changed|tip/);
    // MAIN may launch a delta in the worktree: paths must point the agents there,
    // while the record key still covers the plan's whole patch, as the land reads it.
    const fromMain = await runCliInProcess(
      ['launch', '--repo', r.wtDir, '--out', patch, '--range', `${launch.tip}..HEAD`],
      r.mainDir,
    );
    assert.equal(fromMain.status, 0, fromMain.stderr);
    const delta = JSON.parse(fromMain.stdout);
    assert.equal(delta.round, 2);
    assert.deepEqual(delta.files, [r.wtDir.replace(/\\/g, '/') + '/scripts/feature.mjs']);
    writeFileSync(
      resultFile,
      JSON.stringify({
        ...result,
        round: delta.round,
        coverage: { files: delta.files, range: delta.range },
        findings: [{ ...result.findings[0], file: delta.files[0] }],
      }),
    );
    const deltaFinish = await call('finish', '--launch', delta.launchPath, '--result', resultFile);
    assert.equal(deltaFinish.status, 0, deltaFinish.stderr);
    assert.equal(r.stored('5800').findings[0].file, 'scripts/feature.mjs');
    const { reviewKeyPatchId } = await import('./review-record-store.mjs');
    assert.equal(
      r.stored('5800').patchId,
      reviewKeyPatchId(r.wtDir, r.g(r.wtDir, 'rev-parse', 'HEAD').trim()),
    );
    // The same launcher owns the bound-brief refusal, even with no tool hook.
    r.commitWt({
      'scripts/feature.mjs':
        Array.from({ length: 15 }, (_, i) => `export const x${i} = ${i};`).join('\n') + '\n',
    });
    const needsBrief = await call('launch', '--out', patch);
    assert.equal(needsBrief.status, 5, needsBrief.stderr);
    assert.match(needsBrief.stderr, /brief/i);
    r.commitWt({ 'scripts/feature.mjs': 'export const feature = 4;\n' });
    const third = await call('launch', '--out', patch);
    assert.equal(third.status, 0, third.stderr);
    assert.equal(JSON.parse(third.stdout).round, 3, 'brief refusal did not consume round 3');
    r.commitWt({ 'scripts/feature.mjs': 'export const feature = 40;\n' });
    assert.equal(JSON.parse((await call('launch', '--out', patch)).stdout).round, 4);
    r.commitWt({ 'scripts/feature.mjs': 'export const feature = 5;\n' });
    const capped = await call('launch', '--out', patch);
    assert.equal(capped.status, 5, capped.stderr);
    assert.match(capped.stderr, /cap/i);
  } finally {
    r.cleanup();
  }
});

// Part 3: both runner lanes use this round-end front door.
test('round end writes before parking, preserves the record on parking failure and prints a retry', async () => {
  const { finishReviewRound } = await import('./review-diff-scope.mjs');
  for (const lane of ['gpt-review', 'claude-review']) {
    const events = [],
      errors = [];
    const record = { planId: '5800', round: 1, patchId: 'a'.repeat(40), findings: [] };
    const result = await finishReviewRound(
      '/repo',
      { slug: '5800-Test', lane },
      {
        writeRecordFn: () => {
          events.push('record');
          return { ok: true, record };
        },
        parkFn: async () => {
          events.push('park');
          throw new Error('publish offline');
        },
        error: (m) => errors.push(m),
      },
    );
    assert.deepEqual(events, ['record', 'park']);
    assert.equal(result.ok, true);
    assert.equal(result.record, record);
    assert.equal(result.parking.ok, false);
    assert.match(errors.join('\n'), /publish offline/);
    assert.equal(
      result.parking.retryCommand,
      "node scripts/park-review-findings.mjs 5800 --repo '/repo'",
    );
    assert.doesNotMatch(result.parking.retryCommand, /\bcd\b/);
  }
});
test('round end re-checks earlier parked lines after parking and a failing re-check changes nothing else (plan 6868)', async () => {
  const { finishReviewRound } = await import('./review-diff-scope.mjs');
  const record = {
    planId: '5800',
    round: 3,
    tip: 'b'.repeat(40),
    patchId: 'a'.repeat(40),
    findings: [],
  };
  const base = {
    writeRecordFn: () => ({ ok: true, record }),
    parkFn: async () => ({ code: 0, added: 1 }),
  };
  const calls = [];
  const ok = await finishReviewRound(
    '/repo',
    { slug: '5800-Test' },
    {
      ...base,
      error: () => {},
      parkingOptions: { dry: true },
      recheckFn: (subject, opts) => {
        calls.push({ subject, ...opts });
        return { ok: true, deleted: [] };
      },
    },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(
    [calls[0].subject, calls[0].at, calls[0].beforeRound, calls[0].dry, calls[0].mainDir],
    ['5800', 'b'.repeat(40), 3, true, '/repo'],
  );
  const errors = [];
  const failing = await finishReviewRound(
    '/repo',
    { slug: '5800-Test' },
    {
      ...base,
      error: (m) => errors.push(m),
      recheckFn: () => {
        throw new Error('reader exploded');
      },
    },
  );
  assert.equal(failing.ok, true);
  assert.equal(failing.record, record);
  assert.deepEqual(failing.parking, ok.parking);
  assert.equal(failing.recheck.ok, false);
  assert.match(errors.join('\n'), /parked-line recheck failed: reader exploded/);
});
test('round end never parks after a failed record write', async () => {
  const { finishReviewRound } = await import('./review-diff-scope.mjs');
  const result = await finishReviewRound(
    '/repo',
    {},
    {
      writeRecordFn: () => ({ ok: false, reason: 'offline' }),
      parkFn: () => assert.fail('must not park'),
    },
  );
  assert.equal(result.ok, false);
});

test('end-ref refreshes an untracked origin/master and pins the historical diff', () => {
  const origin = initRepo();
  write(origin, 'scripts/base.mjs', 'export const base = 1;\n');
  const base = commit(origin, 'base');
  write(origin, 'scripts/landed.mjs', 'export const landed = 1;\n');
  const landed = commit(origin, 'landed');
  execFileSync('git', ['-C', origin, 'branch', 'master'], { env: cleanGitEnv() });
  const dir = initRepo();
  const git = (args) =>
    execFileSync('git', ['-C', dir, ...args], {
      env: cleanGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git(['remote', 'add', 'origin', origin]);
  git(['config', '--unset-all', 'remote.origin.fetch']);
  git(['fetch', 'origin', 'master']);
  git(['checkout', '-q', '-B', 'review', landed]);
  git(['update-ref', 'refs/remotes/origin/master', base]);
  write(dir, 'scripts/fix.mjs', 'export const fix = 1;\n');
  const historical = commit(dir, 'fix');
  write(dir, 'scripts/later.mjs', 'export const later = 1;\n');
  commit(dir, 'later');
  const scope = resolveReviewLaunch({ repoRoot: dir, endRef: historical });
  assert.equal(scope.refresh.ok, true);
  assert.deepEqual(scope.diffTargets, [landed, historical]);
  assert.deepEqual(scope.files, ['scripts/fix.mjs']);
  const out = join(dir, 'historical.patch');
  materializeScopedDiff({
    cwd: dir,
    targets: scope.diffTargets,
    excludes: scope.excludes,
    outPath: out,
  });
  assert.match(readFileSync(out, 'utf8'), /\+export const fix = 1/);
  assert.doesNotMatch(readFileSync(out, 'utf8'), /later/);
});

test('both review lanes: previous PASS permits a large delta without a brief; must-fix record refuses it', async () => {
  const { makeReviewStoreRepo } = await import('../test-helpers/record-review-test-helpers.mjs');
  const { writeRunnerReviewRecord } = await import('./gpt-review.mjs');
  const r = makeReviewStoreRepo('5800-Brief');
  try {
    const reviewedTip = r.g(r.wtDir, 'rev-parse', 'HEAD').trim();
    const tip = r.commitWt({
      'scripts/feature.mjs': Array.from(
        { length: 20 },
        (_, n) => `export const x${n} = ${n};\n`,
      ).join(''),
    });
    // Run both PASS cases before either must-fix case: records carry unresolved findings.
    for (const mustFix of [false, true]) {
      for (const lane of ['gpt-review', 'claude-review']) {
        const fields = {
          slug: '5800-Brief',
          tip: reviewedTip,
          round: 1,
          lane,
          stats: { finders: 1, verifierAgents: 1, escalated: 0 },
          findings: mustFix
            ? [
                {
                  file: 'scripts/feature.mjs',
                  line: 1,
                  summary: 'wrong value',
                  verdict: 'CONFIRMED',
                },
              ]
            : [],
        };
        assert.equal((await writeRunnerReviewRecord(r.wtDir, fields)).ok, true);
        const context = {
          slug: fields.slug,
          branch: 'worktree-5800-Brief',
          markerRoundFloor: 1,
          reviewedTip,
          tip,
        };
        const deps = {
          recordLaunchFn: (_repo, _id, { beforeCharge }) => {
            const refusal = beforeCharge({ ordinal: 2 });
            return refusal ? { ...refusal, ordinal: 2 } : 2;
          },
          readLaneByIdFn: () => null,
        };
        const result = reviewLaunchCapDecision(r.wtDir, context, deps);
        if (mustFix) {
          assert.equal(result.denied, true, lane);
          assert.equal(result.briefDenied, true, lane);
        } else {
          assert.equal(result.denied, false, `${lane}: PASS owes no fix brief`);
        }
      }
    }
  } finally {
    r.cleanup();
  }
});

test('no-origin checkout launches with the explicit read-error brief-skip warning', async () => {
  const { warnBeforeReviewLaunch } = await import('./gpt-review.mjs');
  const dir = initRepo();
  write(dir, 'scripts/a.mjs', 'export const a = 0;');
  commit(dir, 'base');
  const warnings = [];
  const context = warnBeforeReviewLaunch(dir, {
    branchName: 'worktree-5800-Brief',
    returnContext: true,
    warn: (message) => warnings.push(message),
  });
  assert.equal(context.recordReadError.code, 'FETCH_FAULT');
  assert.equal(reviewLaunchCapDecision(dir, context, { readLaneByIdFn: () => null }).denied, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /FETCH_FAULT/);
  assert.match(warnings[0], /previous-round fix-brief check was skipped for this launch/);
});

// Run the exported CLI entry point in-process (plan 5816, review row 1w7vk6w): the same argv,
// stdout, stderr and exit code a spawned `node review-diff-scope.mjs …` would give, without
// paying a Node start-up per call. COORD_MAIN_DIR is blanked for the call, as the spawned form
// did, and every variable in `env` is set for the call only; all are restored after.
async function runCliInProcess(args, cwd, deps, env = {}) {
  const out = [];
  const err = [];
  const { log, error } = console;
  const vars = { COORD_MAIN_DIR: '', ...env };
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  Object.assign(process.env, vars);
  try {
    const status = await main(args, cwd, deps);
    return { status, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// plan 5816, review row 1o9jgkj: a parking failure must not read as a completed review to the
// Workflow lane. finish still writes and keeps the record, prints the retry, and exits 6.
test('Workflow finish exits 6 when parking fails, with the record saved and the retry printed', async () => {
  const { makeReviewStoreRepo } = await import('../test-helpers/record-review-test-helpers.mjs');
  const r = makeReviewStoreRepo('5800-Workflow');
  try {
    const patch = join(r.root, 'review.patch');
    const launched = await runCliInProcess(['launch', '--out', patch], r.wtDir);
    assert.equal(launched.status, 0, launched.stderr);
    const launch = JSON.parse(launched.stdout);
    const resultFile = join(r.root, 'result.json');
    writeFileSync(
      resultFile,
      JSON.stringify({
        round: launch.round,
        coverage: { range: launch.range, files: launch.files },
        findings: [{ file: 'scripts/feature.mjs', line: 1, summary: 'slow', verdict: 'CONFIRMED' }],
        stats: { finders: 10, verifierAgents: 1, escalated: 0 },
      }),
    );
    const finished = await runCliInProcess(
      ['finish', '--launch', launch.launchPath, '--result', resultFile],
      r.wtDir,
      {
        parkFn: async () => {
          throw new Error('publish offline');
        },
      },
    );
    assert.equal(finished.status, 6, finished.stderr);
    assert.match(finished.stderr, /REVIEW PARKING FAILED: publish offline/);
    assert.match(finished.stderr, /Retry: .*node scripts\/park-review-findings\.mjs 5800/);
    const printed = JSON.parse(finished.stdout);
    assert.equal(printed.ok, true);
    assert.equal(printed.parking.ok, false);
    assert.match(
      printed.parking.retryCommand,
      /^node scripts\/park-review-findings\.mjs 5800 --repo /,
    );
    assert.doesNotMatch(printed.parking.retryCommand, /^cd /);
    assert.equal(r.stored('5800').method.lane, 'claude-review', 'the verdict is kept');
  } finally {
    r.cleanup();
  }
});

// plan 5816 review round 2 (1gdr22): the shared listing keeps its `--`, so a root file named
// HEAD cannot make `git diff --name-only HEAD` ambiguous under --include-worktree.
test('Workflow launch --include-worktree lists changes when a root file is named HEAD', async () => {
  const { makeReviewStoreRepo } = await import('../test-helpers/record-review-test-helpers.mjs');
  const r = makeReviewStoreRepo('5800-Workflow', {
    worktreeFiles: { 'scripts/feature.mjs': 'export const feature = 1;\n', HEAD: 'not a ref\n' },
  });
  try {
    writeFileSync(join(r.wtDir, 'scripts', 'feature.mjs'), 'export const feature = 2;\n');
    const launched = await runCliInProcess(
      ['launch', '--out', join(r.root, 'review.patch'), '--include-worktree'],
      r.wtDir,
    );
    assert.equal(launched.status, 0, launched.stderr);
    assert.deepEqual(JSON.parse(launched.stdout).files.sort(), ['HEAD', 'scripts/feature.mjs']);
  } finally {
    r.cleanup();
  }
});

// plan 5626: a branch with thousands of excluded data files must not overflow one command line.
test('diffArgvs: the whole pathspec list when it fits one command line', () => {
  const pathspecs = scopedPathspecs(new Set(['backend/data/a.json', 'backend/data/b.json']));
  const argvs = diffArgvs(['base', 'head'], [], pathspecs, () => {
    throw new Error('the kept files must not be listed when the command line fits');
  });
  assert.deepEqual(argvs, [['diff', 'base', 'head', '--', ...pathspecs]]);
});

test('diffArgvs: a pathspec list that is too long becomes batches that name the kept files', () => {
  const pathspecs = scopedPathspecs(
    new Set(Array.from({ length: 15000 }, (_, i) => `backend/data/page-sets/NO/entry-${i}.json`)),
  );
  const kept = Array.from({ length: 70 }, (_, i) => `backend/scripts/page-reader/module_${i}.py`);
  assert.ok(pathspecs.join(' ').length > MAX_GIT_ARGV_CHARS);
  const one = diffArgvs(['origin/master...HEAD'], ['--name-only'], pathspecs, () => kept);
  assert.equal(one.length, 1);
  assert.deepEqual(one[0].slice(0, 4), ['diff', '--name-only', 'origin/master...HEAD', '--']);
  assert.deepEqual(
    one[0].slice(4),
    kept.map((p) => `:(top,literal)${p}`),
  );
  const small = diffArgvs(['origin/master...HEAD'], [], pathspecs, () => kept, 600);
  assert.ok(small.length > 1);
  for (const args of small) {
    assert.ok(args.join(' ').length <= 600 + args.length * 3);
    assert.ok(args.every((a) => !a.includes('exclude')));
  }
  assert.deepEqual(
    small.flatMap((args) => args.slice(3)),
    kept.map((p) => `:(top,literal)${p}`),
  );
  assert.deepEqual(
    diffArgvs(['origin/master...HEAD'], [], pathspecs, () => [], 600),
    [],
  );
});

test('runPathspecDiff: a split command line returns the same patch and file list as one command', () => {
  const dir = initRepo();
  const dataFiles = Array.from({ length: 12 }, (_, i) => `backend/data/page-sets/entry-${i}.json`);
  write(dir, 'scripts/keep.mjs', 'export const a = 1;\n');
  write(dir, 'scripts/old-name.mjs', 'export const moved = 1;\nexport const more = 2;\n');
  for (const f of dataFiles) write(dir, f, '{"v":1}\n');
  const base = commit(dir, 'base');
  write(dir, 'scripts/keep.mjs', 'export const a = 2;\n');
  execFileSync('git', ['-C', dir, 'mv', 'scripts/old-name.mjs', 'scripts/new-name.mjs'], {
    env: cleanGitEnv(),
  });
  for (const f of dataFiles) write(dir, f, '{"v":2}\n');
  write(dir, 'docs/note.md', 'a doc\n');
  const head = commit(dir, 'head');

  const targets = [base, head];
  const pathspecs = scopedPathspecs(
    resolveReviewExcludes({ cwd: dir, targets, excludes: VETAPP_EXCLUDES }),
  );
  assert.equal(pathspecs.length, dataFiles.length);
  // One character too few for the exclude form, and room for the four kept names in one command.
  const justTooSmall = ['diff', ...targets, '--', ...pathspecs].join(' ').length;
  for (const gitArgs of [[], ['--name-only']]) {
    const whole = runPathspecDiff({ targets, gitArgs, pathspecs, cwd: dir });
    assert.ok(!whole.includes('backend/data'), whole);
    // Same bytes, the rename header included.
    assert.equal(
      runPathspecDiff({ targets, gitArgs, pathspecs, cwd: dir, maxChars: justTooSmall }),
      whole,
    );
    // A cap of 1 puts each kept file in its own command: the rename prints as a deletion
    // plus an addition, and nothing excluded comes back.
    const onePerCommand = runPathspecDiff({ targets, gitArgs, pathspecs, cwd: dir, maxChars: 1 });
    assert.ok(!onePerCommand.includes('backend/data'), onePerCommand);
    for (const name of ['scripts/keep.mjs', 'scripts/new-name.mjs', 'docs/note.md'])
      assert.ok(onePerCommand.includes(name), `${name} is absent from the split form`);
  }
});

test('materializeScopedDiff: a data file moved inside an excluded root leaves no deletion in the patch', () => {
  const dir = initRepo();
  const body = `${JSON.stringify({ rows: Array.from({ length: 40 }, (_, i) => `row ${i}`) }, null, 1)}\n`;
  write(dir, 'scripts/keep.mjs', 'export const a = 1;\n');
  write(dir, 'backend/data/render-store/entry-1/old-hash/_meta.json', body);
  const base = commit(dir, 'base');
  write(dir, 'scripts/keep.mjs', 'export const a = 2;\n');
  execFileSync(
    'git',
    [
      '-C',
      dir,
      'mv',
      'backend/data/render-store/entry-1/old-hash',
      'backend/data/render-store/entry-1/new-hash',
    ],
    {
      env: cleanGitEnv(),
    },
  );
  const head = commit(dir, 'head');

  const out = join(dir, '.scratch', 'diff.patch');
  const res = materializeScopedDiff({
    targets: [base, head],
    outPath: out,
    cwd: dir,
    excludes: VETAPP_EXCLUDES,
  });
  const patch = readFileSync(out, 'utf8');
  assert.ok(patch.includes('scripts/keep.mjs'));
  assert.ok(!patch.includes('old-hash'), 'the old name of a moved data file leaked into the patch');
  assert.ok(!patch.includes('new-hash'), 'the new name of a moved data file leaked into the patch');
  assert.deepEqual(res.files, ['scripts/keep.mjs']);
});

test('A14: parking answers plan-tagged findings without writing them to the ledger', async () => {
  const mainDir = mkdtempSync(join(tmpdir(), 'park-plan-decision-'));
  const planId = '7531';
  const planDecision = { planId, section: 'S1', quote: 'The step only reports.' };
  const record = buildReviewRecord({
    planId,
    patchId: 'a7531d1',
    writer: { kind: 'runner' },
    method: { lane: 'gpt-review' },
    findings: [
      {
        file: 'scripts/coord/step.mjs',
        summary: 'The step does not halt a land',
        verdict: 'CONFIRMED',
        preExisting: false,
        blocksLand: true,
        planDecision,
        noise: 'a-noise-mark',
      },
      {
        file: 'scripts/coord/other.mjs',
        summary: 'An unrelated advisory finding',
        verdict: 'PLAUSIBLE',
      },
    ],
  });
  const [tagged, untagged] = record.findings;
  const ledgerKeys = [];
  const errors = [];
  let noiseReads = 0;
  const result = await parkReviewFindings(planId, {
    mainDir,
    record,
    resolveSlugFn: () => '7531-Coord-acceptance',
    readLaneByIdFn: () => null,
    planExists: () => false,
    now: () => new Date('2026-12-06T12:00:00Z'),
    readNoiseFamiliesFn: () => {
      noiseReads++;
      return [{ slug: 'a-noise-mark', date: '2026-12-05' }];
    },
    foldTargetsFn: () => new Map(),
    publishLedgerFn: ({ findings, date }) => {
      ledgerKeys.push(...findings.map(({ key }) => key));
      const entries = findings.map(({ key }) => ({ key, date, slug: 'unrelated-finding' }));
      return { entries, newEntries: entries };
    },
    dispositionBatchFn: ({ batchPath, record: current }) => {
      const batch = JSON.parse(readFileSync(batchPath, 'utf8'));
      return {
        status: 0,
        stdout: 'Dispositions recorded.',
        record: applyDispositions(
          current,
          batch.map(({ key, kind, value }) => ({
            key,
            disposition: { type: kind, reason: value },
          })),
        ),
      };
    },
    log: () => {},
    error: (message) => errors.push(message),
  });
  assert.deepEqual(errors, []);
  assert.equal(result.code, 0);
  assert.equal(result.added, 1);
  assert.deepEqual(ledgerKeys, [untagged.key]);
  assert.equal(noiseReads, 0);
  assert.equal(result.record.findings[0].key, tagged.key);
  assert.deepEqual(result.record.findings[0].disposition, {
    type: 'wontfix',
    reason: 'plan decision: plan 7531 § S1: "The step only reports."',
  });
  assert.deepEqual(result.record.findings[1].disposition, {
    type: 'wontfix',
    reason: 'sub-floor → infra-debt.md 2026-12-06 unrelated-finding',
  });
});
