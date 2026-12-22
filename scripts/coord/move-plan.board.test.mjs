// New test file justification: per-file cloud chunk budget (plan 4567)
// Board projection of a move destination.
import { test } from 'node:test';
import { importPlanStore, updatePlanStoreManifest, readPlanSnapshot } from './plan-store-ref.mjs';
import { splitBoard, dataRowsOf, cellsOf } from './board-lib.mjs';
import { readLease, claimState } from './ref-lease.mjs';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  BAR_ACTIVE,
  FOO_ACTIVE,
  MIXED_ACTIVE,
  addBlockerPlan,
  assert,
  boardModeFor,
  boardWith,
  createMovePlanTestSupport,
  describeBoardSync,
  installOneShotNonFfHook,
  originBoard,
  pushTestClaim,
  reconcile,
  reconcileBoardForMove,
  runMovePlanEnv,
  seedBoard,
  spentGoClauseNote,
} from './move-plan-test-support.mjs';
const { makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

// ── plan 4514: the board projection of a move's destination ─────────────────
// Frozen targets (archive/parked) REMOVE the moved plan's row (stripping only its ref
// from a row that also names another plan); waiting targets repath the row and pause the
// plan's ACTIVE claim after the publish (plan 5741 task 4), refusing a mixed-plan ACTIVE row
// rather than pausing another plan.

test('boardModeFor: archive/parked are frozen, waiting lanes wait, everything else is active', () => {
  assert.equal(boardModeFor('archive'), 'frozen');
  assert.equal(boardModeFor('parked'), 'frozen');
  assert.equal(boardModeFor('waiting-trip'), 'waiting');
  assert.equal(boardModeFor('waiting-blocked'), 'waiting');
  assert.equal(boardModeFor('waiting-grill'), 'waiting');
  assert.equal(boardModeFor('ready'), 'active');
  assert.equal(boardModeFor('in-progress'), 'active');
});

test('reconcileBoardForMove frozen: the single-plan row is REMOVED, sibling rows untouched', () => {
  const content = boardWith(FOO_ACTIVE, BAR_ACTIVE);
  for (const target of ['archive', 'parked', 'parked/denmark']) {
    const r = reconcile(content, 'frozen', target);
    assert.equal(r.changed, true);
    assert.equal(r.removed, 1);
    assert.equal(r.refusal, null);
    assert.doesNotMatch(r.content, /050-Infra-foo/);
    assert.ok(r.content.includes(BAR_ACTIVE), 'unrelated row must survive byte-for-byte');
  }
});

test('reconcileBoardForMove frozen: repeated refs to the SAME plan are not a mixed row', () => {
  const content = boardWith(
    '| 050-Infra-foo | `abc` | 🔄 ACTIVE | `ready/050-Infra-foo.md` (was `050-Infra-foo.md`) | 2026-07-19 | — |',
  );
  const r = reconcile(content, 'frozen', 'archive');
  assert.equal(r.removed, 1);
  assert.equal(r.stripped, 0);
});

test('reconcileBoardForMove frozen: a mixed-plan row keeps the other plan, strips only this one', () => {
  const r = reconcile(boardWith(MIXED_ACTIVE), 'frozen', 'archive');
  assert.equal(r.changed, true);
  assert.equal(r.removed, 0);
  assert.equal(r.stripped, 1);
  assert.doesNotMatch(r.content, /050-Infra-foo\.md/);
  // The other plan's ref, the row's state and its session survive; no dangling separator.
  assert.match(
    r.content,
    /\| 050-Infra-foo \| `abc` \| 🔄 ACTIVE \| `ready\/051-Infra-blocker\.md` · session 9 \|/,
  );
});

test('reconcileBoardForMove frozen: the strip never eats a longer plan name sharing a suffix', () => {
  const content = boardWith(
    '| x | `abc` | ⏸ PAUSED | `ready/1050-Infra-foo.md` · `ready/050-Infra-foo.md` | 2026-07-19 | — |',
  );
  const r = reconcile(content, 'frozen', 'archive');
  assert.equal(r.stripped, 1);
  assert.match(r.content, /\| ⏸ PAUSED \| `ready\/1050-Infra-foo\.md` \|/);
});

test('reconcileBoardForMove frozen: a 🟢 LANDING row (the landing mutex) REFUSES, nothing removed', () => {
  // gpt-review r1 (e01571): a frozen move must never delete a live landing slot — the 🟥
  // landing mutex scans for exactly this row state.
  const content = boardWith(FOO_ACTIVE.replace('🔄 ACTIVE', '🟢 LANDING'), BAR_ACTIVE);
  for (const target of ['archive', 'parked']) {
    const r = reconcile(content, 'frozen', target);
    assert.equal(r.changed, false, target);
    assert.equal(r.content, content, target);
    assert.equal(r.removed, 0, target);
    assert.match(r.refusal ?? '', /🟢 LANDING/, target);
  }
  // A mixed row in LANDING is not stripped either: it is still the live land's mutex row.
  const mixed = boardWith(MIXED_ACTIVE.replace('🔄 ACTIVE', '🟢 LANDING'));
  assert.match(reconcile(mixed, 'frozen', 'archive').refusal ?? '', /🟢 LANDING/);
});

// plan 5741 task 4: the pause lands on the plan's CLAIM after the move publishes, so the row is
// only repathed (its State cell is a placeholder the projection renders) and `paused` counts the
// plan the move will pause; it never counts toward `changed`.
test('reconcileBoardForMove waiting: a single-plan ACTIVE row is repathed and its plan counted for a claim pause, rest kept', () => {
  const r = reconcile(boardWith(FOO_ACTIVE, BAR_ACTIVE), 'waiting', 'waiting-trip');
  assert.equal(r.changed, true);
  assert.equal(r.repathed, 1);
  assert.equal(r.paused, 1);
  assert.match(
    r.content,
    /\| 050-Infra-foo \| `abc` \| 🔄 ACTIVE \| `waiting-trip\/050-Infra-foo\.md` · session 1946 · host=`H` \| 2026-07-19 17:55 \| resume here \|/,
    'the row is repathed only; no PAUSED is written into its State cell',
  );
  assert.doesNotMatch(r.content, /⏸ PAUSED/);
  assert.ok(r.content.includes(BAR_ACTIVE));
});

test('reconcileBoardForMove waiting: a categorised waiting target repaths with the FULL path', () => {
  const r = reconcile(boardWith(FOO_ACTIVE), 'waiting', 'waiting-blocked/infra');
  assert.equal(r.paused, 1);
  assert.match(r.content, /🔄 ACTIVE \| `waiting-blocked\/infra\/050-Infra-foo\.md`/);
});

test('reconcileBoardForMove waiting: an ACTIVE row already at its destination counts a pause but is not a change', () => {
  const content = boardWith(FOO_ACTIVE.replace('ready/', 'waiting-trip/'));
  const r = reconcile(content, 'waiting', 'waiting-trip');
  assert.equal(r.paused, 1, 'the plan still needs its claim paused');
  assert.equal(r.changed, false, 'a claim pause is not a board change');
  assert.equal(r.content, content);
});

test('reconcileBoardForMove waiting: state judgements read projectedStates, not the raw State cell', () => {
  // The projected board says the plan's claim is already PAUSED: nothing to pause, even though
  // the raw placeholder cell still reads ACTIVE.
  const paused = reconcileBoardForMove(boardWith(FOO_ACTIVE), {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-Infra-foo.md',
    target: 'waiting-trip',
    mode: 'waiting',
    projectedStates: new Map([['050-Infra-foo', '⏸ PAUSED']]),
  });
  assert.equal(paused.paused, 0);
  assert.equal(paused.repathed, 1);
  // A mixed row whose raw cell reads PAUSED but whose projected state is ACTIVE still refuses.
  const mixed = boardWith(MIXED_ACTIVE.replace('🔄 ACTIVE', '⏸ PAUSED'));
  const refused = reconcileBoardForMove(mixed, {
    oldBasename: '050-Infra-foo.md',
    newBasename: '050-Infra-foo.md',
    target: 'waiting-trip',
    mode: 'waiting',
    projectedStates: new Map([['050-Infra-foo', '🔄 ACTIVE']]),
  });
  assert.equal(refused.changed, false);
  assert.equal(refused.content, mixed);
  assert.match(refused.refusal ?? '', /TOGETHER WITH another plan/);
});

test('reconcileBoardForMove waiting: a non-ACTIVE row keeps its state (PAUSED stays, LANDING stays)', () => {
  for (const state of ['⏸ PAUSED', '🟢 LANDING', '✅ DONE-ON-BRANCH']) {
    const content = boardWith(FOO_ACTIVE.replace('🔄 ACTIVE', state));
    const r = reconcile(content, 'waiting', 'waiting-trip');
    assert.equal(r.paused, 0, state);
    assert.equal(r.repathed, 1, state);
    assert.ok(r.content.includes(`| ${state} | \`waiting-trip/050-Infra-foo.md\``), state);
  }
});

test('reconcileBoardForMove waiting: an already-paused, already-repathed row is a byte-identical no-op', () => {
  const content = boardWith(
    FOO_ACTIVE.replace('🔄 ACTIVE', '⏸ PAUSED').replace('ready/', 'waiting-trip/'),
  );
  const r = reconcile(content, 'waiting', 'waiting-trip');
  assert.equal(r.changed, false);
  assert.equal(r.content, content);
});

test('reconcileBoardForMove waiting: a mixed-plan ACTIVE row REFUSES, nothing applied', () => {
  const content = boardWith(FOO_ACTIVE.replace('050-Infra-foo |', '049-x |'), MIXED_ACTIVE);
  const r = reconcile(content, 'waiting', 'waiting-trip');
  assert.equal(r.changed, false);
  assert.equal(r.content, content, 'a refusal must leave the board byte-identical');
  assert.equal(r.repathed + r.paused + r.removed + r.stripped, 0);
  assert.match(r.refusal, /"050-Infra-foo"/);
  assert.match(r.refusal, /050-Infra-foo\.md TOGETHER WITH another plan/);
});

test('reconcileBoardForMove waiting: a mixed-plan row that is already PAUSED is repathed, not refused', () => {
  const r = reconcile(
    boardWith(MIXED_ACTIVE.replace('🔄 ACTIVE', '⏸ PAUSED')),
    'waiting',
    'waiting-trip',
  );
  assert.equal(r.refusal, null);
  assert.equal(r.repathed, 1);
  assert.match(r.content, /`waiting-trip\/050-Infra-foo\.md` · `ready\/051-Infra-blocker\.md`/);
});

test('reconcileBoardForMove active: a mixed-plan ACTIVE row is only repathed (plan-2082 behaviour)', () => {
  const r = reconcile(boardWith(MIXED_ACTIVE), 'active', 'in-progress');
  assert.equal(r.refusal, null);
  assert.equal(r.paused, 0);
  assert.match(r.content, /🔄 ACTIVE \| `in-progress\/050-Infra-foo\.md`/);
});

test('reconcileBoardForMove: sentinel-less / no-match boards are byte-identical no-ops in every mode', () => {
  const noMatch = boardWith(BAR_ACTIVE);
  for (const mode of ['frozen', 'waiting', 'active']) {
    const a = reconcile('# not a board\n', mode, 'archive');
    assert.equal(a.changed, false);
    assert.equal(a.content, '# not a board\n');
    const b = reconcile(noMatch, mode, 'waiting-trip');
    assert.equal(b.changed, false);
    assert.equal(b.content, noMatch);
  }
});

test('describeBoardSync names every action with its count', () => {
  assert.equal(
    describeBoardSync({ removed: 1, stripped: 2, repathed: 3, paused: 4 }, 'waiting-trip/'),
    "1 row(s) removed, 2 mixed row(s) kept with this plan's ref stripped, " +
      '3 row(s) repathed to waiting-trip/, plan claim 🔄 ACTIVE → ⏸ PAUSED',
  );
});

// Isolated-repo helpers: seed the legacy root board (config-less repo → handoff-board.md),
// and inspect the published ORIGIN board independently of the local checkout.

for (const { target, args, startFolder } of [
  {
    target: 'archive',
    args: ['050', 'archive', '--delivered', '--archive-note', 'x'],
    startFolder: 'in-progress',
  },
  { target: 'parked', args: ['050', 'parked'], startFolder: 'ready' },
  { target: 'parked/denmark', args: ['050', 'parked/denmark'], startFolder: 'ready' },
]) {
  test(`move-plan → ${target}: the plan's board row is removed in the SAME move commit, lint clean (plan 4514)`, () => {
    const repo = makeIsolatedRepo({ startFolder });
    try {
      seedBoard(
        repo,
        boardWith(
          FOO_ACTIVE.replace('ready/', `${startFolder}/`),
          BAR_ACTIVE.replace('in-progress/051-Infra-bar', 'ready/051-Infra-blocker'),
        ),
      );
      addBlockerPlan(repo);
      const res = runMovePlan(repo.dir, args, repo.movePlan);
      assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
      assert.match(res.stdout, /board reconcile \(handoff-board\.md\) — 1 row\(s\) removed/);
      const board = originBoard(repo);
      assert.doesNotMatch(board, /050-Infra-foo/);
      assert.match(board, /ready\/051-Infra-blocker\.md/, 'the unrelated row survives');

      const files = repo.g('show', '--name-only', '--format=', 'origin/master');
      assert.match(files, /handoff-board\.md/);
      assert.doesNotMatch(files, /docs\/INDEX\.md/, 'the tracked index is frozen');
      assert.match(files, new RegExp(`${target}/050-Infra-foo\\.md`));
    } finally {
      repo.cleanup();
    }
  });
}

test('review F3: go phrase before plan id emits the advisory NOTE', () => {
  assert.match(
    spentGoClauseNote('waiting-blocked', 'separate execution go after plan 4511 lands'),
    /NOTE.*waiting-operator/,
  );
  assert.equal(spentGoClauseNote('waiting-blocked', 'separate execution go'), null);
});

test('review G1: spend amounts and dates do not name a prerequisite plan for the go NOTE', () => {
  for (const reason of [
    'operator approval for the $150 spend',
    'separate execution go before 2026-10',
    'separate execution go before 2026-10-05',
  ]) {
    assert.equal(spentGoClauseNote('waiting-blocked', reason), null, reason);
  }
  assert.match(
    spentGoClauseNote('waiting-blocked', 'separate execution go after plan 4511 lands'),
    /NOTE/,
  );
});

// plan 5741 task 4 (S24): the row is repathed in the move commit and the plan's ACTIVE claim is
// paused right after the publish, as a `state` event on the SAME claim (the claim's identity is
// unchanged, only its tip moves). This also carries the old S8 intent: the PAUSED is bound to the
// claim the move judged, never to a different holder.
test('move-plan → waiting: the row is repathed with owner/resume kept and the ACTIVE claim is paused; --dry agrees with the run (plan 4514)', () => {
  const repo = makeIsolatedRepo();
  try {
    const self = 'aaaaaaaa-1111-2222-3333-444444444444';
    seedBoard(repo, boardWith(FOO_ACTIVE));
    pushTestClaim(repo, self);
    const before = readLease(repo.dir, '050');
    assert.equal(claimState(before), 'ACTIVE');
    const env = { CLAUDE_CODE_SESSION_ID: self };
    const args = ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'];
    const dry = runMovePlanEnv(repo.dir, [...args, '--dry'], repo.movePlan, env);
    assert.equal(dry.code, 0, `dry\nstdout:${dry.stdout}\nstderr:${dry.stderr}`);
    const expected =
      '1 row(s) repathed to waiting-trip/050-Infra-foo.md, plan claim 🔄 ACTIVE → ⏸ PAUSED';
    assert.ok(
      dry.stdout.includes(`[dry] board reconcile (handoff-board.md): ${expected}`),
      dry.stdout,
    );
    assert.equal(claimState(readLease(repo.dir, '050')), 'ACTIVE', '--dry pauses nothing');
    const res = runMovePlanEnv(repo.dir, args, repo.movePlan, env);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(
      res.stdout,
      /board reconcile \(handoff-board\.md\) — 1 row\(s\) repathed to waiting-trip\/, plan claim 🔄 ACTIVE → ⏸ PAUSED/,
    );
    assert.match(res.stdout, /move-plan: plan claim 🔄 ACTIVE → ⏸ PAUSED/);
    const board = originBoard(repo);
    const row = [...dataRowsOf(splitBoard(board).body.split('\n'))].find(
      ({ cells }) => cells[0] === '050-Infra-foo',
    );
    assert.deepEqual(row.cells, [
      '050-Infra-foo',
      '`abc`',
      '🔄 ACTIVE',
      '`waiting-trip/050-Infra-foo.md` · session 1946 · host=`H`',
      '2026-07-19 17:55',
      'resume here',
    ]);
    const after = readLease(repo.dir, '050');
    assert.equal(claimState(after), 'PAUSED');
    assert.equal(after.sha, before.sha, 'the pause is an event on the claim the move judged');
    assert.notEqual(after.tip, before.tip, 'the event moved the claim ref tip');
  } finally {
    repo.cleanup();
  }
});

test('move-plan → waiting: a plan with no claim is repathed and nothing is paused (plan 5741)', () => {
  const repo = makeIsolatedRepo();
  try {
    seedBoard(repo, boardWith(FOO_ACTIVE));
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.doesNotMatch(res.stdout, /move-plan: plan claim 🔄 ACTIVE → ⏸ PAUSED/);
    assert.equal(readLease(repo.dir, '050'), null);
    assert.match(originBoard(repo), /`waiting-trip\/050-Infra-foo\.md`/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan → waiting: a mixed-plan ACTIVE row refuses BEFORE mutation; --dry reports it (plan 4514)', () => {
  const repo = makeIsolatedRepo();
  try {
    addBlockerPlan(repo);
    seedBoard(repo, boardWith(MIXED_ACTIVE));
    repo.g('fetch', '-q', 'origin', 'master');
    const before = repo.g('rev-parse', 'origin/master').trim();
    const args = ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'];
    const dry = runMovePlan(repo.dir, [...args, '--dry'], repo.movePlan);
    assert.equal(dry.code, 0, `dry\nstdout:${dry.stdout}\nstderr:${dry.stderr}`);
    assert.match(dry.stderr, /\[dry\] board reconcile: the real run would REFUSE/);
    const res = runMovePlan(repo.dir, args, repo.movePlan);
    assert.notEqual(res.code, 0, `expected a refusal\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /TOGETHER WITH another plan/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before, 'nothing was committed');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /ready\/050-Infra-foo\.md/,
    );
    assert.match(
      repo.g('show', 'origin/master:handoff-board.md'),
      /🔄 ACTIVE \| `ready\/050-Infra-foo\.md` · `ready\/051/,
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan → archive: a non-ff retry folds in a sibling board edit, one move commit (plan 4514)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'in-progress' });
  try {
    addBlockerPlan(repo);
    const ours = FOO_ACTIVE.replace('ready/', 'in-progress/');
    seedBoard(repo, boardWith(ours));
    // The sibling's racing write ADDS a row for the unrelated plan 051.
    const SIB_ROW =
      '| 051-Infra-blocker | `fff` | 🔄 ACTIVE | `ready/051-Infra-blocker.md` · session 77 | 2026-07-20 | — |';
    installOneShotNonFfHook(repo.dir, repo.origin, {
      rel: 'handoff-board.md',
      content: boardWith(ours, SIB_ROW),
    });
    const res = runMovePlan(
      repo.dir,
      ['050', 'archive', '--delivered', '--archive-note', 'x'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    const board = originBoard(repo);
    const sibling = [...dataRowsOf(splitBoard(board).body.split('\n'))].find(
      ({ cells }) => cells[0] === '051-Infra-blocker',
    );
    assert.deepEqual(sibling?.cells, cellsOf(SIB_ROW), "the sibling's row must survive the retry");
    assert.doesNotMatch(board, /050-Infra-foo/, 'the removed row must not come back');
    const subjects = repo.g('log', '--format=%s', 'origin/master').split('\n');
    assert.equal(
      subjects.filter((s) => s.startsWith('docs(plans): move 050-Infra-foo.md')).length,
      1,
    );
    assert.ok(subjects.includes('sibling advance'), 'the forced non-ff must have happened');
  } finally {
    repo.cleanup();
  }
});

for (const target of ['archive', 'in-progress']) {
  // plan 5896 S1: a non-archive move keeps the stored Status tail; the store re-derives the token.
  test(`phase2 move-plan → ${target} persists archive stamp and keeps the stored Status tail under the store token`, () => {
    const repo = makeIsolatedRepo({ startFolder: 'ready' });
    try {
      seedBoard(repo, boardWith(FOO_ACTIVE));
      importPlanStore(repo.dir, { ready: true });
      updatePlanStoreManifest(repo.dir, { phase2Complete: true, evidence: { fixture: true } });
      const before = readPlanSnapshot(repo.dir).readPlan('050').text;
      const outcome = target === 'archive' ? ['--delivered', '--archive-note', 'x'] : [];
      const result = runMovePlan(repo.dir, ['050', target, ...outcome], repo.movePlan);
      assert.equal(result.code, 0, result.stderr);
      const record = readPlanSnapshot(repo.dir).readPlan('050');
      assert.equal(record.statusFolder, target);
      if (target === 'archive') assert.match(record.text, /Status:\*\* ✅ COMPLETED/);
      else
        assert.equal(
          record.text.match(/^\*\*Status:.*$/m)[0],
          before.match(/^\*\*Status:.*$/m)[0].replace('📋 READY', '🔄 IN PROGRESS'),
        );
    } finally {
      repo.cleanup();
    }
  });
}
