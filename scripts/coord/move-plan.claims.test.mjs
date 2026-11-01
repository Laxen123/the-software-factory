import { seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
import { readPlanSnapshot } from './plan-store-ref.mjs';
// New test file justification: per-file cloud chunk budget (plan 4567)
// Claim ownership and board-row moves.
import { test } from 'node:test';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  addBlockerPlan,
  assert,
  boardWith,
  claimHolderError,
  claimRef,
  createMovePlanTestSupport,
  join,
  legacyClaimRef,
  pushTestClaim,
  runMovePlanEnv,
  writeFileSync,
} from './move-plan-test-support.mjs';
const { makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

test('claimHolderError: unheld and self-held proceed; foreign, unparseable, and unprovable-self refuse', () => {
  const other = {
    sessionUuid: 'ffffffff-0000-0000-0000-000000000000',
    host: 'other-pc',
    iso: '2026-07-19T00:00:00.000Z',
  };
  const ctx = { basename: '050-Infra-foo.md' };
  const status = (held, holder, youAreHolder) => ({ planId: '050', held, holder, youAreHolder });
  assert.equal(claimHolderError(status(false, null, false), ctx), null, 'unheld → proceed');
  assert.equal(
    claimHolderError(status(true, other, true), ctx),
    null,
    'self-held (planStatus proved youAreHolder) → proceed',
  );
  const foreign = claimHolderError(status(true, other, false), ctx);
  assert.match(foreign, /CLAIMED by session ffffffff-0000/);
  assert.match(foreign, /host other-pc/);
  assert.match(foreign, /--force/);
  assert.match(foreign, /release-claim\.mjs release 050/);
  assert.doesNotMatch(
    foreign,
    /no coordination session identity/,
    'selfIdKnown default → no env note',
  );
  assert.match(
    claimHolderError(status(true, null, false), ctx),
    /UNPARSEABLE claim record/,
    'held ref with an unparseable message → refuse (self-hold cannot be proven)',
  );
  const unprovable = claimHolderError(status(true, other, false), { ...ctx, selfIdKnown: false });
  assert.match(
    unprovable,
    /CLAIMED by session/,
    'no session id in the environment → cannot prove self → refuse',
  );
  assert.match(
    unprovable,
    /no coordination session identity/,
    'the unprovable-self refusal must explain WHY and name --force (review r2)',
  );
});

// Round-3 review fix (finding e91eef): claimHolderError is now parameterized so
// stamp-lib.mjs's combined stamp+move form can reuse it instead of keeping its own
// hand-duplicated copy (the retired combinedMoveClaimHolderError) — `tool` swaps the
// "move-plan:" brand, `hasForceOverride` drops the "--force is the sanctioned way
// through" tail for a caller with no override flag of its own, and `guidance` swaps the
// whole remediation sentence. Defaults (no options beyond basename) must stay
// byte-identical to the pre-fix standalone wording — pinned by the test just above.
test('claimHolderError: tool/hasForceOverride/guidance parameterize the message for a non-move-plan caller (finding e91eef)', () => {
  const other = {
    sessionUuid: 'ffffffff-0000-0000-0000-000000000000',
    host: 'other-pc',
    iso: '2026-07-19T00:00:00.000Z',
  };
  const status = (held, holder, youAreHolder) => ({ planId: '050', held, holder, youAreHolder });
  const combined = claimHolderError(status(true, other, false), {
    basename: '050-Infra-foo.md',
    tool: 'stamp-exec-model',
    hasForceOverride: false,
    guidance: 'Drop --move and run move-plan.mjs 050 waiting-blocked --force directly instead.',
  });
  assert.match(combined, /^stamp-exec-model: 050-Infra-foo\.md is CLAIMED by session/);
  assert.doesNotMatch(combined, /^move-plan:/, 'tool overrides the "move-plan:" brand');
  assert.match(
    combined,
    /Drop --move and run move-plan\.mjs 050 waiting-blocked --force directly instead\./,
    'the supplied guidance replaces the standalone remediation sentence',
  );
  assert.doesNotMatch(
    combined,
    /re-run with --force/,
    "never the standalone tool's own wording once guidance is supplied",
  );
  // hasForceOverride: false also shortens the unprovable-self NOTE when selfIdKnown is false.
  const combinedUnprovable = claimHolderError(status(true, other, false), {
    basename: '050-Infra-foo.md',
    tool: 'stamp-exec-model',
    hasForceOverride: false,
    guidance: 'Drop --move and run move-plan.mjs 050 waiting-blocked --force directly instead.',
    selfIdKnown: false,
  });
  assert.match(combinedUnprovable, /cannot be proven yours\./);
  assert.doesNotMatch(
    combinedUnprovable,
    /--force is the sanctioned way through/,
    'hasForceOverride: false drops the --force tail this tool does not have',
  );
});

// Round-3 review fix (findings f4c9b3/12ef2c/06453e): the ref text names whichever
// namespace `status.ref` says the claim actually sits in (as readClaimHolderStatus sets
// it), never a hardcoded guess of either namespace — the `?? claimRef(...)` fallback only
// applies when a caller's status fixture omits `ref` entirely (every OTHER test in this
// file, all pre-dating this field).
test('claimHolderError: names the LEGACY or the branch-shaped ref per status.ref, falls back to claimRef when unset', () => {
  const other = {
    sessionUuid: 'ffffffff-0000-0000-0000-000000000000',
    host: 'other-pc',
    iso: '2026-07-19T00:00:00.000Z',
  };
  const ctx = { basename: '050-Infra-foo.md' };
  const legacy = claimHolderError(
    { planId: '050', held: true, holder: other, youAreHolder: false, ref: legacyClaimRef('050') },
    ctx,
  );
  assert.match(legacy, /refs\/claims\/050\b/);
  assert.doesNotMatch(legacy, /refs\/heads\/coord\/claims\/050/);
  const branchShaped = claimHolderError(
    { planId: '050', held: true, holder: other, youAreHolder: false, ref: claimRef('050') },
    ctx,
  );
  assert.match(branchShaped, /refs\/heads\/coord\/claims\/050/);
  const noRefSet = claimHolderError(
    { planId: '050', held: true, holder: other, youAreHolder: false },
    ctx,
  );
  assert.match(
    noRefSet,
    /refs\/heads\/coord\/claims\/050/,
    'no status.ref (a fixture that predates it) falls back to claimRef()',
  );
});

// Push a parentless claim commit for plan 050 to the temp origin, mirroring
// claim-plan's acquireRef (empty tree + message-as-holder-record).

// Round-3 review fix (finding 06453e): the same fixture, pushed into the LIVE
// branch-shaped namespace instead — the companion case to pushTestClaim above.

// Like runMovePlan but with an env override, so the claim-guard tests can pin
// CLAUDE_CODE_SESSION_ID deterministically regardless of the harness environment.

test('move-plan: a plan claimed by ANOTHER session refuses to move; --force overrides (plan 2082)', () => {
  const repo = makeIsolatedRepo();
  try {
    pushTestClaim(repo, 'ffffffff-0000-0000-0000-000000000000');
    // --dry neither refuses nor false-cleans (review r5/r10): exit 0, loud would-refuse line.
    const dryRes = runMovePlanEnv(repo.dir, ['050', 'pending-approval', '--dry'], repo.movePlan, {
      CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-1111-2222-3333-444444444444',
    });
    assert.equal(
      dryRes.code,
      0,
      `dry preview must not refuse\nstdout:${dryRes.stdout}\nstderr:${dryRes.stderr}`,
    );
    assert.match(dryRes.stderr, /\[dry\] claim guard: the real run would REFUSE/);
    const res = runMovePlanEnv(repo.dir, ['050', 'pending-approval'], repo.movePlan, {
      CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-1111-2222-3333-444444444444',
    });
    assert.equal(res.code, 2, `expected fatal exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /CLAIMED by session ffffffff-0000/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /ready\/050-Infra-foo\.md/,
      'refused move must leave the plan in place on origin',
    );
    const forced = runMovePlanEnv(repo.dir, ['050', 'pending-approval', '--force'], repo.movePlan, {
      CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-1111-2222-3333-444444444444',
    });
    assert.equal(
      forced.code,
      0,
      `expected exit 0\nstdout:${forced.stdout}\nstderr:${forced.stderr}`,
    );
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /pending-approval\/050-Infra-foo\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a SELF-held claim proceeds with an advisory note (plan 2082)', () => {
  const repo = makeIsolatedRepo();
  try {
    const self = 'aaaaaaaa-1111-2222-3333-444444444444';
    pushTestClaim(repo, self);
    const res = runMovePlanEnv(repo.dir, ['050', 'pending-approval'], repo.movePlan, {
      CLAUDE_CODE_SESSION_ID: self,
    });
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /you hold refs\/heads\/coord\/claims\/050 yourself/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /pending-approval\/050-Infra-foo\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a self-held claim moving into a terminal park lane also WARNs to release it; a non-terminal target does not (plan 2818)', () => {
  const repo = makeIsolatedRepo();
  try {
    const self = 'aaaaaaaa-1111-2222-3333-444444444444';
    pushTestClaim(repo, self);
    addBlockerPlan(repo); // plan 4357: waiting-blocked needs a REAL blocking plan id
    // Fires: waiting-blocked is one of the terminal park lanes.
    const blockedRes = runMovePlanEnv(
      repo.dir,
      ['050', 'waiting-blocked', '--blocked-by', 'plan 051 landing'],
      repo.movePlan,
      { CLAUDE_CODE_SESSION_ID: self },
    );
    assert.equal(
      blockedRes.code,
      0,
      `expected exit 0\nstdout:${blockedRes.stdout}\nstderr:${blockedRes.stderr}`,
    );
    assert.match(blockedRes.stderr, /you hold refs\/heads\/coord\/claims\/050 yourself/);
    assert.match(blockedRes.stderr, /WARN \(plan 2818\)/);
    assert.match(blockedRes.stderr, /release-claim\.mjs release 050/);

    // Does not fire: waiting-trip is a non-terminal waiting lane (self-held note still
    // prints, but no plan-2818 release nudge). Same still-held claim from above — the
    // warn-only nudge never releases anything, so the ref survives untouched.
    const tripRes = runMovePlanEnv(
      repo.dir,
      ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'],
      repo.movePlan,
      { CLAUDE_CODE_SESSION_ID: self },
    );
    assert.equal(
      tripRes.code,
      0,
      `expected exit 0\nstdout:${tripRes.stdout}\nstderr:${tripRes.stderr}`,
    );
    assert.match(tripRes.stderr, /you hold refs\/heads\/coord\/claims\/050 yourself/);
    assert.doesNotMatch(tripRes.stderr, /WARN \(plan 2818\)/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a move rewrites the board-row path in the SAME commit (plan 2082)', () => {
  const repo = makeIsolatedRepo();
  try {
    // Config-less repo → loadCoordConfig's LEGACY boardFile: handoff-board.md at root.
    writeFileSync(
      join(repo.dir, 'handoff-board.md'),
      boardWith(
        '| 050-Infra-foo | `abc` | 🔄 ACTIVE | `ready/050-Infra-foo.md` · session 1946 · host=`H` | 2026-07-19 17:55 | — |',
      ),
    );
    repo.g('add', 'handoff-board.md');
    repo.g('commit', '-qm', 'seed board');
    repo.g('push', '-q', 'origin', 'master');
    seedPlanStore(repo.dir);
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      readPlanSnapshot(repo.dir).io.read('handoff-board.md'),
      /`waiting-trip\/050-Infra-foo\.md` · session 1946 · host=`H`/,
      'board row path repointed to the new status folder',
    );
    // Plan 5448: the move and board projection share the plans authority snapshot.
    const snapshot = readPlanSnapshot(repo.dir);
    assert.equal(snapshot.source, 'plans');
    assert.equal(snapshot.readPlan('050').statusFolder, 'waiting-trip');
    assert.match(snapshot.io.read('handoff-board.md'), /waiting-trip\/050-Infra-foo\.md/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a board with NO matching row is left out of the move commit (plan 2082)', () => {
  const repo = makeIsolatedRepo();
  try {
    writeFileSync(
      join(repo.dir, 'handoff-board.md'),
      boardWith(
        '| 051-Infra-bar | `def` | 🔄 ACTIVE | `in-progress/051-Infra-bar.md` | 2026-07-19 | — |',
      ),
    );
    repo.g('add', 'handoff-board.md');
    repo.g('commit', '-qm', 'seed board');
    repo.g('push', '-q', 'origin', 'master');
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const moveCommitFiles = repo.g('show', '--name-only', '--format=', 'origin/master');
    assert.doesNotMatch(
      moveCommitFiles,
      /handoff-board\.md/,
      'untouched board stays out of the commit',
    );
  } finally {
    repo.cleanup();
  }
});
