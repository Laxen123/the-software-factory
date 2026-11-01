import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord-git.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCoordOpStats } from './coord-op-stats.mjs';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  rmSync,
  writeFileSync,
  appendFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  utimesSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, relative } from 'node:path';
import {
  parseArgs,
  parseFlags,
  withRetry,
  sleepSync,
  indexLockPath,
  invalidateIndexLockPath,
  waitForIndexLock,
  gitWithLockRetry,
  isNonFastForward,
  isMultiBranchFastForward,
  ffMasterFromOrigin,
  LOCK_FREE_READ_ENV,
  coordWrite,
  isPermanentPushRefusal,
  coordErrorReason,
  assertPushReachedOrigin,
  COORD_TRAILER,
  backoffMs,
  git,
  GIT_NONINTERACTIVE_ENV,
  clearStaleIndexLock,
  clearStaleIndexLockDetailed,
  defaultGitProcessProbe,
  STALE_LOCK_MS,
  isTransientIndexWrite,
  isNothingToCommit,
  isMvBadSource,
  isRefLockRace,
  isRefUpdateRace,
  isMetadataCorruption,
  annotateMetadataCorruption,
  METADATA_HEAL_HINT,
  LOCK_RX,
  commitSubjectAtHead,
  readTrackedFileFresh,
  rebaseOwnerToken,
  readCoordOpJournal,
  resolveMain,
  masterPushSpec,
  worktreeAdminRoot,
  coordOpJournalPath,
  ensureSparseCheckout,
  ensurePlanSparseCheckout,
  sparseConeDirs,
  planWorktreeIsSparse,
  widenPlanWorktree,
  planNarrowBlockers,
  narrowPlanWorktree,
  PLAN_SPARSE_MARKER,
  readSparseState,
  assertCoordPathInCone,
  topLevelSegment,
  COORD_FALLBACK_IDENTITY,
  deleteStaleArchiveDups,
  resolveGuardRanges,
  errText,
  errSummary,
  clampedAgeMs,
  ensureMvDestDir,
  lsRemoteTimed,
  derivedReadTimeoutMs,
  readCoordOpJournalForStats,
  sweepWorktreeIndexLocks,
  DEAD_SEED_MIN_AGE_MS,
  deadSeedVerdict,
  boundedGitWithLockRetry,
  boundedGit,
  COORD_CHECKOUT_GIT_TIMEOUT_MS,
  COORD_CHECKOUT_TIMEOUT,
  coordOpJournalDailyPath,
  journalCoordOp,
  coordOpJournalArchiveRegex,
  stripInheritedRepoSelectors,
  PUSH_RETRY_BACKOFF,
  pushRetryDelayMs,
  publishToRef,
  publishToMaster,
  treeReaderAt,
} from './coord-git.mjs';
// plan 4071 T2: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL / PLAN_WORKTREE_EXCLUDED_PATHS are no longer
// coord-git.mjs module constants -- they are coord.config.json's `coordCheckoutExcludedTopLevel` /
// `planWorktreeExcludedPaths` keys. This module ships as-is into the public coord-kit
// (scripts/coord/ is copied wholesale — plan 3958), so the tests below use a FIXED, portable
// fixture value rather than loading THIS repo's real root config (a shipped core test must be
// true in any repo, including the kit itself, whose coord.config.json carries neither key). The
// values are exactly what vetapp's real coord.config.json held at the time of this change — kept
// as a snapshot for realistic path shapes, not re-derived — and `makeConeRepo()`'s synthetic
// fixture writes the same two constants into its own coord.config.json so
// `coordWrite`'s self-resolution (from the repo root it already receives)
// sees the identical list. loadCoordConfig/repoRootFrom stay imported for the one test below that
// exercises loadCoordConfig's own freshness contract against THIS repo's real root — portable
// because it asserts array freshness, not content (see that test's own comment).
import { loadCoordConfig } from './coord-config.mjs';
import { ioFromDir } from './tree-io.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
// plan 2465 review fix: shared with clear-stale-worktree-lock.test.mjs — one fixture, not two.
import { withEnvVar } from '../test-helpers/with-env-var.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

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

// ── plan 3517: deadSeedVerdict ──

const DEAD_SEED_NOW_MS = 2_000_000_000_000;
const deadSeedCt = (ageMs) => (DEAD_SEED_NOW_MS - ageMs) / 1000;

test('deadSeedVerdict: carries-work and even an unknown-tip Git failure keep blocking', () => {
  const verdict = deadSeedVerdict('/repo', 'tip', {
    nowMs: DEAD_SEED_NOW_MS,
    _git: () => {
      throw new Error('merge-base exit 1 or 128');
    },
  });
  assert.deepEqual(verdict, { dead: false, ageMs: null, reason: 'carries-work' });
});

test('deadSeedVerdict: a log failure is a never-throwing git-error verdict', () => {
  const verdict = deadSeedVerdict('/repo', 'tip', {
    nowMs: DEAD_SEED_NOW_MS,
    _git: (_dir, args) => {
      if (args[0] === 'merge-base') return '';
      throw new Error('log failed');
    },
  });
  assert.deepEqual(verdict, { dead: false, ageMs: null, reason: 'git-error' });
});

for (const [label, output] of [
  ['empty output', ''],
  ['whitespace and non-numeric output', '  \nnot-a-time\nInfinity\n'],
]) {
  test(`deadSeedVerdict: ${label} makes age unknown`, () => {
    const verdict = deadSeedVerdict('/repo', 'tip', {
      nowMs: DEAD_SEED_NOW_MS,
      _git: (_dir, args) => (args[0] === 'log' ? output : ''),
    });
    assert.deepEqual(verdict, { dead: false, ageMs: null, reason: 'age-unknown' });
  });
}

for (const [label, ageMs, dead, reason] of [
  ['older than six hours', DEAD_SEED_MIN_AGE_MS + 1000, true, 'dead'],
  ['exactly six hours', DEAD_SEED_MIN_AGE_MS, true, 'dead'],
  ['six hours minus one second', DEAD_SEED_MIN_AGE_MS - 1000, false, 'fresh'],
  ['fresh', 1000, false, 'fresh'],
]) {
  test(`deadSeedVerdict: ${label}`, () => {
    const verdict = deadSeedVerdict('/repo', 'tip', {
      nowMs: DEAD_SEED_NOW_MS,
      _git: (_dir, args) => (args[0] === 'log' ? `${deadSeedCt(ageMs)}\n` : ''),
    });
    assert.deepEqual(verdict, { dead, ageMs, reason });
  });
}

test('deadSeedVerdict: uses the minimum committer time from unsorted log output', () => {
  const oldestAgeMs = DEAD_SEED_MIN_AGE_MS + 5000;
  const output = [deadSeedCt(1000), deadSeedCt(oldestAgeMs), deadSeedCt(3000)].join('\n');
  assert.deepEqual(
    deadSeedVerdict('/repo', 'tip', {
      nowMs: DEAD_SEED_NOW_MS,
      _git: (_dir, args) => (args[0] === 'log' ? output : ''),
    }),
    { dead: true, ageMs: oldestAgeMs, reason: 'dead' },
  );
});

test('deadSeedVerdict: handles an ancestry path larger than the V8 argument limit', () => {
  const oldCt = deadSeedCt(DEAD_SEED_MIN_AGE_MS + 1000);
  const output = Array.from({ length: 200_000 }, () => String(oldCt)).join('\n');
  assert.deepEqual(
    deadSeedVerdict('/repo', 'tip', {
      nowMs: DEAD_SEED_NOW_MS,
      _git: (_dir, args) => (args[0] === 'log' ? output : ''),
    }),
    { dead: true, ageMs: DEAD_SEED_MIN_AGE_MS + 1000, reason: 'dead' },
  );
});

test('deadSeedVerdict: passes the exact semantic argv and env to both Git calls', () => {
  const calls = [];
  const env = { TEST_ENV: 'yes' };
  deadSeedVerdict('/repo', 'abc123', {
    nowMs: DEAD_SEED_NOW_MS,
    env,
    _git: (dir, args, opts) => {
      calls.push({ dir, args, opts });
      return args[0] === 'log' ? `${deadSeedCt(1000)}\n` : '';
    },
  });
  assert.deepEqual(calls, [
    {
      dir: '/repo',
      args: ['merge-base', '--is-ancestor', 'abc123', 'origin/master'],
      opts: { env },
    },
    {
      dir: '/repo',
      args: ['log', '--ancestry-path', '--format=%ct', 'abc123..origin/master'],
      opts: { env },
    },
  ]);
});

test('deadSeedVerdict: unexpected parse failures cannot escape', () => {
  const verdict = deadSeedVerdict('/repo', 'tip', {
    nowMs: DEAD_SEED_NOW_MS,
    _git: (_dir, args) => (args[0] === 'log' ? null : ''),
  });
  assert.deepEqual(verdict, { dead: false, ageMs: null, reason: 'git-error' });
});

// ── plan 3205: errSummary — errText's operator-facing one-liner ───────────────────────

test('errSummary reduces a git failure to its first meaningful line', () => {
  // git writes the diagnosis first and the boilerplate after it, so the FIRST non-empty
  // line is the one worth putting in a gate's warning.
  const e = {
    stderr:
      "\nfatal: 'origin' does not appear to be a git repository\n" +
      'fatal: Could not read from remote repository.\n',
    message: 'Command failed: git fetch --quiet origin master',
  };
  assert.equal(errSummary(e), "fatal: 'origin' does not appear to be a git repository");
  // The MATCHING surface must be unaffected — the classifiers grep errText and need it whole.
  assert.match(errText(e), /Could not read from remote repository/);
});

test('errSummary truncates a runaway line and never returns empty', () => {
  const long = errSummary({ stderr: `fatal: ${'x'.repeat(500)}` }, { max: 40 });
  assert.equal(long.length, 40);
  assert.ok(long.endsWith('…'), 'a truncated line must say it was truncated');
  // A message-less throw still has to name SOMETHING — a blank warning is the silence
  // this helper exists to end.
  assert.equal(errSummary(undefined), 'unknown error');
  assert.equal(errSummary({ stderr: '   \n\n' }), 'unknown error');
});

// ── plan 1289: resolveGuardRanges — the ONE range policy for the range-scoped guards ──

test('resolveGuardRanges: explicit argv ranges are returned verbatim, no git call', () => {
  const boom = () => {
    throw new Error('must not be called');
  };
  assert.deepEqual(resolveGuardRanges('/nowhere', ['a..b', 'c..d'], { _git: boom }), [
    'a..b',
    'c..d',
  ]);
});

test('resolveGuardRanges: no argv + resolvable origin/master → the default range', () => {
  const calls = [];
  const fake = (dir, args) => {
    calls.push(args.join(' '));
    return '';
  };
  assert.deepEqual(resolveGuardRanges('/repo', [], { _git: fake }), ['origin/master..HEAD']);
  assert.deepEqual(calls, ['rev-parse --verify --quiet origin/master']);
});

test('resolveGuardRanges: no argv + unresolvable origin/master → null (caller SKIPs)', () => {
  const fake = () => {
    throw new Error('unknown revision');
  };
  assert.equal(resolveGuardRanges('/repo', [], { _git: fake }), null);
});

// ── plan 1398 (item 4): clampedAgeMs — shared stale-file clock-skew handling
// calls (the retired seed lock's corruptFileAgeMinutes shared it until plan 5398), so the
// stale/corrupt-file-age semantics have one home. ────────────────────────────────────────────────

test('clampedAgeMs: a past reference yields the plain positive age', () => {
  assert.equal(clampedAgeMs(10_000, 4_000), 6_000);
});

test('clampedAgeMs: a future reference (clock skew) floors to 0, never negative', () => {
  assert.equal(clampedAgeMs(1_000, 5_000), 0);
});

test('clampedAgeMs: zero age at exact equality', () => {
  assert.equal(clampedAgeMs(1_000, 1_000), 0);
});

test('clampedAgeMs: a non-finite reference (NaN from a garbage timestamp) returns NaN, not a crash', () => {
  assert.ok(Number.isNaN(clampedAgeMs(1_000, NaN)));
  assert.ok(Number.isNaN(clampedAgeMs(1_000, Infinity)));
});

// Backdate a file's mtime so it reads as `ageMs` old (for the stale-lock tests).
function ageFile(path, ageMs) {
  const when = (Date.now() - ageMs) / 1000; // utimesSync takes seconds
  utimesSync(path, when, when);
}

// plan 338: this suite is wired into pre-push, and git exports GIT_DIR /
// GIT_WORK_TREE / GIT_INDEX_FILE into hook subprocesses — those OVERRIDE the
// `git -C <tmpdir>` repo selection below and redirect these temp-repo ops onto
// the REAL repo (shared user.name corruption + junk commits, proven 2026-06-04).
// Clear them so every git call in this throwaway test process honours -C <tmpdir>.
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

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

// plan 2493: worktreeAdminRoot/coordOpJournalPath used to resolve the common dir
// via the UNSCRUBBED git() helper (`isAbsolute(common) ? common : resolve(mainDir, common)`)
// instead of the shared resolveCommonDirPath (lock-path.mjs, plan 2478/2489) -- a poisoned
// GIT_DIR (a git hook exports it into every child, sometimes pointing at a worktree gitdir
// mid-operation) could redirect all three onto a FOREIGN repo's common dir. This pins the
// migration: each must resolve under mainDir's own common dir regardless of a poisoned GIT_DIR.
test('worktreeAdminRoot / coordOpJournalPath: a poisoned GIT_DIR is ignored', () => {
  const repo = makeRepo();
  const foreign = makeRepo();
  try {
    withEnvVar({ GIT_DIR: join(foreign.dir, '.git') }, () => {
      assert.equal(
        worktreeAdminRoot(repo.dir).replaceAll('\\', '/'),
        join(repo.dir, '.git', 'worktrees').replaceAll('\\', '/'),
      );
      assert.equal(
        coordOpJournalPath(repo.dir).replaceAll('\\', '/'),
        join(repo.dir, '.git', 'coord-op-journal.jsonl').replaceAll('\\', '/'),
      );
    });
  } finally {
    repo.cleanup();
    foreign.cleanup();
  }
});

// plan 4087 T0/T1: rotation used to DISCARD the pre-rotation content outright (JOURNAL_KEEP_LINES
// tail only, everything before it dropped on the floor) — the exact truncation that nearly cost
// the T0 measurement its evidence. Now the discarded content is archived to a daily file beside
// the live journal before the live file is truncated, so a week of ops survives across many
// rotations even though the live file's own tail-only contract (readCoordOpJournal / heal-main's
// openCoordOps fold) is unchanged.
test('journalCoordOp: rotation archives the pre-rotation content to a daily file instead of discarding it (plan 4087)', () => {
  const root = mkdtempSync(join(tmpdir(), 'coord-journal-rotate-'));
  try {
    const p = join(root, 'coord-op-journal.jsonl');
    // Seed a journal already over JOURNAL_ROTATE_BYTES (256KiB) with a recognisable marker line
    // repeated — big enough to force the next journalCoordOp call to rotate.
    const markerLine = JSON.stringify({
      ts: 'seed',
      tool: 'seed-marker-tool',
      token: 'seed-token',
    });
    const lines = [];
    for (let size = 0; size < 256 * 1024 + 2000; size += markerLine.length + 1)
      lines.push(markerLine);
    writeFileSync(p, lines.join('\n') + '\n');
    assert.ok(!existsSync(coordOpJournalDailyPath(p)), 'precondition: no daily archive exists yet');

    journalCoordOp(
      'unused-main-dir-path',
      { tool: 'rotation-trigger', token: 't1', phase: 'start' },
      { path: p },
    );

    const dailyPath = coordOpJournalDailyPath(p);
    assert.ok(existsSync(dailyPath), 'a daily archive file must be created on rotation');
    assert.match(
      readFileSync(dailyPath, 'utf8'),
      /seed-marker-tool/,
      'the pre-rotation content must be preserved in the archive, never discarded',
    );
    const liveLines = readFileSync(p, 'utf8').split('\n').filter(Boolean);
    assert.ok(
      liveLines.length <= 201,
      `the live file must stay truncated to the tail + the new line, got ${liveLines.length}`,
    );
    assert.match(
      readFileSync(p, 'utf8'),
      /"tool":"rotation-trigger"/,
      'the entry that triggered rotation must still land in the live file',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── plan 4087 round-4 review (keys c67d42/00ed01/5840c6/4ef78b/3a6139): the CAUSE of three review
// rounds of ever-more-clever reader-side overlap trims — archiving copied the WHOLE pre-rotation
// file, then truncated the live file to its own last JOURNAL_KEEP_LINES (200) lines, so the kept
// tail existed in BOTH places. Fixed at the source: the archive holds only the lines being REMOVED.
// These two tests replace the deleted collectJournalEntries overlap/dedup-guard tests in
// coord-op-stats.test.mjs — the writer no longer produces an overlap for a reader to guard against.
test('journalCoordOp: rotation archives ONLY the lines it removes, never the kept tail too', () => {
  const root = mkdtempSync(join(tmpdir(), 'coord-journal-rotate-exact-'));
  try {
    const p = join(root, 'coord-op-journal.jsonl');
    // 210 seed lines, individually identifiable — padded so the total comfortably exceeds
    // JOURNAL_ROTATE_BYTES (256KiB). 210 - 200 (JOURNAL_KEEP_LINES) = exactly 10 lines must be
    // archived; the other 200 must stay live-only.
    const pad = 'x'.repeat(1200);
    const seedLines = Array.from({ length: 210 }, (_, i) =>
      JSON.stringify({ ts: 'seed', tool: 'seed', token: `line-${i}`, pad }),
    );
    writeFileSync(p, seedLines.join('\n') + '\n');

    journalCoordOp(
      'unused-main-dir-path',
      { tool: 'rotation-trigger', token: 't1', phase: 'start' },
      { path: p },
    );

    const archivedLines = readFileSync(coordOpJournalDailyPath(p), 'utf8')
      .split('\n')
      .filter(Boolean);
    const liveLines = readFileSync(p, 'utf8').split('\n').filter(Boolean);

    assert.deepEqual(
      archivedLines,
      seedLines.slice(0, 10),
      'the archive must hold exactly the 10 removed lines — never the whole 210-line pre-rotation file (the old bug archived all 210)',
    );
    assert.deepEqual(
      liveLines.slice(0, 200),
      seedLines.slice(10),
      'the kept tail is the LAST 200 seed lines, present live only — not re-copied into the archive',
    );
    assert.equal(liveLines.length, 201, 'live file = the 200-line tail + the triggering entry');
    assert.match(liveLines[200], /"tool":"rotation-trigger"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('journalCoordOp: two consecutive rotations plus the final live file reproduce every written line exactly once, in order — including identical lines and equal timestamps', () => {
  const root = mkdtempSync(join(tmpdir(), 'coord-journal-rotate-lossless-'));
  try {
    const p = join(root, 'coord-op-journal.jsonl');
    const pad = 'x'.repeat(1200); // pushes each batch well over JOURNAL_ROTATE_BYTES (256KiB)
    const batch1 = Array.from({ length: 220 }, (_, i) =>
      JSON.stringify({
        ts: `2026-09-22T10:00:${String(i % 60).padStart(2, '0')}.000Z`,
        tool: 'batch1',
        token: `b1-${i}`,
        pad,
      }),
    );
    // Pin an IDENTICAL pair (byte-for-byte, same content) and an EQUAL-timestamp pair (different
    // content, same ts) — the two shapes that defeated the old reader-side overlap trim across its
    // three review rounds. Neither should need any special handling now: the writer never produces
    // an overlap, so the reader is plain concatenation regardless of what the content looks like.
    batch1[6] = batch1[5]; // identical line, non-adjacent-to-a-rotation-boundary duplicate
    batch1[51] = JSON.stringify({
      ts: JSON.parse(batch1[50]).ts,
      tool: 'batch1',
      token: 'b1-51-eqts',
      pad,
    });
    const batch2 = Array.from({ length: 220 }, (_, i) =>
      JSON.stringify({
        ts: `2026-09-22T11:00:${String(i % 60).padStart(2, '0')}.000Z`,
        tool: 'batch2',
        token: `b2-${i}`,
        pad,
      }),
    );

    // Rotation 1: seed the live file with batch1 (already over threshold) and trigger via a real
    // journalCoordOp call. Its own appended line's exact bytes (ts/pid/host included) are captured
    // off disk rather than guessed, since journalCoordOp — not this test — decides its shape.
    writeFileSync(p, batch1.join('\n') + '\n');
    journalCoordOp(
      'unused-main-dir-path',
      { tool: 'rot1-marker', token: 'rot1', phase: 'start' },
      { path: p },
    );
    const afterRot1 = readFileSync(p, 'utf8').split('\n').filter(Boolean);
    const marker1Line = afterRot1[afterRot1.length - 1];

    // Grow the (now-truncated) live file past the threshold again with batch2, then trigger
    // rotation 2 the same way. Both rotations land on the same calendar day (real `now()`), so the
    // second rotation appends to the SAME daily archive file as the first.
    appendFileSync(p, batch2.join('\n') + '\n');
    journalCoordOp(
      'unused-main-dir-path',
      { tool: 'rot2-marker', token: 'rot2', phase: 'start' },
      { path: p },
    );
    const afterRot2 = readFileSync(p, 'utf8').split('\n').filter(Boolean);
    const marker2Line = afterRot2[afterRot2.length - 1];

    const archiveLines = readFileSync(coordOpJournalDailyPath(p), 'utf8')
      .split('\n')
      .filter(Boolean);
    const liveLines = afterRot2;
    const reconstructed = [...archiveLines, ...liveLines];
    const originalOrder = [...batch1, marker1Line, ...batch2, marker2Line];

    assert.deepEqual(
      reconstructed,
      originalOrder,
      'archive (oldest-first) + live file must reproduce every written line exactly once, in the exact order it was written',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('journalCoordOp: no rotation needed leaves the live file alone and never creates a daily archive', () => {
  const root = mkdtempSync(join(tmpdir(), 'coord-journal-norotate-'));
  try {
    const p = join(root, 'coord-op-journal.jsonl');
    journalCoordOp(
      'unused-main-dir-path',
      { tool: 'small', token: 't1', phase: 'start' },
      { path: p },
    );
    assert.ok(
      !existsSync(coordOpJournalDailyPath(p)),
      'a small journal must never trigger an archive',
    );
    assert.match(readFileSync(p, 'utf8'), /"tool":"small"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// plan 4087: a rotation failure (an unreadable/unwritable journal directory) must be best-effort,
// like every other journal write — it must never throw into the caller whose op it is describing.
test('journalCoordOp: a rotation failure never throws into the caller (best-effort, like every journal write)', () => {
  const root = mkdtempSync(join(tmpdir(), 'coord-journal-rotate-fail-'));
  try {
    const p = join(root, 'coord-op-journal.jsonl');
    const markerLine = JSON.stringify({ ts: 'seed', tool: 'seed', token: 'seed-token' });
    const lines = [];
    for (let size = 0; size < 256 * 1024 + 2000; size += markerLine.length + 1)
      lines.push(markerLine);
    writeFileSync(p, lines.join('\n') + '\n');
    // Make the journal's directory read-only-ish by pointing the daily archive at an impossible
    // path instead (Windows readonly-dir semantics are unreliable in CI) — simulate the failure by
    // deleting the live file out from under statSync between the size check and the read, which is
    // the same "no journal yet"-shaped race the existing outer catch already tolerates.
    rmSync(p, { force: true });
    assert.doesNotThrow(() =>
      journalCoordOp(
        'unused-main-dir-path',
        { tool: 'after-vanish', token: 't1', phase: 'start' },
        { path: p },
      ),
    );
    assert.match(
      readFileSync(p, 'utf8'),
      /"tool":"after-vanish"/,
      'the op is still journaled despite the race',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseArgs splits command, positionals, and --flags', () => {
  const a = parseArgs(['archive', 'my-slug', '--note', 'shipped X', '--date', '2026-05-29']);
  assert.equal(a.cmd, 'archive');
  assert.deepEqual(a.positionals, ['my-slug']);
  assert.equal(a.flags.note, 'shipped X');
  assert.equal(a.flags.date, '2026-05-29');
});

// --- parseFlags (plan 1769: the shared value-aware parser) --------------------
test('parseFlags: values, booleans, and positionals mix', () => {
  const r = parseFlags(['a.md', '--message', 'hi', '--dry', 'b.md'], {
    label: 't',
    value: ['message'],
    boolean: ['dry'],
  });
  assert.deepEqual(r, { positionals: ['a.md', 'b.md'], flags: { message: 'hi', dry: true } });
});

test('parseFlags: short flags resolve via alias only', () => {
  const spec = { label: 't', value: ['message'], alias: { m: 'message' } };
  assert.equal(parseFlags(['-m', 'hi'], spec).flags.message, 'hi');
  // an un-aliased short flag is unknown, and aliases never apply to long names (--m ≠ -m)
  assert.throws(() => parseFlags(['-x'], spec), /t: unknown flag -x/);
  assert.throws(() => parseFlags(['--m', 'hi'], spec), /t: unknown flag --m/);
  // '-' alone is a positional, not a flag
  assert.deepEqual(parseFlags(['-'], spec).positionals, ['-']);
});

test('parseFlags: a value-flag consumes the next token even if it looks like a flag', () => {
  const r = parseFlags(['--replace', '--dry'], {
    label: 't',
    value: ['replace'],
    boolean: ['dry'],
  });
  assert.equal(r.flags.replace, '--dry');
  assert.equal(r.flags.dry, undefined); // consumed as the value, not set as a boolean
});

test('parseFlags: empty value preserved; trailing value-flag is undefined but present', () => {
  const spec = { label: 't', value: ['replace'] };
  assert.equal(parseFlags(['--replace', ''], spec).flags.replace, '');
  const r = parseFlags(['--replace'], spec);
  assert.ok('replace' in r.flags);
  assert.equal(r.flags.replace, undefined);
});

test('parseFlags: multi collects until the next -- token, appending across repeats', () => {
  const spec = { label: 't', multi: ['paths'], boolean: ['dry'] };
  const r = parseFlags(['--paths', 'a', '-b', '--dry', '--paths', 'c'], spec);
  // a single-dash token IS collected (coord-edit's historical rule: stop only on '--')
  assert.deepEqual(r.flags.paths, ['a', '-b', 'c']);
  assert.equal(r.flags.dry, true);
  assert.deepEqual(parseFlags(['--paths'], spec).flags.paths, []);
});

test('parseFlags: unknown flag throws loudly with the label', () => {
  assert.throws(
    () => parseFlags(['--mesage', 'oops'], { label: 'edit-plan', value: ['message'] }),
    /edit-plan: unknown flag --mesage/,
  );
});

test('parseFlags: positionals:false rejects bare tokens, with message overrides honoured', () => {
  const spec = {
    label: 't',
    value: ['log'],
    positionals: false,
    messages: {
      unknownFlag: (a) => `unexpected argument "${a}"`,
      positional: (a) => `unexpected argument "${a}" (hint)`,
    },
  };
  assert.throws(() => parseFlags(['bare'], spec), /t: unexpected argument "bare" \(hint\)/);
  assert.throws(() => parseFlags(['--nope'], spec), /t: unexpected argument "--nope"/);
  assert.equal(parseFlags(['--log', 'watch'], spec).flags.log, 'watch');
});

// --- parseFlags subcommand mode (plan 1777, review [1]/[3]) --------------------
test('parseFlags subcommand: leading booleans peel, cmd resolves past them', () => {
  const spec = { label: 't', subcommand: true, value: ['slug'], boolean: ['force', 'ready'] };
  const r = parseFlags(['--force', 'derail', '123', '--slug', 's'], spec);
  assert.equal(r.cmd, 'derail');
  assert.deepEqual(r.positionals, ['123']);
  assert.deepEqual(r.flags, { force: true, slug: 's' });
});

test('parseFlags subcommand: a value-flag-first invocation surfaces ITS token as cmd', () => {
  // The pre-1777 diagnostic contract: `--host acquire <id>` must NOT let --host swallow the
  // subcommand and fall through to a silent default (the next-plan-id silent-peek bug) —
  // the raw flag token comes back as cmd so the caller's unknown-command path names it.
  const spec = { label: 't', subcommand: true, value: ['host', 'seed-write'], boolean: ['ready'] };
  const r = parseFlags(['--seed-write', 'claim', '--host', 'h'], spec);
  assert.equal(r.cmd, '--seed-write');
  assert.deepEqual(r.flags, { host: 'h' }, 'rest after the raw cmd token parses normally');
});

test('parseFlags subcommand: empty or boolean-only argv yields cmd undefined', () => {
  const spec = { label: 't', subcommand: true, boolean: ['ready'] };
  assert.equal(parseFlags([], spec).cmd, undefined);
  const r = parseFlags(['--ready'], spec);
  assert.equal(r.cmd, undefined);
  assert.equal(r.flags.ready, true);
});

test('parseFlags subcommand: a leading ALIASED boolean peels like its long form (r3 [2])', () => {
  const spec = { label: 't', subcommand: true, boolean: ['force'], alias: { f: 'force' } };
  const r = parseFlags(['-f', 'derail', '123'], spec);
  assert.equal(r.cmd, 'derail');
  assert.equal(r.flags.force, true);
  assert.deepEqual(r.positionals, ['123']);
  // An unknown short flag ends the peel and comes back verbatim as cmd (loud downstream).
  assert.equal(parseFlags(['-x', 'derail'], spec).cmd, '-x');
});

// --- parseFlags `=`-joined values + optional-value kind (plan 1968) ------------
test('parseFlags: --name=value on a value flag takes the joined value, never the next token', () => {
  const spec = { label: 't', value: ['replace'], boolean: ['dry'] };
  const r = parseFlags(['--replace=x', '--dry'], spec);
  assert.equal(r.flags.replace, 'x');
  assert.equal(r.flags.dry, true, 'the next token is NOT consumed');
  // split on the FIRST `=` only — the value may itself contain `=`
  assert.equal(parseFlags(['--replace=a=b'], spec).flags.replace, 'a=b');
});

test('parseFlags: --flag= yields the empty string, distinct from missing', () => {
  const spec = { label: 't', value: ['replace'] };
  const r = parseFlags(['--replace='], spec);
  assert.ok('replace' in r.flags);
  assert.equal(r.flags.replace, '');
});

test('parseFlags: a boolean flag with a joined value throws loudly', () => {
  assert.throws(
    () => parseFlags(['--dry=x'], { label: 't', boolean: ['dry'] }),
    /t: flag --dry takes no value \(got "--dry=x"\)/,
  );
});

test('parseFlags: multi seeds its list with the joined value then keeps collecting', () => {
  const spec = { label: 't', multi: ['paths'], boolean: ['dry'] };
  const r = parseFlags(['--paths=a', 'b', '--dry', '--paths=c'], spec);
  assert.deepEqual(r.flags.paths, ['a', 'b', 'c']);
  assert.equal(r.flags.dry, true);
});

test('parseFlags: optional kind — bare sets true, =-joined sets the string, never eats a token', () => {
  const spec = { label: 't', optional: ['adopt'] };
  // bare: true, and the following token stays a positional (the cut-worktree slug case)
  const bare = parseFlags(['--adopt', 'my-slug'], spec);
  assert.equal(bare.flags.adopt, true);
  assert.deepEqual(bare.positionals, ['my-slug']);
  // =-joined: the string value
  const joined = parseFlags(['--adopt=claude/drain-901', 'my-slug'], spec);
  assert.equal(joined.flags.adopt, 'claude/drain-901');
  assert.deepEqual(joined.positionals, ['my-slug']);
  // empty joined value is '' (caller-visible), not true and not missing
  assert.equal(parseFlags(['--adopt='], spec).flags.adopt, '');
});

test('parseFlags: unknown flag with a joined value throws naming the ORIGINAL token', () => {
  assert.throws(
    () => parseFlags(['--typo=x'], { label: 't', value: ['message'] }),
    /t: unknown flag --typo=x/,
  );
});

test('parseFlags: no `=` handling on short flags — -m=x is unknown, not an alias hit', () => {
  assert.throws(
    () => parseFlags(['-m=x'], { label: 't', value: ['message'], alias: { m: 'message' } }),
    /t: unknown flag -m=x/,
  );
});

test('parseFlags: a flag declared under two kinds throws on the ambiguous spec (review 1968 [1])', () => {
  // a leftover value:['adopt'] beside optional:['adopt'] would silently re-introduce
  // the slug-swallowing next-token consume the optional kind exists to kill
  assert.throws(
    () => parseFlags(['x'], { label: 't', value: ['adopt'], optional: ['adopt'] }),
    /t: flag --adopt declared as both value and optional \(ambiguous spec\)/,
  );
  assert.throws(
    () => parseFlags([], { label: 't', boolean: ['dry'], multi: ['dry'] }),
    /t: flag --dry declared as both boolean and multi \(ambiguous spec\)/,
  );
});

test('parseFlags subcommand: a =-joined leading token ends the boolean peel, surfaces as cmd', () => {
  // Consistent with the verbatim-take doctrine: the caller's unknown-command path names
  // the true offending token instead of the parser guessing at intent.
  const spec = { label: 't', subcommand: true, boolean: ['force'] };
  const r = parseFlags(['--force=x', 'derail'], spec);
  assert.equal(r.cmd, '--force=x');
});

test('withRetry re-runs producer on a non-ff signal then succeeds', async () => {
  let attempts = 0;
  const producer = () => `attempt-${++attempts}`;
  let pushes = 0;
  const pushFn = (payload) => {
    if (++pushes < 3) {
      const e = new Error('rejected');
      e.nonFastForward = true;
      throw e;
    }
    return payload;
  };
  const result = await withRetry(producer, pushFn, { max: 5 });
  assert.equal(result, 'attempt-3');
  assert.equal(attempts, 3);
});

test('withRetry gives up after max attempts', async () => {
  const producer = () => 'x';
  const pushFn = () => {
    const e = new Error('rejected');
    e.nonFastForward = true;
    throw e;
  };
  await assert.rejects(() => withRetry(producer, pushFn, { max: 2 }), /after 2 attempts/);
});

test('indexLockPath resolves to <repo>/.git/index.lock', () => {
  const r = makeRepo();
  try {
    const p = indexLockPath(r.dir);
    assert.ok(p.endsWith('index.lock'), `expected …index.lock, got ${p}`);
    assert.ok(p.includes('.git'), 'should be inside .git');
  } finally {
    r.cleanup();
  }
});

// plan 2479 finding 3: successful resolutions are memoized per dir for the process lifetime.
test('indexLockPath caches a successful resolution — survives the repo becoming unresolvable', () => {
  const r = makeRepo();
  try {
    const first = indexLockPath(r.dir);
    // wipe .git so a FRESH probe would throw — proves the second call reused the cache
    rmSync(join(r.dir, '.git'), { recursive: true, force: true });
    const second = indexLockPath(r.dir);
    // path-assert-ok: BYTE-identity is the assertion — both values come from the same resolver on
    // the same host, so a normalizing compare would pass even if the cache had re-probed.
    assert.equal(second, first, 'cached path reused instead of re-probing the now-broken repo');
  } finally {
    r.cleanup();
  }
});

test('indexLockPath does not cache a failed resolution — a later successful probe is not poisoned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coord-git-notrepo-'));
  try {
    assert.throws(() => indexLockPath(dir), /fatal|not a git repository/i);
    execFileSync('git', ['-C', dir, 'init', '-q']);
    const p = indexLockPath(dir);
    assert.ok(p.endsWith('index.lock'), `expected …index.lock, got ${p}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invalidateIndexLockPath: evicting an unknown dir is a no-op (no throw)', () => {
  assert.doesNotThrow(() => invalidateIndexLockPath('/nowhere/never-cached'));
});

// plan 2481: a worktree removed and recreated at the SAME path can land on a DIFFERENT admin dir
// (git auto-suffixes when the prior admin dir wasn't fully pruned) — proves the stale-cache bug
// WITHOUT the eviction wired, then proves invalidateIndexLockPath fixes it.
test('indexLockPath goes stale across a same-path worktree remove+recreate; invalidateIndexLockPath fixes it', () => {
  const root = mkdtempSync(join(tmpdir(), 'coord-git-wtrecreate-'));
  const mainDir = join(root, 'main');
  execFileSync('git', ['init', '-q', mainDir], { stdio: 'ignore' });
  const g = (...args) =>
    execFileSync('git', ['-C', mainDir, '-c', 'user.email=t@t.t', '-c', 'user.name=t', ...args], {
      stdio: 'ignore',
    });
  writeFileSync(join(mainDir, 'f.txt'), 'a\n');
  g('add', 'f.txt');
  g('commit', '-qm', 'init');
  const wtDir = join(root, 'wt');
  try {
    g('worktree', 'add', '-q', '--detach', wtDir);
    const firstAdmin = execFileSync('git', ['-C', wtDir, 'rev-parse', '--absolute-git-dir'], {
      encoding: 'utf8',
    }).trim();
    const staleResolved = indexLockPath(wtDir); // populate the cache on the FIRST admin dir
    assert.ok(
      staleResolved.startsWith(firstAdmin),
      `expected the cached path under ${firstAdmin}, got ${staleResolved}`,
    );

    // Simulate the crash-recovery recreate: the working dir is gone, but the admin dir under
    // .git/worktrees/<name>/ still carries debris from an incomplete removal (the same shape
    // the retired coord checkout's recreate path once documented) — git refuses to reuse that admin name and
    // auto-suffixes a new one on the next `worktree add` at the identical outer path.
    rmSync(wtDir, { recursive: true, force: true });
    try {
      execFileSync('git', ['-C', mainDir, 'worktree', 'remove', '--force', wtDir], {
        stdio: 'ignore',
      });
    } catch {
      /* dir already gone — expected */
    }
    execFileSync('git', ['-C', mainDir, 'worktree', 'prune'], { stdio: 'ignore' });
    // `remove`+`prune` above fully clear a clean removal (registration AND the admin dir both
    // gone) — recreate the admin dir with leftover debris by hand to simulate the INTERRUPTED
    // removal shape, so the re-add below cannot
    // reuse the old admin name and must auto-suffix a new one.
    mkdirSync(firstAdmin, { recursive: true });
    writeFileSync(join(firstAdmin, 'leftover-debris'), 'x');
    g('worktree', 'add', '-q', '--detach', wtDir);
    const secondAdmin = execFileSync('git', ['-C', wtDir, 'rev-parse', '--absolute-git-dir'], {
      encoding: 'utf8',
    }).trim();
    assert.notEqual(secondAdmin, firstAdmin, 'test setup must actually change the admin dir');

    // WITHOUT invalidation: documents the bug — the cache still hands back the dead first admin's
    // path even though the live worktree's index.lock now resolves under the second admin dir.
    assert.equal(
      indexLockPath(wtDir),
      staleResolved,
      'uninvalidated cache should still return the now-stale first-admin path',
    );

    // WITH invalidation wired: the next resolve picks up the live (second) admin dir.
    invalidateIndexLockPath(wtDir);
    const fresh = indexLockPath(wtDir);
    assert.ok(
      fresh.startsWith(secondAdmin),
      `expected the re-resolved path under ${secondAdmin}, got ${fresh}`,
    );
    assert.notEqual(fresh, staleResolved);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('waitForIndexLock returns true immediately when no lock is held', () => {
  const r = makeRepo();
  try {
    assert.equal(waitForIndexLock(r.dir, { attempts: 3, delayMs: 20 }), true);
  } finally {
    r.cleanup();
  }
});

test('waitForIndexLock returns false when the lock is never released', () => {
  const r = makeRepo();
  try {
    writeFileSync(indexLockPath(r.dir), ''); // simulate a stuck parallel session
    const t0 = Date.now();
    const cleared = waitForIndexLock(r.dir, { attempts: 4, delayMs: 25 });
    assert.equal(cleared, false);
    assert.ok(Date.now() - t0 >= 75, 'should have polled the full budget'); // ~4×25ms
  } finally {
    r.cleanup();
  }
});

test('waitForIndexLock returns true when the lock clears mid-wait', async () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, '');
    // A real OS process removes the lock ~150ms in — proves the sync sleep
    // does not starve out-of-process lock holders clearing it.
    const child = spawn(process.execPath, [
      '-e',
      `setTimeout(() => require('fs').rmSync(${JSON.stringify(lock)}, { force: true }), 150)`,
    ]);
    const cleared = waitForIndexLock(r.dir, { attempts: 20, delayMs: 50 });
    child.kill();
    assert.equal(cleared, true);
    assert.equal(existsSync(lock), false);
  } finally {
    r.cleanup();
  }
});

// --- plan 871: ownerless stale index.lock auto-clear ------------------------

test('clearStaleIndexLock removes a lock whose mtime is older than the threshold', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, '');
    ageFile(lock, 60_000); // 60s idle
    assert.equal(
      clearStaleIndexLock(r.dir, { staleMs: 30_000, probe: () => ({ live: false }) }),
      true,
    );
    assert.equal(existsSync(lock), false, 'the stale lock should be removed');
  } finally {
    r.cleanup();
  }
});

test('clearStaleIndexLock leaves a FRESH lock alone (a live op may hold it)', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, ''); // just created → mtime ~now
    assert.equal(
      clearStaleIndexLock(r.dir, { staleMs: 30_000, probe: () => ({ live: false }) }),
      false,
    );
    assert.equal(existsSync(lock), true, 'a fresh lock must not be removed');
  } finally {
    r.cleanup();
  }
});

test('clearStaleIndexLock returns false when there is no lock', () => {
  const r = makeRepo();
  try {
    assert.equal(
      clearStaleIndexLock(r.dir, { staleMs: 30_000, probe: () => ({ live: false }) }),
      false,
    );
  } finally {
    r.cleanup();
  }
});

// plan 4087 round-3 review (finding 4, key b14495): sweepWorktreeIndexLocks now carries each
// lock's real clearStaleIndexLockDetailed outcome through on `outcome`, so a caller (e.g.
// clear-stale-worktree-lock.mjs's MAIN-checkout sweep branch) can report the TRUE reason a lock
// was left uncleared without a second, racy existsSync probe of its own. A fake `.git/worktrees/
// <name>/index.lock` is planted directly — sweepWorktreeIndexLocks only ever enumerates that admin
// dir, so no real `git worktree add` is needed to exercise it.
function plantFakeWorktreeLock(mainDir, name, ageMs) {
  const dir = join(mainDir, '.git', 'worktrees', name);
  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, 'index.lock');
  writeFileSync(lockPath, '');
  ageFile(lockPath, ageMs);
  return lockPath;
}

test('sweepWorktreeIndexLocks: outcome is "fresh" for a lock idle under staleMs, never attempted', () => {
  const r = makeRepo();
  try {
    const lockPath = plantFakeWorktreeLock(r.dir, 'wt1', 0);
    const [s] = sweepWorktreeIndexLocks(r.dir, { staleMs: 30_000, probe: () => ({ live: false }) });
    assert.equal(s.removed, false);
    assert.equal(s.outcome, 'fresh');
    assert.equal(existsSync(lockPath), true, 'a fresh lock must not be removed');
  } finally {
    r.cleanup();
  }
});

test('sweepWorktreeIndexLocks: outcome is "removed" for a stale lock that was actually cleared', () => {
  const r = makeRepo();
  try {
    const lockPath = plantFakeWorktreeLock(r.dir, 'wt1', 60_000);
    const [s] = sweepWorktreeIndexLocks(r.dir, { staleMs: 30_000, probe: () => ({ live: false }) });
    assert.equal(s.removed, true);
    assert.equal(s.outcome, 'removed');
    assert.equal(existsSync(lockPath), false);
  } finally {
    r.cleanup();
  }
});

test('sweepWorktreeIndexLocks: outcome is "dry-stale" for a provably-stale lock a dry run intentionally leaves alone', () => {
  const r = makeRepo();
  try {
    const lockPath = plantFakeWorktreeLock(r.dir, 'wt1', 60_000);
    const [s] = sweepWorktreeIndexLocks(r.dir, { staleMs: 30_000, dry: true });
    assert.equal(s.removed, false);
    assert.equal(s.outcome, 'dry-stale');
    assert.equal(existsSync(lockPath), true, 'dry run must never remove anything');
  } finally {
    r.cleanup();
  }
});

test('STALE_LOCK_MS is the documented conservative 30s default', () => {
  assert.equal(STALE_LOCK_MS, 30_000);
});

test('waitForIndexLock clears an ownerless stale lock and returns true', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, '');
    ageFile(lock, 60_000);
    // a stale lock present from the first poll: must be cleared, not waited out
    assert.equal(
      waitForIndexLock(r.dir, {
        attempts: 4,
        delayMs: 25,
        staleMs: 30_000,
        probe: () => ({ live: false }),
      }),
      true,
    );
    assert.equal(existsSync(lock), false);
  } finally {
    r.cleanup();
  }
});

test('waitForIndexLock with staleMs:null keeps the pre-871 wait-only behaviour (no clear)', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, '');
    ageFile(lock, 60_000); // stale, but stale-clear disabled
    assert.equal(waitForIndexLock(r.dir, { attempts: 3, delayMs: 20, staleMs: null }), false);
    assert.equal(existsSync(lock), true, 'with staleMs:null the lock is left in place');
  } finally {
    r.cleanup();
  }
});

test('gitWithLockRetry proceeds after auto-clearing a stale ownerless lock', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, '');
    ageFile(lock, 60_000); // ownerless crash leftover
    writeFileSync(join(r.dir, 'f.txt'), 'two\n'); // make `git add` want the index
    // default staleMs (30s) → the 60s-idle lock is cleared and the add succeeds
    gitWithLockRetry(r.dir, ['add', 'f.txt'], { attempts: 4, delayMs: 20 });
    assert.match(r.g('status', '--porcelain'), /f\.txt/, 'the add went through');
    assert.equal(existsSync(lock), false);
  } finally {
    r.cleanup();
  }
});

test('gitWithLockRetry runs the git command when no lock contends', () => {
  const r = makeRepo();
  try {
    const out = gitWithLockRetry(r.dir, ['rev-parse', '--abbrev-ref', 'HEAD'], {
      attempts: 3,
      delayMs: 20,
    });
    assert.match(out.trim(), /^(master|main)$/);
  } finally {
    r.cleanup();
  }
});

test('gitWithLockRetry surfaces a clean error when the index stays locked', () => {
  const r = makeRepo();
  try {
    writeFileSync(indexLockPath(r.dir), ''); // a never-clearing lock
    writeFileSync(join(r.dir, 'f.txt'), 'two\n'); // make `git add` want the index
    assert.throws(
      () => gitWithLockRetry(r.dir, ['add', 'f.txt'], { attempts: 2, delayMs: 20 }),
      /blocked by index\.lock \/ transient index-write \/ ref-lock race \/ ref-update race after 2 attempts/,
    );
  } finally {
    r.cleanup();
  }
});

// plan 2479 finding 2: the exhaustion error carries the FINAL attempt's stdout/stderr alongside
// .cause, so a caller composing an operator-facing detail from `e.stdout || e.stderr || e.message`
// (land-lib.mjs's conflictDetail/pushDetail) sees git's actual diagnostic instead of only the
// synthetic "blocked by index.lock…" wording.
test("gitWithLockRetry exhaustion error carries the final attempt's stdout/stderr alongside .cause", () => {
  const lastFakeErr = () => {
    const e = new Error('index.lock contention (fake)');
    e.stdout = 'FAKE-STDOUT-DETAIL';
    e.stderr = "Unable to create '.../index.lock': File exists.";
    throw e;
  };
  let caught;
  try {
    gitWithLockRetry('/repo', ['commit'], { attempts: 2, delayMs: 5, _git: lastFakeErr });
    assert.fail('expected gitWithLockRetry to throw after exhausting retries');
  } catch (e) {
    caught = e;
  }
  assert.match(caught.message, /blocked by index\.lock/);
  assert.equal(caught.stdout, 'FAKE-STDOUT-DETAIL');
  assert.match(caught.stderr, /index\.lock/);
  assert.ok(caught.cause, '.cause is still set alongside the lifted channels');
});

test('gitWithLockRetry rethrows non-lock git failures untouched', () => {
  const r = makeRepo();
  try {
    assert.throws(
      () =>
        gitWithLockRetry(r.dir, ['cat-file', '-p', 'deadbeefdeadbeef'], {
          attempts: 2,
          delayMs: 20,
        }),
      /Not a valid object name|fatal/i,
    );
  } finally {
    r.cleanup();
  }
});

test('sleepSync clamps NaN, negative and infinite durations to zero', (t) => {
  const durations = [];
  t.mock.method(Atomics, 'wait', (_array, _index, _value, ms) => {
    durations.push(ms);
    return 'timed-out';
  });
  sleepSync(NaN);
  sleepSync(-1);
  sleepSync(Infinity);
  sleepSync(25);
  assert.deepEqual(durations, [0, 0, 0, 25]);
  t.mock.restoreAll();
  assert.equal(sleepSync(NaN), undefined);
});

test('sleepSync blocks for roughly the requested duration', () => {
  const t0 = Date.now();
  sleepSync(60);
  assert.ok(Date.now() - t0 >= 50, 'sleepSync should block ~60ms');
});

// --- ensureMvDestDir (plan 1452/1475 item 2: mkdir-before-git-mv guard) -------
// The ONE definition the coord git-mv call sites route through (the land close-out today).

test('ensureMvDestDir creates the destination parent dir (recursive) when absent', () => {
  const r = makeRepo();
  try {
    ensureMvDestDir(r.dir, 'a/b/c/g.txt');
    assert.equal(existsSync(join(r.dir, 'a', 'b', 'c')), true);
  } finally {
    r.cleanup();
  }
});

test('ensureMvDestDir is idempotent when the dir already exists', () => {
  const r = makeRepo();
  try {
    ensureMvDestDir(r.dir, 'lane/x.txt');
    assert.doesNotThrow(() => ensureMvDestDir(r.dir, 'lane/y.txt'));
    assert.equal(existsSync(join(r.dir, 'lane')), true);
  } finally {
    r.cleanup();
  }
});

test('ensureMvDestDir resolves a relative dest against mainDir (the tree the mv runs in)', () => {
  const r = makeRepo();
  try {
    // plan 1452 invariant: built under mainDir, never process.cwd() / a foreign checkout.
    ensureMvDestDir(r.dir, 'deep/lane/g.txt');
    assert.equal(existsSync(join(r.dir, 'deep', 'lane')), true);
  } finally {
    r.cleanup();
  }
});

test('ensureMvDestDir honours an absolute dest verbatim', () => {
  const r = makeRepo();
  try {
    ensureMvDestDir(r.dir, join(r.dir, 'abs', 'lane', 'g.txt'));
    assert.equal(existsSync(join(r.dir, 'abs', 'lane')), true);
  } finally {
    r.cleanup();
  }
});

// ── plan 4087 T2 (S3): derivedReadTimeoutMs — the ONE shared, DERIVED read cap ───────────────
// Replaces the two hardcoded 5s constants (this file's own former lsRemoteTimed default, and
// claim-plan.mjs's separate CLAIM_READ_TIMEOUT_MS) plus one hand-rolled bypass
// (heldClaimsMap's own ls-remote, which never touched lsRemoteTimed at all — see
// claim-plan.test.mjs for that side). Derived from the coord-op journal's own DONE-only p95 (T0's
// coord-op-stats.mjs, reused rather than re-parsed a second way — plan 4087 T4 review fix
// 3qw0gd switched the field read from `summary.p95Ms` to `summary.p95DoneMs`, see
// derivedReadTimeoutMs's own header for why), bounded to [5000ms, 30000ms], memoised per dir with
// a TTL (T4 review fix 1mtmw9g). Injectable seams keep every case here fast and deterministic —
// no real journal file, no real git spawn.

test('derivedReadTimeoutMs: an empty journal (no measurement) gets the 30000ms CEILING, never the floor', () => {
  const ms = derivedReadTimeoutMs('/journal-dir-4087-A', {
    _readCoordOpJournal: () => [],
    _computeCoordOpStats: () => ({ summary: { p95DoneMs: null } }),
  });
  assert.equal(ms, 30000);
});

// plan 4087 land (2026-09-23): an unmeasured or thinly-measured box gets the CEILING. Defaulting
// to the 5000ms floor re-created the retired 5s cap, and this plan's own land battery tripped it
// (next-plan-id.test.mjs, a fixture repo with no journal, timed out verifying a push under load).
test('derivedReadTimeoutMs: a p95 from fewer than the minimum sample is not trusted -- ceiling, not the tiny p95', () => {
  const ms = derivedReadTimeoutMs('/journal-dir-4087-thin', {
    _readCoordOpJournal: () => [{}],
    _computeCoordOpStats: () => ({ summary: { doneSampleCount: 3, p95DoneMs: 800 } }),
  });
  assert.equal(ms, 30000);
});

test('derivedReadTimeoutMs: a measured p95 within [floor, ceiling] is used verbatim', () => {
  const ms = derivedReadTimeoutMs('/journal-dir-4087-B', {
    _readCoordOpJournal: () => [{}],
    _computeCoordOpStats: () => ({ summary: { doneSampleCount: 50, p95DoneMs: 12000 } }),
  });
  assert.equal(ms, 12000);
});

test('derivedReadTimeoutMs: a p95 below the floor is clamped UP to 5000ms', () => {
  const ms = derivedReadTimeoutMs('/journal-dir-4087-C', {
    _readCoordOpJournal: () => [{}],
    _computeCoordOpStats: () => ({ summary: { doneSampleCount: 50, p95DoneMs: 800 } }),
  });
  assert.equal(ms, 5000);
});

test('derivedReadTimeoutMs: a p95 above the ceiling is clamped DOWN to 30000ms', () => {
  const ms = derivedReadTimeoutMs('/journal-dir-4087-D', {
    _readCoordOpJournal: () => [{}],
    _computeCoordOpStats: () => ({ summary: { doneSampleCount: 50, p95DoneMs: 120000 } }),
  });
  assert.equal(ms, 30000);
});

test('derivedReadTimeoutMs: a journal reader that throws degrades to the ceiling, never throws into the caller', () => {
  const ms = derivedReadTimeoutMs('/journal-dir-4087-E', {
    _readCoordOpJournal: () => {
      throw new Error('unreadable journal');
    },
  });
  assert.equal(ms, 30000);
});

test('derivedReadTimeoutMs: reads summary.p95DoneMs, not summary.p95Ms (plan 4087 T4 review fix 3qw0gd)', () => {
  // A mock whose p95Ms differs sharply from p95DoneMs proves the DONE-only field is what's
  // actually read -- p95Ms mixes in error/release closes, which is the exact contamination this
  // basis fix removes (see coord-op-stats.mjs's newToolBucket doneDurationsMs comment).
  const ms = derivedReadTimeoutMs('/journal-dir-4087-basis', {
    _readCoordOpJournal: () => [{}],
    _computeCoordOpStats: () => ({
      summary: { doneSampleCount: 50, p95Ms: 800, p95DoneMs: 15000 },
    }),
  });
  assert.equal(ms, 15000, 'must use p95DoneMs, not the all-close-reasons p95Ms');
});

test('derivedReadTimeoutMs: memoised per dir within the TTL — the journal is parsed at most once per dir', () => {
  let reads = 0;
  const seams = {
    _readCoordOpJournal: () => {
      reads++;
      return [{}];
    },
    _computeCoordOpStats: () => ({ summary: { doneSampleCount: 50, p95DoneMs: 9000 } }),
  };
  const dir = '/journal-dir-4087-F-memo';
  assert.equal(derivedReadTimeoutMs(dir, seams), 9000);
  assert.equal(derivedReadTimeoutMs(dir, seams), 9000);
  assert.equal(derivedReadTimeoutMs(dir, seams), 9000);
  assert.equal(reads, 1, 'a hot caller must not re-parse the journal on every read');
});

// plan 4087 T4 review fix 1mtmw9g: the cache used to live for the rest of the process. A fake
// clock proves the TTL actually re-derives once it expires, and stays cached (one read) within it
// -- both halves of the fix, on the SAME dir so a per-dir cache-entry bug couldn't hide either one.
test('derivedReadTimeoutMs: re-derives after DERIVED_READ_TIMEOUT_CACHE_MAX_AGE_MS, not forever (plan 4087 T4 review fix 1mtmw9g)', () => {
  let reads = 0;
  let nowMs = 1_000_000;
  const seams = {
    _readCoordOpJournal: () => {
      reads++;
      return [{}];
    },
    _computeCoordOpStats: () => ({
      summary: { doneSampleCount: 50, p95DoneMs: reads === 1 ? 6000 : 20000 },
    }),
    _now: () => nowMs,
  };
  const dir = '/journal-dir-4087-ttl';
  assert.equal(derivedReadTimeoutMs(dir, seams), 6000);
  nowMs += 60_000; // well inside the 5-minute TTL
  assert.equal(derivedReadTimeoutMs(dir, seams), 6000, 'still cached, well inside the TTL');
  assert.equal(reads, 1, 'must not have re-read within the TTL');
  nowMs += 5 * 60 * 1000 + 1; // just past the TTL
  assert.equal(
    derivedReadTimeoutMs(dir, seams),
    20000,
    'must re-derive (and pick up the new measurement) once the TTL has elapsed',
  );
  assert.equal(reads, 2, 'must have re-read exactly once after the TTL elapsed');
});

test('derivedReadTimeoutMs: a DIFFERENT dir gets its own cache entry, never a stale value from another repo', () => {
  const ms1 = derivedReadTimeoutMs('/journal-dir-4087-G1', {
    _readCoordOpJournal: () => [{}],
    _computeCoordOpStats: () => ({ summary: { doneSampleCount: 50, p95DoneMs: 7000 } }),
  });
  const ms2 = derivedReadTimeoutMs('/journal-dir-4087-G2', {
    _readCoordOpJournal: () => [{}],
    _computeCoordOpStats: () => ({ summary: { doneSampleCount: 50, p95DoneMs: 22000 } }),
  });
  assert.equal(ms1, 7000);
  assert.equal(ms2, 22000);
});

// ── plan 4087 round-3 review (finding 2, keys 270fdc/1ec367/altitude): readCoordOpJournalForStats
// bounds its archive window by SAMPLE SIZE, not a fixed day count — a fixed window can hand
// derivedReadTimeoutMs a thin or empty sample on a sparse day or right after a fresh rotation.
//
// plan 4087 round-4 review (keys d54f6a/12e2ce/c20dbe): the growth loop used to (a) stop on
// `closedBy.done` — every `done`-reason close, including ones with an unparseable/inverted
// timestamp that never entered a duration sample at all — rather than the sample size the p95 is
// actually computed over, and (b) grow by re-calling `collectJournalEntries` with an ever-larger
// `maxArchives`, which re-read every archive already in the window again from disk on every step.
// The three tests below now key on `doneSampleCount` (the real sample size) and pin fs reads
// directly via `_readFileSync`, asserting each path is fetched AT MOST ONCE regardless of how many
// growth steps it takes — the thing a `_collectJournalEntries`-based seam could not observe, since
// that function did its own internal re-reading a layer below the seam.
test('readCoordOpJournalForStats: grows the archive window newest-first, one at a time, until the USABLE done sample reaches the minimum — reading each archive at most once', () => {
  const r = makeRepo();
  try {
    const livePath = coordOpJournalPath(r.dir);
    const linesOf = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}-${i}`).join('\n');
    // Newest-first pull order is a4, a3, a2, a1, a0 — cumulative sample size (live=5) crosses 30
    // (DERIVED_READ_TIMEOUT_MIN_SAMPLE) exactly at a2 (5+7+12+40=64 >= 30), so a1/a0 must never be
    // read at all.
    const contentFor = {
      [livePath]: linesOf(5, 'live'),
      a4: linesOf(7, 'a4'),
      a3: linesOf(12, 'a3'),
      a2: linesOf(40, 'a2'),
      a1: linesOf(999, 'a1'), // must never be read
      a0: linesOf(999, 'a0'), // must never be read
    };
    const reads = [];
    const seams = {
      _listArchiveJournalPaths: () => ['a0', 'a1', 'a2', 'a3', 'a4'], // oldest-first, per contract
      _readFileSync: (p) => {
        reads.push(p);
        return contentFor[p];
      },
      _parseJournalText: (text) => ({ entries: text ? text.split('\n').filter(Boolean) : [] }),
      _computeCoordOpStats: (entries) => ({ summary: { doneSampleCount: entries.length } }),
    };
    const entries = readCoordOpJournalForStats(r.dir, seams);
    assert.deepEqual(
      reads,
      [livePath, 'a4', 'a3', 'a2'],
      'live file once, then a4/a3/a2 newest-first, each read exactly once — a1/a0 never touched',
    );
    assert.equal(entries.length, 64, 'the window that satisfied the minimum (5+7+12+40)');
  } finally {
    r.cleanup();
  }
});

test('readCoordOpJournalForStats: stops growing once the archive history runs out, even below the minimum sample — never re-reading an archive already pulled in', () => {
  const r = makeRepo();
  try {
    const livePath = coordOpJournalPath(r.dir);
    const contentFor = { [livePath]: 'live-0', a0: 'a0-0', a1: 'a1-0' }; // 1 line each -- always thin
    const reads = [];
    const seams = {
      _listArchiveJournalPaths: () => ['a0', 'a1'], // only 2 archives exist, ever
      _readFileSync: (p) => {
        reads.push(p);
        return contentFor[p];
      },
      _parseJournalText: (text) => ({ entries: text ? text.split('\n').filter(Boolean) : [] }),
      _computeCoordOpStats: (entries) => ({ summary: { doneSampleCount: entries.length } }),
    };
    const entries = readCoordOpJournalForStats(r.dir, seams);
    assert.deepEqual(
      reads,
      [livePath, 'a1', 'a0'],
      'grows newest-first until every archive on disk is included, then stops -- never loops forever, never re-reads',
    );
    assert.equal(entries.length, 3);
  } finally {
    r.cleanup();
  }
});

test('readCoordOpJournalForStats: no archives on disk reads just the live file, no growth attempted', () => {
  const r = makeRepo();
  try {
    const livePath = coordOpJournalPath(r.dir);
    const reads = [];
    const seams = {
      _listArchiveJournalPaths: () => [],
      _readFileSync: (p) => {
        reads.push(p);
        return 'live-0\nlive-1';
      },
      _parseJournalText: (text) => ({ entries: text ? text.split('\n').filter(Boolean) : [] }),
      _computeCoordOpStats: (entries) => ({ summary: { doneSampleCount: entries.length } }),
    };
    const entries = readCoordOpJournalForStats(r.dir, seams);
    assert.deepEqual(reads, [livePath], 'no archives -- only the live file is ever read');
    assert.equal(entries.length, 2);
  } finally {
    r.cleanup();
  }
});

test('lsRemoteTimed: the default timeout comes from derivedReadTimeoutMs, not a bare constant', () => {
  const dir = '/journal-dir-4087-lsrt-wiring';
  const primed = derivedReadTimeoutMs(dir, {
    _readCoordOpJournal: () => [{}],
    _computeCoordOpStats: () => ({ summary: { doneSampleCount: 50, p95DoneMs: 18000 } }),
  });
  assert.equal(primed, 18000); // sanity on the priming call itself
  let seenTimeout;
  const fakeGit = (_dir, _args, opts) => {
    seenTimeout = opts.timeout;
    return '';
  };
  lsRemoteTimed(dir, 'refs/claims/9999', { _git: fakeGit });
  assert.equal(
    seenTimeout,
    18000,
    'lsRemoteTimed must reuse the SAME cached derived cap for this dir, never a hardcoded 5000',
  );
});

// --- lsRemoteTimed (plan 1475 item 3: shared cap, now DERIVED — plan 4087 T2 above) -------------

test('lsRemoteTimed passes ref + a default timeout to git and returns its stdout (ceiling, for a dir with no journal)', () => {
  const calls = [];
  const fake = (dir, args, opts) => {
    calls.push({ dir, args, opts });
    return 'sha\trefs/claims/1400\n';
  };
  const out = lsRemoteTimed('/repo', 'refs/claims/*', { _git: fake });
  assert.equal(out, 'sha\trefs/claims/1400\n');
  assert.deepEqual(calls, [
    { dir: '/repo', args: ['ls-remote', 'origin', 'refs/claims/*'], opts: { timeout: 30000 } },
  ]);
});

test('lsRemoteTimed allows a custom timeout override', () => {
  let seen;
  const fake = (_dir, _args, opts) => {
    seen = opts;
    return '';
  };
  lsRemoteTimed('/repo', 'refs/claims/1400', { _git: fake, timeout: 1234 });
  assert.deepEqual(seen, { timeout: 1234 });
});

// --- isNonFastForward (divergence tolerance) -----------------------------------

test('isNonFastForward recognises reject + ff-abort wording, not other errors', () => {
  assert.equal(
    isNonFastForward({ stderr: '! [rejected]        master -> master (fetch first)' }),
    true,
  );
  assert.equal(
    isNonFastForward({ message: 'Updates were rejected because ... non-fast-forward' }),
    true,
  );
  assert.equal(
    isNonFastForward({ stderr: 'fatal: Not possible to fast-forward, aborting.' }),
    true,
  );
  assert.equal(
    isNonFastForward({ stderr: 'error: failed to push some refs (pre-push hook)' }),
    false,
  );
  assert.equal(isNonFastForward({}), false);
});

// --- plan 868: the FETCH_HEAD multi-branch race classifier + resilient ff-sync ---

test('isMultiBranchFastForward recognises the multi-branch race, not other errors', () => {
  // the exact wording git emits (observed twice during the session-818 pickup)
  assert.equal(
    isMultiBranchFastForward({ stderr: 'fatal: Cannot fast-forward to multiple branches.\n' }),
    true,
  );
  assert.equal(
    isMultiBranchFastForward({ message: 'Cannot fast-forward to multiple branches' }),
    true,
  );
  // a plain non-ff / ff-abort is a DIFFERENT, separately-handled condition
  assert.equal(
    isMultiBranchFastForward({ stderr: 'fatal: Not possible to fast-forward, aborting.' }),
    false,
  );
  assert.equal(isMultiBranchFastForward({}), false);
});

test('isNonFastForward does NOT match the multi-branch race (the two are distinct)', () => {
  // the regression that left it unretried: the multi-branch error is not a non-ff, so
  // neither isNonFastForward nor withRetry ever caught it.
  assert.equal(
    isNonFastForward({ stderr: 'fatal: Cannot fast-forward to multiple branches.' }),
    false,
  );
});

test('ffMasterFromOrigin retries the multi-branch race then succeeds', () => {
  let calls = 0;
  let slept = 0;
  ffMasterFromOrigin('/unused', {
    attempts: 5,
    _sleep: () => slept++,
    _ffStep: () => {
      if (++calls < 3) throw new Error('fatal: Cannot fast-forward to multiple branches.');
    },
  });
  assert.equal(calls, 3, 'retried twice then succeeded');
  assert.equal(slept, 2, 'backed off once per retry');
});

test('ffMasterFromOrigin surfaces a non-multi-branch error immediately (no retry)', () => {
  let calls = 0;
  assert.throws(
    () =>
      ffMasterFromOrigin('/unused', {
        _sleep: () => {},
        _ffStep: () => {
          calls++;
          throw new Error('fatal: Not possible to fast-forward, aborting.');
        },
      }),
    /Not possible to fast-forward/,
  );
  assert.equal(calls, 1, 'a non-race error is never retried');
});

test('ffMasterFromOrigin throws a clean error after exhausting attempts', () => {
  assert.throws(
    () =>
      ffMasterFromOrigin('/unused', {
        attempts: 3,
        _sleep: () => {},
        _ffStep: () => {
          throw new Error('fatal: Cannot fast-forward to multiple branches.');
        },
      }),
    /multi-branch race after 3 attempts/,
  );
});

test('ffMasterFromOrigin: fast-forwards local master to a diverged origin (real git)', () => {
  const s = makeOriginAndClones();
  try {
    // A advances origin; B is now behind. ffMasterFromOrigin(B) must ff B's master.
    s.commit(s.A, 'a.txt', 'A-change');
    execFileSync('git', ['-C', s.A, 'push', '-q', 'origin', 'master']);
    ffMasterFromOrigin(s.B);
    assert.match(
      execFileSync('git', ['-C', s.B, 'log', '--oneline', 'master'], { encoding: 'utf8' }),
      /A-change/,
      "B's local master must have fast-forwarded to include A's commit",
    );
  } finally {
    s.cleanup();
  }
});

// Bare origin + two clones (A = a parallel session, B = our drain), so one clone can advance
// origin while the other is behind (the pass-3 wedge: origin diverged mid-iteration).
function makeOriginAndClones() {
  const root = mkdtempSync(join(tmpdir(), 'coord-git-rebase-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const clone = (name) => {
    const dir = join(root, name);
    execFileSync('git', ['clone', '-q', origin, dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.email', `${name}@t.t`]);
    execFileSync('git', ['-C', dir, 'config', 'user.name', name]);
    return dir;
  };
  const commit = (dir, file, msg) => {
    writeFileSync(join(dir, file), `${msg}\n`);
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', msg]);
  };
  const log = (dir, ref = 'origin/master') =>
    execFileSync('git', ['-C', dir, 'log', '--oneline', ref], { encoding: 'utf8' });
  // seed master from A so the bare origin has a master branch
  const A = clone('A');
  commit(A, 'base.txt', 'base');
  execFileSync('git', ['-C', A, 'push', '-q', 'origin', 'master']);
  const B = clone('B');
  return { root, A, B, commit, log, cleanup: () => rmSync(root, { recursive: true, force: true }) };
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

test('backoffMs returns 50–100% of the capped exponential', () => {
  // attempt 0: exp = base*1 = 150 → range [75, 150)
  for (let i = 0; i < 50; i++) {
    const v = backoffMs(0, { base: 150, cap: 2000 });
    assert.ok(v >= 75 && v <= 150, `attempt 0 backoff out of range: ${v}`);
  }
  // attempt 6 would be 150*64=9600 but capped at 2000 → range [1000, 2000)
  for (let i = 0; i < 50; i++) {
    const v = backoffMs(6, { base: 150, cap: 2000 });
    assert.ok(v >= 1000 && v <= 2000, `attempt 6 backoff out of range: ${v}`);
  }
});

// --- plan 1578: coordWrite verifies the push actually reached origin -----------
// A real bare origin + a real clone (makeBareOrigin), but the `push` verb itself is faked to
// report success WITHOUT actually contacting origin — everything else (commit, ls-remote,
// fetch, merge-base) runs through REAL git against the REAL bare origin, so
// assertPushReachedOrigin's own git calls observe the genuine (unpushed) state of origin, not a
// mock. This reproduces the plan-1384/1508 class this generalizes: a local `git push` that
// reports success while origin silently never received it.
function fakePushGit(realOrigin) {
  return (dir, args, opts) => {
    if (args[0] === 'push') return ''; // pretend success — never actually contacts origin
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', ...opts });
  };
}

test('coordWrite: throws (pushUnverified) when the push locally "succeeds" but never reached origin', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    assert.throws(
      () =>
        coordWrite(dir, {
          relPaths: ['f.txt'],
          mutate: () => ({ 'f.txt': 'hello\n' }),
          message: 'test: write f',
          tool: 'unit',
          _git: fakePushGit(origin),
        }),
      (e) => {
        assert.equal(e.pushUnverified, true, 'error must be tagged .pushUnverified');
        assert.match(e.message, /did NOT reach origin|does NOT contain it/i);
        return true;
      },
    );
    // origin genuinely never received the commit (the fake push never contacted it)
    const tree = execFileSync('git', ['-C', dir, 'ls-remote', origin, 'refs/heads/master'], {
      encoding: 'utf8',
    });
    const remoteSha = tree.split('\t')[0].trim();
    // plan 5400: no local commit is made any more, so the checkout stays on the base it read;
    // origin still sits on that same base — it never received a commit carrying f.txt.
    const localSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(remoteSha, localSha, 'origin is still at the base — the push was faked');
    assert.throws(
      () => execFileSync('git', ['--git-dir', origin, 'cat-file', '-e', 'master:f.txt']),
      'origin must NOT carry f.txt',
    );
  } finally {
    cleanup();
  }
});

test('assertPushReachedOrigin: passes silently when the push genuinely reached origin', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const res = coordWrite(dir, {
      relPaths: ['ok.txt'],
      mutate: () => ({ 'ok.txt': 'fine\n' }),
      message: 'test: real push',
      tool: 'unit',
    });
    // no throw ⇒ the verify passed; sanity-check origin genuinely has the file
    const tree = execFileSync('git', ['-C', dir, 'ls-tree', '--name-only', `${res.sha}`], {
      encoding: 'utf8',
    });
    assert.match(tree, /ok\.txt/);
  } finally {
    cleanup();
  }
});

test('assertPushReachedOrigin: tolerates a SIBLING push landing past ours (ancestor, not exact tip)', () => {
  // Directly unit-test the primitive: our sha is an ancestor of origin/master's CURRENT tip
  // (a sibling pushed after us) — must NOT throw, since our commit did genuinely reach origin.
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const ourSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    const sib = cloneOf(origin);
    writeFileSync(join(sib, 'sib.txt'), 'theirs\n');
    execFileSync('git', ['-C', sib, 'add', 'sib.txt']);
    execFileSync('git', ['-C', sib, 'commit', '-qm', 'sibling advances past us']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
    // our local HEAD is unchanged (still ourSha) but origin/master has moved past it
    assert.doesNotThrow(() =>
      assertPushReachedOrigin(dir, 'master', { ...process.env, HUSKY: '0' }),
    );
    const headNow = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(headNow, ourSha, 'sanity: our local HEAD did not move');
  } finally {
    cleanup();
  }
});

// --- plan 2580: assertPushReachedOrigin's `label` names the CALLER in every throw ----------
// Used to be hardcoded "coordWrite:" (see the plan-2580 header comment above the export) —
// coordEditApply now passes its own label so a push-verify failure is attributable to the
// right tool instead of misdirecting debugging toward coordWrite/board.mjs.
test('plan 2580: assertPushReachedOrigin honors a custom label, and defaults to "coordWrite"', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    // A commit that exists locally but was never pushed — origin's ref update never happened,
    // so this hits the "does NOT contain it" throw (the message body assertPushReachedOrigin's
    // unit tests already exercise elsewhere; here we only care about the `label:` prefix).
    writeFileSync(join(dir, 'never.txt'), 'unpushed\n');
    execFileSync('git', ['-C', dir, 'add', 'never.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'never pushed']);
    assert.throws(
      () => assertPushReachedOrigin(dir, 'master', { ...process.env }, { label: 'coordEditApply' }),
      (e) => {
        assert.equal(e.pushUnverified, true);
        assert.match(e.message, /^coordEditApply: /, 'custom label replaces the hardcoded prefix');
        return true;
      },
    );
    assert.throws(
      () => assertPushReachedOrigin(dir, 'master', { ...process.env }),
      (e) => {
        assert.equal(e.pushUnverified, true);
        assert.match(e.message, /^coordWrite: /, 'the default label is unchanged: "coordWrite"');
        return true;
      },
    );
  } finally {
    cleanup();
  }
});

// --- plan 5400 S14: foreign dirt no longer refuses a coordWrite --------------
// Pre-5400 (plan 487) a tracked edit outside the pathspec refused the write, because the write
// committed in the checkout and its freshen could fight the edit. coordWrite now publishes through
// publishToMaster, which never reads the working tree outside the attempt's own paths, so foreign
// dirt is simply left alone: the write lands and the edit survives byte for byte.
function seedTracked(dir, name, body) {
  writeFileSync(join(dir, name), body);
  execFileSync('git', ['-C', dir, 'add', name]);
  execFileSync('git', ['-C', dir, 'commit', '-qm', `add ${name}`]);
  execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master']);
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

// Plan 5540: exercise journal evidence through the public publish and journal-reader seams.
test('publishToRef: journal tokens pair into a completed done duration in coord-op-stats', () => {
  const { dir, cleanup } = makeBareOrigin();
  const tool = 'unit-journal-stats';
  try {
    const result = publishToRef({
      repoDir: dir,
      ref: 'master',
      changes: { 'new.txt': 'published\n' },
      base: pubHeadOf(dir),
      message: 'test: journal stats pairing',
      tool,
    });
    assert.equal(result.ok, true);
    const entries = readCoordOpJournal(dir);
    const { tools, summary } = computeCoordOpStats(entries);
    assert.equal(summary.doneSampleCount, 1);
    const bucket = tools.find((entry) => entry.tool === tool);
    assert.equal(bucket.closedBy.done, 1);
    assert.equal(bucket.doneSampleCount, 1);
    assert.ok(Number.isFinite(bucket.p95DoneMs));
    assert.ok(bucket.p95DoneMs >= 0);
    const lines = entries.filter((entry) => entry.tool === tool);
    assert.deepEqual(
      lines.map((entry) => entry.phase),
      ['start', 'done'],
    );
    assert.equal(typeof lines[0].token, 'string');
    assert.ok(lines[0].token.length > 0);
    assert.equal(lines[0].token, lines[1].token);
  } finally {
    cleanup();
  }
});

for (const kind of ['write', 'empty', 'identical', 'expected-tip', 'conflict', 'throw']) {
  test(`publishToRef: journals one start and one terminal entry for ${kind}`, () => {
    const { dir, origin, cleanup } = makeBareOrigin();
    const tool = `unit-journal-${kind}`;
    try {
      const base = pubHeadOf(dir);
      const originalError = new Error('mutation failed');
      if (kind === 'conflict') sibPush(origin, 'base.txt', 'sibling\n');
      const opts = {
        repoDir: dir,
        ref: 'master',
        message: 'test: journal publish',
        tool,
        base,
        ...(kind === 'write' ? { changes: { 'new.txt': 'published\n' } } : {}),
        ...(kind === 'identical' ? { changes: { 'base.txt': 'base\n' } } : {}),
        ...(kind === 'empty' ? { mutate: () => ({}) } : {}),
        ...(kind === 'expected-tip' ? { expectedTip: null } : {}),
        ...(kind === 'conflict' ? { changes: { 'base.txt': 'ours\n' } } : {}),
        ...(kind === 'throw'
          ? {
              mutate: () => {
                throw originalError;
              },
            }
          : {}),
      };
      if (kind === 'throw') {
        assert.throws(
          () => publishToRef(opts),
          (err) => err === originalError,
        );
      } else {
        const res = publishToRef(opts);
        assert.equal(res.ok, !['expected-tip', 'conflict'].includes(kind));
        if (['empty', 'identical'].includes(kind)) assert.equal(res.noop, true);
        if (kind === 'expected-tip') assert.equal(res.refused, 'expected-tip');
        if (kind === 'conflict') assert.deepEqual(res.conflict, ['base.txt']);
      }
      const entries = readCoordOpJournal(dir).filter((entry) => entry.tool === tool);
      const failed = ['expected-tip', 'conflict', 'throw'].includes(kind);
      assert.deepEqual(
        entries.map((entry) => entry.phase),
        ['start', failed ? 'error' : 'done'],
      );
      for (const entry of entries) {
        assert.equal(entry.tool, tool);
        assert.equal(entry.ref, 'master');
        assert.equal('waitMs' in entry, false);
      }
      const terminal = entries[1];
      assert.equal(typeof terminal.attempts, 'number');
      assert.ok(terminal.attempts >= 1);
      assert.equal(typeof terminal.durationMs, 'number');
      assert.ok(terminal.durationMs >= 0);
      if (failed) assert.equal(terminal.errorClass, kind === 'throw' ? 'other' : kind);
    } finally {
      cleanup();
    }
  });
}

test('publishToRef: journals pushUnverified when origin verification fails', () => {
  const { dir, cleanup } = makeBareOrigin();
  const tool = 'unit-journal-unverified';
  try {
    assert.throws(
      () =>
        publishToRef({
          repoDir: dir,
          ref: 'master',
          changes: { 'new.txt': 'published\n' },
          base: pubHeadOf(dir),
          message: 'test: unverified publish',
          tool,
          _git: (cwd, args, opts) => {
            if (args[0] === 'ls-remote') throw new Error('verification unavailable');
            return git(cwd, args, opts);
          },
        }),
      (err) => err.pushUnverified === true,
    );
    const entries = readCoordOpJournal(dir).filter((entry) => entry.tool === tool);
    assert.deepEqual(
      entries.map((entry) => entry.phase),
      ['start', 'error'],
    );
    assert.equal(entries[1].errorClass, 'pushUnverified');
    assert.equal(entries[0].token, entries[1].token);
  } finally {
    cleanup();
  }
});

test('publishToRef: an unwritable journal never fails the publish', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    mkdirSync(coordOpJournalPath(dir));
    const res = publishToRef({
      repoDir: dir,
      ref: 'master',
      changes: { 'new.txt': 'published\n' },
      base: pubHeadOf(dir),
      message: 'test: unwritable journal',
      tool: 'unit-journal-unwritable',
    });
    assert.equal(res.ok, true);
    assert.equal(originShow(origin, 'new.txt'), 'published\n');
  } finally {
    cleanup();
  }
});

test('publishToMaster: clean write lands with the Coord-Write trailer; working tree and index untouched', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    writeFileSync(join(dir, 'dirty.txt'), 'untracked dirt\n');
    writeFileSync(join(dir, 'base.txt'), 'base\nlocal unstaged\n');
    const before = treeSnapshot(dir);
    const base = pubHeadOf(dir);
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'docs/new.md': 'hello\n' },
      base,
      message: 'test: publish',
      tool: 'unit-publish',
    });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 1);
    assert.deepEqual(res.merged, []);
    assert.deepEqual(res.formatted, []);
    assert.equal(originTip(origin), res.sha);
    assert.equal(originShow(origin, 'docs/new.md'), 'hello\n');
    assert.equal(originShow(origin, 'base.txt'), 'base\n', 'unstaged local edit never published');
    const body = execFileSync('git', ['--git-dir', origin, 'log', '-1', '--format=%B', 'master'], {
      encoding: 'utf8',
    });
    assert.match(body, /^test: publish/);
    assert.match(body, new RegExp(`^${COORD_TRAILER}: unit-publish$`, 'm'));
    const parent = execFileSync('git', ['--git-dir', origin, 'rev-parse', 'master^'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(parent, base, 'the commit sits directly on the tip it read');
    assert.deepEqual(treeSnapshot(dir), before, 'working tree, HEAD and index are untouched');
  } finally {
    cleanup();
  }
});

test('publishToMaster: identical content is a noop (no push, sha = tip)', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const tip = originTip(origin);
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'base.txt': 'base\n' },
      base: tip,
      message: 'test: noop',
      tool: 'unit-publish',
    });
    assert.deepEqual(
      { ok: res.ok, noop: res.noop, sha: res.sha },
      { ok: true, noop: true, sha: tip },
    );
    assert.equal(originTip(origin), tip);
  } finally {
    cleanup();
  }
});

test('publishToMaster: clean 3-way merge when the tip moved a different region of the same file', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    seedTracked(dir, 'shared.md', lines.join('\n') + '\n');
    const base = pubHeadOf(dir);
    // a sibling edits the TOP of the file after our read
    const sib = cloneOf(origin);
    const theirs = [...lines];
    theirs[0] = 'line 1 SIBLING';
    writeFileSync(join(sib, 'shared.md'), theirs.join('\n') + '\n');
    execFileSync('git', ['-C', sib, 'commit', '-qam', 'sib top']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
    // we edit the BOTTOM, from the old base
    const ours = [...lines];
    ours[11] = 'line 12 OURS';
    const before = treeSnapshot(dir);
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'shared.md': ours.join('\n') + '\n' },
      base,
      message: 'test: merge',
      tool: 'unit-publish',
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.merged, ['shared.md']);
    const final = originShow(origin, 'shared.md');
    assert.match(final, /^line 1 SIBLING$/m);
    assert.match(final, /^line 12 OURS$/m);
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

// Review round 1, finding A: push-master's path mode hands publishToMaster raw disk bytes, which
// are CRLF on a Windows checkout. The merge must run on the repo-form (eol-converted) caller
// content, so a merged result never carries CRLF into the repo. autocrlf is pinned off so only
// .gitattributes converts, as on a Linux box.
test('publishToMaster: CRLF caller content merged over a moved tip publishes LF only', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    execFileSync('git', ['-C', dir, 'config', 'core.autocrlf', 'false']);
    seedTracked(dir, '.gitattributes', '* text=auto eol=lf\n');
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    seedTracked(dir, 'shared.md', lines.join('\n') + '\n');
    const base = pubHeadOf(dir);
    const theirs = [...lines];
    theirs[0] = 'line 1 SIBLING';
    sibPush(origin, 'shared.md', theirs.join('\n') + '\n');
    const ours = [...lines];
    ours[11] = 'line 12 OURS';
    const res = publishToMaster({
      repoDir: dir,
      changes: {
        'shared.md': Buffer.from(ours.join('\r\n') + '\r\n'),
        'docs/fresh.md': 'a\r\nb\r\n',
      },
      base,
      message: 'test: crlf merge',
      tool: 'unit-publish',
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.merged, ['shared.md']);
    const final = originShow(origin, 'shared.md');
    assert.ok(!final.includes('\r'), 'the merged blob is LF only');
    assert.match(final, /^line 1 SIBLING$/m);
    assert.match(final, /^line 12 OURS$/m);
    assert.equal(originShow(origin, 'docs/fresh.md'), 'a\nb\n', 'an unmerged path is LF too');
  } finally {
    cleanup();
  }
});

test('publishToMaster: a conflicting edit pushes nothing and leaves origin unchanged', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    seedTracked(dir, 'shared.md', 'one\ntwo\nthree\n');
    const base = pubHeadOf(dir);
    const sib = cloneOf(origin);
    writeFileSync(join(sib, 'shared.md'), 'one\nTWO-SIBLING\nthree\n');
    execFileSync('git', ['-C', sib, 'commit', '-qam', 'sib']);
    execFileSync('git', ['-C', sib, 'push', '-q', 'origin', 'master']);
    const tipBefore = originTip(origin);
    const before = treeSnapshot(dir);
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'shared.md': 'one\nTWO-OURS\nthree\n', 'other.md': 'clean\n' },
      base,
      message: 'test: conflict',
      tool: 'unit-publish',
    });
    assert.equal(res.ok, false);
    assert.deepEqual(res.conflict, ['shared.md']);
    assert.equal(originTip(origin), tipBefore, 'origin unchanged');
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

test('publishToMaster: a sibling push between fetch and push is a CAS reject, rebuilt on the new tip', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const base = pubHeadOf(dir);
    let pushes = 0;
    let sibTip;
    const racing = (d, args, opts) => {
      if (args[0] === 'push' && pushes++ === 0) sibTip = sibPush(origin, 'sib.txt', 'sib\n');
      return git(d, args, opts);
    };
    const before = treeSnapshot(dir);
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'ours.txt': 'ours\n' },
      base,
      message: 'test: cas',
      tool: 'unit-publish',
      _git: racing,
    });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2, 'one lease rejection, one rebuild');
    assert.equal(pushes, 2);
    assert.equal(originShow(origin, 'sib.txt'), 'sib\n', "the sibling's commit survives");
    assert.equal(originShow(origin, 'ours.txt'), 'ours\n');
    const parent = execFileSync('git', ['--git-dir', origin, 'rev-parse', 'master^'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(parent, sibTip, 'rebuilt directly on the sibling tip (fast-forward, no rewrite)');
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

test('publishToMaster: a CAS reject that never clears exhausts with .publishExhausted', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const tip = originTip(origin);
    const nonFf = (d, args, opts) => {
      if (args[0] === 'push') {
        const e = new Error('push rejected');
        e.stderr = '! [rejected]        master -> master (stale info)';
        throw e;
      }
      return git(d, args, opts);
    };
    assert.throws(
      () =>
        publishToMaster({
          repoDir: dir,
          changes: { 'x.txt': 'x\n' },
          base: tip,
          message: 'test: exhaust',
          tool: 'unit-publish',
          attempts: 2,
          _git: nonFf,
        }),
      (e) => e.publishExhausted === true && /stale info/.test(errText(e.cause)),
    );
    assert.equal(originTip(origin), tip);
  } finally {
    cleanup();
  }
});

test('publishToMaster: a non-lease push error throws straight out (no retry)', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    let pushes = 0;
    const denied = (d, args, opts) => {
      if (args[0] === 'push') {
        pushes++;
        const e = new Error('auth');
        e.stderr = 'fatal: Authentication failed';
        throw e;
      }
      return git(d, args, opts);
    };
    assert.throws(
      () =>
        publishToMaster({
          repoDir: dir,
          changes: { 'x.txt': 'x\n' },
          base: originTip(origin),
          message: 'test: auth',
          tool: 'unit-publish',
          _git: denied,
        }),
      /auth/,
    );
    assert.equal(pushes, 1);
  } finally {
    cleanup();
  }
});

test('publishToMaster: null deletes a path; a delete whose tip blob moved is a conflict', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    seedTracked(dir, 'gone.md', 'bye\n');
    seedTracked(dir, 'kept.md', 'v1\n');
    const base = pubHeadOf(dir);
    const before = treeSnapshot(dir);
    const ok = publishToMaster({
      repoDir: dir,
      changes: { 'gone.md': null },
      base,
      message: 'test: delete',
      tool: 'unit-publish',
    });
    assert.equal(ok.ok, true);
    const names = execFileSync('git', ['--git-dir', origin, 'ls-tree', '--name-only', 'master'], {
      encoding: 'utf8',
    });
    assert.doesNotMatch(names, /gone\.md/);
    assert.match(names, /kept\.md/);
    // a sibling edits kept.md; our delete of it from the old base must conflict
    sibPush(origin, 'kept.md', 'v2\n');
    const tip = originTip(origin);
    const bad = publishToMaster({
      repoDir: dir,
      changes: { 'kept.md': null },
      base,
      message: 'test: delete conflict',
      tool: 'unit-publish',
    });
    assert.deepEqual(bad.conflict, ['kept.md']);
    assert.equal(originTip(origin), tip);
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

test('publishToMaster: expectedTip that differs from the fetched tip refuses without pushing', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const base = pubHeadOf(dir);
    const tip = sibPush(origin, 'sib.txt', 's\n');
    let pushed = false;
    const spy = (d, args, opts) => {
      if (args[0] === 'push') pushed = true;
      return git(d, args, opts);
    };
    const res = publishToMaster({
      repoDir: dir,
      changes: { 'ours.txt': 'ours\n' },
      base,
      expectedTip: base,
      message: 'test: expected',
      tool: 'unit-publish',
      _git: spy,
    });
    assert.deepEqual(
      { ok: res.ok, refused: res.refused, tip: res.tip },
      { ok: false, refused: 'expected-tip', tip },
    );
    assert.equal(pushed, false);
    assert.equal(originTip(origin), tip);
  } finally {
    cleanup();
  }
});

test('publishToRef: mutate(treeReader) re-runs on every attempt against the tip being built', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    let pushes = 0;
    const racing = (d, args, opts) => {
      if (args[0] === 'push' && pushes++ === 0) sibPush(origin, 'sib.txt', 'sib\n');
      return git(d, args, opts);
    };
    const seen = [];
    const res = publishToRef({
      repoDir: dir,
      ref: 'master',
      mutate: (reader) => {
        seen.push(reader.tip);
        const names = ['base.txt', 'sib.txt'].filter((p) => reader.read(p) !== null);
        return { 'gen.txt': names.join(',') + '\n' };
      },
      message: 'test: generated',
      tool: 'unit-publish',
      _git: racing,
    });
    assert.equal(res.ok, true);
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0], seen[1]);
    assert.equal(originShow(origin, 'gen.txt'), 'base.txt,sib.txt\n', 'regenerated on the new tip');
  } finally {
    cleanup();
  }
});

test('publishToRef: changes without a base are refused up front', () => {
  assert.throws(
    () =>
      publishToRef({
        repoDir: '.',
        ref: 'master',
        changes: { 'a.txt': 'a' },
        message: 'm',
        tool: 't',
      }),
    /base/,
  );
});

test('coordWrite: an explicit record ref preserves source bytes and create-only CAS cannot overwrite it', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const master = originTip(origin);
    const text = '# Unformatted source\n\n-   exact   spacing\n';
    const first = coordWrite(dir, {
      ref: 'coord/plans',
      expectedTip: null,
      preserveFormatting: true,
      mutate: () => ({ 'records/001.md': text }),
      message: 'test: import record',
      tool: 'unit-plan-store',
    });
    const read = (...args) =>
      execFileSync('git', ['--git-dir', origin, ...args], { encoding: 'utf8' });
    assert.equal(read('show', 'refs/heads/coord/plans:records/001.md'), text);
    assert.equal(originTip(origin), master, 'record publication leaves master unchanged');
    const refused = publishToRef({
      repoDir: dir,
      ref: 'coord/plans',
      expectedTip: null,
      preserveFormatting: true,
      mutate: () => ({ 'records/001.md': 'replacement\n' }),
      message: 'test: competing import',
      tool: 'unit-plan-store',
    });
    assert.equal(refused.refused, 'expected-tip');
    assert.equal(refused.tip, first.sha);
    assert.equal(read('show', 'refs/heads/coord/plans:records/001.md'), text);
  } finally {
    cleanup();
  }
});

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

test('treeReaderAt: read, readBuffer, missing path, exists, list flat and recursive', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const sha = commitFiles(dir, {
      'docs/a.md': 'alpha\n',
      'docs/sub/b.md': 'beta\n',
      'docs/sub/deep/c.txt': 'gamma\n',
    });
    // the working tree moves on; the reader is pinned to the commit
    writeFileSync(join(dir, 'docs/a.md'), 'CHANGED ON DISK\n');
    const r = treeReaderAt(dir, sha);
    assert.equal(r.sha, sha);
    assert.equal(r.read('docs/a.md'), 'alpha\n');
    assert.ok(Buffer.isBuffer(r.readBuffer('docs/sub/b.md')));
    assert.equal(r.readBuffer('docs/sub/b.md').toString('utf8'), 'beta\n');
    assert.equal(r.read('docs/nope.md'), null);
    assert.equal(r.read('docs/sub'), null, 'a directory is not readable content');
    assert.equal(r.exists('docs/a.md'), true);
    assert.equal(r.exists('docs/sub'), true, 'a tree exists');
    assert.equal(r.exists('docs/nope.md'), false);
    assert.equal(r.exists('./docs\\a.md'), true, 'paths are normalized');
    assert.deepEqual(r.list('docs'), ['docs/a.md'], 'flat: blobs directly under the dir');
    assert.deepEqual(r.list('docs/', { recursive: true }), [
      'docs/a.md',
      'docs/sub/b.md',
      'docs/sub/deep/c.txt',
    ]);
    assert.deepEqual(r.list('', {}).sort(), ['base.txt']);
    assert.deepEqual(r.list('absent', { recursive: true }), []);
    // prefetch warms many blobs in one spawn and agrees with the per-path read
    let spawns = 0;
    const counting = (d, args, opts) => {
      spawns++;
      return git(d, args, opts);
    };
    const r2 = treeReaderAt(dir, sha, { _git: counting });
    r2.prefetch(['docs/a.md', 'docs/sub/b.md', 'docs/missing.md']);
    assert.equal(spawns, 1);
    assert.equal(r2.read('docs/a.md'), 'alpha\n');
    assert.equal(r2.read('docs/sub/b.md'), 'beta\n');
    assert.equal(r2.read('docs/missing.md'), null);
    assert.equal(spawns, 1, 'served from the cache');
    // a null commit is an empty tree
    const empty = treeReaderAt(dir, null);
    assert.equal(empty.read('docs/a.md'), null);
    assert.deepEqual(empty.list('docs', { recursive: true }), []);
  } finally {
    cleanup();
  }
});

test('coordWrite: clean write lands from content alone; working tree, HEAD and index untouched', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    writeFileSync(join(dir, 'dirt.txt'), 'untracked\n');
    const before = treeSnapshot(dir);
    const seen = [];
    const res = coordWrite(dir, {
      mutate: (reader) => {
        seen.push(reader.tip);
        return { 'docs/board.md': `base was: ${reader.read('base.txt')}` };
      },
      message: 'docs(board): pure write',
      tool: 'unit-coord-publish',
    });
    assert.equal(res.attempts, 1);
    assert.equal(res.noop, undefined);
    assert.equal(originTip(origin), res.sha);
    assert.equal(seen[0], before.head.trim(), 'mutate saw the origin tip');
    assert.equal(originShow(origin, 'docs/board.md'), 'base was: base\n');
    const body = execFileSync('git', ['--git-dir', origin, 'log', '-1', '--format=%B', 'master'], {
      encoding: 'utf8',
    });
    assert.match(body, new RegExp(`^${COORD_TRAILER}: unit-coord-publish$`, 'm'));
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

test('coordWrite: a multi-file write with a delete lands as one commit', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    commitFiles(dir, { 'docs/old.md': 'old\n', 'docs/keep.md': 'keep\n' });
    const tip = originTip(origin);
    const res = coordWrite(dir, {
      mutate: (reader) => ({
        'docs/old.md': null,
        'docs/new.md': reader.read('docs/old.md'),
        'docs/keep.md': 'kept, edited\n',
      }),
      message: 'docs: rename + edit',
      tool: 'unit-coord-publish',
      relPaths: ['docs/old.md', 'docs/new.md', 'docs/keep.md'],
    });
    assert.equal(
      execFileSync('git', ['--git-dir', origin, 'rev-parse', 'master^'], {
        encoding: 'utf8',
      }).trim(),
      tip,
      'one commit on the tip',
    );
    const names = execFileSync(
      'git',
      ['--git-dir', origin, 'ls-tree', '-r', '--name-only', 'master'],
      { encoding: 'utf8' },
    );
    assert.doesNotMatch(names, /docs\/old\.md/);
    assert.equal(originShow(origin, 'docs/new.md'), 'old\n');
    assert.equal(originShow(origin, 'docs/keep.md'), 'kept, edited\n');
    assert.equal(res.sha, originTip(origin));
  } finally {
    cleanup();
  }
});

test('coordWrite: an empty map and identical content are no-ops (nothing pushed, sha = tip)', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const tip = originTip(origin);
    let pushed = false;
    const spy = (d, args, opts) => {
      if (args[0] === 'push') pushed = true;
      return git(d, args, opts);
    };
    for (const mutate of [() => ({}), () => undefined, () => ({ 'base.txt': 'base\n' })]) {
      const res = coordWrite(dir, { mutate, message: 'm', tool: 'unit-noop', _git: spy });
      assert.deepEqual(res, { attempts: 1, noop: true, sha: tip });
    }
    assert.equal(pushed, false);
    assert.equal(originTip(origin), tip);
  } finally {
    cleanup();
  }
});

test('coordWrite: a sibling push between fetch and push re-runs mutate on the new tip (sees its content)', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    let pushes = 0;
    const racing = (d, args, opts) => {
      if (args[0] === 'push' && pushes++ === 0) sibPush(origin, 'sib.txt', 'sibling content\n');
      return git(d, args, opts);
    };
    const views = [];
    const res = coordWrite(dir, {
      mutate: (reader) => {
        views.push({ tip: reader.tip, sib: reader.read('sib.txt') });
        return { 'gen.md': `sib=${reader.read('sib.txt') ?? 'none\n'}` };
      },
      message: 'docs: generated',
      tool: 'unit-coord-publish',
      _git: racing,
    });
    assert.equal(res.attempts, 2);
    assert.equal(views.length, 2);
    assert.equal(views[0].sib, null);
    assert.equal(views[1].sib, 'sibling content\n', "the re-run sees the sibling's content");
    assert.notEqual(views[0].tip, views[1].tip);
    assert.equal(originShow(origin, 'gen.md'), 'sib=sibling content\n');
    assert.equal(originShow(origin, 'sib.txt'), 'sibling content\n', 'the sibling commit survives');
  } finally {
    cleanup();
  }
});

test('coordWrite: exhaustion is marked coordWriteExhausted and classifies as exhausted-nonff', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const tip = originTip(origin);
    const nonFf = (d, args, opts) => {
      if (args[0] === 'push') {
        const e = new Error('push rejected');
        e.stderr = '! [rejected]        master -> master (stale info)';
        throw e;
      }
      return git(d, args, opts);
    };
    let threw;
    try {
      coordWrite(dir, {
        mutate: () => ({ 'x.md': 'x\n' }),
        message: 'm',
        tool: 'unit-exhaust',
        attempts: 2,
        _git: nonFf,
      });
    } catch (e) {
      threw = e;
    }
    assert.ok(threw);
    assert.equal(threw.coordWriteExhausted, true);
    assert.match(threw.message, /kept advancing/);
    assert.equal(coordErrorReason(threw), 'exhausted-nonff');
    assert.equal(originTip(origin), tip);
  } finally {
    cleanup();
  }
});

test('coordWrite: a path outside the sparse cone is refused (relPaths up front, mutate output per attempt)', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    writeFileSync(
      join(dir, 'coord.config.json'),
      JSON.stringify({ coordCheckoutExcludedTopLevel: ['backend'] }),
    );
    const tip = originTip(origin);
    let ran = false;
    assert.throws(
      () =>
        coordWrite(dir, {
          relPaths: ['backend/x.json'],
          mutate: () => {
            ran = true;
            return {};
          },
          message: 'm',
          tool: 'unit-cone',
        }),
      /sparse cone/,
    );
    assert.equal(ran, false, 'refused before any fetch or mutate');
    assert.throws(
      () =>
        coordWrite(dir, {
          mutate: () => ({ 'docs/ok.md': 'ok\n', 'backend/x.json': '{}' }),
          message: 'm',
          tool: 'unit-cone',
        }),
      /sparse cone/,
    );
    assert.equal(originTip(origin), tip, 'nothing pushed');
  } finally {
    cleanup();
  }
});

// ── plan 5400 Step C: three primitive fixes ──────────────────────────────────────────────────
// (1) A PERMANENT push refusal throws at once with git's message, never retried as contention.
test('coordWrite: a pre-receive hook decline throws at once with git’s message, never as contention', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const hook = join(origin, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "refused by policy" >&2\nexit 1\n');
    try {
      execFileSync('chmod', ['+x', hook]);
    } catch {
      /* Windows: Git for Windows runs the hook through sh without the bit */
    }
    const tip = originTip(origin);
    let pushes = 0;
    const counting = (d, args, opts) => {
      if (args[0] === 'push') pushes++;
      return git(d, args, opts);
    };
    let threw;
    try {
      coordWrite(dir, {
        mutate: () => ({ 'x.md': 'x\n' }),
        message: 'm',
        tool: 'unit-refused',
        attempts: 5,
        _git: counting,
      });
    } catch (e) {
      threw = e;
    }
    assert.ok(threw, 'the publish must throw');
    assert.equal(threw.pushRefused, true, 'tagged as a permanent refusal');
    assert.equal(threw.coordWriteExhausted, undefined, 'never classified as contention');
    assert.doesNotMatch(threw.message, /kept advancing|transient contention/i);
    assert.match(threw.message, /pre-receive hook declined/, "git's own message is carried");
    assert.equal(pushes, 1, 'not retried');
    assert.equal(coordErrorReason(threw), 'push-refused');
    assert.equal(originTip(origin), tip, 'nothing landed');
  } finally {
    cleanup();
  }
});

test('isPermanentPushRefusal: hook, protection and auth refusals are permanent; lease and race rejections are not', () => {
  for (const stderr of [
    ' ! [remote rejected] master -> master (pre-receive hook declined)',
    ' ! [remote rejected] master -> master (protected branch hook declined)',
    'remote: Permission to o/r.git denied to someone.\nfatal: unable to access',
    'fatal: Authentication failed for https://example.invalid/r.git',
    'fatal: could not read Username for https://example.invalid: terminal prompts disabled',
  ])
    assert.equal(isPermanentPushRefusal({ stderr }), true, stderr);
  for (const stderr of [
    ' ! [rejected]        master -> master (stale info)',
    ' ! [rejected]        master -> master (fetch first)',
    ' ! [rejected]        master -> master (non-fast-forward)',
    " ! [remote rejected] master -> master (cannot lock ref 'refs/heads/master': is at a but expected b)",
    ' ! [remote rejected] master -> master (failed to update ref)',
    'fatal: unable to access: Could not resolve host',
  ])
    assert.equal(isPermanentPushRefusal({ stderr }), false, stderr);
});

// (2) The push is time-bounded; a killed push is ambiguous, so origin is asked.
test('coordWrite: a push that times out is checked against origin — landed is success, else a clear timeout error', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const timeout = () =>
      Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT', pid: 424242 });
    const reaped = [];
    // (a) the push hangs and is killed BEFORE reaching origin: a clear timeout error
    const tip = originTip(origin);
    const seenTimeouts = [];
    const neverLands = (d, args, opts) => {
      if (args[0] === 'push') {
        seenTimeouts.push(opts?.timeout);
        throw timeout();
      }
      return git(d, args, opts);
    };
    let threw;
    try {
      coordWrite(dir, {
        mutate: () => ({ 'a.md': 'a\n' }),
        message: 'm',
        tool: 'unit-timeout',
        attempts: 3,
        pushTimeoutMs: 4321,
        _killTree: (proc) => reaped.push(proc),
        _git: neverLands,
      });
    } catch (e) {
      threw = e;
    }
    assert.ok(threw, 'an unlanded timed-out push must throw');
    assert.equal(threw.pushTimeout, true);
    assert.match(threw.message, /did not finish within 4s/);
    assert.match(threw.message, /origin does not carry it/);
    assert.equal(coordErrorReason(threw), 'push-timeout');
    assert.deepEqual(seenTimeouts, [4321], 'the bound reaches the push, and it is not retried');
    assert.equal(originTip(origin), tip, 'nothing landed');
    assert.equal(reaped.length, 1, 'the hung push tree was reaped');

    // (b) the push reached origin, THEN the client was killed: the publish succeeded
    const landsThenTimesOut = (d, args, opts) => {
      if (args[0] === 'push') {
        git(d, args, { ...opts, timeout: undefined });
        throw timeout();
      }
      return git(d, args, opts);
    };
    const res = coordWrite(dir, {
      mutate: () => ({ 'b.md': 'b\n' }),
      message: 'm',
      tool: 'unit-timeout',
      _killTree: (proc) => reaped.push(proc),
      _git: landsThenTimesOut,
    });
    assert.ok(res.sha && !res.noop, 'success, with the published sha');
    assert.equal(originTip(origin), res.sha, 'origin carries the commit the killed push sent');
    assert.equal(
      execFileSync('git', ['--git-dir', origin, 'show', 'master:b.md'], { encoding: 'utf8' }),
      'b\n',
    );
  } finally {
    cleanup();
  }
});

// (3) coordWrite reads only the cone key from coord.config.json: an unrelated malformed field
// never blocks a write, an unreadable config or a malformed cone key refuses it (fail closed).
test('coordWrite: an unrelated malformed coord.config.json field does not abort the publish; a broken cone key refuses', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    writeFileSync(
      join(dir, 'coord.config.json'),
      JSON.stringify({
        coordCheckoutExcludedTopLevel: ['backend'],
        seedLane: 42,
        deployServices: 'x',
      }),
    );
    const res = coordWrite(dir, {
      mutate: () => ({ 'docs/ok.md': 'ok\n' }),
      message: 'm',
      tool: 'unit-config',
    });
    assert.equal(originTip(origin), res.sha, 'published despite the malformed unrelated fields');
    // the cone key itself still applies
    assert.throws(
      () =>
        coordWrite(dir, {
          relPaths: ['backend/x.json'],
          mutate: () => ({}),
          message: 'm',
          tool: 't',
        }),
      /sparse cone/,
    );
    // the cone is a safety check: an unparseable config, or a malformed cone key, refuses the
    // write (fail closed) and publishes nothing
    const write = (path) =>
      coordWrite(dir, {
        mutate: () => ({ [path]: path.endsWith('.json') ? '{}\n' : 'x\n' }),
        message: 'm',
        tool: 'unit-config',
      });
    for (const [body, why] of [
      ['{ not json', /cannot be read or parsed/],
      [JSON.stringify({ coordCheckoutExcludedTopLevel: 'backend' }), /not a list/],
      ['null', /not a JSON object/],
      ['[]', /not a JSON object/],
      ['7', /not a JSON object/],
      [JSON.stringify({ coordCheckoutExcludedTopLevel: ['backend', 7] }), /not a list/],
      [JSON.stringify({ coordCheckoutExcludedTopLevel: ['backend', ' '] }), /not a list/],
    ]) {
      writeFileSync(join(dir, 'coord.config.json'), body);
      const before = originTip(origin);
      assert.throws(() => write('backend/sneak.json'), why, body);
      assert.throws(() => write('docs/two.md'), why, body);
      assert.equal(originTip(origin), before, `nothing published under ${body}`);
    }
    // a config that exists but cannot be read (here: a directory, EISDIR) refuses too
    rmSync(join(dir, 'coord.config.json'));
    mkdirSync(join(dir, 'coord.config.json'));
    const beforeDir = originTip(origin);
    assert.throws(() => write('backend/sneak.json'), /refusing the write/);
    assert.equal(originTip(origin), beforeDir, 'nothing published under an unreadable config');
    rmSync(join(dir, 'coord.config.json'), { recursive: true });
    // a missing config, a config without the key, or a null key is the empty core default
    // (loadCoordConfig's `merged[key] ?? []`): no excludes
    const res2 = write('backend/no-config.json');
    assert.equal(originTip(origin), res2.sha, 'no config: nothing excluded');
    writeFileSync(join(dir, 'coord.config.json'), '{"seedLane": 42}');
    const res3 = write('backend/no-key.json');
    assert.equal(originTip(origin), res3.sha, 'no key: nothing excluded');
    writeFileSync(join(dir, 'coord.config.json'), '{"coordCheckoutExcludedTopLevel": null}');
    const res4 = write('backend/null-key.json');
    assert.equal(originTip(origin), res4.sha, 'null key: nothing excluded');
  } finally {
    cleanup();
  }
});

// Task 6 dogfood: the automated form of the manual two-terminal race. TWO real
// OS processes (coordWrite is synchronous, so genuine concurrency needs separate
// processes), each its OWN clone of one origin, both coordWrite an idempotent
// upsert into the SAME file at the same instant. Neither may throw; the loser's lease is
// rejected and its mutate re-runs on the new tip, so BOTH lines end up on origin.
test('coordWrite: two concurrent writers to the same file both land (lease retry re-runs mutate, no lost write)', async () => {
  const { origin, dir, cleanup } = makeBareOrigin(); // dir = writer A's clone
  try {
    const B = cloneOf(origin); // writer B's clone
    const root = dirname(origin);
    const modUrl = new URL('./coord-git.mjs', import.meta.url).href;
    const fixture = join(root, 'race-writer.mjs');
    writeFileSync(
      fixture,
      [
        'const { coordWrite } = await import(process.env.CW_MOD);',
        'const dir = process.env.CW_DIR, line = process.env.CW_LINE;',
        'coordWrite(dir, {',
        "  relPaths: ['shared.txt'],",
        '  mutate: (reader) => {',
        "    const cur = reader.read('shared.txt') || '';",
        "    const lines = cur.split('\\n').filter(Boolean);",
        '    if (!lines.includes(line)) lines.push(line);',
        '    lines.sort();',
        "    return { 'shared.txt': lines.join('\\n') + '\\n' };",
        '  },',
        "  message: 'race ' + line, tool: 'race', attempts: 25,",
        '});',
        '',
      ].join('\n'),
    );
    const run = (writerDir, line) =>
      new Promise((res) => {
        const cp = spawn(process.execPath, [fixture], {
          env: { ...process.env, CW_MOD: modUrl, CW_DIR: writerDir, CW_LINE: line },
        });
        let err = '';
        cp.stderr.on('data', (d) => (err += d));
        cp.on('close', (code) => res({ code, err }));
      });
    const [ra, rb] = await Promise.all([run(dir, 'AAA'), run(B, 'BBB')]);
    assert.equal(ra.code, 0, `writer A threw: ${ra.err}`);
    assert.equal(rb.code, 0, `writer B threw: ${rb.err}`);
    execFileSync('git', ['-C', dir, 'fetch', '-q', 'origin', 'master']);
    const final = execFileSync('git', ['-C', dir, 'show', 'origin/master:shared.txt'], {
      encoding: 'utf8',
    });
    assert.match(final, /AAA/, "writer A's line must survive on origin");
    assert.match(final, /BBB/, "writer B's line must survive on origin");
  } finally {
    cleanup();
  }
});

// ── plan 4087 T1: a bounded deadline on a coord git child ────────────────────────────────────
// boundedGitWithLockRetry is the ONE shared bounded wrapper (publishToRef's push uses it since plan
// 5400) — see its own header comment in coord-git.mjs for the full mechanism. Fast, deterministic
// unit tests against an injected `_git` (no real process, no real timing).

test('boundedGitWithLockRetry: an ETIMEDOUT _git converts to the named COORD_CHECKOUT_TIMEOUT seam, reaps the tree exactly once, and is never retried (plan 4087 T1)', () => {
  let gitCalls = 0;
  const fakeGit = () => {
    gitCalls++;
    const e = new Error('spawnSync git ETIMEDOUT');
    e.code = 'ETIMEDOUT';
    e.pid = 424242;
    e.signal = 'SIGTERM';
    throw e;
  };
  const killed = [];
  const fakeKillTree = (proc, opts) => killed.push({ proc, opts });
  assert.throws(
    () =>
      boundedGitWithLockRetry('/nonexistent/coord-dir', ['fetch', '--quiet', 'origin', 'master'], {
        _git: fakeGit,
        timeoutMs: 50,
        _killTree: fakeKillTree,
      }),
    (e) => {
      assert.equal(
        e.code,
        COORD_CHECKOUT_TIMEOUT,
        'must carry the named seam as a structural code',
      );
      assert.equal(
        e.coordCheckoutTimeout,
        true,
        'must also carry the boolean flag, house convention',
      );
      assert.equal(e.coordCheckoutTimeoutMs, 50);
      assert.match(e.message, /fetch --quiet origin master/, 'must name which command hung');
      assert.match(e.message, /nonexistent[\\/]coord-dir/, 'must name where');
      assert.match(e.message, /within \d+s/, 'must name the deadline (rounded seconds)');
      assert.equal(
        e.cause?.code,
        'ETIMEDOUT',
        'the original execFileSync error is preserved as .cause',
      );
      return true;
    },
  );
  assert.equal(
    gitCalls,
    1,
    'gitWithLockRetry classifiers never match ETIMEDOUT text, so a timeout must surface on the ' +
      'FIRST attempt — never silently retried into a second, equally long hang',
  );
  assert.equal(killed.length, 1, 'the process tree must be reaped exactly once');
  assert.deepEqual(
    killed[0].proc,
    { pid: 424242, killed: false, exitCode: null, signalCode: null },
    'killProcessTree gets a minimal ChildProcess-shaped object built from the timed-out pid',
  );
  assert.equal(killed[0].opts.force, true);
});

test('boundedGitWithLockRetry: a non-timeout git failure passes through unchanged — no seam, no reap', () => {
  const realErr = new Error('fatal: some real git failure, unrelated to any timeout');
  const fakeGit = () => {
    throw realErr;
  };
  let killed = 0;
  assert.throws(
    () =>
      boundedGitWithLockRetry('/nonexistent/coord-dir', ['fetch'], {
        _git: fakeGit,
        timeoutMs: 50,
        _killTree: () => killed++,
      }),
    (e) => e === realErr,
    'an ordinary git failure must surface as-is, never wrapped or relabelled as a timeout',
  );
  assert.equal(killed, 0, 'a non-timeout failure must never trigger a tree reap');
});

test('boundedGitWithLockRetry: the cap is an injectable parameter, never a hardcoded module read', () => {
  assert.equal(typeof COORD_CHECKOUT_GIT_TIMEOUT_MS, 'number');
  assert.ok(COORD_CHECKOUT_GIT_TIMEOUT_MS > 0);
  let seenTimeout;
  const fakeGit = (_dir, _args, opts) => {
    seenTimeout = opts.timeout;
    return '';
  };
  boundedGitWithLockRetry('/nonexistent/coord-dir', ['fetch'], {
    _git: fakeGit,
    timeoutMs: 12345,
  });
  assert.equal(
    seenTimeout,
    12345,
    'a caller-supplied timeoutMs must reach the underlying git call',
  );
});

// ── plan 4087 T2: boundedGit, the single-call twin of boundedGitWithLockRetry ────────────────
// Same raiseCoordCheckoutTimeout seam, same tree-reap; fast unit tests against it directly.

test('boundedGit: an ETIMEDOUT _git converts to the named COORD_CHECKOUT_TIMEOUT seam and reaps the tree (plan 4087 T2)', () => {
  const fakeGit = () => {
    const e = new Error('spawnSync git ETIMEDOUT');
    e.code = 'ETIMEDOUT';
    e.pid = 909090;
    throw e;
  };
  const killed = [];
  const fakeKillTree = (proc, opts) => killed.push({ proc, opts });
  assert.throws(
    () =>
      boundedGit('/nonexistent/coord-dir', ['rev-parse', '--absolute-git-dir'], {
        _git: fakeGit,
        timeoutMs: 50,
        _killTree: fakeKillTree,
      }),
    (e) => {
      assert.equal(
        e.code,
        COORD_CHECKOUT_TIMEOUT,
        'must carry the named seam as a structural code',
      );
      assert.equal(e.coordCheckoutTimeout, true);
      assert.equal(e.coordCheckoutTimeoutMs, 50);
      assert.match(e.message, /rev-parse --absolute-git-dir/, 'must name which command hung');
      assert.equal(e.cause?.code, 'ETIMEDOUT', 'the original error is preserved as .cause');
      return true;
    },
  );
  assert.equal(killed.length, 1, 'the process tree must be reaped exactly once');
  assert.deepEqual(
    killed[0].proc,
    { pid: 909090, killed: false, exitCode: null, signalCode: null },
    'killProcessTree gets a minimal ChildProcess-shaped object built from the timed-out pid',
  );
  assert.equal(killed[0].opts.force, true);
});

test('boundedGit: a non-timeout git failure passes through unchanged — no seam, no reap', () => {
  const realErr = new Error('fatal: some real git failure, unrelated to any timeout');
  let killed = 0;
  assert.throws(
    () =>
      boundedGit('/nonexistent/coord-dir', ['rev-parse', '--absolute-git-dir'], {
        _git: () => {
          throw realErr;
        },
        timeoutMs: 50,
        _killTree: () => killed++,
      }),
    (e) => e === realErr,
    'an ordinary git failure must surface as-is, never wrapped or relabelled as a timeout',
  );
  assert.equal(killed, 0, 'a non-timeout failure must never trigger a tree reap');
});

test('boundedGit: the cap and underlying _git are both injectable parameters, never hardcoded module reads', () => {
  let seenTimeout;
  const fakeGit = (_dir, _args, opts) => {
    seenTimeout = opts.timeout;
    return 'ok';
  };
  const out = boundedGit('/nonexistent/coord-dir', ['rev-parse', '--absolute-git-dir'], {
    _git: fakeGit,
    timeoutMs: 12345,
  });
  assert.equal(out, 'ok');
  assert.equal(
    seenTimeout,
    12345,
    'a caller-supplied timeoutMs must reach the underlying git call',
  );
});

// Confirms T2's "surgical, no wider blast radius" claim: ensurePlanSparseCheckout (the
// plan-worktree cut path, a much wider caller set) still receives the plain, unbounded `_git`
// default -- a hang there is out of this plan's scope and must remain byte-for-byte unchanged.
// Proven by source inspection here rather than a behavioural test (forcing a real hang through
// the full cut-worktree call graph is its own large fixture, already out of scope for this
// task) -- the two properties asserted are exactly what a reviewer would grep for.

// ── plan 1184: deleteStaleArchiveDups — shared stale-dup removal helper ──────────────────────
// One shared repo for the three functional tests (cuts ~21 redundant git subprocesses).
// Falsy-base test uses no repo (hits `if (!base) return` before any git I/O).
// Fix-A seam test verifies gitWithLockRetry is wired, not bare run() — a regression
// back to bare run() would leave `seam_called` false and the assertion would fail.

function makePlanRepo() {
  const r = makeRepo();
  const plansAbs = join(r.dir, 'docs', 'superpowers', 'plans');
  const archiveAbs = join(plansAbs, 'archive');
  const readyAbs = join(plansAbs, 'ready');
  mkdirSync(archiveAbs, { recursive: true });
  mkdirSync(readyAbs, { recursive: true });
  writeFileSync(join(archiveAbs, '001-P01-foo.md'), 'archived\n');
  execFileSync('git', ['-C', r.dir, 'add', '.'], { encoding: 'utf8' });
  execFileSync('git', ['-C', r.dir, 'commit', '-qm', 'seed plans tree'], { encoding: 'utf8' });
  return { ...r, plansAbs, archiveAbs, readyAbs };
}

test('deleteStaleArchiveDups: filtering (removes dup, skips archive/, skips mismatched basename)', () => {
  // One shared repo, three filtering scenarios — avoids ~21 redundant git subprocesses.
  const r = makePlanRepo();
  try {
    // scenario 1: removes an untracked non-archive file whose basename matches
    const dup = join(r.readyAbs, '001-P01-foo.md');
    writeFileSync(dup, 'stale dup\n');
    assert.ok(existsSync(dup), 'dup written');
    deleteStaleArchiveDups(r.dir, '001-P01-foo.md');
    assert.ok(!existsSync(dup), 'untracked non-archive dup removed');

    // scenario 2: does NOT delete an untracked file inside archive/
    const archiveDup = join(r.archiveAbs, '002-P02-baz.md');
    writeFileSync(archiveDup, 'archive dup\n');
    deleteStaleArchiveDups(r.dir, '002-P02-baz.md');
    assert.ok(existsSync(archiveDup), 'archive/ file is untouched');

    // scenario 3: does NOT delete a file whose basename differs
    const other = join(r.readyAbs, '003-P03-bar.md');
    writeFileSync(other, 'other plan\n');
    deleteStaleArchiveDups(r.dir, '001-P01-foo.md'); // different base
    assert.ok(existsSync(other), 'non-matching file left intact');
  } finally {
    r.cleanup();
  }
});

test('deleteStaleArchiveDups: Fix-A seam — gitWithLockRetry is wired (not bare run()); lock error is non-fatal', () => {
  // If someone regresses deleteStaleArchiveDups to bare run()/execFileSync, the _gitWithLockRetry
  // seam is bypassed, `seam_called` stays false, and the assertion below fails.
  const r = makePlanRepo();
  try {
    let seam_called = false;
    const _gitWithLockRetry = (dir, args, opts) => {
      seam_called = true;
      return gitWithLockRetry(dir, args, opts); // real call
    };
    const dup = join(r.readyAbs, '001-P01-foo.md');
    writeFileSync(dup, 'stale dup\n');
    deleteStaleArchiveDups(r.dir, '001-P01-foo.md', { _gitWithLockRetry });
    assert.ok(seam_called, 'gitWithLockRetry seam was invoked (Fix A: not bare run())');
    assert.ok(!existsSync(dup), 'dup removed via seam path');

    // also verify a lock error from ls-files is non-fatal (no throw)
    assert.doesNotThrow(() =>
      deleteStaleArchiveDups(r.dir, '001-P01-foo.md', {
        _gitWithLockRetry: () => {
          throw new Error('Another git process seems to be running in this repository');
        },
      }),
    );
  } finally {
    r.cleanup();
  }
});

test('deleteStaleArchiveDups: no-op and no throw when base is falsy (no repo needed)', () => {
  // Hits `if (!base) return` before any git I/O — no real repo required.
  const fakeDir = 'nonexistent-should-never-be-called';
  assert.doesNotThrow(() => deleteStaleArchiveDups(fakeDir, ''));
  assert.doesNotThrow(() => deleteStaleArchiveDups(fakeDir, null));
  assert.doesNotThrow(() => deleteStaleArchiveDups(fakeDir, undefined));
});

// ── plan 810 Group B: every git child the spine spawns carries the GCM interactive-credential-
// dialog suppression, so an ephemeral fetch/push can never pop the GUI dialog that crashed a
// land mid-merge (plan 774). ──

test('plan 810: GIT_NONINTERACTIVE_ENV is the documented GCM-dialog suppression', () => {
  assert.deepEqual(GIT_NONINTERACTIVE_ENV, { GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0' });
});

// Observe the env git hands a child via a `!`-alias: git runs it as a child process that inherits
// git's resolved env, and the shim dumps that env to a file. No network, no credential machinery,
// no repo needed — fully deterministic and cross-platform (node is always on the child PATH).
function observeGitChildEnv(callerEnv) {
  const dir = mkdtempSync(join(tmpdir(), 'gcm-suppress-'));
  try {
    const shim = join(dir, 'shim.cjs');
    const out = join(dir, 'env.json');
    writeFileSync(
      shim,
      "require('fs').writeFileSync(process.env.FAKE_GIT_OUT, JSON.stringify(process.env)); process.stdout.write('ok');",
    );
    const shimForGit = shim.replace(/\\/g, '/'); // git's `!`-shell wants forward slashes
    git(dir, ['-c', `alias.envdump=!node "${shimForGit}"`, 'envdump'], {
      env: { FAKE_GIT_OUT: out, ...callerEnv },
    });
    return JSON.parse(readFileSync(out, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('plan 810: git() FORCES the GCM-dialog suppression onto the git child (overrides a hostile ambient value)', () => {
  // pass HOSTILE values for both vars to prove git() OVERRIDES them with the suppression
  // (GIT_NONINTERACTIVE_ENV is spread last), never merely passes an ambient value through.
  const childEnv = observeGitChildEnv({ GCM_INTERACTIVE: 'YES', GIT_TERMINAL_PROMPT: '1' });
  assert.equal(childEnv.GCM_INTERACTIVE, 'never', 'GCM dialog suppressed on the git child');
  assert.equal(childEnv.GIT_TERMINAL_PROMPT, '0', 'git terminal prompt disabled on the git child');
});

test('plan 810: git() preserves a caller-supplied env (HUSKY) alongside the suppression', () => {
  // the coord-write commit path passes { env: { ...process.env, HUSKY: '0' } } — the suppression
  // merge must not clobber it (regression guard for the coord publish path).
  const childEnv = observeGitChildEnv({ HUSKY: '0' });
  assert.equal(childEnv.HUSKY, '0', 'a caller env key survives the suppression merge');
  assert.equal(childEnv.GCM_INTERACTIVE, 'never', 'and the suppression is still applied');
  assert.equal(childEnv.GIT_TERMINAL_PROMPT, '0');
});

// ── plan 980: transient index-WRITE retry + commit/mv half-land tolerance ──────────────────────
// The transient `unable to write new index file` (a brief Windows AV/file-lock on `.git/index` AFTER
// git already created the commit object / renamed the file) crashed any coord script routing through
// gitWithLockRetry. plan 960 fixed it only inside done-worktree's private
// gitMain; plan 980 lifts the same self-healing into coord-git so every coord script inherits it.
// A real transient index-write cannot be provoked on demand, so the `_git` test seam (the low-level
// git runner) injects it: the wrapper runs REAL git (so the work actually lands) then throws the
// transient, and gitWithLockRetry's natural retry then sees git's real "nothing to commit" / "bad
// source" — exactly the production half-land sequence.

test("plan 980: classifiers recognise git's transient-index-write / nothing-to-commit / bad-source wordings", () => {
  assert.equal(
    isTransientIndexWrite(
      'fatal: repository has been updated, but unable to write new index file.',
    ),
    true,
  );
  assert.equal(isTransientIndexWrite('fatal: Unable to write new index file'), true); // case-insensitive
  // the .lock contention message is a DIFFERENT condition (LOCK_RX), NOT this transient
  assert.equal(
    isTransientIndexWrite("fatal: Unable to create '.git/index.lock': File exists."),
    false,
  );
  assert.equal(isTransientIndexWrite('nothing to commit, working tree clean'), false);
  assert.equal(isTransientIndexWrite(''), false);
  assert.equal(isNothingToCommit('nothing to commit, working tree clean'), true);
  assert.equal(isNothingToCommit('no changes added to commit'), true);
  assert.equal(isNothingToCommit('unable to write new index file'), false);
  assert.equal(isMvBadSource('fatal: bad source, source=a.md, destination=b.md'), true);
  assert.equal(isMvBadSource('unable to write new index file'), false);
});

test('plan 980: gitWithLockRetry retries a transient index-write then succeeds', () => {
  const r = makeRepo();
  try {
    let n = 0;
    const _git = () => {
      if (++n <= 2)
        throw new Error('fatal: repository has been updated, but unable to write new index file.');
      return 'done';
    };
    const out = gitWithLockRetry(r.dir, ['commit'], { attempts: 5, delayMs: 1, _git });
    assert.equal(out, 'done');
    assert.equal(n, 3, 'retried twice (transient) then succeeded');
  } finally {
    r.cleanup();
  }
});

test('plan 980: gitWithLockRetry surfaces a genuine non-transient git failure immediately (no retry)', () => {
  const r = makeRepo();
  try {
    let n = 0;
    const _git = () => {
      n++;
      throw new Error('fatal: not a git repository');
    };
    assert.throws(
      () => gitWithLockRetry(r.dir, ['status'], { attempts: 4, delayMs: 1, _git }),
      /not a git repository/,
    );
    assert.equal(n, 1, 'a non-lock, non-transient error is never retried');
  } finally {
    r.cleanup();
  }
});

// ── plan 983: transient ref-lock-during-commit race (`cannot lock ref 'HEAD'`) ────────────────
// A sibling session moving local HEAD between this commit's HEAD-read and its ref-write makes git
// abort with a compare-and-swap mismatch. The commit did NOT land (no ref move, staged content
// untouched), so gitWithLockRetry retries it — re-reading the now-current HEAD as the parent — and
// succeeds. A STALE `HEAD.lock` left by a crashed process is a DIFFERENT condition (the `.lock`-file
// "File exists" class, caught by LOCK_RX) that does NOT self-clear: isRefLockRace must NOT claim it.
test('plan 983: isRefLockRace recognises the CAS-mismatch wording only', () => {
  assert.equal(
    isRefLockRace("fatal: cannot lock ref 'HEAD': is at fc5b3e209 but expected 2d025363c"),
    true,
  );
  assert.equal(
    isRefLockRace("cannot lock ref 'refs/heads/master': is at abc123 but expected def456"),
    true,
  );
  // a STALE lock FILE ("File exists") is the `.lock`-contention class (LOCK_RX, which matches the
  // quoted `'…HEAD.lock'`), NOT this CAS race — it does NOT self-clear on retry, so isRefLockRace must
  // reject it (else it'd be retried 24s + mislabelled "ref race"); LOCK_RX still keeps the lock path.
  const staleHeadLock =
    "fatal: cannot lock ref 'HEAD': Unable to create '.git/HEAD.lock': File exists.";
  assert.equal(isRefLockRace(staleHeadLock), false);
  // …and the routing contract the comment promises: the stale-HEAD.lock wording IS still caught by
  // LOCK_RX, so it keeps the lock-wait/stale-clear path rather than being surfaced raw + unretried.
  assert.equal(LOCK_RX.test(staleHeadLock), true);
  assert.equal(isRefLockRace('fatal: Unable to write new index file'), false);
  assert.equal(isRefLockRace('nothing to commit, working tree clean'), false);
  assert.equal(isRefLockRace(''), false);
});

test('plan 983: gitWithLockRetry retries a ref-lock race then succeeds', () => {
  const r = makeRepo();
  try {
    let n = 0;
    const _git = () => {
      if (++n <= 2)
        throw new Error("fatal: cannot lock ref 'HEAD': is at fc5b3e209 but expected 2d025363c");
      return 'committed';
    };
    const out = gitWithLockRetry(r.dir, ['commit', '-m', 'x'], { attempts: 5, delayMs: 1, _git });
    assert.equal(out, 'committed');
    assert.equal(n, 3, 'retried twice (ref-lock race) then succeeded');
  } finally {
    r.cleanup();
  }
});

// ── plan 2471: transient ref-UPDATE race during `git fetch` ────────────────────────────────
// The fetch-side analogue of isRefLockRace's commit-side CAS mismatch: a sibling advanced
// origin/master between our fetch's read and write of the remote-tracking ref. Matched
// narrowly to git's exact wording so an unrelated fetch failure (network, auth, unknown ref)
// is never mistaken for the transient and retried.
test('plan 2471: isRefUpdateRace recognises the "incorrect old value provided" wording only', () => {
  assert.equal(
    isRefUpdateRace(
      'error: fetching ref refs/remotes/origin/master failed: incorrect old value provided',
    ),
    true,
  );
  // no leading "error:" and a different ref — still matches on the stable core wording
  assert.equal(
    isRefUpdateRace(
      'fetching ref refs/remotes/origin/worktree-foo failed: incorrect old value provided',
    ),
    true,
  );
  assert.equal(isRefUpdateRace('fatal: Unable to write new index file'), false);
  assert.equal(
    isRefUpdateRace("fatal: cannot lock ref 'HEAD': is at fc5b3e209 but expected 2d025363c"),
    false,
  );
  assert.equal(isRefUpdateRace('nothing to commit, working tree clean'), false);
  assert.equal(isRefUpdateRace(''), false);
});

test('plan 2471: gitWithLockRetry retries a ref-update race (fetch) then succeeds', () => {
  const r = makeRepo();
  try {
    let n = 0;
    const _git = () => {
      if (++n <= 2)
        throw new Error(
          'error: fetching ref refs/remotes/origin/master failed: incorrect old value provided',
        );
      return 'fetched';
    };
    const out = gitWithLockRetry(r.dir, ['fetch', 'origin'], { attempts: 5, delayMs: 1, _git });
    assert.equal(out, 'fetched');
    assert.equal(n, 3, 'retried twice (ref-update race) then succeeded');
  } finally {
    r.cleanup();
  }
});

test('plan 2471: gitWithLockRetry exhausts a persistent ref-update race with a clean, attributable error', () => {
  const r = makeRepo();
  try {
    const _git = () => {
      throw new Error(
        'error: fetching ref refs/remotes/origin/master failed: incorrect old value provided',
      );
    };
    assert.throws(
      () => gitWithLockRetry(r.dir, ['fetch', 'origin'], { attempts: 3, delayMs: 1, _git }),
      /coord-git: `git fetch origin` blocked by index\.lock \/ transient index-write \/ ref-lock race \/ ref-update race after 3 attempts/,
    );
  } finally {
    r.cleanup();
  }
});

test('plan 980: commitSubjectAtHead is true only when HEAD subject equals the message first line', () => {
  const r = makeRepo();
  try {
    r.g('commit', '--allow-empty', '-m', 'my subject line\n\nthe body');
    assert.equal(commitSubjectAtHead(r.dir, 'my subject line\n\nCoord-Write: x'), true);
    assert.equal(commitSubjectAtHead(r.dir, 'a different subject'), false);
    assert.equal(commitSubjectAtHead(r.dir, ''), false, 'an empty message → false');
    assert.equal(
      commitSubjectAtHead(join(tmpdir(), 'no-such-repo-980'), 'whatever'),
      false,
      'an unreadable HEAD → false (the safe direction)',
    );
  } finally {
    r.cleanup();
  }
});

// plan 5400: coordWrite makes no local commit, so the plan-980 half-land commit tolerance has no
// coordWrite path left to test. The plan-983 ref-lock retry now matters on the PUSH, the one spawn
// that still updates refs.
test('plan 983/5400: coordWrite retries a ref-lock race on the push and the doc lands with correct content', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    let fired = false;
    // A ref-lock CAS failure aborts BEFORE the ref moves, so the seam throws WITHOUT running git
    // on the first push; gitWithLockRetry's ref-lock retry carries the publish through.
    const _git = (d, a, o) => {
      if (a[0] === 'push' && !fired) {
        fired = true;
        throw new Error(
          "error: cannot lock ref 'refs/remotes/origin/master': is at fc5b3e209 but expected 2d025363c",
        );
      }
      return git(d, a, o);
    };
    const res = coordWrite(dir, {
      relPaths: ['f.txt'],
      mutate: () => ({ 'f.txt': 'ref-lock-survivor\n' }),
      message: 'test: ref-lock race on push',
      tool: 'unit',
      _git,
    });
    assert.ok(res.attempts >= 1, 'coordWrite returned success, not a throw');
    assert.ok(fired, 'the ref-lock race was actually injected on the push');
    execFileSync('git', ['-C', dir, 'fetch', '-q', 'origin', 'master']);
    assert.equal(
      execFileSync('git', ['-C', dir, 'show', 'origin/master:f.txt'], { encoding: 'utf8' }),
      'ref-lock-survivor\n',
      'the doc landed on origin with the mutate content after the ref-lock retry',
    );
    const body = execFileSync('git', ['-C', dir, 'log', '-1', '--format=%B', 'origin/master'], {
      encoding: 'utf8',
    });
    assert.match(body, new RegExp(`${COORD_TRAILER}: unit`), 'the Coord-Write trailer survived');
  } finally {
    cleanup();
  }
});

// ── plan 1312 / F-003: readTrackedFileFresh reads the authoritative origin/master copy ────────
test('F-003: readTrackedFileFresh prefers origin/master over a stale working-tree copy, falls back offline', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    writeFileSync(join(dir, 'doc.md'), 'ORIGIN\n');
    execFileSync('git', ['-C', dir, 'add', 'doc.md']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'doc']);
    execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master']);
    // MAIN's working-tree copy drifts (the plan-989 world: coord writes never freshen it).
    writeFileSync(join(dir, 'doc.md'), 'STALE-LOCAL\n');
    assert.equal(readTrackedFileFresh(dir, 'doc.md', join(dir, 'doc.md')), 'ORIGIN\n');
    // A path origin/master does not have falls back to the local file.
    writeFileSync(join(dir, 'only-local.md'), 'LOCAL\n');
    assert.equal(readTrackedFileFresh(dir, 'only-local.md', join(dir, 'only-local.md')), 'LOCAL\n');
    // fetch:false reads the LOCAL remote-tracking ref (current here — our push updated it)
    // without a network fetch.
    assert.equal(
      readTrackedFileFresh(dir, 'doc.md', join(dir, 'doc.md'), { fetch: false }),
      'ORIGIN\n',
    );
  } finally {
    cleanup();
  }
});

// plan 4237 T2: LOCK_FREE_READ_ENV must actually reach the git child through the coord git()
// seam (gitRaw's env composition strips repo selectors and scrubs CHILD_ENV_STRIP — a layer
// that silently dropped GIT_OPTIONAL_LOCKS would leave every MAIN poller writing the index back).
// Observable: a `git status` over stale stat info REWRITES the index (optional-lock refresh);
// under LOCK_FREE_READ_ENV it must not.
test('plan 4237 T2: a status read with LOCK_FREE_READ_ENV never writes the index back; a plain one does', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cg-lockfree-'));
  try {
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    g('init', '-q');
    g('config', 'user.email', 'x@x');
    g('config', 'user.name', 'x');
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    g('add', 'a.txt');
    g('commit', '-qm', 'a');
    const idx = join(dir, '.git', 'index');
    const makeStatStale = () => {
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(idx, old, old);
      const newer = new Date(Date.now() - 60_000);
      utimesSync(join(dir, 'a.txt'), newer, newer); // stat info changed, content unchanged
      return statSync(idx).mtimeMs;
    };
    let before = makeStatStale();
    git(dir, ['status', '--porcelain'], { env: LOCK_FREE_READ_ENV });
    assert.equal(statSync(idx).mtimeMs, before, 'the lock-free read left the index untouched');
    before = makeStatStale();
    git(dir, ['status', '--porcelain']);
    assert.notEqual(
      statSync(idx).mtimeMs,
      before,
      'control: a plain status does refresh + write the index (else this test proves nothing)',
    );
    assert.deepEqual({ ...LOCK_FREE_READ_ENV }, { GIT_OPTIONAL_LOCKS: '0' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── plan 971: COORD_MAIN_DIR override + detached-worktree push (HEAD:master) ──
// done-worktree runs its post-merge bookkeeping in an EPHEMERAL detached worktree off
// origin/master so foreign dirt on the shared main checkout can never block a land.

test('plan 971: resolveMain honours the COORD_MAIN_DIR override and skips the on-master assert', () => {
  const prev = process.env.COORD_MAIN_DIR;
  process.env.COORD_MAIN_DIR = 'C:/some/ephemeral/finish-worktree';
  try {
    // returns the override verbatim — no porcelain probe, no "expected master" throw (the
    // finish worktree is a detached checkout, never on a master branch).
    assert.equal(resolveMain(), 'C:/some/ephemeral/finish-worktree');
  } finally {
    if (prev === undefined) delete process.env.COORD_MAIN_DIR;
    else process.env.COORD_MAIN_DIR = prev;
  }
});

test('plan 971: masterPushSpec is "master" on a branch checkout, "HEAD:master" when detached', () => {
  const s = makeOriginAndClones();
  try {
    assert.equal(masterPushSpec(s.B), 'master'); // B is checked out on the master branch
    const eph = join(s.root, 'fin-spec');
    execFileSync('git', ['-C', s.B, 'worktree', 'add', '--detach', eph, 'origin/master']);
    assert.equal(masterPushSpec(eph), 'HEAD:master'); // detached → explicit source ref
  } finally {
    s.cleanup();
  }
});

// ── plan 1455: coordWrite commits survive a host with NO configured git identity ──────────────
// A coordWrite-routed commit derives its author/committer from the ambient git identity; on an
// identity-less host (fresh container, un-configured contributor machine, another CI provider) that
// identity is absent and git() would fatal `empty ident name`. git()'s probe injects a fallback
// github-actions[bot] identity ONLY when none is configured, and preserves a configured one.

// A bare origin + a clone whose LOCAL identity has been stripped. The base commit is seeded with a
// throwaway identity (a commit needs one), then user.name/user.email are unset so the clone is
// identity-less. The caller neutralizes GLOBAL/SYSTEM config via env (see the test) so the host's
// own git identity can't leak in and mask the gap.
function makeIdentitylessOrigin() {
  const root = mkdtempSync(join(tmpdir(), 'coord-noident-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const dir = join(root, 'work');
  execFileSync('git', ['clone', '-q', origin, dir]);
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  // seed with a throwaway identity, then REMOVE it → the clone has no local identity
  g('config', 'user.email', 'seed@t.t');
  g('config', 'user.name', 'seed');
  writeFileSync(join(dir, 'base.txt'), 'base\n');
  g('add', 'base.txt');
  g('commit', '-qm', 'base');
  g('push', '-q', 'origin', 'master');
  g('branch', '--set-upstream-to=origin/master', 'master');
  g('config', '--unset', 'user.email');
  g('config', '--unset', 'user.name');
  return { dir, origin, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('coordWrite: succeeds on a host with NO git identity (fallback injected, not `empty ident name`)', () => {
  const { dir, origin, cleanup } = makeIdentitylessOrigin();
  // Neutralize the HOST's global+system identity for every git child this test spawns (the probe
  // AND the commit), so the identity-less condition is genuine and not masked by the test machine's
  // own `git config --global user.email`. Restored in finally (node:test runs top-level tests
  // sequentially; mirrors the COORD_MAIN_DIR save/restore pattern above).
  const savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = join(dir, 'no-such-global-gitconfig');
  try {
    // Sanity: the environment really IS identity-less (a raw identity read fatals), so this test
    // would reproduce `empty ident name` without the fallback — not a vacuous pass.
    assert.throws(
      () => execFileSync('git', ['-C', dir, 'config', 'user.email'], { encoding: 'utf8' }),
      'the clone must have no resolvable git identity for this test to be meaningful',
    );
    const res = coordWrite(dir, {
      relPaths: ['c.txt'],
      mutate: () => ({ 'c.txt': 'coord\n' }),
      message: 'test: identity-less write',
      tool: 'unit',
    });
    assert.ok(res.attempts >= 1 && !res.noop, 'the write committed + pushed');
    // it landed on origin...
    execFileSync('git', ['-C', dir, 'fetch', '-q', 'origin', 'master']);
    assert.match(
      execFileSync('git', ['-C', dir, 'show', 'origin/master:c.txt'], { encoding: 'utf8' }),
      /coord/,
      'the coord doc reached origin/master',
    );
    // ...authored by the injected fallback identity
    const ae = execFileSync('git', ['-C', dir, 'log', '-1', '--format=%ae', 'origin/master'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(
      ae,
      COORD_FALLBACK_IDENTITY.GIT_AUTHOR_EMAIL,
      'commit authored by the fallback bot',
    );
  } finally {
    if (savedNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = savedNoSystem;
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal;
    cleanup();
  }
});

test('coordWrite: a CONFIGURED identity is preserved, never overridden by the fallback', () => {
  // makeBareOrigin sets a local identity (work <work@t.t>); the commit must be authored by THAT,
  // proving git() does not unconditionally stamp the bot identity over a real one.
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    coordWrite(dir, {
      relPaths: ['c.txt'],
      mutate: () => ({ 'c.txt': 'coord\n' }),
      message: 'test: configured-identity write',
      tool: 'unit',
    });
    execFileSync('git', ['-C', dir, 'fetch', '-q', 'origin', 'master']);
    const [an, ae] = execFileSync(
      'git',
      ['-C', dir, 'log', '-1', '--format=%an%n%ae', 'origin/master'],
      { encoding: 'utf8' },
    )
      .trim()
      .split('\n');
    assert.equal(ae, 'work@t.t', 'the operator’s configured email must author the commit');
    assert.equal(an, 'work', 'the operator’s configured name must author the commit');
    assert.notEqual(ae, COORD_FALLBACK_IDENTITY.GIT_AUTHOR_EMAIL, 'the fallback must NOT be used');
  } finally {
    cleanup();
  }
});

test('COORD_FALLBACK_IDENTITY matches the github-actions[bot] pair ci.yml uses (stay in sync)', () => {
  // The value is deliberately the same one .github/workflows/ci.yml configures (plan 1451 review [6]:
  // one canonical CI identity, not a second invented bot). Author and committer are the same bot.
  assert.equal(COORD_FALLBACK_IDENTITY.GIT_AUTHOR_NAME, 'github-actions[bot]');
  assert.equal(
    COORD_FALLBACK_IDENTITY.GIT_AUTHOR_EMAIL,
    '41898282+github-actions[bot]@users.noreply.github.com',
  );
  assert.equal(COORD_FALLBACK_IDENTITY.GIT_COMMITTER_NAME, COORD_FALLBACK_IDENTITY.GIT_AUTHOR_NAME);
  assert.equal(
    COORD_FALLBACK_IDENTITY.GIT_COMMITTER_EMAIL,
    COORD_FALLBACK_IDENTITY.GIT_AUTHOR_EMAIL,
  );
});

// ── plan 1771: NUL-fill metadata-corruption classifier + heal-pointer annotation ──────────

test('plan 1771: isMetadataCorruption matches exactly the two observed corruption wordings', () => {
  assert.ok(isMetadataCorruption('fatal: bad config line 1 in file C:/…/.git/config'));
  assert.ok(isMetadataCorruption('fatal: did not send all necessary objects'));
  // narrow on purpose — kin failures must never be blamed on corruption
  assert.ok(!isMetadataCorruption('fatal: not a git repository'));
  assert.ok(!isMetadataCorruption('error: could not lock config file'));
  assert.ok(!isMetadataCorruption(''));
  assert.ok(!isMetadataCorruption(null));
});

test('plan 1771: annotateMetadataCorruption appends the heal pointer, preserves channels, is idempotent', () => {
  const e = new Error('Command failed: git fetch origin');
  e.stderr = 'fatal: did not send all necessary objects';
  e.stdout = '';
  annotateMetadataCorruption(e);
  assert.ok(e.message.includes('git-metadata-heal'), 'pointer appended');
  assert.equal(e.stderr, 'fatal: did not send all necessary objects', 'stderr channel intact');
  const once = e.message;
  annotateMetadataCorruption(e); // a retry loop may pass the same error twice
  assert.equal(e.message, once, 'idempotent — no double pointer');
  // a non-matching error is returned untouched
  const clean = new Error('fatal: not a git repository');
  annotateMetadataCorruption(clean);
  assert.ok(!clean.message.includes('git-metadata-heal'));
});

test('plan 1771: gitWithLockRetry short-circuits on metadata corruption — no retry, pointer attached', () => {
  const r = makeRepo();
  try {
    let n = 0;
    const _git = () => {
      n++;
      throw new Error('fatal: bad config line 1 in file .git/config');
    };
    assert.throws(
      () => gitWithLockRetry(r.dir, ['status'], { attempts: 5, delayMs: 1, _git }),
      (e) => e.message.includes(METADATA_HEAL_HINT),
    );
    assert.equal(n, 1, 'corruption never self-heals — surfaced on the first attempt');
  } finally {
    r.cleanup();
  }
});

const headOf = (d) =>
  execFileSync('git', ['-C', d, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

// ── plan 2393: assertPushReachedOrigin verifies a PINNED sha ─────────────────────────────────

test('plan 2393: assertPushReachedOrigin verifies the PINNED sha, not a moved HEAD (no false pass)', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    // Build a commit that never reaches origin, then move HEAD to a commit that origin DOES
    // contain. The old `rev-parse HEAD` read would verify the reachable one and pass; pinning the
    // unreachable sha must throw.
    writeFileSync(join(dir, 'never.txt'), 'unpushed\n');
    execFileSync('git', ['-C', dir, 'add', 'never.txt']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'never pushed']);
    const unreachable = headOf(dir);
    execFileSync('git', ['-C', dir, 'reset', '--hard', '-q', 'origin/master']);
    const reachable = headOf(dir);
    assert.notEqual(unreachable, reachable);
    // control: unpinned still reads HEAD and passes (back-compat for callers that pin nothing)
    assertPushReachedOrigin(dir, 'master', { ...process.env });
    assert.throws(
      () => assertPushReachedOrigin(dir, 'master', { ...process.env }, { sha: unreachable }),
      (e) => e.pushUnverified === true,
      'a pinned sha origin does not contain must throw .pushUnverified, never silently pass',
    );
    assert.ok(existsSync(join(origin, 'HEAD')), 'origin fixture intact');
  } finally {
    cleanup();
  }
});

// ── plan 2435 item 2: error-phase journal `reason` ───────────────────────────────────────────

test('plan 2435: coordErrorReason classifies the coord failure vocabulary', () => {
  const mk = (msg, props = {}) => Object.assign(new Error(msg), props);
  assert.equal(coordErrorReason(null), 'unknown');
  assert.equal(coordErrorReason(mk('x', { pushUnverified: true })), 'push-unverified');
  assert.equal(coordErrorReason(mk('x', { coordContention: true })), 'lock-contention');
  // plan 5400: a permanent push refusal and a push timeout are their own classes, never
  // contention (a stray `reacquireFailed` no longer exists and reads as plain 'other')
  assert.equal(
    coordErrorReason(
      mk('! [remote rejected] master (pre-receive hook declined)', { pushRefused: true }),
    ),
    'push-refused',
  );
  assert.equal(coordErrorReason(mk('x', { pushTimeout: true })), 'push-timeout');
  assert.equal(coordErrorReason(mk('x', { reacquireFailed: new Error('b') })), 'other');
  // the discriminator this field exists to create — keyed on the STRUCTURED flag coordWrite sets,
  // never on the prose (review 2026-07-26, finding 6)
  assert.equal(coordErrorReason(mk('…', { coordWriteExhausted: true })), 'exhausted-nonff');
  // plan 5400: the `exhausted-foreign-dirt` branch is gone (nothing sets the property since the
  // object-level publish); a stray property no longer changes the classification
  assert.equal(
    coordErrorReason(
      mk('…', { coordWriteExhausted: true, foreignDirtAtExhaustion: ['docs/INDEX.md'] }),
    ),
    'exhausted-nonff',
  );
  // review finding 6: SIBLING tools exhaust their OWN retry loops with the SAME "kept advancing"
  // prose (claim-plan's claim projection, coord-edit's apply loop) and also run inside
  // a coord-lock window. Text-matching mined them as coordWrite exhaustions and
  // silently polluted the signature; they must NOT be classified as one.
  assert.equal(
    coordErrorReason(
      mk(
        'claim-plan: claim projection for 2435 blocked after 6 attempts — origin/master kept advancing.',
      ),
    ),
    'other',
    "a sibling tool's own exhaustion must not read as a coordWrite exhaustion",
  );
  assert.equal(
    coordErrorReason(mk('coord-edit: blocked after 8 attempts — origin/master kept advancing.')),
    'other',
  );
  // a real coordWrite exhaustion still wins over the generic non-ff classifier
  const exhausted = mk('coordWrite(a) blocked after 8 attempts — origin/master kept advancing.', {
    coordWriteExhausted: true,
  });
  exhausted.cause = mk('! [rejected] master -> master (non-fast-forward)');
  assert.equal(coordErrorReason(exhausted), 'exhausted-nonff');
  // plan 5400: the foreign-dirt refusal no longer exists, so its old text is plain 'other'
  assert.equal(
    coordErrorReason(mk("refusing to run — OUTSIDE this tool's pathspec:\n  M docs/INDEX.md")),
    'other',
  );
  assert.equal(coordErrorReason(mk('! [rejected] x -> x (non-fast-forward)')), 'non-ff');
  assert.equal(coordErrorReason(mk('something else entirely')), 'other');
});

// ── plan 4136 E2: a `start` line records how long the acquire QUEUED, not just when it won ──

// ── plan 2604: the scrub must never eat git's own non-interactive suppression ────────────────
test("plan 2604: gitRaw's scrub keeps GIT_TERMINAL_PROMPT/GCM_INTERACTIVE, drops only an explicitly-named var", async () => {
  // The highest-risk interaction in this plan's diff, and it is safe ONLY by an argument default.
  // gitRaw now scrubs the FULLY MERGED env — `childEnv({ ...process.env, ...env,
  // ...GIT_NONINTERACTIVE_ENV })` — and GIT_NONINTERACTIVE_ENV is `{ GCM_INTERACTIVE: 'never',
  // GIT_TERMINAL_PROMPT: '0' }`. One of those two keys starts with `GIT_`. childEnv strips a
  // prefix ONLY when asked (`prefixes` defaults to []), so today they survive — but the day
  // someone "tidies up" by passing GIT_ENV_PREFIXES here, git's interactive-credential
  // suppression silently vanishes and the GCM dialog comes back mid-land: the plan-774 crash
  // class, whose whole point was that a blocked dialog wedges a land with no error text.
  // Pinned as a test rather than a comment, because a comment cannot fail.
  //
  // plan 3832: `ALLOW_LANDED_REVERSION` (CHILD_ENV_STRIP's former sole, motivating entry) was
  // retired with the landed-reversion halt it released, and CHILD_ENV_STRIP is now `[]` — see
  // child-env.mjs's own comment. The base-list membership this test used to exercise no longer
  // exists, so this pins the surviving MECHANISM instead: an explicitly-passed `names` entry is
  // still dropped from the fully-merged env, and GIT_TERMINAL_PROMPT/GCM_INTERACTIVE still survive
  // an UNNAMED strip exactly as before.
  const { childEnv, GIT_ENV_PREFIXES } = await import('./child-env.mjs');
  const merged = {
    PATH: '/x',
    SOME_IN_PROCESS_ONLY_VAR: '1',
    GCM_INTERACTIVE: 'never',
    GIT_TERMINAL_PROMPT: '0',
  };
  const spawned = childEnv(merged, { names: ['SOME_IN_PROCESS_ONLY_VAR'] }); // exactly gitRaw's call shape, with an explicit name
  assert.equal(spawned.GIT_TERMINAL_PROMPT, '0', 'git must stay non-interactive (plan 774)');
  assert.equal(spawned.GCM_INTERACTIVE, 'never', 'GCM must stay suppressed (plan 774)');
  assert.equal(
    spawned.SOME_IN_PROCESS_ONLY_VAR,
    undefined,
    'an explicitly-named in-process-only var must not reach the child',
  );
  // An unnamed strip (CHILD_ENV_STRIP is now empty) leaves it untouched — the strip is opt-in now.
  assert.equal(childEnv(merged).SOME_IN_PROCESS_ONLY_VAR, '1');
  // And the opt-in prefix form DOES take GIT_* — which is why gitRaw must not pass it.
  assert.equal(childEnv(merged, { prefixes: GIT_ENV_PREFIXES }).GIT_TERMINAL_PROMPT, undefined);
});

// ── plan 2948: the reboot-qualified rebase-owner token ───────────────────────────────────
// The OS probe itself is plan 2738's `processStartToken` (covered by worktree-lock's own
// suite) — what is tested here is the LAYER this plan adds on top: the reboot qualifier, the
// zombie refusal, and the fail-to-null direction. Every case pins the PLATFORM as a parameter
// AND supplies that platform's SYMBOLS (the `/proc` state reader, the start-time probe), per
// the repo's platform-injection rule: faking only the platform NAME would leave each case
// passing solely on the host that already had the real symbol, landing green on Linux and then
// blocking an unrelated session's Windows push.
const BOOT_ID = '848d0115-53a5-4db0-b90c-dc3926180a32';
// `procStatFields` returns the fields AFTER pid+comm, so [0] = state and /proc field 22
// (starttime) is index 19 — the same indexing worktree-lock's probe uses.
const procFields = ({ state = 'R', ticks = '66583' } = {}) =>
  [state, '1', '1'].concat(Array(16).fill('0'), [ticks]);
const linuxDeps = ({ state = 'R', ticks = '66583', bootId = BOOT_ID } = {}) => ({
  platform: 'linux',
  _procStatFields: () => procFields({ state, ticks }),
  _startToken: () => assert.fail('the linux path must not use the ps-fallback probe'),
  _readFile: (p) => {
    if (p !== '/proc/sys/kernel/random/boot_id') throw new Error(`ENOENT: ${p}`);
    if (bootId === null) throw new Error('ENOENT');
    return `${bootId}\n`;
  },
});

test('rebaseOwnerToken: linux binds the start time to the boot id', () => {
  assert.equal(rebaseOwnerToken(4242, linuxDeps()), `linux:${BOOT_ID}:66583`);
  // The qualifier is the point: field 22 is ticks-SINCE-BOOT, so the SAME tick count from a
  // different boot must never compare equal — that collision would spare dead residue.
  assert.notEqual(
    rebaseOwnerToken(4242, linuxDeps({ bootId: 'other-boot' })),
    rebaseOwnerToken(4242, linuxDeps()),
  );
});

test('rebaseOwnerToken: an unreadable boot id is null, NOT an unqualified token', () => {
  // The fail direction that matters. Emitting a bare tick count here would reopen the
  // across-reboot collision above; null routes the caller to the clock fallback instead, which
  // is bounded rather than wrong.
  assert.equal(rebaseOwnerToken(4242, linuxDeps({ bootId: null })), null);
  assert.equal(rebaseOwnerToken(4242, linuxDeps({ bootId: '' })), null);
  // Same rule for a starttime that is not the /proc shape we can byte-compare: refuse, so a
  // `ps`-style low-resolution string can never be dressed up as a reboot-qualified token.
  assert.equal(rebaseOwnerToken(4242, linuxDeps({ ticks: 'Thu Aug  7 21:00:00 2026' })), null);
  assert.equal(rebaseOwnerToken(4242, linuxDeps({ ticks: '' })), null);
});

test('rebaseOwnerToken: a ZOMBIE is not a live owner', () => {
  // A zombie keeps its pid AND its start time until it is reaped, so identity alone reads it
  // as live forever — and `kill(pid, 0)` succeeds on one too, so the state field is the only
  // thing that can tell them apart.
  assert.equal(rebaseOwnerToken(4242, linuxDeps({ state: 'Z' })), null);
  for (const state of ['R', 'S', 'D', 'T'])
    assert.ok(rebaseOwnerToken(4242, linuxDeps({ state })), `${state} is a live state`);
});

test('rebaseOwnerToken: an unprovable start time is null on both platforms', () => {
  assert.equal(rebaseOwnerToken(4242, { ...linuxDeps(), _procStatFields: () => null }), null);
  assert.equal(
    rebaseOwnerToken(4242, {
      platform: 'win32',
      _startToken: () => null,
      _procStatFields: () => assert.fail('win32 must not read /proc'),
      _readFile: () => assert.fail('win32 needs no boot id'),
    }),
    null,
  );
});

test('rebaseOwnerToken: win32 needs no boot qualifier — a FILETIME is absolute', () => {
  const win32 = {
    platform: 'win32',
    _startToken: () => '133694000000000000',
    _procStatFields: () => assert.fail('win32 must not read /proc'),
    _readFile: () => assert.fail('win32 must not read a boot id'),
  };
  assert.equal(rebaseOwnerToken(4242, win32), 'win32:133694000000000000');
});

test('rebaseOwnerToken: unsupported platforms and bad pids probe nothing', () => {
  // darwin's `ps -o lstart=` resolves only to the second, so a same-second recycle would read
  // as SAME — a false spare. Refusing costs nothing on this repo's two real hosts.
  const boom = {
    _startToken: () => assert.fail('no probe on an unsupported platform'),
    _procStatFields: () => assert.fail('no /proc read on an unsupported platform'),
    _readFile: () => assert.fail('no boot-id read on an unsupported platform'),
  };
  for (const platform of ['darwin', 'aix', 'freebsd'])
    assert.equal(rebaseOwnerToken(4242, { platform, ...boom }), null);
  for (const pid of [0, -1, 1.5, undefined, null, '4242'])
    assert.equal(rebaseOwnerToken(pid, { platform: 'linux', ...boom }), null);
});

test('rebaseOwnerToken: the real host agrees with itself and refuses a dead pid', () => {
  // platform-assert-ok: the ONE deliberately UNFAKED case — it is what proves the injected
  // fixtures above describe the real OS. It pins no platform BY DESIGN (that is the point) and
  // asserts nothing platform-specific: on a host with no probe the token is null and the body
  // returns before asserting anything at all, so it cannot land green here and fail on Windows.
  const mine = rebaseOwnerToken(process.pid);
  if (mine === null) return;
  assert.equal(mine, rebaseOwnerToken(process.pid), 'the token is stable across reads');
  assert.equal(rebaseOwnerToken(2147483647), null, 'a pid that cannot exist has no token');
});

test('rebaseOwnerToken: state and starttime come from ONE /proc read', () => {
  // Two probes are two reads of a moving target — a process can exit and be reaped between
  // them, producing a token that describes two different moments. One snapshot, one answer.
  let reads = 0;
  const tok = rebaseOwnerToken(4242, {
    platform: 'linux',
    _procStatFields: () => {
      reads++;
      return procFields();
    },
    _startToken: () => assert.fail('the ps-fallback probe must never run on the linux path'),
    _readFile: () => `${BOOT_ID}\n`,
  });
  assert.equal(tok, `linux:${BOOT_ID}:66583`);
  assert.equal(reads, 1);
});

// ── plan 3619: the status heartbeat suspends the dead-seed clock ──
//
// The 6h clock used to rest on the premise "every drain routine pushes after every commit", so an
// empty marker after six hours had to belong to a session that never reached its first commit. A
// gate-REJECTED drain falsifies that: it holds real commits and produces the exact origin state of
// zero. Since calling a dead seed FREES the plan for a second drain to redo the work, these tests
// pin both directions — a fresh heartbeat suspends the clock, and a stale one cannot pin a plan out
// of selection forever.

test('deadSeedVerdict (plan 3619): a FRESH status heartbeat suspends the clock on an old empty marker', () => {
  const gitCalls = [];
  const verdict = deadSeedVerdict('/repo', 'tip', {
    nowMs: DEAD_SEED_NOW_MS,
    statusHeartbeatMs: DEAD_SEED_NOW_MS - 60_000,
    // Without the heartbeat this marker is unambiguously DEAD (24h old, no commits of its own).
    _git: (_dir, args) => {
      gitCalls.push(args[0]);
      return args[0] === 'log' ? `${deadSeedCt(24 * 60 * 60 * 1000)}\n` : '';
    },
  });
  assert.deepEqual(verdict, { dead: false, ageMs: 60_000, reason: 'status-heartbeat' });
  assert.deepEqual(gitCalls, [], 'the heartbeat short-circuits BEFORE any git work');
});

test('deadSeedVerdict (plan 3619): a STALE heartbeat is not a veto — the ordinary age test resumes', () => {
  // Deliberate: an abandoned status branch left behind by a dead sandbox must not pin its plan out
  // of selection forever. Once the heartbeat ages past the same threshold, it stops counting.
  const ageMs = DEAD_SEED_MIN_AGE_MS + 1000;
  const verdict = deadSeedVerdict('/repo', 'tip', {
    nowMs: DEAD_SEED_NOW_MS,
    statusHeartbeatMs: DEAD_SEED_NOW_MS - DEAD_SEED_MIN_AGE_MS,
    _git: (_dir, args) => (args[0] === 'log' ? `${deadSeedCt(ageMs)}\n` : ''),
  });
  assert.deepEqual(verdict, { dead: true, ageMs, reason: 'dead' });
});

test('deadSeedVerdict (plan 3619): a heartbeat exactly at the threshold is stale, one ms under is fresh', () => {
  const atThreshold = deadSeedVerdict('/repo', 'tip', {
    nowMs: DEAD_SEED_NOW_MS,
    statusHeartbeatMs: DEAD_SEED_NOW_MS - DEAD_SEED_MIN_AGE_MS,
    _git: (_dir, args) => (args[0] === 'log' ? `${deadSeedCt(1000)}\n` : ''),
  });
  assert.equal(
    atThreshold.reason,
    'fresh',
    'at the threshold the heartbeat no longer short-circuits',
  );
  const underThreshold = deadSeedVerdict('/repo', 'tip', {
    nowMs: DEAD_SEED_NOW_MS,
    statusHeartbeatMs: DEAD_SEED_NOW_MS - (DEAD_SEED_MIN_AGE_MS - 1),
    _git: (_dir, args) => (args[0] === 'log' ? `${deadSeedCt(1000)}\n` : ''),
  });
  assert.equal(underThreshold.reason, 'status-heartbeat');
});

for (const [label, statusHeartbeatMs] of [
  ['absent', null],
  ['undefined', undefined],
  ['NaN', Number.NaN],
  ['a non-numeric string', 'yesterday'],
  ['in the FUTURE (a skewed clock)', DEAD_SEED_NOW_MS + 60_000],
]) {
  test(`deadSeedVerdict (plan 3619): a ${label} heartbeat degrades to the pre-3619 behaviour`, () => {
    // Every unusable heartbeat shape must land on the ordinary age test, not on a suspended clock —
    // a status channel that cannot be read is exactly the case where the old logic must still hold.
    const ageMs = DEAD_SEED_MIN_AGE_MS + 1000;
    const verdict = deadSeedVerdict('/repo', 'tip', {
      nowMs: DEAD_SEED_NOW_MS,
      statusHeartbeatMs,
      _git: (_dir, args) => (args[0] === 'log' ? `${deadSeedCt(ageMs)}\n` : ''),
    });
    assert.deepEqual(verdict, { dead: true, ageMs, reason: 'dead' });
  });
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

test('topLevelSegment: first path segment, separator- and prefix-tolerant', () => {
  assert.equal(topLevelSegment('docs/handoff/board.md'), 'docs');
  assert.equal(topLevelSegment('backend\\data\\rec-001.json'), 'backend');
  assert.equal(topLevelSegment('./wiki/index.md'), 'wiki');
  assert.equal(topLevelSegment('/output/reports/r.md'), 'output');
  // A bare root-level file is its own segment -- cone mode always materialises those.
  assert.equal(topLevelSegment('package.json'), 'package.json');
});

test('assertCoordPathInCone: admits coordination trees, refuses the excluded app trees', () => {
  for (const ok of ['docs/INDEX.md', 'wiki/index.md', 'output/reports/r.md', 'package.json'])
    assert.doesNotThrow(() =>
      assertCoordPathInCone(ok, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL }),
    );
  for (const bad of ['backend/data/seed/rec-001.json', 'frontend/src/app/page.tsx'])
    assert.throws(
      () =>
        assertCoordPathInCone(bad, {
          tool: 'edit-plan',
          excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
        }),
      /sparse cone/,
    );
});

test('assertCoordPathInCone: the refusal names the tool and the config key to widen', () => {
  // The message is the whole value of this guard -- without it the failure surfaces as an opaque
  // `git add` pathspec error from inside coordWrite's retry loop.
  assert.throws(
    () =>
      assertCoordPathInCone('backend/x.json', {
        tool: 'board',
        excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
      }),
    (e) => {
      assert.match(e.message, /coordWrite\(board\)/);
      // plan 4071 T2: the literal COORD_CHECKOUT_EXCLUDED_TOP_LEVEL constant is gone -- the
      // refusal now names the coord.config.json key that replaced it.
      assert.match(e.message, /coord\.config\.json's coordCheckoutExcludedTopLevel/);
      return true;
    },
  );
});

// plan 4071 T2: the cone is no longer widened at runtime by mutating a frozen module constant
// (there is none any more) -- it is widened by editing coord.config.json, a deliberate on-disk
// change, never an in-process one. What this test actually needs to guard now is that
// loadCoordConfig hands back an INDEPENDENT array each call, so a caller mutating the list it
// received (accidentally or otherwise) cannot leak into a later coordWrite
// call in the same process.
test('loadCoordConfig: coordCheckoutExcludedTopLevel is a fresh array each call (mutating one load cannot widen another)', () => {
  // Portable by construction (plan 3958): asserts the FRESHNESS property (a mutation to one
  // load's array must not leak into the next), never the array's specific content — so this
  // holds regardless of whether the repo under test carries a coordCheckoutExcludedTopLevel row
  // at all (the kit's own root has none; vetapp's carries ['backend', 'frontend']).
  const root = repoRootFrom(import.meta.dirname);
  const first = loadCoordConfig(root).coordCheckoutExcludedTopLevel;
  const originalLength = first.length;
  first.push('frontend-widened-by-mistake');
  const second = loadCoordConfig(root).coordCheckoutExcludedTopLevel;
  assert.equal(second.length, originalLength);
  assert.ok(!second.includes('frontend-widened-by-mistake'));
});

test('the top-level cone: materialises the coordination trees and not the app trees', () => {
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    for (const kept of [
      'docs/handoff/board.md',
      'wiki/index.md',
      'output/reports/r.md',
      'package.json',
    ])
      assert.ok(existsSync(join(cdir, kept)), `expected ${kept} to be materialised`);
    for (const dropped of ['backend/data/f0.json', 'frontend/src/c0.tsx'])
      assert.ok(!existsSync(join(cdir, dropped)), `expected ${dropped} NOT to be materialised`);
    assert.match(repo.g(cdir, 'config', '--get', 'core.sparseCheckout'), /true/i);
    // The COMMIT is untouched -- only which blobs reach disk changes. A cone that dropped files
    // from the tree would be a data-loss bug, not a speedup.
    assert.match(repo.g(cdir, 'ls-tree', '-r', '--name-only', 'HEAD'), /backend\/data\/f0\.json/);
    assert.equal(repo.g(cdir, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('ensureSparseCheckout (top-level cone): the marker makes the steady-state call a no-op, and a dropped marker re-applies', () => {
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    // coneWorktree already applied it, so a second call must not redo the work.
    assert.equal(coneApply(cdir, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL }), false);
    const admin = repo.g(cdir, 'rev-parse', '--absolute-git-dir').trim();
    const marker = join(admin, CONE_MARKER);
    assert.ok(existsSync(marker));
    // Simulate a marker loss and prove the cone is re-applied rather than silently skipped.
    rmSync(marker);
    assert.equal(coneApply(cdir, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL }), true);
    assert.ok(existsSync(marker));
  } finally {
    repo.cleanup();
  }
});

test('ensureSparseCheckout (top-level cone): a git failure leaves the checkout dense rather than breaking the write', () => {
  // Best-effort by contract: a coordination write must never fail because the speedup could not be
  // applied. Dense is slow, not wrong.
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    const admin = repo.g(cdir, 'rev-parse', '--absolute-git-dir').trim();
    rmSync(join(admin, CONE_MARKER));
    const boom = (_dir, args) => {
      if (args[0] === 'sparse-checkout') throw new Error('sparse-checkout unsupported');
      return execFileSync('git', ['-C', _dir, ...args], { encoding: 'utf8' });
    };
    assert.equal(
      coneApply(cdir, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL, _git: boom }),
      false,
    );
    // and no marker was written, so a later healthy call still gets its chance
    assert.ok(!existsSync(join(admin, CONE_MARKER)));
  } finally {
    repo.cleanup();
  }
});

// ── plan 3802 review round 1 (/gpt-review, 24 findings over 7 root causes) ───────────────────
// Each test below pins one of those root causes. They are the reason the cone is recomputed per
// call rather than trusted from a marker, and the reason a failed apply forces the tree dense.

test('assertCoordPathInCone: every REAL coord-write target passes the cone', () => {
  // The guard is only as good as the path inventory behind it. These are the concrete targets a
  // survey of every coordWrite caller turned up -- board/queue/sessions under
  // docs/handoff, plan files, docs/INDEX.md, fb-log's docs/research third subtree, wiki-commit's
  // wiki/, wiki-coverage-sweep's output/reports, and the root coord.config.json three tools read
  // from inside the checkout. A cone built by enumerating "the dirs we remember" drops
  // docs/research (/gpt-review key 99d8c5: the old tests only proved synthetic paths are refused,
  // never that the real ones are admitted).
  for (const real of [
    'docs/handoff/board.md',
    'docs/handoff/landing-queue.md',
    'docs/handoff/sessions/2026-09-08-session-3820.md',
    'docs/handoff/sessions/2026-09-08-session-3820.findings.json',
    'docs/handoff/infra-debt.md',
    'docs/INDEX.md',
    'docs/superpowers/plans/in-progress/3802-FABLE-Coord-coord-write-hold-regression.md',
    'docs/superpowers/batches/some-slug/manifest.json',
    'docs/research/fb-watch-log.md',
    'docs/research/fb-mention-log.md',
    'wiki/index.md',
    'wiki/entities/inspectors/price-inspector.md',
    'output/reports/wiki-coverage-sweep.md',
    'coord.config.json',
  ])
    assert.doesNotThrow(
      () => assertCoordPathInCone(real, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL }),
      `real coord target refused: ${real}`,
    );
});

test('topLevelSegment: repeated ./ and leading / cannot smuggle an excluded tree past the guard', () => {
  for (const sneaky of [
    './backend/data/x.json',
    '././backend/data/x.json',
    '/backend/data/x.json',
    '//backend/data/x.json',
    './/./backend/data/x.json',
    '.\\\\backend\\\\data\\\\x.json',
  ]) {
    assert.equal(topLevelSegment(sneaky), 'backend', `not normalised: ${sneaky}`);
    assert.throws(
      () => assertCoordPathInCone(sneaky, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL }),
      /sparse cone/,
    );
  }
});

test('ensureSparseCheckout (top-level cone): a NEW top-level directory is picked up, not frozen by the marker', () => {
  // The whole point of keying the cone off an EXCLUDE list is that a new coordination directory is
  // materialised automatically. A marker trusted by existence alone would freeze the first
  // computed list and silently leave the new directory out of the checkout.
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    assert.equal(
      coneApply(cdir, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL }),
      false,
      'steady state should be a no-op',
    );
    // a sibling lands a brand-new top-level coordination tree
    mkdirSync(join(repo.root, 'seed', 'newcoord'), { recursive: true });
    writeFileSync(join(repo.root, 'seed', 'newcoord', 'thing.md'), '# new\n');
    repo.g(join(repo.root, 'seed'), 'add', '-A');
    repo.g(join(repo.root, 'seed'), 'commit', '-qm', 'add newcoord');
    repo.g(join(repo.root, 'seed'), 'push', '-q', 'origin', 'master');
    const cdir2 = coneWorktree(repo);
    assert.ok(
      existsSync(join(cdir2, 'newcoord/thing.md')),
      'a new top-level dir must be materialised, not frozen out by the marker',
    );
    // and the excluded trees are still excluded
    assert.ok(!existsSync(join(cdir2, 'backend/data/f0.json')));
  } finally {
    repo.cleanup();
  }
});

test('ensureSparseCheckout (top-level cone): a failed `set` leaves the checkout DENSE, never half-narrowed', () => {
  // A `sparse-checkout set --cone` that fails partway through could leave a checkout narrowed to
  // some subset of dirs but not the full want-list -- worse than doing nothing, because
  // coordination writes would then fail on a tree that silently lacks docs/ or wiki/.
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    const admin = repo.g(cdir, 'rev-parse', '--absolute-git-dir').trim();
    rmSync(join(admin, CONE_MARKER));
    const failSet = (d, args, opts) => {
      if (args[0] === 'sparse-checkout' && args[1] === 'set') throw new Error('set exploded');
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(
      coneApply(cdir, {
        excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
        _git: failSet,
      }),
      false,
    );
    // dense again: the coordination trees are all back
    for (const kept of ['docs/handoff/board.md', 'wiki/index.md', 'output/reports/r.md'])
      assert.ok(existsSync(join(cdir, kept)), `${kept} must survive a failed apply`);
    assert.ok(existsSync(join(cdir, 'backend/data/f0.json')), 'dense means dense');
    // no marker was left behind, so a later healthy call retries
    assert.ok(!existsSync(join(admin, CONE_MARKER)));
  } finally {
    repo.cleanup();
  }
});

test('ensureSparseCheckout (top-level cone): a dense checkout goes straight to the cone, never through a root-only state', () => {
  // plan 3808: the old `init --cone [--sparse-index]` then `set <dirs>` pair transited a dense
  // checkout through cone-mode-with-no-patterns -- which narrows to root-level files only -- for
  // the window between the two calls. A single `set --cone [--sparse-index] <dirs>` initializes
  // cone mode AND applies the patterns atomically, so that intermediate root-only state can no
  // longer exist. Prove both halves on the recorded argv, never on wall-clock timing: (1) exactly
  // one flavor of sparse-checkout invocation reaches git and it is never `init`, and (2) the argv
  // immediately preceding and following the real `set` call already shows/still shows docs/ present,
  // because a dense checkout carries docs/ from the start and the single `set` call is the only
  // state transition -- there is no separate call that could ever observe root-only.
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    const admin = repo.g(cdir, 'rev-parse', '--absolute-git-dir').trim();
    rmSync(join(admin, CONE_MARKER));
    // Force genuinely DENSE at entry -- the real incident's shape is dense -> cone, not
    // cone -> cone.
    repo.g(cdir, 'sparse-checkout', 'disable');
    assert.ok(
      existsSync(join(cdir, 'backend/data/f0.json')),
      'must be dense (app tree present) before the apply under test',
    );

    const calls = [];
    const docsPresenceAroundSet = [];
    const rec = (d, args, opts) => {
      calls.push(args);
      if (args[0] === 'sparse-checkout' && args[1] === 'set')
        docsPresenceAroundSet.push({ when: 'before', docs: existsSync(join(cdir, 'docs')) });
      const out = execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
      if (args[0] === 'sparse-checkout' && args[1] === 'set')
        docsPresenceAroundSet.push({ when: 'after', docs: existsSync(join(cdir, 'docs')) });
      return out;
    };

    assert.equal(coneApply(cdir, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL, _git: rec }), true);

    const sparseCalls = calls.filter((a) => a[0] === 'sparse-checkout');
    assert.ok(sparseCalls.length > 0, 'expected at least one sparse-checkout call');
    assert.equal(
      sparseCalls.filter((a) => a[1] === 'init').length,
      0,
      'no sparse-checkout call may be `init` -- the cone is applied by `set` alone',
    );
    // --sparse-index support is host-dependent: a supporting git applies in one `set` call, while
    // a git too old for it fails that call and falls back to a second `set --cone` -- both are
    // legitimate, single-flavor (`set`-only) applies, so assert on the SHAPE, not a hard count.
    assert.ok(
      sparseCalls.every((a) => a[1] === 'set'),
      'every sparse-checkout call must be `set` (init is never a separate step)',
    );

    // docs/ was already present going into the (only) `set` call, since the checkout was dense at
    // entry, and remains present after it -- there is no call boundary where it was ever absent.
    assert.ok(docsPresenceAroundSet.length > 0, 'expected the `set` call to be observed');
    for (const { when, docs } of docsPresenceAroundSet)
      assert.ok(docs, `docs/ must be present ${when} the sparse-checkout set call`);

    // and the end state is the cone: coordination trees materialised, app trees are not.
    for (const kept of ['docs/handoff/board.md', 'wiki/index.md', 'output/reports/r.md'])
      assert.ok(existsSync(join(cdir, kept)), `expected ${kept} to be materialised`);
    for (const dropped of ['backend/data/f0.json', 'frontend/src/c0.tsx'])
      assert.ok(!existsSync(join(cdir, dropped)), `expected ${dropped} NOT to be materialised`);
  } finally {
    repo.cleanup();
  }
});

test('forceCoordDense: a lock-contended `disable` is retried, not swallowed into a narrowed checkout', () => {
  // /gpt-review key 606a54. forceCoordDense runs inside the coord-write lock immediately after two
  // `set` attempts failed, so index-lock contention is the likeliest reason all three would fail
  // together -- and a bare `_git` swallowed that transient error, leaving the checkout narrowed,
  // which is exactly the state this function exists to prevent. Routing the disable through
  // gitWithLockRetry makes the fallback survive contention while keeping the swallow-on-real-
  // failure contract (a non-lock error is rethrown by the helper and caught here as before).
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    const admin = repo.g(cdir, 'rev-parse', '--absolute-git-dir').trim();
    rmSync(join(admin, CONE_MARKER));
    let disables = 0;
    const contended = (d, args, opts) => {
      // both cone attempts fail, driving execution into the dense fallback
      if (args[0] === 'sparse-checkout' && args[1] === 'set') throw new Error('set exploded');
      if (args[0] === 'sparse-checkout' && args[1] === 'disable' && disables++ === 0)
        throw new Error("fatal: Unable to create '.git/index.lock': File exists.");
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(
      coneApply(cdir, {
        excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL,
        _git: contended,
      }),
      false,
    );
    assert.ok(disables > 1, 'the contended disable must be retried, not swallowed after one try');
    // dense means dense: the coordination trees AND the excluded app trees are all back
    for (const kept of ['docs/handoff/board.md', 'wiki/index.md', 'output/reports/r.md'])
      assert.ok(existsSync(join(cdir, kept)), `${kept} must survive a contended dense fallback`);
    assert.ok(
      existsSync(join(cdir, 'backend/data/f0.json')),
      'a lock-contended disable must still reach DENSE, never leave the checkout narrowed',
    );
    assert.ok(!existsSync(join(admin, CONE_MARKER)));
  } finally {
    repo.cleanup();
  }
});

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

test('sparseConeDirs: a top-level exclude list is every top-level directory minus the excluded ones (the plan-3802 cone, unchanged)', () => {
  const repo = makeNestedConeRepo();
  try {
    const dirs = sparseConeDirs(repo.main, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL });
    const top = repo
      .g(repo.main, 'ls-tree', '--name-only', '-d', 'origin/master')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    assert.deepEqual(
      dirs,
      top.filter((d) => !COORD_CHECKOUT_EXCLUDED_TOP_LEVEL.includes(d)),
    );
    assert.ok(!dirs.some((d) => d.includes('/')), 'a top-level exclude never descends');
  } finally {
    repo.cleanup();
  }
});

test('sparseConeDirs: a NESTED exclude becomes the sibling set at every ancestor level', () => {
  const repo = makeNestedConeRepo();
  try {
    const dirs = sparseConeDirs(repo.main, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS });
    // Every non-ancestor top-level directory whole ...
    for (const whole of ['docs', 'frontend', 'wiki', 'output']) assert.ok(dirs.includes(whole));
    // ... the ancestors themselves NOT as a whole (that would drag the excluded path in) ...
    assert.ok(!dirs.includes('backend'));
    assert.ok(!dirs.includes('backend/data'));
    assert.ok(!dirs.includes('backend/data/data-pipeline'));
    for (const ex of PLAN_WORKTREE_EXCLUDED_PATHS) assert.ok(!dirs.includes(ex), ex);
    // ... and the siblings at each ancestor level instead.
    assert.ok(dirs.includes('backend/src'));
    assert.ok(dirs.includes('backend/data/other-study'));
    assert.ok(dirs.includes('backend/data/data-pipeline/observations'));
    // A trailing slash or a Windows separator on the exclude spells the same path.
    assert.deepEqual(
      sparseConeDirs(repo.main, {
        excludes: PLAN_WORKTREE_EXCLUDED_PATHS.map((p) => `${p.replace(/\//g, '\\')}/`),
      }),
      dirs,
    );
  } finally {
    repo.cleanup();
  }
});

test('sparseConeDirs: an EMPTY exclude list means DENSE (null), never a cone of every current top-level dir (plan 4071 review round 1, finding 31e460)', () => {
  const repo = makeNestedConeRepo();
  try {
    // Direct unit check: nothing to exclude -> no cone, not "every top-level dir happens to
    // be included".
    assert.equal(sparseConeDirs(repo.main, { excludes: [] }), null);
    // And the caller that actually cuts a worktree must never even ATTEMPT a
    // `sparse-checkout set` when handed an empty list -- a config-less repo's plan worktrees
    // stay fully dense, so a later rebase/merge adding a new top-level directory is never
    // silently left off an already-cut tree.
    const wt = join(repo.main, '.claude', 'worktrees', 'p-empty');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-empty',
      wt,
      'origin/master',
    );
    const calls = [];
    const spy = (d, args, opts) => {
      calls.push(args);
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: [], _git: spy }), false);
    assert.ok(
      !calls.some((a) => a[0] === 'sparse-checkout' && a[1] === 'set'),
      'an empty exclude list must never invoke sparse-checkout set',
    );
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] });
    // The worktree still populates fully -- dense, not stuck --no-checkout.
    repo.g(wt, 'checkout');
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
  } finally {
    repo.cleanup();
  }
});

test('ensurePlanSparseCheckout: an empty exclude list disables an ALREADY-sparse checkout back to dense (plan 4071 review round 2, keys 26b7de, 504c8b, 51f33d)', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-shrink');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-shrink',
      wt,
      'origin/master',
    );
    // Cut sparse first, as if the worktree config used to carry an exclusion list.
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true, 'precondition: the checkout starts sparse');
    // The exclusion list is now empty (e.g. coord.config.json's list was cleared) -- the tree
    // must actively become dense, not stay narrowed because sparseConeDirs returned null.
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: [] }), true);
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] }, 'cone disabled');
    assert.equal(planWorktreeIsSparse(wt), false);
    const admin = repo.g(wt, 'rev-parse', '--absolute-git-dir').trim();
    assert.ok(!existsSync(join(admin, PLAN_SPARSE_MARKER)), 'stale marker removed');
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'the previously excluded store is materialised',
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('ensurePlanSparseCheckout: an empty exclude list over an ALREADY-dense checkout makes no sparse-checkout git call at all', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-stay-dense');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-stay-dense',
      wt,
      'origin/master',
    );
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), false, 'precondition: never sparsified');
    const calls = [];
    const spy = (d, args, opts) => {
      calls.push(args);
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: [], _git: spy }), false);
    assert.ok(
      !calls.some((a) => a[0] === 'sparse-checkout'),
      'an already-dense checkout takes no sparse-checkout call of any kind',
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('ensurePlanSparseCheckout + widenPlanWorktree: the excluded folder stays off disk, ancestor files land, and widening is one call', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p1');
    mkdirSync(dirname(wt), { recursive: true });
    // The plan-3802 sequence cut-worktree.mjs uses for a sparse plan cut: create empty, narrow,
    // then populate -- the dense tree is never written and then deleted again.
    repo.g(repo.main, 'worktree', 'add', '--no-checkout', '-b', 'worktree-p1', wt, 'origin/master');
    assert.equal(planWorktreeIsSparse(wt), false, 'no marker before the cone is applied');
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true);
    for (const kept of [
      'package.json',
      'docs/INDEX.md',
      'frontend/src/c0.tsx',
      'backend/package.json',
      'backend/src/index.ts',
      'backend/data/README.md',
      'backend/data/other-study/rows.json',
      // The excluded folder's PARENT stays: its contract files and small siblings are on disk.
      'backend/data/data-pipeline/observations/o.jsonl',
    ])
      assert.ok(existsSync(join(wt, kept)), `expected ${kept} on disk`);
    assert.ok(
      !existsSync(join(wt, 'backend/data/data-pipeline/render-store')),
      'excluded store must be absent',
    );
    // Still fully in the index and the commit -- only which blobs reach disk changes.
    assert.match(
      repo.g(wt, 'ls-files', '-v', '--', 'backend/data/data-pipeline/render-store'),
      /^S backend\/data\/data-pipeline\/render-store\/r0\.json/m,
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
    // Steady state is a no-op; the marker carries the exact list and git's own list agrees.
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), false);
    const admin = repo.g(wt, 'rev-parse', '--absolute-git-dir').trim();
    assert.ok(existsSync(join(admin, PLAN_SPARSE_MARKER)));
    assert.deepEqual(readSparseState(wt), {
      enabled: true,
      dirs: sparseConeDirs(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, ref: 'HEAD' }),
    });
    // The marker is the POSITIVE identity: without it a sparse tree is "not one of ours" and is
    // left alone by the gates; the next apply re-writes it and it is ours again.
    rmSync(join(admin, PLAN_SPARSE_MARKER));
    assert.equal(planWorktreeIsSparse(wt), false, 'sparse but unmarked = not a plan worktree');
    assert.equal(widenPlanWorktree(wt), false, 'and never widened by a gate');
    assert.equal(
      ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      true,
      'the missing marker is re-written once',
    );
    assert.ok(existsSync(join(admin, PLAN_SPARSE_MARKER)));
    assert.equal(planWorktreeIsSparse(wt), true);
    // Widen: EVERYTHING materialises (a disable, not an add of the six paths -- a directory a
    // later merge brought in under an excluded ancestor comes in too), the config flips, the
    // worktree reads dense from here on.
    assert.equal(widenPlanWorktree(wt), true);
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/observations/o.jsonl')));
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] });
    assert.equal(planWorktreeIsSparse(wt), false);
    assert.ok(!existsSync(join(admin, PLAN_SPARSE_MARKER)));
    assert.equal(widenPlanWorktree(wt), false, 'idempotent: a dense worktree is a no-op');
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
    assert.equal(
      repo.g(wt, 'ls-files', '-v', '--', 'backend/data/data-pipeline/render-store').match(/^S /gm),
      null,
      'nothing is skip-worktree after a widen',
    );
  } finally {
    repo.cleanup();
  }
});

test('planWorktreeIsSparse recognises a marker from an EARLIER generation -- a PLAN_SPARSE_MARKER bump must not orphan worktrees already cut (plan 4110)', () => {
  // gpt-review keys angle-B / angle-C / claude-data-grounding. The marker is written under the
  // admin dir by NAME, and recognition used to test for exactly the CURRENT name -- so bumping
  // the marker (which a planWorktreeExcludedPaths config change requires) made every worktree
  // already on disk read dense, silently no-op its widen, and run the store-reading gates
  // against a tree with no stores. That breaks OTHER sessions' in-flight worktrees, not the one
  // landing the bump, so it is pinned here rather than left for the next bump to rediscover.
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-gen');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-gen',
      wt,
      'origin/master',
    );
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    const admin = repo.g(wt, 'rev-parse', '--absolute-git-dir').trim();
    assert.ok(existsSync(join(admin, PLAN_SPARSE_MARKER)));

    // Simulate a worktree cut under the PREVIOUS generation: rename the marker back to v1 and
    // leave git's own sparse config exactly as it is. This is the on-disk state of every
    // worktree cut before a bump lands.
    const older = join(admin, 'plan-sparse-v1');
    renameSync(join(admin, PLAN_SPARSE_MARKER), older);
    assert.notEqual(
      PLAN_SPARSE_MARKER,
      'plan-sparse-v1',
      'precondition: the constant has moved past v1',
    );
    assert.ok(!existsSync(join(admin, PLAN_SPARSE_MARKER)));

    assert.equal(
      planWorktreeIsSparse(wt),
      true,
      'an older-generation marker is still OUR sparse worktree',
    );
    assert.equal(
      widenPlanWorktree(wt),
      true,
      'and a gate can still widen it -- the silent no-op is what the bump used to cause',
    );
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] });
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'the heavy store actually materialised',
    );
    assert.ok(!existsSync(older), 'the widen clears whichever generation it found');
    assert.equal(widenPlanWorktree(wt), false, 'still idempotent once dense');
  } finally {
    repo.cleanup();
  }
});

test('ensurePlanSparseCheckout: a marker that cannot be written forces the cut DENSE -- no sparse-but-unmarked state exists', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-nomarker');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-nomarker',
      wt,
      'origin/master',
    );
    const unwritable = () => {
      throw new Error('EACCES: marker');
    };
    assert.equal(
      ensurePlanSparseCheckout(wt, {
        excludes: PLAN_WORKTREE_EXCLUDED_PATHS,
        _writeFileSync: unwritable,
      }),
      false,
    );
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] }, 'forced dense');
    assert.equal(planWorktreeIsSparse(wt), false);
    repo.g(wt, 'checkout');
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    // a later healthy call applies the cone and writes the marker
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    assert.equal(planWorktreeIsSparse(wt), true);
  } finally {
    repo.cleanup();
  }
});

test('readSparseState: git boolean spellings count, an inherited global setting does not', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-bool');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-bool',
      wt,
      'origin/master',
    );
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    repo.g(wt, 'config', '--worktree', 'core.sparseCheckout', 'yes');
    assert.equal(readSparseState(wt).enabled, true, '"yes" is true');
    repo.g(wt, 'config', '--worktree', 'core.sparseCheckout', '1');
    assert.equal(readSparseState(wt).enabled, true, '"1" is true');
    assert.equal(planWorktreeIsSparse(wt), true);
    repo.g(wt, 'config', '--worktree', 'core.sparseCheckout', 'true');
    // A DENSE worktree whose repo-level (shared) config says sparse is still dense: the read is
    // worktree-scoped, so the shared-config layer never masquerades as this worktree's state.
    const dense = join(repo.main, '.claude', 'worktrees', 'p-bool-dense');
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-p-bool-dense', dense, 'origin/master');
    assert.equal(readSparseState(dense).enabled, false);
    assert.equal(planWorktreeIsSparse(dense), false);
    assert.equal(widenPlanWorktree(dense), false);
  } finally {
    repo.cleanup();
  }
});

test('widenPlanWorktree / planWorktreeIsSparse: a dense plan worktree (no marker) is left alone', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'dense1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-dense1', wt, 'origin/master');
    assert.equal(planWorktreeIsSparse(wt), false);
    assert.equal(widenPlanWorktree(wt), false);
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    // A tree coned by anything other than the plan cut is NOT a plan worktree either.
    const cdir = coneWorktree(repo);
    assert.equal(planWorktreeIsSparse(cdir), false);
  } finally {
    repo.cleanup();
  }
});

test('sparseConeDirs: a nested ls-tree that fails yields NO cone (null), never a partial one', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'p-partial');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-p-partial',
      wt,
      'origin/master',
    );
    const flaky = (d, args, opts) => {
      // the root listing works; the descent into backend/ (an excluded path's ancestor) fails
      if (args[0] === 'ls-tree' && args.includes('--') && /^backend\//.test(args[args.length - 1]))
        throw new Error('transient: cannot read tree');
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(
      sparseConeDirs(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, ref: 'HEAD', _git: flaky }),
      null,
    );
    // ...so the plan cut's helper leaves the worktree dense instead of applying a cone that
    // would lack every backend/ sibling.
    assert.equal(
      ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, _git: flaky }),
      false,
    );
    assert.deepEqual(readSparseState(wt), { enabled: false, dirs: [] });
    repo.g(wt, 'checkout');
    assert.ok(existsSync(join(wt, 'backend/src/index.ts')));
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
  } finally {
    repo.cleanup();
  }
});

// ── plan 4020: narrowPlanWorktree / planNarrowBlockers -- the missing half of widenPlanWorktree ──

test('narrowPlanWorktree: a DENSE worktree that never carried a cone is narrowed -- stores leave disk, ancestor files stay, git status is clean', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-dense1');
    mkdirSync(dirname(wt), { recursive: true });
    // Plain `worktree add`, no `--no-checkout`, no cone applied -- a genuinely dense worktree,
    // the same shape as the existing "dense plan worktree (no marker)" test above.
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-dense1', wt, 'origin/master');
    assert.equal(planWorktreeIsSparse(wt), false, 'dense: no marker, no cone applied yet');
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));

    const result = narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS });
    assert.deepEqual(result, {
      narrowed: true,
      excluded: [...PLAN_WORKTREE_EXCLUDED_PATHS],
      untracked: [],
    });
    for (const ex of PLAN_WORKTREE_EXCLUDED_PATHS)
      assert.ok(!existsSync(join(wt, ex)), `expected ${ex} off disk after narrowing`);
    // The excluded folder's PARENT -- its contract files and small siblings -- stays on disk.
    for (const kept of [
      'backend/package.json',
      'backend/src/index.ts',
      'backend/data/README.md',
      'backend/data/other-study/rows.json',
      'backend/data/data-pipeline/observations/o.jsonl',
    ])
      assert.ok(existsSync(join(wt, kept)), `expected ${kept} to stay on disk`);
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: an ALREADY-sparse worktree is a no-op, mirroring widenPlanWorktree', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-sparse1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-narrow-sparse1',
      wt,
      'origin/master',
    );
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.equal(
      narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      false,
      'already sparse: nothing to do',
    );
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: REFUSES on an uncommitted modification under an excluded store, and changes nothing', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-dirty1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-dirty1', wt, 'origin/master');
    const dirty = join(wt, 'backend/data/data-pipeline/render-store/r0.json');
    writeFileSync(dirty, '{"edited":true}\n');
    assert.throws(
      () => narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      /REFUSED/,
    );
    // Unrecoverable if we get it wrong, so nothing may have moved: the store is still on disk,
    // the edit is still there, and the worktree still reads dense.
    assert.equal(readFileSync(dirty, 'utf8'), '{"edited":true}\n');
    assert.equal(planWorktreeIsSparse(wt), false);
    assert.match(repo.g(wt, 'status', '--porcelain').trim(), /render-store\/r0\.json/);
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: REFUSES on STAGED (not yet committed) content under an excluded store, and changes nothing', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-staged1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-staged1', wt, 'origin/master');
    const staged = join(wt, 'backend/data/data-pipeline/render-store/r1.json');
    writeFileSync(staged, '{"staged":true}\n');
    repo.g(wt, 'add', 'backend/data/data-pipeline/render-store/r1.json');
    assert.throws(
      () => narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      /REFUSED/,
    );
    assert.equal(readFileSync(staged, 'utf8'), '{"staged":true}\n');
    assert.equal(planWorktreeIsSparse(wt), false);
    assert.match(repo.g(wt, 'status', '--porcelain').trim(), /render-store\/r1\.json/);
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: an in-progress MERGE_HEAD blocks the narrow; removing it lets a retry succeed', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-merge1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-merge1', wt, 'origin/master');
    const admin = repo.g(wt, 'rev-parse', '--absolute-git-dir').trim();
    writeFileSync(join(admin, 'MERGE_HEAD'), `${repo.g(wt, 'rev-parse', 'HEAD').trim()}\n`);
    assert.throws(
      () => narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      /REFUSED/,
    );
    assert.equal(planWorktreeIsSparse(wt), false, 'nothing changed while MERGE_HEAD stood');
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    rmSync(join(admin, 'MERGE_HEAD'));
    assert.deepEqual(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), {
      narrowed: true,
      excluded: [...PLAN_WORKTREE_EXCLUDED_PATHS],
      untracked: [],
    });
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: untracked content under an excluded store does NOT block, and is named in the returned untracked array', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-untracked1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-untracked1', wt, 'origin/master');
    const scratch = join(wt, 'backend/data/data-pipeline/render-store/scratch.json');
    writeFileSync(scratch, '{"scratch":true}\n');
    const result = narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS });
    assert.equal(result.narrowed, true);
    assert.deepEqual(result.excluded, [...PLAN_WORKTREE_EXCLUDED_PATHS]);
    assert.deepEqual(result.untracked, ['backend/data/data-pipeline/render-store/scratch.json']);
    assert.equal(planWorktreeIsSparse(wt), true);
    // sparse-checkout does not manage untracked content, so nothing forces it off disk.
    assert.ok(existsSync(scratch), 'the untracked file survives the narrow');
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree round-trips with widenPlanWorktree: narrow, widen, narrow again all succeed', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-roundtrip1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-roundtrip1', wt, 'origin/master');
    assert.deepEqual(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), {
      narrowed: true,
      excluded: [...PLAN_WORKTREE_EXCLUDED_PATHS],
      untracked: [],
    });
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.equal(widenPlanWorktree(wt), true);
    assert.equal(planWorktreeIsSparse(wt), false);
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'the store is back on disk after widening',
    );
    assert.deepEqual(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), {
      narrowed: true,
      excluded: [...PLAN_WORKTREE_EXCLUDED_PATHS],
      untracked: [],
    });
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

// gpt-review cluster cba137/98e984/0ce9f3/a3f9ae/415ad8 (five finders, one root cause): the
// "already sparse" no-op must key on the cone git is ACTUALLY holding, not on the marker alone.
// A `sparse-checkout add` over a marked worktree leaves the marker matching and
// core.sparseCheckout enabled while a store sits back on disk -- and a narrow that answers
// "nothing to do" there is the exact silent-miss this plan exists to eliminate: the caller is
// told the stores are gone while 3.7 GB is still eating the allowance.
test('narrowPlanWorktree: a marked sparse worktree whose cone was widened by hand IS re-narrowed, not reported as a no-op', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-handcone1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-handcone1', wt, 'origin/master');
    assert.equal(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }).narrowed, true);
    assert.ok(!existsSync(join(wt, 'backend/data/data-pipeline/render-store')));
    // Hand-widen ONE store back into the cone. The marker still matches the list it was written
    // for and git still reads sparse, so the marker-only predicate says "already narrowed".
    repo.g(wt, 'sparse-checkout', 'add', 'backend/data/data-pipeline/render-store');
    assert.equal(planWorktreeIsSparse(wt), true, 'still marked + still sparse by config');
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'but the store is back on disk — the state the no-op must NOT accept',
    );
    assert.equal(
      narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }).narrowed,
      true,
      're-narrowed, not a phantom no-op',
    );
    assert.ok(!existsSync(join(wt, 'backend/data/data-pipeline/render-store')));
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
    // And a genuinely-correct cone is still the no-op the contract promises.
    assert.equal(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), false);
  } finally {
    repo.cleanup();
  }
});

// gpt-review round 2, cluster 75fe1f/556aa0/35e7e6/2cfba2/bb379d (five finders): round 1's fix
// still INFERRED the outcome from git's config ("sparse afterwards ⇒ it was already correct"),
// and ensureSparseCheckout has a failure path that touches neither the config nor the marker --
// a cone computation that yields nothing returns false having changed nothing at all. Over a
// hand-widened marked worktree that reads as "already narrowed" again, with the store still on
// disk. The post-condition must therefore be checked against the DISK, not against config.
test('narrowPlanWorktree: a cone that cannot be computed THROWS — it is never reported as an already-narrowed no-op', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-conefail1');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-conefail1', wt, 'origin/master');
    assert.equal(narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }).narrowed, true);
    // Hand-widen a store back in: marked, sparse by config, store on disk.
    repo.g(wt, 'sparse-checkout', 'add', 'backend/data/data-pipeline/render-store');
    assert.equal(planWorktreeIsSparse(wt), true);
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
    // Make the cone uncomputable: sparseConeDirs needs `ls-tree` to enumerate the ancestor's
    // children, and a null cone makes ensureSparseCheckout return false WITHOUT forcing dense
    // and WITHOUT clearing the marker -- the exact shape the inference got wrong.
    const failingGit = (dir, args, opts) => {
      if (args[0] === 'ls-tree') throw new Error('simulated ls-tree failure');
      return git(dir, args, opts);
    };
    assert.throws(
      () => narrowPlanWorktree(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, _git: failingGit }),
      /cone is NOT in place|could not be computed/i,
      'a failed apply must be loud, never a phantom no-op',
    );
    // And the store really is still there — the throw is telling the truth.
    assert.ok(existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')));
  } finally {
    repo.cleanup();
  }
});

// gpt-review round 2, cluster 2197b9/f50ea4/10a5ed/3b1e2d/d4dcb1: the main-checkout refusal
// compared paths with a bare resolve(), so any alias for the same directory -- a symlink is the
// portable example -- walked straight past a guard whose whole job is to keep a destructive
// operation off a checkout every session shares.
test('narrowPlanWorktree: the MAIN-checkout refusal survives an aliased (symlinked) path', (t) => {
  const repo = makeNestedConeRepo();
  try {
    const alias = join(dirname(repo.main), `alias-${basename(repo.main)}`);
    try {
      symlinkSync(repo.main, alias, 'dir');
    } catch (e) {
      // Creating a directory symlink needs privilege on Windows; the guard itself is not
      // platform-specific, only this way of building an alias for it is. ONLY the "this
      // environment will not let me make a symlink" errnos skip (/gpt-review round-3 keys
      // 0c2386, 1f8d3a) -- a catch-all would turn a genuine regression in the setup into a
      // silent pass, which on a guard against a destructive op is the worst outcome available.
      if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) throw e;
      t.skip(`cannot create a directory symlink in this environment (${e.code})`);
      return;
    }
    assert.throws(
      () => narrowPlanWorktree(alias, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      /main checkout/i,
    );
    assert.ok(existsSync(join(repo.main, 'backend/data/data-pipeline/render-store/r0.json')));
  } finally {
    repo.cleanup();
  }
});

// gpt-review 3239fa/e489c2: `--narrow --dir <path>` takes a directory from a caller that has no
// slug, and narrowPlanWorktree deliberately does NOT require the plan marker (it must work on a
// worktree cut dense by class). Those two together mean an unguarded call could narrow the MAIN
// checkout -- which plan 4020 names explicitly as OUT OF SCOPE ("the main checkout is shared by
// every session in that sandbox"). A linked worktree's admin dir differs from the common dir;
// the main checkout's does not, which is the whole discriminator.
test('narrowPlanWorktree: REFUSES the MAIN checkout — narrowing a shared checkout is out of scope', () => {
  const repo = makeNestedConeRepo();
  try {
    assert.throws(
      () => narrowPlanWorktree(repo.main, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }),
      /main checkout/i,
    );
    assert.ok(
      existsSync(join(repo.main, 'backend/data/data-pipeline/render-store/r0.json')),
      'the main checkout is untouched by the refusal',
    );
    assert.equal(readSparseState(repo.main).enabled, false);
  } finally {
    repo.cleanup();
  }
});

// plan 4071 review round 3 (findings f2e5cf/b33832): an EMPTY exclude list means DENSE is the
// wanted end state, not a cone -- sparseConeDirs legitimately returns null for it (see its own
// comment), and the postcondition used to assert `wantDirs` truthy unconditionally, so it threw
// on every attempt with an empty list -- including a genuine no-op on an already-dense worktree,
// which every non-vetapp checkout's core default (`planWorktreeExcludedPaths: []`) hits on every
// `--narrow`.
test('narrowPlanWorktree: an empty exclude list on an ALREADY-SPARSE worktree ends dense and reports success', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-empty-shrink');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-narrow-empty-shrink',
      wt,
      'origin/master',
    );
    assert.equal(ensurePlanSparseCheckout(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS }), true);
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true, 'precondition: starts sparse');
    assert.deepEqual(narrowPlanWorktree(wt, { excludes: [] }), {
      narrowed: true,
      excluded: [],
      untracked: [],
    });
    assert.equal(planWorktreeIsSparse(wt), false, 'now dense');
    assert.equal(readSparseState(wt).enabled, false);
    assert.ok(
      existsSync(join(wt, 'backend/data/data-pipeline/render-store/r0.json')),
      'the store is materialised back',
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('narrowPlanWorktree: an empty exclude list on an ALREADY-DENSE worktree is a no-op, not a throw', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'narrow-empty-dense');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(repo.main, 'worktree', 'add', '-b', 'worktree-narrow-empty-dense', wt, 'origin/master');
    assert.equal(planWorktreeIsSparse(wt), false, 'precondition: never sparsified');
    const calls = [];
    const spy = (d, args, opts) => {
      calls.push(args);
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.equal(narrowPlanWorktree(wt, { excludes: [], _git: spy }), false);
    assert.ok(
      !calls.some((a) => a[0] === 'sparse-checkout'),
      'an already-dense worktree with nothing to exclude takes no sparse-checkout call at all',
    );
    assert.equal(repo.g(wt, 'status', '--porcelain').trim(), '');
  } finally {
    repo.cleanup();
  }
});

// plan 4071 review round 3 (finding 5dbf97): `excludes` may be a one-shot iterable. A generator
// consumed twice on one call path (once by sparseConeDirs, again by ensureSparseCheckout's own
// empty-list check) would make the SECOND read see an exhausted iterable as empty and wrongly
// force an already-sparse checkout dense, even though the caller's real list was non-empty.
test('ensureSparseCheckout: a generator yielding a NON-EMPTY list applies the cone -- never forced dense', () => {
  const repo = makeNestedConeRepo();
  try {
    const wt = join(repo.main, '.claude', 'worktrees', 'ensure-sparse-generator');
    mkdirSync(dirname(wt), { recursive: true });
    repo.g(
      repo.main,
      'worktree',
      'add',
      '--no-checkout',
      '-b',
      'worktree-ensure-sparse-generator',
      wt,
      'origin/master',
    );
    function* excludesGen() {
      yield* PLAN_WORKTREE_EXCLUDED_PATHS;
    }
    assert.equal(
      ensurePlanSparseCheckout(wt, { excludes: excludesGen() }),
      true,
      'the cone was applied, not discarded as an empty list',
    );
    repo.g(wt, 'checkout');
    assert.equal(planWorktreeIsSparse(wt), true, 'sparse, never forced dense');
    assert.deepEqual(readSparseState(wt), {
      enabled: true,
      dirs: sparseConeDirs(wt, { excludes: PLAN_WORKTREE_EXCLUDED_PATHS, ref: 'HEAD' }),
    });
    for (const ex of PLAN_WORKTREE_EXCLUDED_PATHS)
      assert.ok(!existsSync(join(wt, ex)), `expected ${ex} off disk`);
  } finally {
    repo.cleanup();
  }
});

// ── plan 4087 T5: gitRaw drops the repo-selector vars, and the strip is total ─────────────────

// Behavioural proof of the gitRaw fix: before it, spawnEnv(env, GIT_NONINTERACTIVE_ENV) dropped no
// GIT_* names at all (CHILD_ENV_STRIP is empty), so an ambient GIT_DIR/GIT_WORK_TREE overrode the
// `-C mainDir` argument every coord git spawn passes. A git HOOK subprocess (this very suite is
// wired into pre-push) is exactly where that ambient value comes from -- see the top-of-file
// clear(process.env[...]) a few hundred lines up, which exists for the identical reason.
test('git()/gitRaw: an ambient GIT_DIR/GIT_WORK_TREE cannot redirect the -C target (plan 4087 T5)', () => {
  const repo = makeRepo();
  const foreign = makeRepo();
  try {
    withEnvVar({ GIT_DIR: join(foreign.dir, '.git'), GIT_WORK_TREE: foreign.dir }, () => {
      const gitDir = git(repo.dir, ['rev-parse', '--absolute-git-dir']).trim();
      assert.equal(
        gitDir.replaceAll('\\', '/'),
        join(repo.dir, '.git').replaceAll('\\', '/'),
        'an inherited GIT_DIR must not steer a -C <mainDir> git() call onto a different repo',
      );
    });
  } finally {
    repo.cleanup();
    foreign.cleanup();
  }
});

// The mirror image, and the reason gitRaw must not reach for gitIsolatedEnv()'s blanket GIT_*
// strip: drain-status.mjs's whole "never touches the caller's real index" guarantee depends on
// its own EXPLICIT `env: { GIT_INDEX_FILE: <scratch> }` reaching the child through this exact
// seam. A caller's deliberate opts.env must still win, only the AMBIENT copy must not survive.
test('git()/gitRaw: a caller-supplied repo-selector var in opts.env still reaches the child (plan 4087 T5)', () => {
  const repo = makeRepo();
  const foreign = makeRepo();
  try {
    const gitDir = git(repo.dir, ['rev-parse', '--absolute-git-dir'], {
      env: { GIT_DIR: join(foreign.dir, '.git') },
    }).trim();
    assert.equal(
      gitDir.replaceAll('\\', '/'),
      join(foreign.dir, '.git').replaceAll('\\', '/'),
      "a caller's own explicit env.GIT_DIR (drain-status.mjs's GIT_INDEX_FILE shape) must not be stripped",
    );
  } finally {
    repo.cleanup();
    foreign.cleanup();
  }
});

// plan 4087 T5 review fix (keys gheyjr/1qx8goa/y2bcmu): the actual real-world leak — a caller that
// builds its env by SPREADING process.env, exactly the shape move-plan.mjs / stamp-lib.mjs /
// drain-run.mjs / coord-edit.mjs used — re-supplies an ambient GIT_DIR on
// top of gitRepoIsolatedEnv's own base-strip. The two tests above alone did not catch this: the
// first passes NO opts.env at all, the second passes a hand-built object whose GIT_DIR value is
// never equal to the ambient one. This one sets the SAME value ambiently (via withEnvVar) AND
// copies it into opts.env via a process.env spread, so it fails on the pre-fix code (which applied
// gitRepoIsolatedEnv's settings unconditionally on top of its own strip) and passes only once the
// caller's env is filtered through stripInheritedRepoSelectors first.
test('git()/gitRaw: an ambient GIT_DIR copied into opts.env via `{ ...process.env, HUSKY: "0" }` cannot redirect the -C target (plan 4087 T5 review fix)', () => {
  const repo = makeRepo();
  const foreign = makeRepo();
  try {
    withEnvVar({ GIT_DIR: join(foreign.dir, '.git') }, () => {
      const callerEnv = { ...process.env, HUSKY: '0' }; // the real shape most callers of this seam use
      const gitDir = git(repo.dir, ['rev-parse', '--absolute-git-dir'], { env: callerEnv }).trim();
      assert.equal(
        gitDir.replaceAll('\\', '/'),
        join(repo.dir, '.git').replaceAll('\\', '/'),
        'a `{ ...process.env, HUSKY }`-shaped caller env must not carry an ambient GIT_DIR through',
      );
    });
  } finally {
    repo.cleanup();
    foreign.cleanup();
  }
});

// ── plan 4087 round-2 review (finding: env scrub misses lowercase/mixed-case keys on Windows) ──
// `stripInheritedRepoSelectors` is unit-tested directly (not just through git()/gitRaw) so the
// platform branch can be exercised as an injected PARAMETER per this repo's platform-as-parameter
// test rule, rather than depending on which OS actually runs the suite.
test('stripInheritedRepoSelectors: on win32, a differently-cased caller key matching the ambient value is still stripped', () => {
  withEnvVar({ GIT_DIR: 'C:/repo/.git' }, () => {
    const out = stripInheritedRepoSelectors(
      { Git_Dir: 'C:/repo/.git', HUSKY: '0' },
      { platform: 'win32' },
    );
    assert.equal(
      'Git_Dir' in out,
      false,
      'a mixed-case key whose value equals the ambient GIT_DIR must be stripped on win32',
    );
    assert.equal(out.HUSKY, '0', 'an unrelated key must survive untouched');
  });
});

test('stripInheritedRepoSelectors: on win32, a lowercase caller key matching the ambient value is still stripped', () => {
  withEnvVar({ GIT_WORK_TREE: 'C:/repo' }, () => {
    const out = stripInheritedRepoSelectors({ git_work_tree: 'C:/repo' }, { platform: 'win32' });
    assert.equal(
      'git_work_tree' in out,
      false,
      'an all-lowercase key whose value equals the ambient GIT_WORK_TREE must be stripped on win32',
    );
  });
});

test('stripInheritedRepoSelectors: on win32, a differently-cased key with a GENUINELY DIFFERENT value is kept (deliberate override, not an ambient copy)', () => {
  withEnvVar({ GIT_INDEX_FILE: 'C:/repo/.git/index' }, () => {
    const out = stripInheritedRepoSelectors(
      { Git_Index_File: 'C:/scratch/fresh-index' },
      { platform: 'win32' },
    );
    assert.equal(
      out.Git_Index_File,
      'C:/scratch/fresh-index',
      "a caller's deliberately different value must survive even when its key's case differs from the canonical name",
    );
  });
});

test('stripInheritedRepoSelectors: on POSIX (platform !== win32), a differently-cased key is NOT stripped — env names are case-sensitive there', () => {
  withEnvVar({ GIT_DIR: '/repo/.git' }, () => {
    const out = stripInheritedRepoSelectors(
      { Git_Dir: '/repo/.git', GIT_DIR: '/repo/.git' },
      { platform: 'linux' },
    );
    assert.equal(
      out.Git_Dir,
      '/repo/.git',
      'POSIX env names are case-sensitive -- a differently-cased key is a DIFFERENT variable and must survive',
    );
    assert.equal(
      'GIT_DIR' in out,
      false,
      'the exact-case match (the pre-existing POSIX behaviour) must still be stripped',
    );
  });
});

test('stripInheritedRepoSelectors: platform defaults to the real process.platform when omitted', () => {
  const out = stripInheritedRepoSelectors({ NOT_A_SELECTOR: '1' });
  assert.equal(out.NOT_A_SELECTOR, '1', 'an unrelated key is always kept regardless of platform');
});

// ── plan 4087 round-2 review (finding: archive naming duplicated) ────────────────────────────
test('coordOpJournalArchiveRegex: matches exactly what coordOpJournalDailyPath produces, for several dates', () => {
  const journalPath = 'C:/repo/.git/coord-op-journal.jsonl';
  const rx = coordOpJournalArchiveRegex(journalPath);
  for (const iso of ['2026-01-01', '2026-09-22', '2099-12-31']) {
    const dailyPath = coordOpJournalDailyPath(journalPath, {
      now: () => new Date(`${iso}T00:00:00.000Z`),
    });
    const dailyName = dailyPath.split(/[\\/]/).pop();
    assert.ok(
      rx.test(dailyName),
      `regex must match the writer's own output for ${iso}: ${dailyName}`,
    );
  }
  assert.equal(rx.test('coord-op-journal.jsonl'), false, 'the live file itself must not match');
  assert.equal(
    rx.test('coord-op-journal-not-a-date.jsonl'),
    false,
    'a malformed date must not match',
  );
});

// plan 4087 round-3 review (finding 3, key c69e0c): before this fix, a custom `--journal` path
// with no `.jsonl` extension round-tripped WRONG — coordOpJournalDailyPath appended the dated
// suffix with no extension (`${p}-${dated}`), but coordOpJournalArchiveRegex's old hand-rolled
// regex still required a trailing `.jsonl` unconditionally, so the writer's own archive name
// never matched the reader's pattern and a custom journal's archives were invisible to
// listArchiveJournalPaths. Both now derive from the SAME extension split, so they cannot
// disagree.
test('coordOpJournalArchiveRegex / coordOpJournalDailyPath: round-trip for a custom journal path with NO .jsonl extension', () => {
  const journalPath = 'C:/repo/.git/custom-journal';
  const rx = coordOpJournalArchiveRegex(journalPath);
  const dailyPath = coordOpJournalDailyPath(journalPath, {
    now: () => new Date('2026-09-22T00:00:00.000Z'),
  });
  const dailyName = dailyPath.split(/[\\/]/).pop();
  assert.equal(
    dailyName,
    'custom-journal-2026-09-22',
    "the writer's own dated suffix, no extension",
  );
  assert.ok(rx.test(dailyName), "the reader's regex must match what the writer actually produces");
  assert.equal(
    rx.test('custom-journal.jsonl'),
    false,
    'must not require an extension that was never there',
  );
});

// ── plan 4135: the sweep of the remaining unguarded coord-git spawns ───────────────────────────
//
// One ambient-GIT_DIR-override test per baseline GROUP (per the plan's Acceptance), against a
// REAL fixed call site rather than the seam function in isolation -- the same "prove it against
// production code, not a reimplementation" standard the plan-4087 gitRaw tests above set.

// Group (a) -- EXPLICIT -C, ambient can override it. git-safe.mjs is a thin CLI passthrough
// (`node scripts/coord/git-safe.mjs <git args>`, resolving its target via $GIT_SAFE_DIR or cwd)
// spawned as a REAL child process here, not imported -- it has no exported function to call
// directly. Before plan 4135 this spawn carried no `env` at all, so an ambient GIT_DIR (git
// exports this into every hook subprocess) silently overrode the explicit `-C <dir>` git-safe.mjs
// itself passes.
test('git-safe.mjs: an ambient GIT_DIR cannot redirect its explicit -C target (plan 4135, group a)', () => {
  const repo = makeRepo();
  const foreign = makeRepo();
  try {
    const scriptPath = join(import.meta.dirname, 'git-safe.mjs');
    const out = execFileSync(process.execPath, [scriptPath, 'rev-parse', '--absolute-git-dir'], {
      encoding: 'utf8',
      env: { ...process.env, GIT_SAFE_DIR: repo.dir, GIT_DIR: join(foreign.dir, '.git') },
    }).trim();
    assert.equal(
      out.replaceAll('\\', '/'),
      join(repo.dir, '.git').replaceAll('\\', '/'),
      'an inherited GIT_DIR must not steer git-safe.mjs off its own $GIT_SAFE_DIR target',
    );
  } finally {
    repo.cleanup();
    foreign.cleanup();
  }
});

// Group (a)'s "deliberate selector still wins" half, on the SEAM directly rather than a second
// fixed call site: none of the 17 files plan 4135 fixed exposes a per-call settings parameter a
// TEST can hand a repo-selector override through (git-safe.mjs's caller is a CLI argv, not a JS
// settings object) -- the plan's own fallback for exactly this case ("a test of that group's site
// plus one on the seam is acceptable"). This exercises the literal `gitRepoIsolatedEnv(extraEnv ||
// {})` shape both cloud-checkout-preflight.mjs's runGit and git-safe.mjs's spawn now use.
test('gitRepoIsolatedEnv(extraEnv || {}): the exact composition shape the plan-4135 fix sites use -- a caller-supplied repo-selector setting still wins over cwd, while the AMBIENT copy is stripped (plan 4135, group a seam)', async () => {
  const { gitRepoIsolatedEnv } = await import('./child-env.mjs');
  const repo = makeRepo();
  const foreign = makeRepo();
  const deliberate = makeRepo();
  try {
    withEnvVar({ GIT_DIR: join(foreign.dir, '.git') }, () => {
      const extraEnv = { GIT_DIR: join(deliberate.dir, '.git') }; // the caller's own explicit choice
      const out = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
        encoding: 'utf8',
        cwd: repo.dir,
        env: gitRepoIsolatedEnv(extraEnv),
      }).trim();
      assert.equal(
        out.replaceAll('\\', '/'),
        join(deliberate.dir, '.git').replaceAll('\\', '/'),
        "the caller's own deliberate extraEnv.GIT_DIR must win over both cwd and the ambient copy",
      );
    });
  } finally {
    repo.cleanup();
    foreign.cleanup();
    deliberate.cleanup();
  }
});

// Group (b) -- NO -C, relies on cwd. board-write-gate.mjs's loadCorpusView(dir, planRels) is the
// plan's own named example: a cwd-scoped `git ls-files` with no `-C`, so before plan 4135 an
// ambient GIT_DIR silently substituted a DIFFERENT repository's tracked-plan corpus for `dir`'s
// own. `repo` and `foreign` each carry a plan at a DIFFERENT id and status, so a steered read is
// externally observable (the wrong id present, the right one missing) rather than merely "some
// git call ran against the wrong cwd".
test("board-write-gate.loadCorpusView: an ambient GIT_DIR cannot redirect the cwd-based 'git ls-files' read (plan 4135, group b)", async () => {
  const { loadCorpusView } = await import('./board-write-gate.mjs');
  const repo = makeRepo();
  const foreign = makeRepo();
  try {
    mkdirSync(join(repo.dir, 'docs/superpowers/plans/ready'), { recursive: true });
    writeFileSync(join(repo.dir, 'docs/superpowers/plans/ready/9001-Test-repo.md'), 'x\n');
    repo.g('add', '.');
    repo.g('commit', '-qm', 'repo plan');

    mkdirSync(join(foreign.dir, 'docs/superpowers/plans/in-progress'), { recursive: true });
    writeFileSync(
      join(foreign.dir, 'docs/superpowers/plans/in-progress/9002-Test-foreign.md'),
      'x\n',
    );
    foreign.g('add', '.');
    foreign.g('commit', '-qm', 'foreign plan');

    withEnvVar({ GIT_DIR: join(foreign.dir, '.git') }, () => {
      const view = loadCorpusView(ioFromDir(repo.dir), []);
      assert.equal(
        view.statusOf('9001'),
        'ready',
        "loadCorpusView must read repo's OWN tracked plan corpus, not the ambient GIT_DIR's",
      );
      assert.equal(
        view.statusOf('9002'),
        null,
        "the foreign repo's plan must not leak in through an ambient GIT_DIR",
      );
    });
  } finally {
    repo.cleanup();
    foreign.cleanup();
  }
});

// ── plan 4087 T5: the coord-git spawn seam is total ────────────────────────────────────────────
//
// Not a test of gitRaw/isMainCheckout alone: an ENUMERATION over every `execFileSync('git', …)` /
// `spawnSync('git', …)` shape found by SOURCE-SCANNING scripts/coord/**/*.mjs (excluding test
// files), so a NEW unguarded spawn added anywhere under this tree later fails THIS test, not just
// a test of the two functions the plan-4087 ledger named.
//
// A hit is accepted three ways: (1) SAFE — gitRepoIsolatedEnv(...)/gitIsolatedEnv(...) appears in
// the same call's option object, i.e. the repo-selector strip (or the stronger blanket GIT_* strip)
// actually runs; (2) WAIVED — an inline `// coord-git-repo-selector-waiver: <reason>` comment rides
// near the call, for a spawn some future author judges genuinely safe without the seam; (3) BASELINE
// — a closed, explicitly-reasoned list below of spawns that predate this test and share the exact
// defect class this plan's two ledger lines retire, but sit in files OUTSIDE plan 4087 T5's file
// allowlist (`## SCOPE` in the T5 dispatch), so fixing them here would be scope creep on the
// highest-risk file in the whole coordination spine. Anything not in one of the three buckets fails,
// naming its file and line.
//
// BASELINE is a per-FILE COUNT, not a file:line pin. The first version pinned lines, and the first
// land to meet a concurrent sibling proved why that is wrong: another session edited build-index.mjs,
// its baselined spawn moved lines, and this test went red on THEIR change -- in every session that
// touched any of ~15 unrelated files, forever. A count survives line moves and still fails the one
// thing it exists to catch: a file gaining a NEW unguarded spawn (count above baseline). A file that
// sheds one (fixed, or deleted) passes; lower its number when you notice, and plan 4135 drives every
// entry to zero.
const COORD_DIR = import.meta.dirname;
const GIT_SPAWN_RX = /\b(?:execFileSync|spawnSync)\(\s*['"]git['"]/g;
const SEAM_MARKERS = ['gitRepoIsolatedEnv(', 'gitIsolatedEnv('];
const WAIVER_MARKER = 'coord-git-repo-selector-waiver:';

// file -> number of unguarded spawns. Plan 4135 (2026-09-23) drove this to EMPTY: every
// baselined site now routes through gitRepoIsolatedEnv() (board-write-gate.mjs /
// build-index.mjs / cloud-checkout-preflight.mjs / ensure-coord-reroute.mjs / git-safe.mjs /
// land-lib.mjs / retired filename lint / lint-index-brevity.mjs /
// lint-plan-index.mjs / lint-stale-blocked.mjs / move-to-coord.mjs / pre-rebase-main-guard.mjs
// / queue-heartbeat-ref.mjs / review-diff-scope.mjs / session-priority.mjs /
// sweep-deferred-worktrees.mjs / check-coordination-branch.mjs, the last with
// gitRepoIsolatedEnv(hookIndexSetting()) -- see that file's comment on hookIndexSetting for why
// its pre-commit-hook sites need the extra re-admission), and the compute-push-diff.mjs false
// positive was retired by rewording its comment so the scan no longer matches prose. The object
// stays `{}`, not deleted: the machinery exists to catch the NEXT unguarded spawn, not to hold a
// permanent exemption list.
const BASELINE_UNGUARDED_SPAWNS = {};

function listCoordModuleFiles(root) {
  const out = [];
  for (const rel of readdirSync(root, { recursive: true })) {
    const relPosix = rel.replaceAll('\\', '/');
    if (!relPosix.endsWith('.mjs')) continue;
    if (relPosix.endsWith('.test.mjs')) continue;
    out.push(relPosix);
  }
  return out.sort();
}

test('every git spawn under scripts/coord/**/*.mjs goes through the repo-isolated seam, is waived, or is a named baseline entry (plan 4087 T5)', () => {
  const files = listCoordModuleFiles(COORD_DIR);
  assert.ok(
    files.length > 20,
    `sanity: expected many .mjs files under scripts/coord/, found ${files.length}`,
  );
  assert.ok(
    files.includes('coord-git.mjs') && files.includes('check-coordination-branch.mjs'),
    'sanity: the enumeration must actually reach the two files this plan fixed',
  );

  const failures = [];
  const unguardedByFile = {};
  const seenSafeOrWaived = []; // for the "the test actually exercises something" sanity check below

  for (const rel of files) {
    const abs = join(COORD_DIR, rel);
    const src = readFileSync(abs, 'utf8');
    let m;
    GIT_SPAWN_RX.lastIndex = 0;
    while ((m = GIT_SPAWN_RX.exec(src))) {
      const idx = m.index;
      const line = src.slice(0, idx).split('\n').length;
      const windowBefore = src.slice(Math.max(0, idx - 400), idx);
      const windowAfter = src.slice(idx, Math.min(src.length, idx + 600));
      const window = windowBefore + windowAfter;
      const isSafe = SEAM_MARKERS.some((mk) => windowAfter.includes(mk));
      const isWaived = window.includes(WAIVER_MARKER);
      const key = `${rel}:${line}`;
      if (isSafe || isWaived) {
        seenSafeOrWaived.push(key);
        continue;
      }
      unguardedByFile[rel] = (unguardedByFile[rel] || []).concat(key);
    }
  }

  for (const [rel, keys] of Object.entries(unguardedByFile)) {
    const allowed = BASELINE_UNGUARDED_SPAWNS[rel] ?? 0;
    if (keys.length <= allowed) continue;
    failures.push(
      `${rel} has ${keys.length} unguarded 'git' spawn(s) (${keys.join(', ')}), baseline allows ${allowed} -- ` +
        `a NEW spawn with no gitRepoIsolatedEnv()/gitIsolatedEnv() in its call and no ${WAIVER_MARKER} ` +
        'waiver. An ambient GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR can redirect it to the wrong repository -- ' +
        'see scripts/coord/child-env.mjs gitRepoIsolatedEnv() and coord-git.mjs gitRaw() for the fix shape.',
    );
  }

  assert.ok(
    seenSafeOrWaived.some((k) => k.startsWith('coord-git.mjs:')),
    'sanity: the scan must find at least one SAFE match in coord-git.mjs (gitRaw/resolveMain) -- ' +
      'a zero-hit scan here would mean the regex or window logic silently stopped matching real code',
  );
  assert.ok(
    seenSafeOrWaived.some((k) => k.startsWith('check-coordination-branch.mjs:')),
    'sanity: the scan must find at least one SAFE match in check-coordination-branch.mjs (isMainCheckout)',
  );

  assert.deepEqual(
    failures,
    [],
    `${failures.length} unguarded coord git spawn(s) found:\n  ${failures.join('\n  ')}`,
  );
});

// ── plan 4249 T1: push discipline — capped jittered backoff + verify-after-push ────────────────
// Every timing assertion below runs on an INJECTED sleep / random (the ambient-load rule): the
// schedule is asserted as numbers handed to a recorder, never as elapsed wall time.
const nonFfSignal = () => Object.assign(new Error('non-ff'), { nonFastForward: true });

test('plan 4249 T1: pushRetryDelayMs grows, jitters inside [exp/2, exp), and caps — worst case pinned', () => {
  assert.deepEqual({ ...PUSH_RETRY_BACKOFF }, { base: 200, cap: 1000 });
  const gaps = [0, 1, 2, 3, 4, 7];
  const low = gaps.map((g) => pushRetryDelayMs(g, { random: () => 0 }));
  const high = gaps.map((g) => pushRetryDelayMs(g, { random: () => 0.999999 }));
  assert.deepEqual(
    low,
    [100, 200, 400, 500, 500, 500],
    'floor of each gap: exp/2, growing then capped',
  );
  assert.deepEqual(
    high,
    [199, 399, 799, 999, 999, 999],
    'ceiling of each gap: just under exp, capped',
  );
  assert.notEqual(
    pushRetryDelayMs(2, { random: () => 0.1 }),
    pushRetryDelayMs(2, { random: () => 0.9 }),
    'jittered: the same gap draws different waits',
  );
  const worst = (n) =>
    Array.from({ length: n }, (_, g) => pushRetryDelayMs(g, { random: () => 0.999999 })).reduce(
      (a, b) => a + b,
      0,
    );
  assert.ok(worst(4) <= 2400, `withRetry's 4 gaps must stay ≤ 2.4 s (got ${worst(4)})`);
});

test('plan 4249 T1: withRetry sleeps BETWEEN attempts only, before re-running the producer', async () => {
  const events = [];
  await assert.rejects(
    () =>
      withRetry(
        () => events.push('produce'),
        () => {
          events.push('push');
          throw nonFfSignal();
        },
        { max: 4, sleep: (ms) => events.push(`sleep:${ms}`), delayMs: (gap) => 1000 + gap },
      ),
    /after 4 attempts/,
  );
  assert.deepEqual(events, [
    'produce',
    'push',
    'sleep:1000',
    'produce',
    'push',
    'sleep:1001',
    'produce',
    'push',
    'sleep:1002',
    'produce',
    'push',
  ]);
  const sleeps = [];
  await withRetry(
    () => 'p',
    (x) => x,
    { sleep: (ms) => sleeps.push(ms) },
  );
  assert.deepEqual(sleeps, [], 'a first-try success never waits');
});

test('plan 4249 T1: withRetry defaults to the shared schedule and stays synchronous (its loop never yields)', () => {
  const sleeps = [];
  let pushes = 0;
  const p = withRetry(
    () => 'p',
    () => {
      if (pushes++ < 2) throw nonFfSignal();
      return 'ok';
    },
    { sleep: (ms) => sleeps.push(ms) },
  );
  // Checked BEFORE awaiting: the whole retry loop already ran inside the call, so a caller's
  // synchronous critical section spans every attempt.
  assert.equal(pushes, 3, 'all three attempts ran synchronously inside the call');
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps[0] >= 100 && sleeps[0] < 200, `gap 0 in [100,200): ${sleeps[0]}`);
  assert.ok(sleeps[1] >= 200 && sleeps[1] < 400, `gap 1 in [200,400): ${sleeps[1]}`);
  return p;
});

test('gitExec isolates every repository selector and uses the shared maxBuffer', async (t) => {
  const cp = (await import('node:child_process')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { gitExec, GIT_REPO_SELECTOR_VARS, GIT_MAXBUFFER } = await import('./child-env.mjs');
  const prior = { ...process.env };
  const original = cp.execFileSync;
  t.after(() => {
    cp.execFileSync = original;
    syncBuiltinESMExports();
    for (const name of GIT_REPO_SELECTOR_VARS) {
      if (Object.hasOwn(prior, name)) process.env[name] = prior[name];
      else delete process.env[name];
    }
  });
  for (const name of GIT_REPO_SELECTOR_VARS) process.env[name] = 'foreign';
  cp.execFileSync = (bin, args, opts) => {
    assert.equal(bin, 'git');
    assert.deepEqual(args, ['-C', '/repo', 'status']);
    for (const name of GIT_REPO_SELECTOR_VARS) assert.equal(opts.env[name], undefined, name);
    assert.equal(opts.maxBuffer, 512 * 1024 * 1024);
    assert.equal(opts.maxBuffer, GIT_MAXBUFFER);
    assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(opts.env.GCM_INTERACTIVE, 'never');
    return 'output';
  };
  syncBuiltinESMExports();
  assert.equal(gitExec('/repo', ['status'], { nonInteractive: true }), 'output');
});

test('gitSpawn returns a non-zero status without throwing and omits -C for null', async (t) => {
  const cp = (await import('node:child_process')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const { gitSpawn, GIT_REPO_SELECTOR_VARS, GIT_MAXBUFFER } = await import('./child-env.mjs');
  const prior = { ...process.env };
  const original = cp.spawnSync;
  t.after(() => {
    cp.spawnSync = original;
    syncBuiltinESMExports();
    for (const name of GIT_REPO_SELECTOR_VARS) {
      if (Object.hasOwn(prior, name)) process.env[name] = prior[name];
      else delete process.env[name];
    }
  });
  for (const name of GIT_REPO_SELECTOR_VARS) process.env[name] = 'foreign';
  const result = { status: 1, stdout: '', stderr: 'rejected' };
  cp.spawnSync = (bin, args, opts) => {
    assert.equal(bin, 'git');
    assert.deepEqual(args, ['status']);
    for (const name of GIT_REPO_SELECTOR_VARS) assert.equal(opts.env[name], undefined, name);
    assert.equal(opts.maxBuffer, 512 * 1024 * 1024);
    assert.equal(opts.maxBuffer, GIT_MAXBUFFER);
    assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(opts.env.GCM_INTERACTIVE, 'never');
    return result;
  };
  syncBuiltinESMExports();
  assert.equal(gitSpawn(null, ['status'], { nonInteractive: true }), result);
});

test('publishToMaster: formats merged candidate bytes while leaving ignored content and checkout untouched', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    seedTracked(dir, '.prettierrc', '{"singleQuote":true}\n');
    seedTracked(dir, '.prettierignore', 'ignored.js\n');
    const before = treeSnapshot(dir);
    const result = publishToMaster({
      repoDir: dir,
      base: pubHeadOf(dir),
      changes: { 'code.js': 'const x="hi";\n', 'ignored.js': 'const x="hi";\n' },
      message: 'test: formatting transform',
      tool: 'unit-format',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.formatted, ['code.js']);
    const read = (path) =>
      execFileSync('git', ['--git-dir', origin, 'show', `master:${path}`], { encoding: 'utf8' });
    assert.equal(read('code.js'), "const x = 'hi';\n");
    assert.equal(read('ignored.js'), 'const x="hi";\n');
    assert.deepEqual(treeSnapshot(dir), before);
  } finally {
    cleanup();
  }
});

test('master publication fences plan projections using the current tip config, with an explicit repair escape', () => {
  for (const authority of [false, true]) {
    const { dir, origin, cleanup } = makeBareOrigin();
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    try {
      writeFileSync(
        join(dir, 'coord.config.json'),
        JSON.stringify({
          handoffDir: 'docs/handoff',
          planStore: authority ? { authority: 'coord/plans' } : {},
        }),
      );
      g('add', 'coord.config.json');
      g('commit', '-qm', 'policy');
      g('push', '-q', 'origin', 'master');
      // Stale disk policy must not bypass the policy stored at the publish tip.
      writeFileSync(join(dir, 'coord.config.json'), '{}');
      for (const path of ['docs/superpowers/plans/ready/x.md', 'docs/handoff/board.md']) {
        const options = {
          message: 'fixture',
          tool: 'fixture',
          mutate: () => ({ [path]: '# Fixture\n' }),
        };
        if (authority) {
          assert.throws(() => coordWrite(dir, options), /frozen.*edit-plan \/ move-plan \/ board/);
          assert.throws(
            () =>
              publishToMaster({
                repoDir: dir,
                changes: { [path]: '# Fixture\n' },
                base: originTip(origin),
                message: 'fixture',
                tool: 'fixture',
              }),
            /frozen.*edit-plan/,
          );
        } else coordWrite(dir, options);
        coordWrite(dir, { ...options, allowPlanProjection: true });
        assert.equal(originShow(origin, path), '# Fixture\n');
      }
      for (const path of [
        'wiki/fixture.md',
        'docs/runbooks/fixture.md',
        'docs/handoff/sessions/fixture.md',
      ]) {
        coordWrite(dir, {
          message: 'support',
          tool: 'fixture',
          mutate: () => ({ [path]: '# Support\n' }),
        });
        assert.equal(originShow(origin, path), '# Support\n');
      }
    } finally {
      cleanup();
    }
  }
});

test('publishToRef fences final master changes and mutate output only under authority', () => {
  for (const authority of [true, false]) {
    const { dir, origin, cleanup } = makeBareOrigin();
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    try {
      writeFileSync(
        join(dir, 'coord.config.json'),
        JSON.stringify({
          planStore: authority ? { authority: 'coord/plans' } : {},
        }),
      );
      g('add', 'coord.config.json');
      g('commit', '-qm', 'policy');
      g('push', '-q', 'origin', 'master');
      g('push', '-q', 'origin', 'master:refs/heads/coord/plans');
      for (const viaMutate of [false, true]) {
        const path = `docs/superpowers/plans/ready/${viaMutate}.md`;
        const options = {
          repoDir: dir,
          ref: 'master',
          base: originTip(origin),
          message: 'fixture',
          tool: 'fixture',
          ...(viaMutate
            ? { mutate: () => ({ [path]: '# Fixture\n' }) }
            : { changes: { [path]: '# Fixture\n' } }),
        };
        if (authority) assert.throws(() => publishToRef(options), /frozen.*edit-plan/);
        else assert.equal(publishToRef(options).ok, true);
        assert.equal(publishToRef({ ...options, allowPlanProjection: true }).ok, true);
        assert.equal(publishToRef({ ...options, ref: 'coord/plans' }).ok, true);
      }
    } finally {
      cleanup();
    }
  }
});

for (const [name, config, paths] of [
  ['trailing handoff slash', { handoffDir: 'docs/handoff/' }, [['docs/handoff/board.md', true]]],
  [
    'default lanes',
    {},
    [
      ['docs/superpowers/plans/not-a-lane/x.md', false],
      ['docs/superpowers/plans/ready/x.md', true],
    ],
  ],
])
  test(`master projection classifier normalizes ${name}`, () => {
    const { dir, origin, cleanup } = makeBareOrigin();
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    try {
      writeFileSync(
        join(dir, 'coord.config.json'),
        JSON.stringify({
          ...config,
          planStore: { authority: 'coord/plans' },
        }),
      );
      g('add', 'coord.config.json');
      g('commit', '-qm', 'policy');
      g('push', '-q', 'origin', 'master');
      for (const [path, frozen] of paths) {
        const publish = () =>
          publishToMaster({
            repoDir: dir,
            base: originTip(origin),
            changes: { [path]: '# Fixture\n' },
            tool: 'fixture',
            message: 'fixture',
          });
        if (frozen) assert.throws(publish, /frozen.*edit-plan/);
        else assert.equal(publish().ok, true);
      }
    } finally {
      cleanup();
    }
  });

test('5489: stale live-holder reproduction, non-empty protection and dead-lock removal', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    for (const [contents, probe, reason] of [
      [
        '',
        () => ({ live: true, detail: '123 git checkout' }),
        'live-git-process: 123 git checkout',
      ],
      ['index being written', () => ({ live: false }), 'lock-non-empty'],
    ]) {
      writeFileSync(lock, contents);
      ageFile(lock, 60_000);
      const result = clearStaleIndexLockDetailed(r.dir, { probe });
      assert.equal(result.outcome, 'held');
      assert.equal(result.reason, reason);
      assert.equal(result.removed, false);
      assert.equal(waitForIndexLock(r.dir, { probe, attempts: 1, delayMs: 1 }), false);
      assert.equal(existsSync(lock), true);
    }
    for (const probe of [
      () => ({ live: false }),
      () => {
        throw new Error('unavailable');
      },
      () => ({ live: 'yes' }),
      () => ({ live: true, detail: 12 }),
    ]) {
      writeFileSync(lock, '');
      ageFile(lock, 60_000);
      assert.equal(clearStaleIndexLockDetailed(r.dir, { probe }).outcome, 'removed');
    }
    writeFileSync(lock, 'bytes');
    assert.equal(
      clearStaleIndexLockDetailed(r.dir, {
        probe: () => {
          throw new Error('fresh');
        },
      }).outcome,
      'fresh',
    );
  } finally {
    r.cleanup();
  }
});

test('5489: worktree sweep carries held and its reason', () => {
  const r = makeRepo();
  try {
    const lock = plantFakeWorktreeLock(r.dir, 'held', 60_000);
    const [result] = sweepWorktreeIndexLocks(r.dir, {
      probe: () => ({ live: true, detail: '42 git add' }),
    });
    assert.equal(result.outcome, 'held');
    assert.equal(result.reason, 'live-git-process: 42 git add');
    assert.equal(existsSync(lock), true);
  } finally {
    r.cleanup();
  }
});

test('5489: process probes parse both platforms and exclude ancestors and daemons', () => {
  for (const platform of ['linux', 'win32']) {
    const rows = [
      [process.pid, 991001, 'node tests'],
      [991001, 991002, 'git push'],
      [991002, 0, 'git checkout'],
      [991003, 0, 'git fsmonitor--daemon'],
      [991004, 0, 'git-credential-manager get'],
      [991005, 0, 'git daemon'],
      [991006, 0, 'git maintenance run'],
    ];
    let holder = false;
    const probe = defaultGitProcessProbe({
      platform,
      exec: (cmd, args) => {
        assert.equal(cmd, platform === 'win32' ? 'powershell' : 'ps');
        assert.ok(args.includes(platform === 'win32' ? '-NoProfile' : 'pid,ppid,args'));
        const table = holder
          ? [
              ...rows,
              [
                991007,
                0,
                platform === 'win32'
                  ? '"C:\\Git\\git-remote-https.exe" origin'
                  : '/usr/bin/git-remote-https origin',
              ],
            ]
          : rows;
        return platform === 'win32'
          ? JSON.stringify(
              table.map(([ProcessId, ParentProcessId, CommandLine]) => ({
                ProcessId,
                ParentProcessId,
                CommandLine,
              })),
            )
          : table.map((row) => row.join(' ')).join('\n');
      },
    });
    assert.deepEqual(probe(), { live: false });
    holder = true;
    assert.equal(probe().live, true);
    assert.match(probe().detail, /991007/);
  }
});

test('5489: process probe scopes cwd to the checkout and lock repository', () => {
  const r = makeRepo();
  try {
    const context = {
      dir: join(r.dir, 'linked'),
      lockPath: join(r.dir, '.git/worktrees/w/index.lock'),
    };
    mkdirSync(context.dir);
    for (const [cwd, code, live] of [
      [r.dir + '-unrelated', null, false],
      [join(context.dir, 'nested'), null, true],
      [join(r.dir, 'main-subdir'), null, true],
      [null, 'EACCES', true],
      [null, 'ENOSYS', true],
      [null, 'ENOENT', false],
      [null, 'ESRCH', false],
    ]) {
      const probe = defaultGitProcessProbe({
        platform: 'linux',
        readEnviron: () => '',
        procExists: (path) => path === '/proc',
        exec: () => '991007 0 /usr/bin/git status',
        readCwd: (pid) => {
          assert.equal(pid, 991007);
          if (code) throw Object.assign(new Error(code), { code });
          return cwd;
        },
      });
      assert.equal(probe(context).live, live, code || cwd);
    }
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, '');
    ageFile(lock, 60_000);
    assert.equal(
      clearStaleIndexLockDetailed(r.dir, {
        probe: (context) => {
          assert.deepEqual(context, { dir: r.dir, lockPath: lock });
          return { live: false };
        },
      }).outcome,
      'removed',
    );
  } finally {
    r.cleanup();
  }
});

test('5489: fresh and non-empty paths never run a process probe', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    let calls = 0;
    const probe = () => {
      calls++;
      return { live: false };
    };
    writeFileSync(lock, '');
    assert.equal(clearStaleIndexLockDetailed(r.dir, { probe }).outcome, 'fresh');
    writeFileSync(lock, 'writing');
    ageFile(lock, 60_000);
    assert.equal(clearStaleIndexLockDetailed(r.dir, { probe }).outcome, 'held');
    assert.equal(calls, 0);
  } finally {
    r.cleanup();
  }
});

test('5489 R2: external linked checkout and explicit argument targets retain live locks', () => {
  const r = makeRepo();
  const outside = makeRepo();
  try {
    const lockPath = plantFakeWorktreeLock(r.dir, 'external', 60000);
    writeFileSync(join(dirname(lockPath), 'gitdir'), join(outside.dir, '.git'));
    for (const args of [
      'git add file',
      `git -C ${outside.dir} add file`,
      `git --git-dir=${dirname(lockPath)} add file`,
    ]) {
      const probe = defaultGitProcessProbe({
        platform: 'linux',
        readEnviron: () => '',
        exec: () => `991007 0 ${args}`,
        readCwd: () => (args === 'git add file' ? outside.dir : '/unrelated'),
      });
      for (const dir of [r.dir, dirname(lockPath)])
        assert.equal(probe({ dir, lockPath }).live, true, args);
    }
  } finally {
    r.cleanup();
    outside.cleanup();
  }
});

for (const args of [
  'git add scripts/git-maintenance-guard.mjs',
  'git commit -m "credential-helper maintenance fsmonitor--daemon"',
  'git -C /fixture credential get',
  'git-daemon --reuseaddr',
]) {
  test(`5489 R2: exclusions use command identity: ${args}`, () => {
    const probe = defaultGitProcessProbe({
      platform: 'linux',
      readEnviron: () => '',
      exec: () => `991007 0 ${args}`,
    });
    assert.equal(probe().live, !args.includes('credential get') && !args.startsWith('git-daemon'));
  });
}

test('5489 R2: sweep probes once and dry checks held locks without removing', () => {
  const r = makeRepo();
  try {
    const locks = ['one', 'two'].map((n) => plantFakeWorktreeLock(r.dir, n, 60000));
    let calls = 0;
    const results = sweepWorktreeIndexLocks(r.dir, {
      dry: true,
      probe: () => {
        calls++;
        return { live: true };
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(
      results.map((x) => x.outcome),
      ['held', 'held'],
    );
    assert.ok(locks.every(existsSync));
    calls = 0;
    sweepWorktreeIndexLocks(r.dir, {
      probe: () => {
        calls++;
        return { live: false };
      },
    });
    assert.equal(calls, 1);
  } finally {
    r.cleanup();
  }
});

test('5489 R2: dry worktree sweep spares non-empty locks', () => {
  const r = makeRepo();
  try {
    const lock = plantFakeWorktreeLock(r.dir, 'nonempty', 60000);
    writeFileSync(lock, 'bytes');
    ageFile(lock, 60000);
    assert.equal(sweepWorktreeIndexLocks(r.dir, { dry: true })[0].outcome, 'held');
    assert.equal(existsSync(lock), true);
  } finally {
    r.cleanup();
  }
});

for (const target of ['-C', '--git-dir='])
  test(`5489 R2: external cwd with explicit ${target} target`, () => {
    const r = makeRepo();
    try {
      const lockPath = indexLockPath(r.dir);
      const args =
        target === '-C'
          ? `git -C ${r.dir} add file`
          : `git --git-dir=${dirname(lockPath)} add file`;
      const probe = defaultGitProcessProbe({
        platform: 'linux',
        readEnviron: () => '',
        exec: () => `991007 0 ${args}`,
        readCwd: () => r.dir + '-outside',
      });
      assert.equal(probe({ dir: r.dir, lockPath }).live, true);
    } finally {
      r.cleanup();
    }
  });

test('5489 R2: one sweep probe includes the later external worktree', () => {
  const r = makeRepo();
  const outside = makeRepo();
  try {
    const locks = ['first', 'later'].map((n) => plantFakeWorktreeLock(r.dir, n, 60000));
    writeFileSync(join(dirname(locks[1]), 'gitdir'), join(outside.dir, '.git'));
    let calls = 0;
    const probe = defaultGitProcessProbe({
      platform: 'linux',
      readEnviron: () => '',
      exec: () => {
        calls++;
        return '991007 0 git add file';
      },
      readCwd: () => outside.dir,
    });
    assert.ok(sweepWorktreeIndexLocks(r.dir, { probe }).every((row) => row.outcome === 'held'));
    assert.equal(calls, 1);
  } finally {
    r.cleanup();
    outside.cleanup();
  }
});

test('5489 R3: explicit targets use boundaries, canonical paths and option positions', () => {
  const r = makeRepo();
  try {
    const alias = r.dir + '-alias';
    symlinkSync(r.dir, alias, 'dir');
    try {
      for (const [args, live] of [
        [`git --git-dir=${r.dir}-old/.git add`, false],
        [`git --git-dir=${r.dir}-old/.gitignore add`, false],
        [`git commit -m '${r.dir}'`, false],
        [`git add --work-tree=${r.dir}`, false],
        [`git --git-dir='${alias}/.git' add`, true],
        [`git --work-tree '${alias}' add`, true],
        [`git -C '${basename(r.dir)}' add`, true],
      ]) {
        const probe = defaultGitProcessProbe({
          platform: 'linux',
          exec: () => `991007 0 ${args}`,
          readCwd: () => dirname(r.dir),
          readEnviron: () => '',
        });
        assert.equal(probe({ dir: r.dir, lockPath: indexLockPath(r.dir) }).live, live, args);
      }
    } finally {
      unlinkSync(alias);
    }
  } finally {
    r.cleanup();
  }
});
test('5489 R3: environment targets and read failures', () => {
  const r = makeRepo();
  try {
    for (const [env, code, cwd, live] of [
      [`GIT_DIR=${r.dir}/.git`, null, '/unrelated', true],
      [`GIT_WORK_TREE=${r.dir}`, null, '/unrelated', true],
      [`GIT_INDEX_FILE=${r.dir}/.git/index`, null, '/unrelated', true],
      [`GIT_DIR=${r.dir}-old/.git`, null, '/unrelated', false],
      ['', 'ENOENT', r.dir, false],
      ['', 'ESRCH', r.dir, false],
      ['', 'EACCES', r.dir, true],
      ['', 'EACCES', '/unrelated', false],
    ]) {
      const probe = defaultGitProcessProbe({
        platform: 'linux',
        exec: () => '991007 0 git add',
        procExists: (path) => path === '/proc',
        readCwd: () => cwd,
        readEnviron: () => {
          if (code) throw Object.assign(new Error(code), { code });
          return env + '\0';
        },
      });
      assert.equal(
        probe({ dir: r.dir, lockPath: indexLockPath(r.dir) }).live,
        live,
        env || code + cwd,
      );
    }
  } finally {
    r.cleanup();
  }
});
test('5489 R3: relative linked registration resolves against admin directory', () => {
  const r = makeRepo(),
    outside = makeRepo();
  try {
    const admin = join(r.dir, '.git/worktrees/external');
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, 'gitdir'), relative(admin, join(outside.dir, '.git')));
    const probe = defaultGitProcessProbe({
      platform: 'linux',
      exec: () => '991007 0 git add',
      readCwd: () => outside.dir,
      readEnviron: () => '',
    });
    assert.equal(probe({ dir: r.dir, lockPath: join(admin, 'index.lock') }).live, true);
  } finally {
    r.cleanup();
    outside.cleanup();
  }
});

test('5489 R4: unreadable cwd or env retains other evidence and unknown cwd is live', () => {
  for (const code of ['ENOENT', 'ESRCH']) {
    for (const [cwdFails, args, env] of [
      [true, 'git -C /checkout add', ''],
      [true, 'git add', 'GIT_DIR=/checkout/.git'],
      [true, 'git add', ''],
      [false, 'git add', ''],
    ]) {
      const probe = defaultGitProcessProbe({
        platform: 'linux',
        procExists: () => true,
        exec: () => `991007 0 ${args}`,
        readCwd: () => {
          if (cwdFails) throw Object.assign(new Error(code), { code });
          return '/checkout';
        },
        readEnviron: () => {
          if (!env) throw Object.assign(new Error(code), { code });
          return env;
        },
      });
      assert.equal(probe({ dir: '/checkout' }).live, true, code + args + env);
    }
  }
});
test('5489 R4: default readers without proc keep box-wide live evidence', () => {
  const probe = defaultGitProcessProbe({
    platform: 'linux',
    procExists: () => false,
    exec: () => '991007 0 git add',
  });
  assert.equal(probe({ dir: '/checkout' }).live, true);
});
test('5489 R4: unquoted ps targets with spaces retain boundaries and root spellings', () => {
  const r = makeRepo();
  const root = join(r.dir, '98 Hobby');
  mkdirSync(root);
  const alias = join(r.dir, 'alias Hobby');
  symlinkSync(root, alias, 'dir');
  try {
    for (const spelling of [root, alias])
      for (const option of ['-C ', '--git-dir=', '--git-dir ', '--work-tree=', '--work-tree '])
        for (const suffix of ['', '/nested', '-other']) {
          const probe = defaultGitProcessProbe({
            platform: 'linux',
            exec: () => `991007 0 git ${option}${spelling}${suffix} add`,
            readCwd: () => r.dir + '-outside',
            readEnviron: () => '',
          });
          assert.equal(
            probe({ dir: spelling }).live,
            suffix !== '-other',
            option + spelling + suffix,
          );
        }
  } finally {
    r.cleanup();
  }
});
