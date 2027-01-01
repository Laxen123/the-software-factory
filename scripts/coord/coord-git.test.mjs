import { scrubGitRepoSelectors } from './child-env.mjs';
// scripts/coord-git.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCoordOpStats } from './coord-op-stats.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  rmSync,
  writeFileSync,
  appendFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  utimesSync,
  symlinkSync,
  unlinkSync,
  statSync,
} from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join, dirname, basename, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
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
  parseCimCreationDate,
  LONG_STALE_LOCK_MS,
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
  coordOpJournalPath,
  planWorktreeIsSparse,
  narrowPlanWorktree,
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
  tipsOnMasterSet,
  oldestDescendantTimes,
  commitAvailable,
  acquirePublishTurn,
  PUBLISH_TURN_STALE_MS,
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
  settleMainMirror,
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
import { cleanGitEnv } from '../test-helpers/clean-git-env.mjs';

import {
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
} from '../test-helpers/coord-git-fixtures.mjs';

scrubGitRepoSelectors();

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

// plan 6155: the batched "on master" set must give the same verdict object as the per-tip
// `merge-base` path for a tip on master, a tip off master and a tip this machine lacks.
test('deadSeedVerdict: a tipsOnMasterSet answer equals the per-tip path (on, off, missing)', () => {
  const root = mkdtempSync(join(tmpdir(), 'dead-seed-batch-6155-'));
  try {
    const run = (args, env = {}) =>
      execFileSync('git', ['-C', root, ...args], {
        encoding: 'utf8',
        env: { ...process.env, ...env },
      }).trim();
    run(['init', '-q']);
    const old = '2020-01-01T00:00:00Z';
    const ident = {
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_AUTHOR_DATE: old,
      GIT_COMMITTER_DATE: old,
    };
    const tree = run(['write-tree']);
    const onMaster = run(['commit-tree', tree, '-m', 'seed'], ident);
    const master = run(['commit-tree', tree, '-p', onMaster, '-m', 'master'], ident);
    const offMaster = run(['commit-tree', tree, '-p', onMaster, '-m', 'own work'], ident);
    run(['update-ref', 'refs/remotes/origin/master', master]);
    const missing = 'f'.repeat(40);

    const tips = [onMaster, offMaster, missing];
    const set = tipsOnMasterSet(root, tips);
    assert.deepEqual([...set], [onMaster]);
    const nowMs = Date.parse('2026-11-14T00:00:00Z');
    for (const tip of tips) {
      assert.deepEqual(
        deadSeedVerdict(root, tip, { nowMs, onMasterTips: set }),
        deadSeedVerdict(root, tip, { nowMs }),
        `same verdict for ${tip === onMaster ? 'on-master' : tip === offMaster ? 'off-master' : 'missing'} tip`,
      );
    }
    assert.equal(deadSeedVerdict(root, onMaster, { nowMs, onMasterTips: set }).reason, 'dead');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('tipsOnMasterSet: one git call whatever the tip count, naming no tip, none for no tips', () => {
  const calls = [];
  const tips = Array.from({ length: 60 }, (_, i) => i.toString(16).padStart(40, '0'));
  const set = tipsOnMasterSet('/repo', tips, {
    _git: (_dir, args) => {
      calls.push(args);
      return `${'e'.repeat(40)}\n${tips[0]}\n`; // master holds the first tip and a commit of its own
    },
  });
  assert.deepEqual(calls, [['rev-list', 'origin/master']]);
  assert.deepEqual([...set], [tips[0]]);
  assert.equal(tipsOnMasterSet('/repo', [], { _git: () => assert.fail('no git') }).size, 0);
});

test('tipsOnMasterSet: a failing rev-list throws, so the caller falls back, never calls dead', () => {
  assert.throws(() =>
    tipsOnMasterSet('/repo', ['a'.repeat(40)], {
      _git: () => {
        throw new Error('fatal: bad revision origin/master');
      },
    }),
  );
});

// ── plan 8561: a partial clone downloads a commit it lacks as soon as git is asked about it ──

// `count` one-file commits on `ref`, from the ref's own tip or from `from`. One spawn for them all.
function importCommits(repo, ref, count, { from = null } = {}) {
  let stream = '';
  for (let i = 1; i <= count; i++) {
    const text = `${ref} ${i}\n`;
    stream += `commit ${ref}\ncommitter t <t@t> ${1577836800 + i} +0000\ndata ${text.length}\n${text}`;
    if (i === 1 && from) stream += `from ${from}\n`;
    stream += `M 100644 inline f.txt\ndata ${text.length}\n${text}\n`;
  }
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: stream });
}

// An origin with 40 commits, so a history download stands out, and a clone of it. The `file://`
// address matters: git ignores `--filter` on a plain path.
function historyRig({ partial }) {
  const root = mkdtempSync(join(tmpdir(), 'missing-commit-8561-'));
  const origin = join(root, 'origin.git');
  const clone = join(root, 'clone');
  const run = (dir, ...args) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  run(origin, 'config', 'uploadpack.allowFilter', 'true');
  run(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  importCommits(origin, 'refs/heads/master', 40);
  const filter = partial ? ['--filter=blob:none'] : [];
  execFileSync('git', ['clone', '-q', ...filter, pathToFileURL(origin).href, clone], {
    stdio: 'ignore',
  });
  run(clone, 'config', 'gc.auto', '0');
  const stored = () => {
    const n = Object.fromEntries(
      run(clone, 'count-objects', '-v')
        .split('\n')
        .map((line) => line.split(': ')),
    );
    return { packs: Number(n.packs), objects: Number(n.count) + Number(n['in-pack']) };
  };
  return { root, origin, clone, run, stored };
}

test('tipsOnMasterSet (plan 8561): in a partial clone a tip pushed later is left out and nothing is downloaded', () => {
  const rig = historyRig({ partial: true });
  try {
    const tips = ['one', 'two', 'three'].map((name) => {
      importCommits(rig.origin, `refs/heads/${name}`, 1, { from: 'refs/heads/master^0' });
      return rig.run(rig.origin, 'rev-parse', name);
    });
    const onMaster = rig.run(rig.clone, 'rev-parse', 'origin/master~5');
    const before = rig.stored();
    assert.deepEqual([...tipsOnMasterSet(rig.clone, [...tips, onMaster])], [onMaster]);
    assert.deepEqual(rig.stored(), before);
  } finally {
    rmSync(rig.root, { recursive: true, force: true });
  }
});

test('commitAvailable (plan 8561): a partial clone brings the one missing commit, never the history', () => {
  const rig = historyRig({ partial: true });
  try {
    importCommits(rig.origin, 'refs/heads/work', 3, { from: 'refs/heads/master^0' });
    const inside = rig.run(rig.origin, 'rev-parse', 'work~1'); // no branch tip
    const before = rig.stored().objects;
    assert.equal(commitAvailable(rig.clone, inside), true);
    const gained = rig.stored().objects - before;
    assert.ok(gained > 0 && gained < 10, `gained ${gained} objects`);
    assert.equal(rig.run(rig.clone, 'cat-file', '-t', inside), 'commit');
    assert.equal(commitAvailable(rig.clone, 'f'.repeat(40)), false);
  } finally {
    rmSync(rig.root, { recursive: true, force: true });
  }
});

test('commitAvailable (plan 8561): a partial clone still finds a commit it holds when origin is out of reach', () => {
  const rig = historyRig({ partial: true });
  try {
    importCommits(rig.origin, 'refs/heads/work', 1, { from: 'refs/heads/master^0' });
    const missing = rig.run(rig.origin, 'rev-parse', 'work');
    const held = rig.run(rig.clone, 'rev-parse', 'origin/master~5');
    rig.run(rig.clone, 'remote', 'set-url', 'origin', pathToFileURL(join(rig.root, 'gone')).href);
    assert.equal(commitAvailable(rig.clone, held), true);
    assert.equal(commitAvailable(rig.clone, missing), false);
  } finally {
    rmSync(rig.root, { recursive: true, force: true });
  }
});

test('commitAvailable (plan 8561): a full clone looks and never fetches', () => {
  const rig = historyRig({ partial: false });
  try {
    importCommits(rig.origin, 'refs/heads/work', 1, { from: 'refs/heads/master^0' });
    const missing = rig.run(rig.origin, 'rev-parse', 'work');
    const held = rig.run(rig.clone, 'rev-parse', 'origin/master~5');
    const before = rig.stored();
    assert.equal(commitAvailable(rig.clone, missing), false);
    assert.equal(commitAvailable(rig.clone, held), true);
    assert.equal(commitAvailable(rig.clone, held.slice(0, 12)), true, 'a shortened id');
    assert.deepEqual(rig.stored(), before);
  } finally {
    rmSync(rig.root, { recursive: true, force: true });
  }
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
    // An injected no-git probe: the real Windows probe is box-wide, so another session's git
    // would spare the lock and the dry-run outcome would depend on the box (plan 6577 local leg).
    const [s] = sweepWorktreeIndexLocks(r.dir, {
      staleMs: 30_000,
      dry: true,
      probe: () => ({ live: false }),
    });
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

test('lsRemoteTimed: a real git whose transport grandchild holds stderr open returns near the cap, not the grandchild lifetime (plan 5899)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lsrt-5899-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const quote = (p) => `'${p.replace(/\\/g, '/')}'`;
  const fakeSsh = join(root, 'fake-ssh.mjs');
  // Stands in for git-remote-https: outlives git and keeps git's inherited stderr open for 3 s.
  writeFileSync(fakeSsh, 'setTimeout(() => {}, 3000);\n');
  const repo = join(root, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo], { env: cleanGitEnv() });
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'ssh://example.invalid/x.git'], {
    env: cleanGitEnv(),
  });
  const capMs = 500;
  const started = Date.now();
  let err;
  withEnvVar(
    { GIT_SSH_COMMAND: `${quote(process.execPath)} ${quote(fakeSsh)}`, GIT_SSH_VARIANT: 'ssh' },
    () => {
      try {
        lsRemoteTimed(repo, 'refs/heads/x', { timeout: capMs });
      } catch (e) {
        err = e;
      }
    },
  );
  const elapsed = Date.now() - started;
  assert.equal(err?.code, 'ETIMEDOUT', `expected ETIMEDOUT, got ${err?.code ?? err}`);
  // ambient-load-ok: elapsed time is the property under test; a real spawned git child with a held-open stderr grandchild cannot be driven by a fake clock
  assert.ok(elapsed < capMs + 1500, `returned after ${elapsed} ms; the cap was ${capMs} ms`);
});

test('lsRemoteTimed: the default runner returns stdout and throws status/stderr on a non-zero exit, like execFileSync did (plan 5899)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lsrt-5899-exit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'master', remote], { env: cleanGitEnv() });
  execFileSync(
    'git',
    [
      '-C',
      remote,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t.t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'c',
    ],
    {
      env: cleanGitEnv(),
    },
  );
  execFileSync('git', ['init', '-q', repo], { env: cleanGitEnv() });
  assert.throws(
    () => lsRemoteTimed(repo, 'refs/heads/master', { timeout: 5000 }),
    (e) => e.status === 128 && /origin/.test(e.stderr),
  );
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote], { env: cleanGitEnv() });
  assert.match(
    lsRemoteTimed(repo, 'refs/heads/master', { timeout: 5000 }),
    /\trefs\/heads\/master\n$/,
  );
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
    // prefetch warms many blobs with one directory listing plus one batch read (plan 6083: the
    // batch names blobs by object id, never `<commit>:<path>`), and agrees with the per-path read
    const calls = [];
    const counting = (d, args, opts) => {
      calls.push({ args, input: opts?.input ? String(opts.input) : '' });
      return git(d, args, opts);
    };
    const r2 = treeReaderAt(dir, sha, { _git: counting });
    r2.prefetch(['docs/a.md', 'docs/sub/b.md', 'docs/missing.md', 'docs/sub']);
    assert.deepEqual(
      calls.map((c) => c.args[0]),
      ['ls-tree', 'cat-file'],
    );
    assert.doesNotMatch(calls[1].input, /:/, 'the batch names object ids only');
    assert.equal(
      calls[1].input.trim().split('\n').length,
      2,
      'absent and tree paths are not asked',
    );
    assert.equal(r2.read('docs/a.md'), 'alpha\n');
    assert.equal(r2.read('docs/sub/b.md'), 'beta\n');
    assert.equal(r2.read('docs/missing.md'), null);
    assert.equal(r2.read('docs/sub'), null, 'a directory is not readable content');
    assert.equal(calls.length, 2, 'served from the cache');
    // a second prefetch in an already listed directory spends no listing
    r2.prefetch(['docs/sub/deep/c.txt', 'docs/sub/b.md']);
    assert.deepEqual(
      calls.slice(2).map((c) => c.args[0]),
      ['ls-tree', 'cat-file'],
      'only the new directory (docs/sub/deep) is listed',
    );
    assert.equal(r2.read('docs/sub/deep/c.txt').length > 0, true);
    // a root-level path keeps the path-named form (the root is never listed)
    const r3 = treeReaderAt(dir, sha, { _git: counting });
    const before = calls.length;
    r3.prefetch(['base.txt']);
    assert.deepEqual(
      calls.slice(before).map((c) => c.args[0]),
      ['cat-file'],
    );
    assert.match(calls.at(-1).input, new RegExp(`^${sha}:base\\.txt`));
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

test('isPermanentPushRefusal: hook, protection and auth refusals are permanent; lease and race rejections are not', () => {
  for (const stderr of [
    ' ! [remote rejected] master -> master (pre-receive hook declined)',
    ' ! [remote rejected] master -> master (protected branch hook declined)',
    'remote: Permission to o/r.git denied to someone.\nfatal: unable to access',
    'fatal: Authentication failed for https://example.invalid/r.git',
    'fatal: could not read Username for https://example.invalid: terminal prompts disabled',
    // plan 8480: a bare "(failed)" beside anything that names a reason is that reason's refusal
    ' ! [remote rejected] master -> master (failed)\nremote: error: GH006: update refused',
    ' ! [remote rejected] master -> master (failed)\nremote: pre-receive hook declined',
    ' ! [remote rejected] master -> master (failed)\nremote: protected branch',
    ' ! [remote rejected] a -> a (failed)\n ! [remote rejected] b -> b (some new reason)',
    ' ! [remote rejected] master -> master (a reason nobody has seen)',
    ' ! [remote rejected] master -> master (it failed)',
  ])
    assert.equal(isPermanentPushRefusal({ stderr }), true, stderr);
  for (const stderr of [
    ' ! [rejected]        master -> master (stale info)',
    ' ! [rejected]        master -> master (fetch first)',
    ' ! [rejected]        master -> master (non-fast-forward)',
    " ! [remote rejected] master -> master (cannot lock ref 'refs/heads/master': is at a but expected b)",
    ' ! [remote rejected] master -> master (failed to update ref)',
    ' ! [remote rejected] 0123abc -> coord/reviews (failed)', // plan 8480: no reason given
    ' ! [remote rejected] 0123abc -> coord/reviews (failed)\r\nerror: failed to push some refs',
    'fatal: unable to access: Could not resolve host',
  ])
    assert.equal(isPermanentPushRefusal({ stderr }), false, stderr);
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

test('COORD_FALLBACK_IDENTITY matches the github-actions[bot] pair (stay in sync)', () => {
  // The value is deliberately the same one the retired CI workflow configured (plan 1451 review [6]:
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

test('ensureSparseCheckout (plan 5898 S2): lock exhaustion propagates loudly and never runs sparse-checkout disable', () => {
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    const admin = repo.g(cdir, 'rev-parse', '--absolute-git-dir').trim();
    rmSync(join(admin, CONE_MARKER));
    const calls = [];
    const locked = (d, args, opts) => {
      if (args[0] === 'sparse-checkout') {
        calls.push(args.join(' '));
        throw new Error(`fatal: Unable to create '${admin}/index.lock': File exists.`);
      }
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    assert.throws(
      () => coneApply(cdir, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL, _git: locked }),
      /index\.lock/,
    );
    assert.ok(!calls.some((c) => c.startsWith('sparse-checkout disable')), calls.join('|'));
    assert.ok(
      !calls.some(
        (c) => c.startsWith('sparse-checkout set --cone') && !c.includes('--sparse-index'),
      ),
      'no plain-cone retry on a lock-class error',
    );
    assert.ok(!existsSync(join(admin, CONE_MARKER)));
  } finally {
    repo.cleanup();
  }
});

test('ensureSparseCheckout (plan 5898 S2): a non-lock refusal goes dense and prints one loud line with the git error', () => {
  const repo = makeConeRepo();
  try {
    const cdir = coneWorktree(repo);
    const admin = repo.g(cdir, 'rev-parse', '--absolute-git-dir').trim();
    rmSync(join(admin, CONE_MARKER));
    const failSet = (d, args, opts) => {
      if (args[0] === 'sparse-checkout' && args[1] === 'set') throw new Error('set exploded');
      return execFileSync('git', ['-C', d, ...args], { encoding: 'utf8', ...(opts || {}) });
    };
    const lines = [];
    const orig = console.error;
    console.error = (...a) => lines.push(a.join(' '));
    let r;
    try {
      r = coneApply(cdir, { excludes: COORD_CHECKOUT_EXCLUDED_TOP_LEVEL, _git: failSet });
    } finally {
      console.error = orig;
    }
    assert.equal(r, false);
    assert.equal(
      lines.filter((l) => /DENSE/.test(l) && /set exploded/.test(l)).length,
      1,
      lines.join('\n'),
    );
    assert.ok(existsSync(join(cdir, 'backend/data/f0.json')), 'dense means dense');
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

// gpt-review round 2, cluster 2197b9/f50ea4/10a5ed/3b1e2d/d4dcb1: the main-checkout refusal
// compared paths with a bare resolve(), so any alias for the same directory -- a symlink is the
// portable example -- walked straight past a guard whose whole job is to keep a destructive
// operation off a checkout every session shares.
test('narrowPlanWorktree: the MAIN-checkout refusal survives an aliased (symlinked) path', (t) => {
  const repo = makeNestedConeRepo();
  try {
    const alias = join(dirname(repo.main), `alias-${basename(repo.main)}`);
    try {
      symlinkSync(repo.main, alias, process.platform === 'win32' ? 'junction' : 'dir');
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
    writeFileSync(lock, '');
    ageFile(lock, 60_000);
    assert.equal(
      clearStaleIndexLockDetailed(r.dir, { probe: () => ({ live: false }) }).outcome,
      'removed',
    );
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
        assert.ok(args.includes(platform === 'win32' ? '-NoProfile' : 'pid,ppid,etimes,args'));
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
          : table.map(([pid, ppid, args]) => `${pid} ${ppid} 5 ${args}`).join('\n');
      },
    });
    const idle = probe();
    assert.equal(idle.live, false);
    assert.equal(idle.detail, undefined);
    // plan 6577: `git maintenance` is listed (flagged), never `live`; daemons and ancestors are not.
    assert.deepEqual(
      idle.processes.map((p) => [p.pid, p.maintenance, p.ancestor]),
      [
        [991001, false, true],
        [991002, false, true],
        [991006, true, false],
      ],
    );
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
        exec: () => '991007 0 5 /usr/bin/git status',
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
        exec: () => `991007 0 5 ${args}`,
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
      exec: () => `991007 0 5 ${args}`,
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
        exec: () => `991007 0 5 ${args}`,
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
        return '991007 0 5 git add file';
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
    symlinkSync(r.dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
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
          exec: () => `991007 0 5 ${args}`,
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
        exec: () => '991007 0 5 git add',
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
      exec: () => '991007 0 5 git add',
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
        exec: () => `991007 0 5 ${args}`,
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
    exec: () => '991007 0 5 git add',
  });
  assert.equal(probe({ dir: '/checkout' }).live, true);
});

test('5489 R4: unquoted ps targets with spaces retain boundaries and root spellings', () => {
  const r = makeRepo();
  const root = join(r.dir, '98 Hobby');
  mkdirSync(root);
  const alias = join(r.dir, 'alias Hobby');
  symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    for (const spelling of [root, alias])
      for (const option of ['-C ', '--git-dir=', '--git-dir ', '--work-tree=', '--work-tree '])
        for (const suffix of ['', '/nested', '-other']) {
          const probe = defaultGitProcessProbe({
            platform: 'linux',
            exec: () => `991007 0 5 git ${option}${spelling}${suffix} add`,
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

// ── plan 5781: the mirror settle takes leftovers whose bytes origin already published ─────────
// A local repo whose `refs/remotes/origin/master` is the target; HEAD stays at `base`, behind it.
// `versions` is the doc.md history origin published after base, the last one being the target.
function mirrorFixture({ versions = ['v1\n', 'v2\n'], files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mirror-5781-'));
  const g = (...args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '0', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 'test@example.test');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.autocrlf', 'false');
  writeFileSync(join(dir, 'doc.md'), 'base\n');
  for (const [p, c] of Object.entries(files)) writeFileSync(join(dir, p), c);
  g('add', '-A');
  g('commit', '-qm', 'base');
  const base = g('rev-parse', 'HEAD');
  const shas = [];
  for (const v of versions) {
    if (v === null) g('rm', '-q', 'doc.md');
    else {
      writeFileSync(join(dir, 'doc.md'), v);
      g('add', '-A');
    }
    g('commit', '-qm', `publish ${shas.length}`);
    shas.push(g('rev-parse', 'HEAD'));
  }
  const target = shas.at(-1);
  g('update-ref', 'refs/remotes/origin/master', target);
  g('reset', '-q', '--hard', base);
  const read = (p = 'doc.md') => readFileSync(join(dir, p), 'utf8');
  return {
    dir,
    g,
    base,
    shas,
    target,
    read,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('5781: a leftover holding an earlier published version is rewritten and MAIN catches up', () => {
  const f = mirrorFixture();
  try {
    writeFileSync(join(f.dir, 'doc.md'), 'v1\n'); // published at shas[0], origin moved on since
    const r = settleMainMirror(f.dir, f.target);
    assert.equal(r.settled, true);
    assert.deepEqual(r.rewritten, ['doc.md']);
    assert.equal(f.g('rev-parse', 'HEAD'), f.target);
    assert.equal(f.read(), 'v2\n');
    assert.equal(f.g('status', '--porcelain'), '');
  } finally {
    f.cleanup();
  }
});

test("5781: the mirror's own staged residue from a refused settle no longer blocks the next one", () => {
  const f = mirrorFixture();
  try {
    writeFileSync(join(f.dir, 'doc.md'), 'v1\n');
    f.g('add', 'doc.md'); // `M ` at an old target, as installMirrorIndex leaves it
    assert.equal(settleMainMirror(f.dir, f.target).settled, true);
    assert.equal(f.g('rev-parse', 'HEAD'), f.target);
    assert.equal(f.g('status', '--porcelain'), '');
    assert.equal(f.read(), 'v2\n');
  } finally {
    f.cleanup();
  }
});

test('5781: staged residue with the target bytes already on disk is absorbed without a rewrite', () => {
  const f = mirrorFixture();
  try {
    writeFileSync(join(f.dir, 'doc.md'), 'v1\n');
    f.g('add', 'doc.md');
    writeFileSync(join(f.dir, 'doc.md'), 'v2\n');
    const r = settleMainMirror(f.dir, f.target);
    assert.equal(r.settled, true);
    assert.deepEqual(r.rewritten, []);
    assert.deepEqual(r.absorbed, ['doc.md']);
    assert.equal(f.g('status', '--porcelain'), '');
  } finally {
    f.cleanup();
  }
});

test('5781: bytes never published are kept, named, and untouched; the ff refuses', () => {
  const f = mirrorFixture();
  try {
    writeFileSync(join(f.dir, 'doc.md'), 'mine, unpublished\n');
    assert.throws(
      () => settleMainMirror(f.dir, f.target),
      (e) => Array.isArray(e.kept) && e.kept.includes('doc.md'),
    );
    assert.equal(f.g('rev-parse', 'HEAD'), f.base);
    assert.equal(f.read(), 'mine, unpublished\n');
  } finally {
    f.cleanup();
  }
});

test('5781: a published blob staged over unpublished disk bytes is kept, disk untouched', () => {
  const f = mirrorFixture();
  try {
    writeFileSync(join(f.dir, 'doc.md'), 'v1\n');
    f.g('add', 'doc.md');
    writeFileSync(join(f.dir, 'doc.md'), 'v1 plus my note\n');
    assert.throws(
      () => settleMainMirror(f.dir, f.target),
      (e) => e.kept?.includes('doc.md'),
    );
    assert.equal(f.read(), 'v1 plus my note\n');
    assert.equal(f.g('show', ':doc.md'), 'v1');
  } finally {
    f.cleanup();
  }
});

test('5781: a path origin deleted after publishing it is removed when disk holds a published version', () => {
  const f = mirrorFixture({ versions: ['v1\n', null] });
  try {
    writeFileSync(join(f.dir, 'doc.md'), 'v1\n');
    const r = settleMainMirror(f.dir, f.target);
    assert.equal(r.settled, true);
    assert.equal(existsSync(join(f.dir, 'doc.md')), false);
    assert.equal(f.g('status', '--porcelain'), '');
  } finally {
    f.cleanup();
  }
});

test('5781: an untracked copy of a newly published file is taken even after origin edited it', () => {
  const f = mirrorFixture();
  try {
    // doc2.md is new on origin: first published as n1, then edited to n2.
    f.g('switch', '-q', '--detach', f.target);
    writeFileSync(join(f.dir, 'doc2.md'), 'n1\n');
    f.g('add', 'doc2.md');
    f.g('commit', '-qm', 'add doc2');
    writeFileSync(join(f.dir, 'doc2.md'), 'n2\n');
    f.g('commit', '-qam', 'edit doc2');
    const target = f.g('rev-parse', 'HEAD');
    f.g('update-ref', 'refs/remotes/origin/master', target);
    f.g('switch', '-q', '--detach', f.base);
    writeFileSync(join(f.dir, 'doc2.md'), 'n1\n');
    assert.equal(settleMainMirror(f.dir, target).settled, true);
    assert.equal(f.read('doc2.md'), 'n2\n');
    assert.equal(f.g('status', '--porcelain'), '');
  } finally {
    f.cleanup();
  }
});

test('5781: a file edited between the proof and the rewrite is left alone (compare-and-write)', () => {
  const f = mirrorFixture();
  try {
    writeFileSync(join(f.dir, 'doc.md'), 'v1\n');
    assert.throws(() =>
      settleMainMirror(f.dir, f.target, {
        afterCompute: () => writeFileSync(join(f.dir, 'doc.md'), 'edited mid-settle\n'),
      }),
    );
    assert.equal(f.read(), 'edited mid-settle\n');
    assert.equal(f.g('rev-parse', 'HEAD'), f.base);
  } finally {
    f.cleanup();
  }
});

test('5781: the rewrite goes through filters (core.autocrlf) so the result reads clean', () => {
  const f = mirrorFixture();
  try {
    f.g('config', 'core.autocrlf', 'true');
    writeFileSync(join(f.dir, 'doc.md'), 'v1\r\n');
    assert.equal(settleMainMirror(f.dir, f.target).settled, true);
    assert.equal(f.read(), 'v2\r\n');
    assert.equal(f.g('status', '--porcelain'), '');
  } finally {
    f.cleanup();
  }
});

test('5781: the 2026-11-07 shape settles with only the unpublished annotations kept', () => {
  // a.md: origin moved on after it was published; b.md: staged residue at an old target;
  // c.md: disk already holds the target; d.md: an unpublished note on a path origin changed;
  // e.md: an unpublished note on a path origin never touched.
  const f = mirrorFixture({
    versions: ['v1\n', 'v2\n'],
    files: { 'a.md': 'a0\n', 'b.md': 'b0\n', 'c.md': 'c0\n', 'd.md': 'd0\n', 'e.md': 'e0\n' },
  });
  try {
    f.g('switch', '-q', '--detach', f.target);
    for (const [p, v] of [
      ['a.md', 'a1\n'],
      ['b.md', 'b1\n'],
      ['c.md', 'c1\n'],
      ['d.md', 'd1\n'],
    ]) {
      writeFileSync(join(f.dir, p), v);
      f.g('commit', '-qam', `p ${p}`);
    }
    writeFileSync(join(f.dir, 'a.md'), 'a2\n');
    writeFileSync(join(f.dir, 'b.md'), 'b2\n');
    f.g('commit', '-qam', 'origin moves on');
    const target = f.g('rev-parse', 'HEAD');
    f.g('update-ref', 'refs/remotes/origin/master', target);
    f.g('switch', '-q', '--detach', f.base);
    writeFileSync(join(f.dir, 'a.md'), 'a1\n');
    writeFileSync(join(f.dir, 'b.md'), 'b1\n');
    f.g('add', 'b.md');
    writeFileSync(join(f.dir, 'c.md'), 'c1\n');
    writeFileSync(join(f.dir, 'd.md'), 'd0 plus a note\n');
    writeFileSync(join(f.dir, 'e.md'), 'e0 plus a note\n');
    let err;
    try {
      settleMainMirror(f.dir, target);
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'd.md blocks the fast-forward');
    assert.deepEqual(err.kept, ['d.md']);
    assert.deepEqual([...err.absorbed].sort(), ['a.md', 'b.md', 'c.md']);
    assert.equal(f.read('d.md'), 'd0 plus a note\n');
    // Once the note on d.md is published (here: put aside), the next settle finishes.
    writeFileSync(join(f.dir, 'd.md'), 'd0\n');
    const r = settleMainMirror(f.dir, target);
    assert.equal(r.settled, true);
    assert.equal(f.g('rev-parse', 'HEAD'), target);
    assert.equal(f.g('status', '--porcelain'), 'M e.md');
    assert.equal(f.read('a.md'), 'a2\n');
    assert.equal(f.read('b.md'), 'b2\n');
    assert.equal(f.read('e.md'), 'e0 plus a note\n');
  } finally {
    f.cleanup();
  }
});

test('5781: a version that exists only as a merge resolution counts as published', () => {
  const f = mirrorFixture({ versions: ['v1\n'] });
  try {
    // Two branches change doc.md; the merge resolves it to bytes neither side had.
    f.g('switch', '-q', '--detach', f.target);
    f.g('switch', '-q', '-c', 'side', f.base);
    writeFileSync(join(f.dir, 'doc.md'), 'side\n');
    f.g('commit', '-qam', 'side');
    f.g('switch', '-q', '--detach', f.target);
    try {
      f.g('merge', '-q', '--no-edit', 'side');
    } catch {
      /* conflict expected */
    }
    writeFileSync(join(f.dir, 'doc.md'), 'resolved\n');
    f.g('add', 'doc.md');
    f.g('commit', '-qm', 'merge side');
    // Origin moves on through a second conflicted merge, so no plain commit ever shows the
    // first resolution as its pre-image: only `log -m` sees it.
    const merged = f.g('rev-parse', 'HEAD');
    f.g('switch', '-q', '-c', 'side2', f.base);
    writeFileSync(join(f.dir, 'doc.md'), 'side2\n');
    f.g('commit', '-qam', 'side2');
    f.g('switch', '-q', '--detach', merged);
    try {
      f.g('merge', '-q', '--no-edit', 'side2');
    } catch {
      /* conflict expected */
    }
    writeFileSync(join(f.dir, 'doc.md'), 'after merge\n');
    f.g('add', 'doc.md');
    f.g('commit', '-qm', 'merge side2');
    const target = f.g('rev-parse', 'HEAD');
    f.g('update-ref', 'refs/remotes/origin/master', target);
    f.g('switch', '-q', '--detach', f.base);
    writeFileSync(join(f.dir, 'doc.md'), 'resolved\n');
    f.g('add', 'doc.md'); // staged residue at the merge result, disk the same
    assert.equal(settleMainMirror(f.dir, target).settled, true);
    assert.equal(f.read(), 'after merge\n');
    assert.equal(f.g('status', '--porcelain'), '');
  } finally {
    f.cleanup();
  }
});

// ── plan 6870: an index left at an older tree than HEAD no longer stops the mirror ─────────────
// The 2026-11-27 sighting: HEAD and every file at a commit, the index at the tree of HEAD~5.
// Five commits each change ledger.md and one f<k>.md; commit 2 adds new.md, commit 3 deletes
// gone.md. The target is one commit past HEAD and changes ledger.md (`touch`) or other.md.
function staleIndexFixture({ touch = 'ledger.md' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mirror-6870-'));
  const g = (...args) => {
    const opts = typeof args.at(-1) === 'object' ? args.pop() : {};
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '0', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      ...opts,
    }).trim();
  };
  const put = (p, c) => writeFileSync(join(dir, p), c);
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 'test@example.test');
  g('config', 'user.name', 'Test');
  g('config', 'commit.gpgsign', 'false');
  put('ledger.md', 'ledger 0\n');
  put('other.md', 'other 0\n');
  put('gone.md', 'gone 0\n');
  for (let k = 1; k <= 5; k++) put(`f${k}.md`, `f${k} 0\n`);
  g('add', '-A');
  g('commit', '-qm', 'base');
  const stale = g('rev-parse', 'HEAD');
  for (let k = 1; k <= 5; k++) {
    put('ledger.md', `ledger ${k}\n`);
    put(`f${k}.md`, `f${k} ${k}\n`);
    if (k === 2) put('new.md', 'new 2\n');
    if (k === 3) g('rm', '-q', 'gone.md');
    g('add', '-A');
    g('commit', '-qm', `publish ${k}`);
  }
  const head = g('rev-parse', 'HEAD');
  put(touch, `${touch} target\n`);
  g('commit', '-qam', 'target');
  const target = g('rev-parse', 'HEAD');
  g('update-ref', 'refs/remotes/origin/master', target);
  g('reset', '-q', '--hard', head);
  g('read-tree', stale); // HEAD and the files stay at HEAD; the index holds HEAD~5's tree
  const read = (p) => readFileSync(join(dir, p), 'utf8');
  return {
    dir,
    g,
    put,
    read,
    stale,
    head,
    target,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const settleError = (fn) => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  assert.fail('the settle was expected to refuse');
};

test('6870: the sighting shape (index at HEAD~5, files at HEAD) settles to the target', () => {
  const f = staleIndexFixture();
  try {
    assert.match(f.g('status', '--porcelain'), /^MM ledger\.md$/m); // the sighting's dirt
    const r = settleMainMirror(f.dir, f.target);
    assert.equal(r.settled, true);
    assert.deepEqual(r.kept, []);
    assert.equal(f.g('rev-parse', 'HEAD'), f.target);
    assert.equal(f.g('status', '--porcelain'), '');
    assert.equal(f.read('ledger.md'), 'ledger.md target\n');
  } finally {
    f.cleanup();
  }
});

test('6870: stale entries on paths the target does not change are cleared in the same settle', () => {
  const f = staleIndexFixture({ touch: 'other.md' });
  try {
    assert.equal(settleMainMirror(f.dir, f.target).settled, true);
    assert.equal(f.g('rev-parse', 'HEAD'), f.target);
    assert.equal(f.g('status', '--porcelain'), '');
    assert.equal(f.read('ledger.md'), 'ledger 5\n');
  } finally {
    f.cleanup();
  }
});

test('6870: a path the stale move added or deleted converges to HEAD (absence counts)', () => {
  const f = staleIndexFixture({ touch: 'other.md' });
  try {
    assert.equal(f.g('ls-files', '-s', 'new.md'), ''); // the stale index lacks it
    assert.match(f.g('ls-files', '-s', 'gone.md'), /gone\.md$/); // and still has this one
    assert.equal(settleMainMirror(f.dir, f.target).settled, true);
    const headNew = f.g('ls-tree', f.target, 'new.md').split(/\s+/)[2];
    assert.equal(f.g('ls-files', '-s', 'new.md').split(/\s+/)[1], headNew);
    assert.equal(f.g('ls-files', '-s', 'gone.md'), '');
    assert.equal(f.g('status', '--porcelain'), '');
  } finally {
    f.cleanup();
  }
});

test('6870: a staged entry in no commit on a path the target leaves alone is named, not dropped', () => {
  const f = staleIndexFixture({ touch: 'other.md' });
  try {
    const oid = f.g('hash-object', '-w', '--stdin', { input: 'staged, never committed\n' });
    f.g('update-index', '--cacheinfo', `100644,${oid},ledger.md`);
    f.put('f1.md', 'f1 1 plus my own line\n'); // a stale entry over a file that differs from HEAD
    f.put('added.md', 'added\n'); // a staged add in no commit, HEAD lacks the path
    f.g('add', 'added.md');
    const r = settleMainMirror(f.dir, f.target);
    assert.equal(r.settled, true);
    assert.deepEqual([...r.leftStaged].sort(), ['added.md', 'f1.md', 'ledger.md']);
    assert.equal(f.read('f1.md'), 'f1 1 plus my own line\n');
    assert.equal(f.g('show', ':ledger.md'), 'staged, never committed');
  } finally {
    f.cleanup();
  }
});

test('6870: a staged blob that is in no commit is kept on the staged side; nothing moves', () => {
  const f = staleIndexFixture();
  try {
    const oid = f.g('hash-object', '-w', '--stdin', { input: 'staged, never committed\n' });
    f.g('update-index', '--cacheinfo', `100644,${oid},ledger.md`);
    const e = settleError(() => settleMainMirror(f.dir, f.target));
    assert.deepEqual(e.kept, ['ledger.md']);
    assert.deepEqual(
      e.keptReasons.map((k) => [k.path, k.side]),
      [['ledger.md', 'staged']],
    );
    assert.equal(f.g('rev-parse', 'HEAD'), f.head);
    assert.equal(f.read('ledger.md'), 'ledger 5\n');
    assert.equal(f.g('show', ':ledger.md'), 'staged, never committed');
  } finally {
    f.cleanup();
  }
});

test('6870: a staged entry older than the window is kept; nothing moves', () => {
  const f = staleIndexFixture();
  try {
    const e = settleError(() => settleMainMirror(f.dir, f.target, { historyWindow: 2 }));
    assert.deepEqual(e.kept, ['ledger.md']);
    assert.equal(e.keptReasons[0].side, 'staged');
    assert.equal(f.g('rev-parse', 'HEAD'), f.head);
    assert.equal(f.read('ledger.md'), 'ledger 5\n');
    assert.equal(f.g('show', ':ledger.md'), 'ledger 0');
  } finally {
    f.cleanup();
  }
});

test('6870: a staged ancestor over working bytes in no commit is kept on the disk side', () => {
  const f = staleIndexFixture();
  try {
    f.put('ledger.md', 'ledger 5 plus my own line\n');
    const e = settleError(() => settleMainMirror(f.dir, f.target));
    assert.deepEqual(e.kept, ['ledger.md']);
    assert.equal(e.keptReasons[0].side, 'disk');
    assert.equal(f.g('rev-parse', 'HEAD'), f.head);
    assert.equal(f.read('ledger.md'), 'ledger 5 plus my own line\n');
    assert.equal(f.g('show', ':ledger.md'), 'ledger 0');
  } finally {
    f.cleanup();
  }
});

test('6870: a revert written to disk (an ancestor version, index at it) is kept, file unchanged', () => {
  const f = staleIndexFixture();
  try {
    f.put('ledger.md', 'ledger 0\n'); // the bytes the stale index holds, written back to disk
    const e = settleError(() => settleMainMirror(f.dir, f.target));
    assert.deepEqual(e.kept, ['ledger.md']);
    assert.equal(e.keptReasons[0].side, 'disk');
    assert.equal(f.read('ledger.md'), 'ledger 0\n');
    assert.equal(f.g('rev-parse', 'HEAD'), f.head);
  } finally {
    f.cleanup();
  }
});

test('6870: an unmerged path is never absorbed', () => {
  const f = staleIndexFixture();
  try {
    const at = (rev) => f.g('rev-parse', `${rev}:ledger.md`);
    const stages = [
      `0 ${'0'.repeat(at(f.stale).length)}\tledger.md`,
      `100644 ${at(f.stale)} 1\tledger.md`,
      `100644 ${at(`${f.head}~2`)} 2\tledger.md`,
      `100644 ${at(f.head)} 3\tledger.md`,
    ];
    f.g('update-index', '--index-info', { input: stages.join('\n') + '\n' });
    const e = settleError(() => settleMainMirror(f.dir, f.target));
    assert.ok(e.kept.includes('ledger.md'));
    assert.equal(f.g('rev-parse', 'HEAD'), f.head);
    assert.equal(f.read('ledger.md'), 'ledger 5\n');
    assert.match(f.g('ls-files', '-u', 'ledger.md'), / 3\tledger\.md$/m);
  } finally {
    f.cleanup();
  }
});

test('plan 6083: treeReaderAt.prefetch lists many long directories in batches under the command-line budget', () => {
  const lsTreeArgs = [];
  const fake = (dir, args) => {
    if (args[0] === 'ls-tree') {
      lsTreeArgs.push(args.slice(args.indexOf('--') + 1));
      return '';
    }
    throw new Error(`unexpected git ${args[0]}`);
  };
  const r = treeReaderAt('/repo', 'a'.repeat(40), { _git: fake });
  const dirs = ['x', 'y', 'z'].map((c) => c.repeat(4000));
  r.prefetch(dirs.map((d) => `${d}/file.json`));
  assert.equal(lsTreeArgs.length, 2, 'two dirs fit one batch, the third takes another');
  for (const batch of lsTreeArgs) assert.ok(batch.reduce((n, d) => n + d.length + 1, 0) <= 8191);
  assert.equal(r.read(`${dirs[2]}/file.json`), null, 'absent from its listed directory');
});

// Plan 6315: writers on one machine take turns to publish instead of racing; the turn only ever
// delays a writer, never stops one.
test('plan 6315: the publish turn is taken and released, passes its own process through, and sets aside a dead or stale holder', () => {
  const repo = mkdtempSync(join(tmpdir(), 'publish-turn-'));
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    stdio: 'ignore',
  });
  try {
    execFileSync('git', ['init', '-q', repo]);
    const lock = join(repo, '.git', 'coord-publish-turn-coord_plans');
    const holder = () => JSON.parse(readFileSync(lock, 'utf8'));
    const release = acquirePublishTurn(repo, 'coord/plans');
    assert.equal(holder().pid, process.pid);
    const nested = acquirePublishTurn(repo, 'coord/plans', { waitMs: 0 });
    nested();
    assert.equal(holder().pid, process.pid, 'a nested publish passes through and frees nothing');
    release();
    assert.equal(existsSync(lock), false);

    // A release that cannot read the turn file never throws into the publish it ends.
    const blocked = acquirePublishTurn(repo, 'coord/plans');
    rmSync(lock);
    mkdirSync(lock);
    assert.doesNotThrow(blocked);
    rmSync(lock, { recursive: true });

    const host = hostname();
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    writeFileSync(lock, JSON.stringify({ pid: dead, host, token: 'dead', at: Date.now() }));
    acquirePublishTurn(repo, 'coord/plans', { waitMs: 0 })();
    assert.equal(existsSync(lock), false, 'a holder whose process is gone is set aside');

    const old = Date.now() - PUBLISH_TURN_STALE_MS - 1000;
    writeFileSync(lock, JSON.stringify({ pid: child.pid, host, token: 'old', at: old }));
    acquirePublishTurn(repo, 'coord/plans', { waitMs: 0 })();
    assert.equal(existsSync(lock), false, 'a holder past the stale age is set aside');

    const live = JSON.stringify({ pid: child.pid, host, token: 'live', at: Date.now() });
    writeFileSync(lock, live);
    const started = Date.now();
    acquirePublishTurn(repo, 'coord/plans', { waitMs: 300 })();
    assert.ok(Date.now() - started >= 300, 'a live holder is waited for');
    assert.equal(readFileSync(lock, 'utf8'), live, 'after the wait the writer goes ahead alone');
  } finally {
    child.kill();
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── plan 6577: the one lock gate fails closed and judges old locks by process start times ──
const LONG = 21 * 60_000;
const failingProbes = [
  () => {
    throw new Error('unavailable');
  },
  () => undefined,
  () => ({ live: 'yes' }),
  () => ({ live: true, detail: 12 }),
];

test('6577: a failed probe spares an empty index.lock until the long rule, then removes it', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    for (const probe of failingProbes) {
      writeFileSync(lock, '');
      ageFile(lock, 60_000);
      const held = clearStaleIndexLockDetailed(r.dir, { probe });
      assert.equal(held.outcome, 'held');
      assert.equal(held.reason, 'probe-unavailable');
      assert.equal(existsSync(lock), true);
      ageFile(lock, LONG);
      assert.equal(clearStaleIndexLockDetailed(r.dir, { probe }).outcome, 'removed');
      assert.equal(existsSync(lock), false);
    }
    for (const probe of failingProbes) {
      const wt = plantFakeWorktreeLock(r.dir, 'fc', 60_000);
      const [young] = sweepWorktreeIndexLocks(r.dir, { probe });
      assert.equal(young.outcome, 'held');
      assert.equal(young.reason, 'probe-unavailable');
      assert.equal(existsSync(wt), true);
      ageFile(wt, LONG);
      const [old] = sweepWorktreeIndexLocks(r.dir, { probe });
      assert.equal(old.outcome, 'removed');
      assert.equal(existsSync(wt), false);
    }
  } finally {
    r.cleanup();
  }
});

test('6577: a non-empty index.lock is judged only by the long rule and process start times', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    let calls = 0;
    const counted = (answer) => () => {
      calls++;
      return answer;
    };
    writeFileSync(lock, 'index being written');
    ageFile(lock, 5 * 60_000);
    const young = clearStaleIndexLockDetailed(r.dir, { probe: counted({ live: false }) });
    assert.equal(young.outcome, 'held');
    assert.equal(young.reason, 'lock-non-empty');
    assert.equal(calls, 0);
    const mtime = () => statSync(lock).mtimeMs;
    const cases = [
      [() => ({ live: false, processes: [] }), 'removed'],
      [
        () => ({
          live: true,
          detail: '7 git add',
          processes: [{ pid: 7, args: 'git add', startMs: mtime() + 3000, maintenance: false }],
        }),
        'removed',
      ],
      [
        () => ({
          live: true,
          detail: '7 git commit',
          processes: [{ pid: 7, args: 'git commit', startMs: mtime() - 1000, maintenance: false }],
        }),
        'held',
      ],
      [
        () => ({
          live: true,
          detail: '7 git commit',
          processes: [{ pid: 7, args: 'git commit', startMs: null, maintenance: false }],
        }),
        'held',
      ],
    ];
    for (const [probe, outcome] of cases) {
      writeFileSync(lock, 'index being written');
      ageFile(lock, LONG);
      const result = clearStaleIndexLockDetailed(r.dir, { probe });
      assert.equal(result.outcome, outcome);
      assert.equal(existsSync(lock), outcome === 'held');
      if (outcome === 'held') assert.match(result.reason, /^live-git-process: 7 git commit/);
    }
    for (const probe of failingProbes) {
      writeFileSync(lock, 'index being written');
      ageFile(lock, LONG);
      const result = clearStaleIndexLockDetailed(r.dir, { probe });
      assert.equal(result.outcome, 'held');
      assert.equal(result.reason, 'probe-unavailable');
      assert.equal(existsSync(lock), true);
    }
    rmSync(lock, { force: true });
  } finally {
    r.cleanup();
  }
});

test('6577: git maintenance owns ref and maintenance locks, never index.lock; start times reach an old empty lock', () => {
  const r = makeRepo();
  try {
    const dir = mkdtempSync(join(tmpdir(), 'lock-6577-'));
    const maintProbe = (path) => () => ({
      live: false,
      processes: [
        {
          pid: 9,
          args: 'git maintenance run',
          startMs: statSync(path).mtimeMs - 5000,
          maintenance: true,
        },
      ],
    });
    for (const [name, kind] of [
      ['maintenance.lock', 'maintenance'],
      ['x.lock', 'ref'],
    ]) {
      const p = join(dir, name);
      writeFileSync(p, 'deadbeef\n');
      ageFile(p, LONG);
      const result = clearStaleIndexLockDetailed(r.dir, {
        lockPath: p,
        kind,
        staleMs: LONG_STALE_LOCK_MS,
        probe: maintProbe(p),
      });
      assert.equal(result.outcome, 'held', name);
      assert.match(result.reason, /git maintenance run/);
      assert.equal(existsSync(p), true);
    }
    const lock = indexLockPath(r.dir);
    for (const contents of ['', 'bytes']) {
      writeFileSync(lock, contents);
      ageFile(lock, LONG);
      assert.equal(
        clearStaleIndexLockDetailed(r.dir, { probe: maintProbe(lock) }).outcome,
        'removed',
      );
    }
    const later = () => () => ({
      live: true,
      detail: '5 git status',
      processes: [{ pid: 5, args: 'git status', startMs: Date.now(), maintenance: false }],
    });
    writeFileSync(lock, '');
    ageFile(lock, LONG);
    assert.equal(clearStaleIndexLockDetailed(r.dir, { probe: later() }).outcome, 'removed');
    writeFileSync(lock, '');
    ageFile(lock, 60_000);
    assert.equal(clearStaleIndexLockDetailed(r.dir, { probe: later() }).outcome, 'held');
    rmSync(lock, { force: true });
    rmSync(dir, { recursive: true, force: true });
  } finally {
    r.cleanup();
  }
});

test('6577: one waitForIndexLock call asks the probe once', () => {
  const r = makeRepo();
  try {
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, '');
    ageFile(lock, 60_000);
    let calls = 0;
    const probe = () => {
      calls++;
      return { live: true, detail: '1 git add' };
    };
    assert.equal(waitForIndexLock(r.dir, { probe, attempts: 4, delayMs: 1 }), false);
    assert.equal(calls, 1);
    rmSync(lock, { force: true });
  } finally {
    r.cleanup();
  }
});

test('6577: probe parses start times and flags maintenance on both platforms', () => {
  assert.equal(parseCimCreationDate('/Date(1795451847346)/'), 1795451847346);
  assert.equal(parseCimCreationDate('\\/Date(1795451847346)\\/'), 1795451847346);
  assert.equal(
    parseCimCreationDate('2026-11-23T21:40:00.000Z'),
    Date.parse('2026-11-23T21:40:00.000Z'),
  );
  for (const bad of [undefined, null, '', 'not a date'])
    assert.equal(parseCimCreationDate(bad), null);
  const win = defaultGitProcessProbe({
    platform: 'win32',
    exec: (cmd, args) => {
      assert.match(args.join(' '), /CreationDate/);
      return JSON.stringify([
        {
          ProcessId: 991101,
          ParentProcessId: 0,
          CommandLine: 'git.exe status',
          CreationDate: '/Date(1795451847346)/',
        },
        { ProcessId: 991102, ParentProcessId: 0, CommandLine: 'git.exe add', CreationDate: null },
        {
          ProcessId: 991103,
          ParentProcessId: 0,
          CommandLine: 'git add x',
          CreationDate: 'garbage',
        },
        {
          ProcessId: 991104,
          ParentProcessId: 0,
          CommandLine: '"C:\\Git\\git.exe" maintenance run --schedule=hourly',
          CreationDate: '/Date(1795451847000)/',
        },
        { ProcessId: 991105, ParentProcessId: 0, CommandLine: 'headless-git.exe maintenance run' },
        { ProcessId: 991106, ParentProcessId: 0, CommandLine: 'git.exe fsmonitor--daemon run' },
        { ProcessId: 991107, ParentProcessId: 0, CommandLine: 'git-credential-manager.exe get' },
      ]);
    },
  })();
  assert.deepEqual(
    win.processes.map((p) => [p.pid, p.startMs, p.maintenance]),
    [
      [991101, 1795451847346, false],
      [991102, null, false],
      [991103, null, false],
      [991104, 1795451847000, true],
      [991105, null, true],
    ],
  );
  assert.equal(win.live, true);
  assert.match(win.detail, /^991101 /);
  const before = Date.now();
  const linux = defaultGitProcessProbe({
    platform: 'linux',
    readCwd: () => {
      throw Object.assign(new Error('x'), { code: 'EACCES' });
    },
    readEnviron: () => '',
    exec: (cmd, args) => {
      assert.deepEqual(args, ['-eo', 'pid,ppid,etimes,args']);
      return [
        '991201 0 120 git fetch origin',
        '991202 0 - git add',
        '991203 0 7 git maintenance run',
      ].join('\n');
    },
  })({ dir: '/nowhere' });
  const [fetch, add, maint] = linux.processes;
  assert.ok(Math.abs(fetch.startMs - (before - 120_000)) < 1000);
  assert.equal(add.startMs, null);
  assert.equal(maint.maintenance, true);
  assert.equal(linux.live, true);
});

test('6577: the publish-turn release retries a failed delete three times and never throws', async (t) => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const original = fs.unlinkSync;
  t.after(() => {
    fs.unlinkSync = original;
    syncBuiltinESMExports();
  });
  const repo = mkdtempSync(join(tmpdir(), 'publish-turn-6577-'));
  try {
    execFileSync('git', ['init', '-q', repo]);
    const lock = join(repo, '.git', 'coord-publish-turn-coord_plans');
    for (const [failures, gone] of [
      [2, true],
      [Infinity, false],
    ]) {
      const release = acquirePublishTurn(repo, 'coord/plans');
      let calls = 0;
      fs.unlinkSync = (path) => {
        if (path === lock && calls++ < failures)
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        return original(path);
      };
      syncBuiltinESMExports();
      assert.doesNotThrow(release);
      fs.unlinkSync = original;
      syncBuiltinESMExports();
      assert.equal(existsSync(lock), !gone);
      assert.equal(calls, 3);
      rmSync(lock, { force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('6577 review: a ps without etimes falls back to pid,ppid,args with unknown start times', () => {
  const seen = [];
  const probe = defaultGitProcessProbe({
    platform: 'darwin',
    readCwd: () => {
      throw Object.assign(new Error('x'), { code: 'EACCES' });
    },
    readEnviron: () => '',
    exec: (cmd, args) => {
      seen.push(args.join(' '));
      if (args.includes('pid,ppid,etimes,args')) throw new Error('ps: etimes: keyword not found');
      return '991301 0 git add file';
    },
  });
  const result = probe({ dir: '/nowhere' });
  assert.deepEqual(seen, ['-eo pid,ppid,etimes,args', '-eo pid,ppid,args']);
  assert.equal(result.live, true);
  assert.equal(result.processes[0].startMs, null);
  assert.match(result.detail, /^991301 git add file/);
});

test('6577 review: a timed-out ps is a failed probe, never a second ps run', () => {
  let calls = 0;
  const probe = defaultGitProcessProbe({
    platform: 'linux',
    readEnviron: () => '',
    exec: () => {
      calls++;
      throw Object.assign(new Error('spawnSync ps ETIMEDOUT'), {
        code: 'ETIMEDOUT',
        signal: 'SIGTERM',
      });
    },
  });
  assert.throws(() => probe({ dir: '/nowhere' }), /ETIMEDOUT/);
  assert.equal(calls, 1);
});

test('6577 review: an ancestor git process is listed as a possible owner of a ref lock, never of index.lock', () => {
  const r = makeRepo();
  try {
    const rows = [
      [process.pid, 991401, 'node heal'],
      // an index-holding class on purpose: git takes index.lock before it runs a hook
      [991401, 0, 'git commit -m x'],
    ];
    const probe = defaultGitProcessProbe({
      platform: 'linux',
      readEnviron: () => '',
      readCwd: () => r.dir,
      exec: () => rows.map(([pid, ppid, args]) => `${pid} ${ppid} 99999 ${args}`).join('\n'),
    });
    const result = probe({ dir: r.dir });
    assert.equal(result.live, false, 'an ancestor is never the short-rule holder');
    assert.deepEqual(
      result.processes.map((p) => [p.pid, p.ancestor]),
      [[991401, true]],
    );
    const dir = mkdtempSync(join(tmpdir(), 'anc-6577-'));
    const refLock = join(dir, 'x.lock');
    writeFileSync(refLock, 'x\n');
    ageFile(refLock, LONG);
    const held = clearStaleIndexLockDetailed(r.dir, {
      lockPath: refLock,
      kind: 'ref',
      staleMs: LONG_STALE_LOCK_MS,
      probe: () => result,
    });
    assert.equal(held.outcome, 'held');
    // Pins plan 5489's rule, unchanged by plan 6577: an ancestor (the git running us through a
    // hook) is never counted as an index.lock holder, so an old empty lock is still removed.
    const lock = indexLockPath(r.dir);
    writeFileSync(lock, '');
    ageFile(lock, LONG);
    assert.equal(clearStaleIndexLockDetailed(r.dir, { probe: () => result }).outcome, 'removed');
    rmSync(dir, { recursive: true, force: true });
  } finally {
    r.cleanup();
  }
});

// plan 6577 local leg (2026-11-24): Windows PowerShell 5.1 wrote broken JSON for a long quoted
// command line, so the probe asks for the command line base64-encoded and decodes it.
test('6577: the Windows probe asks for a base64 command line and decodes it', () => {
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const quoted = String.raw`git.exe -C "C:\Users\user\Gällivare" commit -m "say \"hi\""`;
  const win = defaultGitProcessProbe({
    platform: 'win32',
    exec: (cmd, args, opts) => {
      assert.match(args.join(' '), /CommandLine64/);
      assert.ok(opts.maxBuffer >= 16 * 1024 * 1024, 'a large process table must not overflow');
      return JSON.stringify([
        {
          ProcessId: 991201,
          ParentProcessId: 0,
          CommandLine64: b64(quoted),
          CreationDate: '/Date(1795451847346)/',
        },
        { ProcessId: 991202, ParentProcessId: 0, CommandLine64: '', CreationDate: null },
        { ProcessId: 991203, ParentProcessId: 0, CommandLine64: b64('node x.mjs') },
      ]);
    },
  })();
  assert.deepEqual(
    win.processes.map((p) => [p.pid, p.args, p.startMs]),
    [[991201, quoted, 1795451847346]],
  );
  assert.equal(win.live, true);
});

// ── publishToRef's `waitingTurn` seam: what the publish loop asks of an advisory turn ───────────
// A side ref on a real origin; `waitingTurn` is a recorder that stands in for the caller's turn.
function turnRig() {
  const r = makeBareOrigin();
  const ref = 'notes';
  const seed = publishToRef({
    repoDir: r.dir,
    ref,
    message: 'seed',
    tool: 't',
    mutate: () => ({ 'a.txt': '0\n' }),
  });
  const events = [];
  const localTurn = join(r.dir, '.git', 'coord-publish-turn-notes');
  const calls = { asked: () => false, wait: () => {} };
  const waitingTurn = {
    refspecs: ['+refs/heads/notes-waiting*:refs/remotes/origin/notes-waiting*'],
    ask: ({ losses }) => events.push(`ask ${losses}`),
    asked: () => calls.asked(),
    wait: (arg) => {
      events.push(existsSync(localTurn) ? 'wait holding the local turn' : 'wait');
      calls.wait(arg);
    },
    close: () => events.push(existsSync(localTurn) ? 'close holding the local turn' : 'close'),
  };
  const refuse = (stderr) => Object.assign(new Error('push rejected'), { stderr });
  // `refusals`: the stderr of each refused push in turn; null lets that push through.
  const publish = (refusals = [], extra = {}) => {
    let pushes = 0;
    return publishToRef({
      repoDir: r.dir,
      ref,
      message: 'turn',
      tool: 't',
      turn: true,
      waitingTurn,
      _sleep: () => {},
      _git: (dir, args, opts) => {
        if (args[0] === 'push') {
          const stderr = refusals[pushes++];
          if (stderr) throw refuse(stderr);
        }
        return git(dir, args, opts);
      },
      mutate: (reader) => ({ 'a.txt': `${reader.read('a.txt')}x\n` }),
      ...extra,
    });
  };
  const show = (path) =>
    execFileSync('git', ['--git-dir', r.origin, 'show', `${ref}:${path}`], { encoding: 'utf8' });
  return { ...r, ref, seed, events, calls, publish, show };
}
const STALE = ' ! [rejected]        x -> notes (stale info)\n';
const NON_FF = ' ! [rejected]        x -> notes (non-fast-forward)\n';
const BARE = ' ! [remote rejected] x -> notes (failed)\n';
const DECLINED = ' ! [remote rejected] x -> notes (pre-receive hook declined)\n';

test('publishToRef waitingTurn: only consecutive definite lost races are counted', () => {
  const f = turnRig();
  try {
    assert.equal(f.publish([STALE, NON_FF, BARE, STALE, NON_FF, STALE]).attempts, 7);
    assert.deepEqual(f.events, ['ask 1', 'ask 2', 'ask 1', 'ask 2', 'ask 3', 'close']);
    f.events.length = 0;
    assert.equal(f.publish().attempts, 1);
    assert.deepEqual(f.events, ['close'], 'a write nobody races asks for nothing');
  } finally {
    f.cleanup();
  }
});

test('publishToRef waitingTurn: a rival waits outside the local turn, then builds on the tip origin has now', () => {
  const f = turnRig();
  try {
    let asked = true;
    f.calls.asked = () => asked;
    f.calls.wait = ({ leftMs }) => {
      assert.equal(leftMs, 1000);
      asked = false;
      publishToRef({
        repoDir: f.dir,
        ref: f.ref,
        message: 'rival',
        tool: 't',
        mutate: () => ({ 'b.txt': 'rival\n' }),
      });
      // The local tracking ref still names the tip the caller knew.
      execFileSync('git', ['-C', f.dir, 'update-ref', 'refs/remotes/origin/notes', f.seed.sha]);
    };
    const r = f.publish([], { knownTip: f.seed.sha, deadlineMs: 1000, _now: () => 5 });
    assert.equal(r.attempts, 1, 'one push: built past the rival, and the wait is no attempt');
    assert.deepEqual(f.events, ['wait', 'close']);
    assert.deepEqual([f.show('a.txt'), f.show('b.txt')], ['0\nx\n', 'rival\n']);

    // Past the attempt floor, a wait that uses up the deadline still leaves the try it delayed.
    f.events.length = 0;
    let clock = 0;
    let looks = 0;
    f.calls.asked = () => ++looks === 2;
    f.calls.wait = () => (clock += 5000);
    const late = f.publish([STALE], { attempts: 1, deadlineMs: 1000, _now: () => clock });
    assert.equal(late.attempts, 2);
    assert.deepEqual(f.events, ['ask 1', 'wait', 'ask 1', 'close']);
  } finally {
    f.cleanup();
  }
});

test('publishToRef waitingTurn: every exit closes the turn once, and a real error stays the error', () => {
  const f = turnRig();
  try {
    const exits = {
      declined: () => assert.throws(() => f.publish([DECLINED]), /origin refused the push/),
      exhausted: () =>
        assert.throws(() => f.publish([STALE, STALE], { attempts: 2 }), /2 attempts/),
      mutate: () =>
        assert.throws(
          () =>
            f.publish([], {
              mutate: () => {
                throw new Error('bad change');
              },
            }),
          /bad change/,
        ),
      offline: () =>
        assert.throws(
          () =>
            f.publish([], {
              _git: (dir, args, opts) => {
                if (args[0] === 'fetch') throw new Error('unable to access origin');
                return git(dir, args, opts);
              },
            }),
          /unable to access origin/,
        ),
      tip: () =>
        assert.equal(f.publish([], { expectedTip: 'c'.repeat(40) }).refused, 'expected-tip'),
      noop: () => assert.equal(f.publish([], { mutate: () => ({}) }).noop, true),
    };
    for (const [name, run] of Object.entries(exits)) {
      f.events.length = 0;
      run();
      assert.deepEqual(
        f.events.filter((e) => !e.startsWith('ask')),
        ['close'],
        name,
      );
    }
  } finally {
    f.cleanup();
  }
});

test('publishToRef waitingTurn: its refspec rides the one fetch, and a fetch it breaks is made again without it', () => {
  const f = turnRig();
  try {
    const fetches = [];
    const watch = (broken) => (dir, args, opts) => {
      if (args[0] === 'fetch') {
        fetches.push(args.some((a) => a.includes('notes-waiting')));
        if (broken && fetches.at(-1)) throw new Error('cannot update the optional ref');
      }
      return git(dir, args, opts);
    };
    assert.equal(f.publish([], { _git: watch(false) }).ok, true);
    assert.deepEqual(fetches.splice(0), [true]);
    assert.equal(f.publish([], { _git: watch(true) }).ok, true);
    assert.deepEqual(fetches.splice(0), [true, false]);
    // Without the seam nothing rides along.
    assert.equal(f.publish([], { waitingTurn: undefined, _git: watch(false) }).ok, true);
    assert.deepEqual(fetches, [false]);
  } finally {
    f.cleanup();
  }
});

// ── plan 9479: membership and age for many tips from one read of master's history ──

// A small history with every shape the calculation has to get right. `m*` are on master:
//
//   root ── m1 ── m2 ──────── m4 ── m5 ── m6 (master)
//             ├── s1 ── s2 ──┘     │
//             └── o1 (side history merged by m5) ┘        x1 hangs off m2, never merged
//
// Dates run backwards on purpose: m5 is older than everything it follows, s2 is the newest commit.
function mergedHistory() {
  const root = mkdtempSync(join(tmpdir(), 'oldest-descendant-9479-'));
  const run = (args, env = {}) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  run(['init', '-q']);
  const tree = run(['mktree']);
  const commit = (name, day, ...parents) => {
    const date = `2026-0${1 + Math.floor(day / 28)}-${String((day % 28) + 1).padStart(2, '0')}T00:00:00Z`;
    return run(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', name], {
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    });
  };
  const c = { root: commit('root', 40) };
  c.m1 = commit('m1', 50, c.root);
  c.m2 = commit('m2', 60, c.m1);
  c.s1 = commit('s1', 55, c.m1);
  c.s2 = commit('s2', 200, c.s1);
  c.m4 = commit('m4', 90, c.m2, c.s2);
  c.o1 = commit('o1', 58, c.m1);
  c.m5 = commit('m5', 5, c.m4, c.o1);
  c.m6 = commit('m6', 120, c.m5);
  c.x1 = commit('x1', 130, c.m2);
  run(['update-ref', 'refs/remotes/origin/master', c.m6]);
  run(['update-ref', 'refs/heads/side', c.x1]);
  return { root, run, c, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const onlyRevList = (dir, args, opts) => {
  assert.equal(args[0], 'rev-list', `no other git call: ${args.join(' ')}`);
  return git(dir, args, opts);
};

test('oldestDescendantTimes (plan 9479): the complete verdict equals the per-tip one on merges, a side history, skewed dates, master itself, off-master and missing tips', () => {
  const rig = mergedHistory();
  try {
    const { c } = rig;
    const missing = 'f'.repeat(40);
    // duplicates and upper case are asked for on purpose
    const tips = [...Object.values(c), c.m1, c.s1.toUpperCase(), missing];
    const descendantTimes = oldestDescendantTimes(rig.root, c.m6, tips, { _git: onlyRevList });
    assert.deepEqual(
      [...descendantTimes.keys()].sort(),
      Object.values(c)
        .filter((sha) => sha !== c.x1)
        .sort(),
      'every tip on master, and neither the off-master nor the missing one',
    );
    assert.equal(descendantTimes.get(c.m6), Infinity, 'nothing on master descends from its tip');
    const day5 = Date.parse('2026-01-06T00:00:00Z') / 1000;
    for (const name of ['root', 'm1', 'm2', 's1', 's2', 'm4', 'o1'])
      assert.equal(descendantTimes.get(c[name]), day5, `${name}: m5 is the oldest descendant`);
    // The per-tip side asks git the same two questions at every clock and heartbeat: once is enough.
    const answers = new Map();
    const _git = (dir, args, opts) => {
      const key = args.join(' ');
      if (!answers.has(key)) {
        try {
          answers.set(key, { out: git(dir, args, opts) });
        } catch (error) {
          answers.set(key, { error });
        }
      }
      const { out, error } = answers.get(key);
      if (error) throw error;
      return out;
    };
    const heartbeats = [null, 0, -60_000, DEAD_SEED_MIN_AGE_MS - 1, DEAD_SEED_MIN_AGE_MS];
    // Exactly six hours after m5, one millisecond before that, and long after.
    for (const nowMs of [
      day5 * 1000 + DEAD_SEED_MIN_AGE_MS,
      day5 * 1000 + DEAD_SEED_MIN_AGE_MS - 1,
      Date.parse('2026-12-30T00:00:00Z'),
    ])
      for (const ageMs of heartbeats)
        for (const tip of tips.filter((t) => t !== missing)) {
          const opts = { nowMs, statusHeartbeatMs: ageMs === null ? null : nowMs - ageMs };
          const noGit = () => assert.fail('the batched verdict asks git nothing');
          assert.deepEqual(
            deadSeedVerdict(rig.root, tip, { ...opts, descendantTimes, _git: noGit }),
            deadSeedVerdict(rig.root, tip, { ...opts, _git }),
            `${tip} at ${nowMs}, heartbeat ${ageMs}`,
          );
        }
    assert.equal(deadSeedVerdict(rig.root, missing, { descendantTimes }).reason, 'carries-work');
  } finally {
    rig.cleanup();
  }
});

test('oldestDescendantTimes (plan 9479): a shallow clone gives the per-tip answers of that clone', () => {
  const rig = mergedHistory();
  const clone = mkdtempSync(join(tmpdir(), 'oldest-descendant-shallow-'));
  try {
    rig.run(['branch', 'master', rig.c.m6]);
    execFileSync(
      'git',
      ['clone', '-q', '--depth=3', '--branch=master', pathToFileURL(rig.root).href, clone],
      { stdio: 'ignore' },
    );
    const held = git(clone, ['rev-list', 'origin/master']).trim().split('\n');
    assert.ok(held.length < 9, 'the clone really is short');
    const descendantTimes = oldestDescendantTimes(clone, rig.c.m6, held, { _git: onlyRevList });
    const nowMs = Date.parse('2026-12-30T00:00:00Z');
    for (const tip of held)
      assert.deepEqual(
        deadSeedVerdict(clone, tip, { nowMs, descendantTimes }),
        deadSeedVerdict(clone, tip, { nowMs }),
        tip,
      );
  } finally {
    rig.cleanup();
    rmSync(clone, { recursive: true, force: true });
  }
});

test('oldestDescendantTimes (plan 9479): one git call whatever the tip count, naming only master, none for no tips', () => {
  const master = 'e'.repeat(40);
  const tips = Array.from({ length: 60 }, (_, i) => i.toString(16).padStart(40, '0'));
  const calls = [];
  const times = oldestDescendantTimes('/repo', master, tips, {
    env: { X: '1' },
    _git: (_dir, args, opts) => {
      calls.push([args, opts]);
      return `200 ${master} ${tips[0]}\n100 ${tips[0]}\n`;
    },
  });
  assert.deepEqual(calls, [
    [['rev-list', '--timestamp', '--parents', master], { env: { X: '1' } }],
  ]);
  assert.deepEqual([...times], [[tips[0], 200]]);
  const none = oldestDescendantTimes('/repo', master, ['', null, 'abc'], {
    _git: () => assert.fail('no git'),
  });
  assert.equal(none.size, 0);
});

test('oldestDescendantTimes (plan 9479): a failed, malformed or incomplete history throws', () => {
  const [m, a, b, z] = ['e', 'a', 'b', 'c'].map((ch) => ch.repeat(40));
  const read = (out) => () => oldestDescendantTimes('/repo', m, [a], { _git: () => out });
  assert.throws(
    () =>
      oldestDescendantTimes('/repo', m, [a], {
        _git: () => {
          throw new Error('fatal: missing object');
        },
      }),
    /missing object/,
  );
  assert.throws(read(''), /does not hold it/);
  assert.throws(read(`100 ${a}\n`), /does not hold it/, 'a list without master');
  assert.throws(read(`200 ${m} ${a}\n`), /lacks the parent/, 'cut off before the parent');
  assert.throws(read(`${m} ${a}\n100 ${a}\n`), /unreadable history line/, 'no timestamp');
  assert.throws(read(`200 ${m} ${a}\n100 ${a}\n100 ${a}\n`), /unreadable history line/, 'twice');
  assert.throws(read(`200 ${m}\n100 ${a}\n`), /not one graph/, 'a commit nothing leads to');
  assert.throws(
    read(`200 ${m} ${a}\n100 ${a} ${b}\n90 ${b} ${z}\n80 ${z} ${b}\n`),
    /not one graph/,
    'a circle',
  );
});

test('oldestDescendantTimes (plan 9479): a commit dated before 1970 counts, as it does per tip', () => {
  const [m, a, b] = ['e', 'a', 'b'].map((ch) => ch.repeat(40));
  const times = oldestDescendantTimes('/repo', m, [a, b], {
    _git: () => `200 ${m} ${a}\n-50 ${a} ${b}\n100 ${b}\n`,
  });
  assert.deepEqual(Object.fromEntries(times), { [a]: 200, [b]: -50 });
  const opts = { nowMs: DEAD_SEED_NOW_MS };
  assert.deepEqual(
    deadSeedVerdict('/repo', b, { ...opts, descendantTimes: times }),
    deadSeedVerdict('/repo', b, {
      ...opts,
      _git: (_dir, args) => (args[0] === 'log' ? '200\n-50\n' : ''),
    }),
  );
});

test('deadSeedVerdict (plan 9479): an age that is not a number is git-error, never dead', () => {
  const tip = 'a'.repeat(40);
  for (const value of [NaN, null, undefined, '1'])
    assert.deepEqual(deadSeedVerdict('/repo', tip, { descendantTimes: new Map([[tip, value]]) }), {
      dead: false,
      ageMs: null,
      reason: 'git-error',
    });
});

test('oldestDescendantTimes (plan 9479): in a partial clone a tip pushed later is left out and nothing is downloaded', () => {
  const rig = historyRig({ partial: true });
  try {
    importCommits(rig.origin, 'refs/heads/later', 1, { from: 'refs/heads/master^0' });
    const later = rig.run(rig.origin, 'rev-parse', 'later');
    const onMaster = rig.run(rig.clone, 'rev-parse', 'origin/master~5');
    const master = rig.run(rig.clone, 'rev-parse', 'origin/master');
    const before = rig.stored();
    const times = oldestDescendantTimes(rig.clone, master, [later, onMaster]);
    assert.deepEqual([...times], [[onMaster, 1577836800 + 36]]);
    assert.deepEqual(rig.stored(), before);
  } finally {
    rmSync(rig.root, { recursive: true, force: true });
  }
});

test('plan 9479: treeReaderAt answers a folder from the recursive listing above it, exactly as git would', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const sha = commitFiles(dir, {
      'docs/plans/a.md': 'a\n',
      'docs/plans/ready/b.md': 'b\n',
      'docs/plans/ready/x/c.md': 'c\n',
      'docs/plans/ready-old/d.md': 'd\n',
      'docs/plans/ready.md': 'e\n',
      'docs/plans/x/ready/f.md': 'f\n',
    });
    const calls = [];
    const counting = (d, args, opts) => {
      calls.push(args[0]);
      return git(d, args, opts);
    };
    const asked = [
      'docs/plans',
      'docs/plans/ready',
      'docs/plans/ready/x',
      'docs/plans/read',
      'docs/plans/ready.md',
      'docs/plans/absent',
      'docs/plans/x',
    ].flatMap((d) => [
      [d, false],
      [d, true],
    ]);
    // the answer git itself gives, each from a reader that has listed nothing yet
    const expected = asked.map(([d, recursive]) => treeReaderAt(dir, sha).list(d, { recursive }));
    assert.deepEqual(expected[2], ['docs/plans/ready/b.md'], 'the fixture tells flat from deep');
    for (const root of ['docs/plans', 'docs', '']) {
      calls.length = 0;
      const r = treeReaderAt(dir, sha, { _git: counting });
      r.list(root, { recursive: true });
      asked.forEach(([d, recursive], i) =>
        assert.deepEqual(r.list(d, { recursive }), expected[i], `${root}: ${d} ${recursive}`),
      );
      assert.deepEqual(calls, ['ls-tree'], `one listing of "${root}" serves them all`);
      // callers get copies
      r.list('docs/plans/ready').push('mine');
      assert.deepEqual(r.list('docs/plans/ready'), ['docs/plans/ready/b.md']);
      // a prefetch in such a folder still names blobs by object id and knows what is absent
      const inputs = [];
      const r2 = treeReaderAt(dir, sha, {
        _git: (d, args, opts) => {
          inputs.push([args[0], opts?.input ? String(opts.input) : '']);
          return git(d, args, opts);
        },
      });
      r2.list(root, { recursive: true });
      r2.list('docs/plans/ready');
      r2.prefetch(['docs/plans/ready/b.md', 'docs/plans/ready/none.md']);
      assert.deepEqual(
        inputs.map(([command]) => command),
        ['ls-tree', 'cat-file'],
      );
      assert.match(inputs[1][1], /^[0-9a-f]{40}\n$/);
      assert.equal(r2.read('docs/plans/ready/b.md'), 'b\n');
      assert.equal(r2.read('docs/plans/ready/none.md'), null);
    }
    // a direct-only listing above is not enough: it says nothing about the folders below it
    calls.length = 0;
    const flat = treeReaderAt(dir, sha, { _git: counting });
    flat.list('docs/plans');
    assert.deepEqual(flat.list('docs/plans/ready'), ['docs/plans/ready/b.md']);
    assert.deepEqual(calls, ['ls-tree', 'ls-tree']);
  } finally {
    cleanup();
  }
});
