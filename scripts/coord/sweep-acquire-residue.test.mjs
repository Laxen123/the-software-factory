import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/sweep-acquire-residue.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { isResidueDiff, slugFromRel, modifiedPlanFiles, sweep } from './sweep-acquire-residue.mjs';
import { git } from './coord-git.mjs';
import { claimRef } from './coord-refs.mjs';
import { BOARD_START, BOARD_END } from './board-lib.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// plan 338: git exports GIT_DIR / GIT_WORK_TREE / … into hook + test subprocesses, which
// OVERRIDE `git -C <tmpdir>`. Clear them so every git call honours -C <tmpdir>.
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

// ── pure helpers ─────────────────────────────────────────────────────────────

const FLIP_DIFF = [
  'diff --git a/p.md b/p.md',
  '--- a/p.md',
  '+++ b/p.md',
  '@@ -5,1 +5,2 @@',
  '-**Status:** 📋 READY — opened 2026-06-20.',
  '+**Status:** 🔄 IN PROGRESS — picked up 2026-06-20 by `H` in `worktree-050-Infra-foo`.',
  '+**Previous status:** 📋 READY — opened 2026-06-20.',
].join('\n');

test('isResidueDiff: a pure Status flip to IN PROGRESS is residue', () => {
  assert.equal(isResidueDiff(FLIP_DIFF), true);
});

test('isResidueDiff: a flip that ALSO changes another line is NOT residue (surface, do not auto-revert)', () => {
  const diff = FLIP_DIFF + '\n-Body.\n+Body EDITED.';
  assert.equal(isResidueDiff(diff), false);
});

test('isResidueDiff: a diff with no IN PROGRESS Status is NOT residue', () => {
  const diff = ['--- a/p.md', '+++ b/p.md', '-Body.', '+Body edited.'].join('\n');
  assert.equal(isResidueDiff(diff), false);
});

test('isResidueDiff: an INSERTED Status (no prior Status line) still counts, blank added lines tolerated', () => {
  const diff = [
    '--- a/p.md',
    '+++ b/p.md',
    ' > banner',
    '+',
    '+**Status:** 🔄 IN PROGRESS — picked up 2026-06-20 by `H` in `worktree-050-X`.',
  ].join('\n');
  assert.equal(isResidueDiff(diff), true);
});

test('isResidueDiff: a SECOND-claim flip that removes a whole stale Status+Previous-status+Override block is still residue (plan 2415 — flipStatusToInProgress now replaces the whole block, not just the Status line)', () => {
  const diff = [
    'diff --git a/p.md b/p.md',
    '--- a/p.md',
    '+++ b/p.md',
    '@@ -5,3 +5,2 @@',
    '-**Status:** 🔄 IN PROGRESS — picked up 2026-06-01 by `PC0` in `worktree-050-Infra-foo`.',
    '-**Previous status:** 📋 READY — opened 2026-05-30.',
    '-**Override:** operator pickup 2026-06-01 satisfied the `waiting-operator/` gate (auto-projected by `claim-plan acquire`).',
    '+**Status:** 🔄 IN PROGRESS — picked up 2026-06-20 by `H` in `worktree-050-Infra-foo`.',
    '+**Previous status:** 🔄 IN PROGRESS — picked up 2026-06-01 by `PC0` in `worktree-050-Infra-foo`.',
  ].join('\n');
  assert.equal(isResidueDiff(diff), true);
});

test('slugFromRel strips the folder and .md', () => {
  assert.equal(slugFromRel('docs/superpowers/plans/ready/050-Infra-foo.md'), '050-Infra-foo');
});

test('modifiedPlanFiles: picks modified plan files under ready/ + waiting-*/, skips others', () => {
  const porcelain = [
    ' M docs/superpowers/plans/ready/050-Infra-foo.md',
    ' M docs/superpowers/plans/waiting-trip/051-DQ-bar.md',
    ' M docs/superpowers/plans/in-progress/052-X-baz.md', // in-progress is past the flip — skip
    ' M scripts/coord/coord-git.mjs', // not a plan — skip
    '?? docs/superpowers/plans/ready/099-New-untracked.md', // untracked — skip
    ' D docs/superpowers/plans/ready/053-Del-gone.md', // deleted — skip
  ].join('\n');
  const hits = modifiedPlanFiles(porcelain);
  assert.deepEqual(
    hits.map((h) => h.rel),
    [
      'docs/superpowers/plans/ready/050-Infra-foo.md',
      'docs/superpowers/plans/waiting-trip/051-DQ-bar.md',
    ],
  );
  assert.deepEqual(
    hits.map((h) => h.id),
    ['050', '051'],
  );
});

// ── integration: real temp repo ──────────────────────────────────────────────

// A well-formed board doc (real BOARD-START/BOARD-END sentinels, board-lib's 6-cell shape) so
// hasBoardRow's F-010 column-aware parse has something real to parse. `rowSlug` adds a genuine
// row (cell 0 = rowSlug) simulating a live claim; `proseMention` adds a DIFFERENT row whose Resume
// prose merely MENTIONS a slug — the exact false-positive hazard F-010 closes.
function boardDoc({ rowSlug, proseMention } = {}) {
  const rows = [];
  if (rowSlug) rows.push(`| ${rowSlug} | \`abc123\` | 🔄 ACTIVE | plan | 2026-06-20 | — |`);
  if (proseMention)
    rows.push(
      `| other-slug | \`abc123\` | 🔄 ACTIVE | plan | 2026-06-20 | QUEUED behind ${proseMention}'s 🟢 LANDING mutex |`,
    );
  return [
    '# Board',
    '',
    BOARD_START,
    '| slug | tip | state | plan | touched | resume |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    BOARD_END,
    '',
  ].join('\n');
}

function makeRepo({ board = false, boardRowSlug = null, boardProseMention = null } = {}) {
  const origin = mkdtempSync(join(tmpdir(), 'sweep-resid-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
  const dir = mkdtempSync(join(tmpdir(), 'sweep-resid-work-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'master');
  g('config', 'user.email', 't@t.t');
  g('config', 'user.name', 'T');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.autocrlf', 'false');
  g('remote', 'add', 'origin', origin);
  const planRel = 'docs/superpowers/plans/ready/050-Infra-foo.md';
  const planAbs = join(dir, ...planRel.split('/'));
  mkdirSync(dirname(planAbs), { recursive: true });
  writeFileSync(
    planAbs,
    ['# 050-Infra-foo', '', '**Status:** 📋 READY — opened 2026-06-20.', '', 'Body.', ''].join(
      '\n',
    ),
  );
  if (board || boardRowSlug || boardProseMention) {
    writeFileSync(
      join(dir, 'handoff-board.md'),
      boardDoc({ rowSlug: boardRowSlug, proseMention: boardProseMention }),
    );
  }
  g('add', '-A');
  g('commit', '-qm', 'seed');
  g('push', '-q', 'origin', 'master');
  const flip = () => {
    const before = readFileSync(planAbs, 'utf8');
    writeFileSync(
      planAbs,
      before.replace(
        /\*\*Status:\*\* .*/,
        '**Status:** 🔄 IN PROGRESS — picked up 2026-06-20 by `H` in `worktree-050-Infra-foo`.\n**Previous status:** 📋 READY — opened 2026-06-20.',
      ),
    );
    return before;
  };
  const pushClaimRef = (id) => {
    const tree = execFileSync('git', ['-C', dir, 'mktree'], { input: '', encoding: 'utf8' }).trim();
    const commit = execFileSync('git', ['-C', dir, 'commit-tree', tree, '-m', `claim plan=${id}`], {
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['-C', dir, 'push', 'origin', `${commit}:${claimRef(id)}`]);
  };
  return {
    dir,
    g,
    planAbs,
    planRel,
    flip,
    pushClaimRef,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(origin, { recursive: true, force: true });
    },
  };
}

test('sweep: reverts a clearly-orphaned acquire residue (no ref/worktree/board)', () => {
  const r = makeRepo();
  try {
    const before = r.flip();
    assert.match(readFileSync(r.planAbs, 'utf8'), /🔄 IN PROGRESS/); // sanity: residue present
    const res = sweep(r.dir, { log: () => {} });
    assert.equal(res.reverted.length, 1);
    assert.equal(res.reverted[0].rel, r.planRel);
    assert.equal(readFileSync(r.planAbs, 'utf8'), before, 'body reverted to committed content');
    assert.equal(r.g('status', '--porcelain').trim(), '', 'tree clean after the sweep');
  } finally {
    r.cleanup();
  }
});

test('sweep: does NOT revert when a live claim ref exists (surfaces instead — never clobber a live acquire)', () => {
  const r = makeRepo();
  try {
    const before = r.flip();
    r.pushClaimRef('050'); // a LIVE acquire holds the ref mid-projection
    const res = sweep(r.dir, { log: () => {} });
    assert.equal(res.reverted.length, 0, 'must not revert a live-claim flip');
    assert.equal(res.surfaced.length, 1);
    assert.notEqual(
      readFileSync(r.planAbs, 'utf8'),
      before,
      'the live flip is left intact, not clobbered',
    );
  } finally {
    r.cleanup();
  }
});

test('sweep: a flip touching more than the Status line is surfaced, not reverted', () => {
  const r = makeRepo();
  try {
    r.flip();
    // also edit the Body — now it is not a pure flip
    const cur = readFileSync(r.planAbs, 'utf8');
    writeFileSync(r.planAbs, cur.replace('Body.', 'Body EDITED.'));
    const res = sweep(r.dir, { log: () => {} });
    assert.equal(res.reverted.length, 0);
    assert.equal(res.surfaced.length, 1);
    assert.match(res.surfaced[0].reason, /more than a Status flip/);
  } finally {
    r.cleanup();
  }
});

test('sweep --dry-run: reports the orphaned residue but changes nothing', () => {
  const r = makeRepo();
  try {
    r.flip();
    const res = sweep(r.dir, { dryRun: true, log: () => {} });
    assert.equal(res.reverted.length, 0, 'dry-run reverts nothing');
    assert.match(
      readFileSync(r.planAbs, 'utf8'),
      /🔄 IN PROGRESS/,
      'flip still present after dry-run',
    );
  } finally {
    r.cleanup();
  }
});

test('sweep: does NOT revert when a board row exists for the slug (cell 0 exact match) — surfaces instead', () => {
  const r = makeRepo({ boardRowSlug: '050-Infra-foo' });
  try {
    const before = r.flip();
    const res = sweep(r.dir, { log: () => {} });
    assert.equal(res.reverted.length, 0, 'must not revert a flip with a genuine board row');
    assert.equal(res.surfaced.length, 1);
    assert.notEqual(readFileSync(r.planAbs, 'utf8'), before, 'the live flip is left intact');
  } finally {
    r.cleanup();
  }
});

test("sweep: F-010 — a slug MENTIONED IN ANOTHER ROW'S PROSE (not cell 0) no longer false-positives as owned", () => {
  // Regression guard for the pre-fix whole-file substring match: a sibling row's Resume prose
  // cross-referencing "050-Infra-foo" (e.g. "QUEUED behind 050-Infra-foo's LANDING mutex") used to
  // read as a live board row for 050-Infra-foo and block the revert — defeating the sweep's GC
  // purpose even though NO row is actually keyed on that slug (column-aware board-lib parsing
  // fixes this).
  const r = makeRepo({ boardProseMention: '050-Infra-foo' });
  try {
    const before = r.flip();
    const res = sweep(r.dir, { log: () => {} });
    assert.equal(res.reverted.length, 1, 'a prose MENTION must not be mistaken for an owning row');
    assert.equal(readFileSync(r.planAbs, 'utf8'), before, 'body reverted to committed content');
  } finally {
    r.cleanup();
  }
});

test('sweep: F-011 — a transient `git worktree list` failure is treated as LIVE (fail-safe), never auto-reverted', () => {
  const r = makeRepo();
  try {
    r.flip();
    const flakyGit = (dir, args, opts) => {
      if (args[0] === 'worktree') throw new Error('boom: transient worktree-list failure');
      return git(dir, args, opts);
    };
    const res = sweep(r.dir, { log: () => {}, _git: flakyGit });
    assert.equal(
      res.reverted.length,
      0,
      'a probe error must never bias toward the destructive revert',
    );
    assert.equal(res.surfaced.length, 1);
  } finally {
    r.cleanup();
  }
});

test('sweep: (review 2026-07-04) status/diff/checkout ALL route through the injected _git seam, not just the liveness probes', () => {
  // Pre-fix, only hasClaimRef/hasWorktree honored `_git`; sweep's own status/diff and — critically
  // — the destructive `checkout HEAD --` revert bypassed the seam and always hit the real repo, so
  // a caller/test that injected `_git` to fully sandbox sweep's destructive path was silently still
  // executing against the real working tree.
  const r = makeRepo();
  try {
    r.flip();
    const seen = [];
    const recordingGit = (dir, args, opts) => {
      seen.push(args[0]);
      return git(dir, args, opts);
    };
    const res = sweep(r.dir, { log: () => {}, _git: recordingGit });
    assert.equal(res.reverted.length, 1, 'an orphaned residue is reverted (so the checkout ran)');
    for (const verb of ['status', 'diff', 'checkout']) {
      assert.ok(seen.includes(verb), `sweep's '${verb}' call must route through the _git seam`);
    }
  } finally {
    r.cleanup();
  }
});
