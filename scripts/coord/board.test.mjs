import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/board.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, withRetry, STATE_ALIASES } from './board.mjs';
import { PAUSED_STATE, LANDING_STATE } from './board-lib.mjs';
import { readCoordOpJournal } from './coord-git.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const BOARD_MJS = fileURLToPath(new URL('./board.mjs', import.meta.url));

test('parseArgs splits command, positional slug, and --flags', () => {
  const a = parseArgs(['set-state', 'my-slug', '🟢 LANDING']);
  assert.equal(a.cmd, 'set-state');
  assert.deepEqual(a.positionals, ['my-slug', '🟢 LANDING']);
  const b = parseArgs([
    'claim',
    'slug',
    '--state',
    'ACTIVE',
    '--plan-claim',
    'text here',
    '--tip',
    'sha',
  ]);
  assert.equal(b.flags.state, 'ACTIVE');
  assert.equal(b.flags['plan-claim'], 'text here');
  assert.equal(b.flags.tip, 'sha');
});

test('STATE_ALIASES maps short names to emoji forms', () => {
  assert.equal(STATE_ALIASES.LANDING, '🟢 LANDING');
  assert.equal(STATE_ALIASES.ACTIVE, '🔄 ACTIVE');
  assert.equal(STATE_ALIASES['IN-PROGRESS'], '🔄 IN PROGRESS');
  assert.equal(STATE_ALIASES.PAUSED, '⏸ PAUSED');
});

test('plan 2394: STATE_ALIASES agrees with board-lib’s LANDING/PAUSED constants', () => {
  // `claim-plan acquire --resume` now writes the PAUSED demote state itself, straight from
  // board-lib's constant — so a row demoted by a takeover and a row demoted by
  // `board.mjs set-state <slug> PAUSED` must render byte-identically. This pins the DRIFT (an
  // edit to either side alone goes red); board.mjs sourcing the constant rather than keeping
  // an equal literal is what makes drift impossible in the first place.
  assert.equal(STATE_ALIASES.PAUSED, PAUSED_STATE);
  assert.equal(STATE_ALIASES.LANDING, LANDING_STATE);
});

test('withRetry retries on a non-ff signal then succeeds, re-running the producer each attempt', async () => {
  let attempts = 0;
  const producer = () => {
    attempts++;
    return `attempt-${attempts}`;
  };
  let pushes = 0;
  const pushFn = (payload) => {
    pushes++;
    if (pushes < 3) {
      const e = new Error('rejected');
      e.nonFastForward = true;
      throw e;
    }
    return payload;
  };
  const result = await withRetry(producer, pushFn, { max: 5 });
  assert.equal(result, 'attempt-3'); // producer re-ran each retry (fresh board each time)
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

// ── F-018 (plan 1313 coord audit): board.mjs single-slug remove/set-state tolerate an
// already-absent row — a REAL `node scripts/board.mjs` subprocess against a real bare
// origin + clone, because the bug is specifically in what the CLI does end-to-end (the
// board-lib.test.mjs unit tests above cover the pure tolerateAbsent logic in isolation).

function makeBoardFixture() {
  const root = mkdtempSync(join(tmpdir(), 'board-cli-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const clone = join(root, 'clone');
  execFileSync('git', ['clone', '-q', origin, clone]);
  execFileSync('git', ['-C', clone, 'config', 'user.email', 't@t.t']);
  execFileSync('git', ['-C', clone, 'config', 'user.name', 't']);
  execFileSync('git', ['-C', clone, 'config', 'commit.gpgsign', 'false']);
  const doc = [
    '# Handoff board',
    '',
    '<!-- BOARD-START -->',
    '| Worktree | Branch tip | State | Plan/claim | Last touched | Resume |',
    '| --- | --- | --- | --- | --- | --- |',
    '| present-slug | `abc1234` | 🔄 ACTIVE | plan | 2026-07-04 | — |',
    '<!-- BOARD-END -->',
    '',
  ].join('\n');
  writeFileSync(join(clone, 'handoff-board.md'), doc);
  writeFileSync(join(clone, '.gitignore'), '.claude/\n');
  // Generated coordination boards are prettierignored in production (docs/handoff/).
  // Keep that policy explicit for this fixture's relocated board path as well.
  writeFileSync(join(clone, '.prettierignore'), 'handoff-board.md\n');
  execFileSync('git', ['-C', clone, 'add', '-A']);
  execFileSync('git', ['-C', clone, 'commit', '-qm', 'init']);
  execFileSync('git', ['-C', clone, 'push', '-q', 'origin', 'master']);
  return { root, clone, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// Runs the REAL board.mjs CLI, redirecting resolveMain() at the fixture clone via
// COORD_MAIN_DIR — the same override done-worktree's own close-out uses for its ephemeral
// finish worktree (plan 971).
function runBoard(clone, args) {
  return execFileSync('node', [BOARD_MJS, ...args], {
    encoding: 'utf8',
    env: { ...process.env, COORD_MAIN_DIR: clone, HUSKY: '0' },
  });
}

test('board.mjs remove: F-018 — an already-absent row is a no-op success (exit 0), not a hard throw', () => {
  const f = makeBoardFixture();
  try {
    const before = execFileSync('git', ['-C', f.clone, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    });
    const out = runBoard(f.clone, ['remove', 'never-had-a-row']);
    assert.match(out, /no-op/i);
    assert.equal(
      execFileSync('git', ['-C', f.clone, 'rev-parse', 'origin/master'], { encoding: 'utf8' }),
      before,
      'absent-row removal publishes no commit',
    );
    // sanity: the real, present row is untouched
    const after = execFileSync('git', ['-C', f.clone, 'show', 'origin/master:handoff-board.md'], {
      encoding: 'utf8',
    });
    assert.match(after, /present-slug/);
  } finally {
    f.cleanup();
  }
});

test('board.mjs remove: still ACTUALLY removes a present row (tolerance is not a blanket no-op)', () => {
  const f = makeBoardFixture();
  try {
    const out = runBoard(f.clone, ['remove', 'present-slug']);
    assert.match(out, /committed \+ pushed/);
    const after = execFileSync('git', ['-C', f.clone, 'show', 'origin/master:handoff-board.md'], {
      encoding: 'utf8',
    });
    assert.ok(!/present-slug/.test(after), 'the row was actually removed, not swallowed');
  } finally {
    f.cleanup();
  }
});

test('board.mjs set-state: F-018 — an already-absent row is a no-op success, not exit 2', () => {
  const f = makeBoardFixture();
  try {
    const before = execFileSync('git', ['-C', f.clone, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    });
    const out = runBoard(f.clone, ['set-state', 'never-had-a-row', 'PAUSED']);
    assert.match(out, /no-op/i);
    assert.equal(
      execFileSync('git', ['-C', f.clone, 'rev-parse', 'origin/master'], { encoding: 'utf8' }),
      before,
      'absent-row demotion publishes no commit',
    );
  } finally {
    f.cleanup();
  }
});

test('board.mjs set-state ... LANDING: an absent row HARD-FAILS exit 2 (review 2026-07-04) — unlike the demote path, the LANDING mutex claim must NOT silently no-op', () => {
  const f = makeBoardFixture();
  try {
    // The LANDING stamp CLAIMS the scoped cross-session land signal. done-worktree stamps it via
    // coordStep right before merging and (default mode) relies on THIS throw propagating to abort
    // the land — a silent no-op would drop the 🟢 LANDING marker a sibling's overlapping-shard
    // preflight checks, letting a conflicting 🟥 land start unseen. Contrast the demote/teardown
    // set-state above, which stays F-018-tolerant.
    let err;
    try {
      runBoard(f.clone, ['set-state', 'never-had-a-row', 'LANDING']);
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'LANDING on an absent row must throw, not no-op');
    assert.equal(
      err.status,
      2,
      'exits 2 (row not found), so done-worktree coordStep aborts the land',
    );
    assert.match(`${err.stderr}`, /row not found/i);
  } finally {
    f.cleanup();
  }
});

test('board.mjs set-state: still ACTUALLY updates a present row (tolerance is not a blanket no-op)', () => {
  const f = makeBoardFixture();
  try {
    const out = runBoard(f.clone, ['set-state', 'present-slug', 'PAUSED']);
    assert.match(out, /committed \+ pushed/);
    const after = execFileSync('git', ['-C', f.clone, 'show', 'origin/master:handoff-board.md'], {
      encoding: 'utf8',
    });
    assert.match(after, /⏸ PAUSED/);
  } finally {
    f.cleanup();
  }
});

// ── plan 5400: board.mjs publishes through coordWrite (no checkout, no coord lock) ────────
// Runs the REAL CLI WITHOUT the COORD_MAIN_DIR override — a plain clone as the resolved main
// worktree. The write must land on origin/master as ONE commit carrying the `Coord-Write: board`
// trailer, leave the clone's own checkout untouched, and take no coord-write lock.
// Plan 5540 journals the publish itself with a paired start/done, without a lock wait.
test('board.mjs write publishes one Coord-Write: board commit to origin without touching the clone or the lock', () => {
  const f = makeBoardFixture();
  try {
    const env = { ...process.env, HUSKY: '0' };
    delete env.COORD_MAIN_DIR;
    const before = execFileSync('git', ['-C', f.clone, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    execFileSync('node', [BOARD_MJS, 'set-state', 'present-slug', 'PAUSED'], {
      encoding: 'utf8',
      cwd: f.clone,
      env,
    });
    const tip = execFileSync('git', ['-C', f.clone, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    }).trim();
    const parent = execFileSync('git', ['-C', f.clone, 'rev-parse', `${tip}^`], {
      encoding: 'utf8',
    }).trim();
    assert.equal(parent, before, 'exactly one new commit on top of the old tip');
    const msg = execFileSync('git', ['-C', f.clone, 'log', '-1', '--format=%B', tip], {
      encoding: 'utf8',
    });
    assert.match(msg, /chore\(handoff\): set present-slug/);
    assert.match(msg, /Coord-Write: board/);
    const board = execFileSync('git', ['-C', f.clone, 'show', 'origin/master:handoff-board.md'], {
      encoding: 'utf8',
    });
    assert.match(board, /present-slug.*PAUSED/);
    // the clone's own checkout and HEAD never moved
    assert.equal(
      execFileSync('git', ['-C', f.clone, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      before,
    );
    assert.equal(
      execFileSync('git', ['-C', f.clone, 'status', '--porcelain'], { encoding: 'utf8' }).trim(),
      '',
    );
    const journal = readCoordOpJournal(f.clone).filter((e) => e.tool === 'board');
    assert.deepEqual(
      journal.map(({ phase, ref }) => ({ phase, ref })),
      [
        { phase: 'start', ref: 'master' },
        { phase: 'done', ref: 'master' },
      ],
      'plan 5540 journals the publish without taking a coord lock',
    );
    assert.ok(journal[0].token);
    assert.equal(journal[1].token, journal[0].token);
    assert.ok(journal.every((entry) => entry.waitMs === undefined));
  } finally {
    f.cleanup();
  }
});

// ── plan 4532: `landing-held --strict` fails CLOSED ─────────────────────────────────────────
// The cloud drain waits out an in-flight 🟥 land before its seed apply, keyed on this probe's
// exit code (0 held, 1 not held, anything else an error the wait treats as held). Without
// --strict a failed fetch silently degrades to the last-fetched board and can answer "not held"
// off a stale copy; --strict turns that into exit 2.

function runBoardStatus(clone, args) {
  const r = spawnSync('node', [BOARD_MJS, ...args], {
    encoding: 'utf8',
    env: { ...process.env, COORD_MAIN_DIR: clone, HUSKY: '0' },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('board.mjs landing-held --strict: exit 0 on a held LANDING row, 1 when only the excepted row holds', () => {
  const f = makeBoardFixture();
  try {
    runBoard(f.clone, ['set-state', 'present-slug', 'LANDING']);
    assert.equal(runBoardStatus(f.clone, ['landing-held', '--strict']).status, 0);
    assert.equal(
      runBoardStatus(f.clone, ['landing-held', '--strict', '--except', 'present-slug']).status,
      1,
      '--strict before --except must not swallow the slug',
    );
    const clear = runBoardStatus(f.clone, ['landing-held', '--except', 'present-slug', '--strict']);
    assert.equal(clear.status, 1);
    assert.equal(clear.stdout.trim(), 'LANDING_HELD=no', 'a real not-held prints the sentinel');
    assert.ok(
      !runBoardStatus(f.clone, ['landing-held', '--strict']).stdout.includes('LANDING_HELD=no'),
      'a held probe never prints the sentinel',
    );
  } finally {
    f.cleanup();
  }
});

test('board.mjs landing-held: every current probe refuses a failed authority fetch', () => {
  const f = makeBoardFixture();
  try {
    execFileSync('git', ['-C', f.clone, 'fetch', '-q', 'origin']);
    execFileSync('git', [
      '-C',
      f.clone,
      'remote',
      'set-url',
      'origin',
      join(f.root, 'no-such-origin.git'),
    ]);
    const plain = runBoardStatus(f.clone, ['landing-held']);
    assert.equal(plain.status, 2, 'a current authority read must not silently use a stale board');
    const strict = runBoardStatus(f.clone, ['landing-held', '--strict']);
    assert.equal(strict.status, 2, `--strict refuses the stale read (stderr: ${strict.stderr})`);
  } finally {
    f.cleanup();
  }
});

// Strict argv refusals run before repository lookup or any write.
import { spawnSync as spawnStrictCli } from 'node:child_process';
import { fileURLToPath as strictCliPath } from 'node:url';
test('board: strict grammar refuses malformed argv before writes', () => {
  const cases = [
    [[], 'unknown command'],
    [['typo'], 'unknown command'],
    [['claim'], 'at least 1'],
    [['set-state', 'slug'], 'at least 2'],
    [['update', 'slug', '--tip'], 'missing its value'],
    [['landing-held', '--typo', 'x'], 'unknown flag'],
    [['list', 'extra'], 'at most 0'],
    [['get', 'slug', '--resume', 'text'], 'not allowed for get'],
  ];
  for (const [argv, message] of cases) {
    const result = spawnStrictCli(
      process.execPath,
      [strictCliPath(new URL('./board.mjs', import.meta.url)), ...argv],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 2, `${JSON.stringify(argv)}: ${result.stderr}`);
    assert.ok(result.stderr.includes(message), `${JSON.stringify(argv)}: ${result.stderr}`);
    assert.ok(result.stderr.includes('usage:'), result.stderr);
  }
});

test('claim intent: CLI claim, update and set-state share state stamping', async () => {
  const { buildClaimMessage } = await import('./claim-plan-lib.mjs');
  const { claimRef } = await import('./coord-refs.mjs');
  const f = makeBoardFixture();
  const read = () =>
    execFileSync('git', ['-C', f.clone, 'show', 'origin/master:handoff-board.md'], {
      encoding: 'utf8',
    });
  try {
    mkdirSync(join(f.clone, 'docs/superpowers/plans/in-progress'), { recursive: true });
    writeFileSync(join(f.clone, 'docs/superpowers/plans/in-progress/5449-Test-One.md'), '# Test\n');
    for (const args of [
      ['add', 'docs'],
      ['commit', '-qm', 'fixture plan'],
      ['push', '-q', 'origin', 'master'],
    ])
      execFileSync('git', ['-C', f.clone, ...args]);
    runBoard(f.clone, ['set-state', 'present-slug', 'PAUSED']);
    assert.match(read(), /<!-- intent-claim:\? -->/);
    const marker = '⏸ PAUSED';
    runBoard(f.clone, ['update', 'present-slug', '--resume', 'note']);
    assert.ok(read().includes(marker));
    runBoard(f.clone, ['update', 'present-slug', '--state', 'LANDING']);
    assert.match(read(), /🟢 LANDING/);
    assert.doesNotMatch(read(), /intent-claim:/);
    runBoard(f.clone, ['set-state', 'present-slug', 'ACTIVE']);
    assert.doesNotMatch(read(), /intent-claim:/);
    const g = (...args) =>
      execFileSync('git', ['-C', f.clone, ...args], { encoding: 'utf8' }).trim();
    const sha = g(
      'commit-tree',
      g('rev-parse', 'HEAD^{tree}'),
      '-m',
      buildClaimMessage({
        planId: '5449',
        sessionUuid: 'owner',
        host: 'fixture',
        iso: '2020-01-01T00:00:00Z',
      }),
    );
    g('update-ref', claimRef('5449'), sha);
    g('push', '-q', 'origin', claimRef('5449'));
    runBoard(f.clone, [
      'claim',
      'present-slug',
      '--state',
      'PAUSED',
      '--plan-claim',
      '`in-progress/5449-Test-One.md`',
    ]);
    assert.ok(read().includes(`<!-- intent-claim:5449=${sha} -->`));
    runBoard(f.clone, ['update', 'present-slug', '--plan-claim', '`in-progress/5449-Test-One.md`']);
    assert.ok(read().includes(`<!-- intent-claim:5449=${sha} -->`));
    runBoard(f.clone, ['update', 'present-slug', '--state', 'PAUSED']);
    assert.ok(read().includes(`<!-- intent-claim:5449=${sha} -->`));
    runBoard(f.clone, ['set-state', 'present-slug', 'PAUSED']);
    assert.ok(read().includes(`<!-- intent-claim:5449=${sha} -->`));
  } finally {
    f.cleanup();
  }
});
