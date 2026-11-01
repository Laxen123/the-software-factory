import { seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
import { readPlanSnapshot } from './plan-store-ref.mjs';
// New test file justification: per-file cloud chunk budget (plan 4567)
// Rename review fixes and exec-model lane parity.
import { test } from 'node:test';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  FABLE_PLAN_BODY,
  PLAN_FILENAME_RX,
  SOL_PLAN_BODY,
  VETAPP_PLAN_CATEGORIES,
  assert,
  claimHolderError,
  createMovePlanTestSupport,
  describeClaimHolder,
  join,
  planRenameGrammar,
  pushTestClaim,
  runMovePlanEnv,
} from './move-plan-test-support.mjs';
const { makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

// ── plan 2719 review fixes ────────────────────────────────────────────────────
// One case per confirmed finding, so a regression re-breaks a named test.

// Anchored on the frontmatter FENCES, matching the two existing inline FABLE_BODY fixtures
// (plan 2719 fix-pass re-review, finding [4]) — a bare `summary:` match would silently no-op
// if DEFAULT_PLAN_BODY's frontmatter is ever reshaped, quietly degrading the fable-rename
// regression tests below into tests of a NON-fable plan that still pass. The assertion makes
// that failure loud instead of invisible.

// plan 3341 fix: the `sol` twin of FABLE_PLAN_BODY, for the parity tests below proving
// the rename-refusal messages name the ACTUAL lane instead of assuming "fable".

// [0] plan 4551: a fable-stamped plan reads as the claude lane, which wants NO marker, so a
// rename that drops the legacy FABLE- segment is ACCEPTED as typed (it used to be refused, back
// when FABLE- was the fable lane's required marker).
test('move-plan: --rename accepts dropping the legacy FABLE- segment on a fable-stamped (claude-lane) plan', () => {
  const repo = makeIsolatedRepo({ basename: '050-FABLE-Infra-foo.md', body: FABLE_PLAN_BODY });
  try {
    seedPlanStore(repo.dir);
    const res = runMovePlan(repo.dir, ['050', '--rename', '050-Infra-se-x.md'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = readPlanSnapshot(repo.dir)
      .listPlans()
      .map((plan) => plan.path)
      .join('\n');
    assert.match(tree, /ready\/050-Infra-se-x\.md/, 'the rename lands exactly as typed');
    assert.doesNotMatch(tree, /050-FABLE-/, 'no FABLE- marker is added back');
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --rename accepts the canonical FABLE- name for a fable plan', () => {
  const repo = makeIsolatedRepo({ basename: '050-FABLE-Infra-foo.md', body: FABLE_PLAN_BODY });
  try {
    seedPlanStore(repo.dir);
    const res = runMovePlan(
      repo.dir,
      ['050', '--rename', '050-FABLE-Infra-se-x.md'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      readPlanSnapshot(repo.dir)
        .listPlans()
        .map((plan) => plan.path)
        .join('\n'),
      /ready\/050-FABLE-Infra-se-x\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

// [4] plan 4551: a legacy FABLE- segment is LEGAL on any claude-lane plan, including one with no
// execModel at all (absent reads as claude), so typing it onto such a plan is accepted. (The
// refusal the SOL- marker earns on a non-sol plan is pinned further down.)
test('move-plan: --rename accepts a legacy FABLE- segment on a claude-lane plan with no execModel', () => {
  const repo = makeIsolatedRepo();
  try {
    seedPlanStore(repo.dir);
    const res = runMovePlan(
      repo.dir,
      ['050', '--rename', '050-FABLE-Infra-se-x.md'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.doesNotMatch(res.stderr, /should be unreachable/);
  } finally {
    repo.cleanup();
  }
});

// ── plan 3341 fix: the SOL- lane parity of the three FABLE- tests directly above ──
// Proves the reader grammar (RENAME_BASENAME_RX) accepts a SOL- basename end-to-end, and
// that the refusal messages name the plan's ACTUAL lane/marker instead of the pre-fix
// hardcoded "fable"/"FABLE-" — which used to be simply WRONG for a sol plan.

test('move-plan: --rename accepts a sol plan renamed WITHOUT the SOL- segment (plan 5395)', () => {
  const repo = makeIsolatedRepo({ basename: '050-SOL-Infra-foo.md', body: SOL_PLAN_BODY });
  try {
    seedPlanStore(repo.dir);
    const res = runMovePlan(repo.dir, ['050', '--rename', '050-Infra-se-x.md'], repo.movePlan);
    assert.equal(res.code, 0, res.stderr);
    const plan = readPlanSnapshot(repo.dir).readPlan('050');
    assert.equal(plan.basename, '050-Infra-se-x.md');
    assert.match(plan.text, /^execModel: sol$/m, 'frontmatter keeps the lane authority');
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --rename accepts the canonical SOL- name for a sol plan', () => {
  const repo = makeIsolatedRepo({ basename: '050-SOL-Infra-foo.md', body: SOL_PLAN_BODY });
  try {
    seedPlanStore(repo.dir);
    const res = runMovePlan(repo.dir, ['050', '--rename', '050-SOL-Infra-se-x.md'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      readPlanSnapshot(repo.dir)
        .listPlans()
        .map((plan) => plan.path)
        .join('\n'),
      /ready\/050-SOL-Infra-se-x\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --rename accepts a legacy SOL- segment on a non-sol plan (plan 5395)', () => {
  const repo = makeIsolatedRepo();
  try {
    seedPlanStore(repo.dir);
    const res = runMovePlan(repo.dir, ['050', '--rename', '050-SOL-Infra-se-x.md'], repo.movePlan);
    assert.equal(res.code, 0, res.stderr);
    const plan = readPlanSnapshot(repo.dir).readPlan('050');
    assert.equal(plan.basename, '050-SOL-Infra-se-x.md');
    assert.doesNotMatch(plan.text, /^execModel: sol$/m, 'legacy marker does not set the lane');
  } finally {
    repo.cleanup();
  }
});

// [2] The dropped `/^(\d{3,})/` fallback: a dateless legacy basename has NO plan id, and
// reading its YEAR as one probed an unrelated plan's claim ref.
test('move-plan: --rename refuses a dateless legacy basename instead of reading its year as a plan id', () => {
  const repo = makeIsolatedRepo({ basename: '2026-05-17-legacy-archive-note.md' });
  try {
    seedPlanStore(repo.dir);
    const res = runMovePlan(
      repo.dir,
      ['2026-05-17-legacy-archive-note.md', '--rename', '050-Infra-se-x.md'],
      repo.movePlan,
    );
    assert.equal(res.code, 2, `expected fatal exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /cannot determine the plan id/);
    // The refusal must NOT be a claim-ref verdict about the unrelated plan 2026.
    assert.doesNotMatch(res.stderr, /refs\/claims\/2026/);
  } finally {
    repo.cleanup();
  }
});

// [3] The self-held advisory promised "the move proceeds" one line before the rename gate
// fatally refused the same claim.
test('move-plan: a self-held claim + --rename prints no contradictory "move proceeds" note', () => {
  const repo = makeIsolatedRepo();
  try {
    const self = 'aaaaaaaa-1111-2222-3333-444444444444';
    pushTestClaim(repo, self);
    const res = runMovePlanEnv(repo.dir, ['050', '--rename', '050-Infra-se-x.md'], repo.movePlan, {
      CLAUDE_CODE_SESSION_ID: self,
    });
    assert.equal(res.code, 2);
    assert.match(res.stderr, /--rename refuses/);
    assert.doesNotMatch(
      res.stderr,
      /the move proceeds/,
      'the holder guard’s advisory must be suppressed when a rename will refuse',
    );
    // ...but a plain MOVE (no rename) still gets the advisory it always got.
    const moved = runMovePlanEnv(repo.dir, ['050', 'pending-approval'], repo.movePlan, {
      CLAUDE_CODE_SESSION_ID: self,
    });
    assert.equal(moved.code, 0);
    assert.match(moved.stderr, /the move proceeds/);
  } finally {
    repo.cleanup();
  }
});

// [6] One holder-identity string, shared by both claim gates.
test('describeClaimHolder: one phrasing for a parsed holder and for an unparseable record', () => {
  assert.equal(
    describeClaimHolder({ holder: { sessionUuid: 'u', host: 'h', iso: 'i' } }),
    'session u (host h, since i)',
  );
  assert.match(describeClaimHolder({ holder: null }), /UNPARSEABLE claim record/);
  assert.match(describeClaimHolder(undefined), /UNPARSEABLE claim record/);
  // The shared helper still produces claimHolderError's own long-standing wording.
  assert.match(
    claimHolderError(
      { held: true, planId: '050', holder: { sessionUuid: 'u', host: 'h', iso: 'i' } },
      { basename: 'x.md' },
    ),
    /is CLAIMED by session u \(host h, since i\)/,
  );
});

// [9] The rename gate can never accept a basename the canonical PLAN_FILENAME_RX rejects.
test('planRenameGrammar: nothing it accepts can fail the canonical PLAN_FILENAME_RX', () => {
  // The invariant the backstop exists to hold: every ACCEPTED name is one build-index and
  // lint-board recognise as a plan. Swept across the whole taxonomy, plain/FABLE-/SOL-
  // (plan 3341 fix: SOL- added alongside the pre-existing FABLE- sweep).
  for (const category of VETAPP_PLAN_CATEGORIES.allowlist) {
    for (const name of [
      `050-${category}-se-x.md`,
      `050-FABLE-${category}-se-x.md`,
      `050-SOL-${category}-se-x.md`,
    ]) {
      assert.deepEqual(
        planRenameGrammar(name, {
          expectedId: '050',
          allowlist: VETAPP_PLAN_CATEGORIES.allowlist,
        }).errors,
        [],
        name,
      );
      assert.ok(PLAN_FILENAME_RX.test(name), `${name} must satisfy the canonical shape`);
    }
  }
  // A single-char category is off the taxonomy AND off the canonical shape — refused, and
  // the more specific taxonomy message is the one the operator gets.
  assert.match(
    planRenameGrammar('050-A-x.md', { allowlist: VETAPP_PLAN_CATEGORIES.allowlist }).errors.join(
      '\n',
    ),
    /not in the plan-2329 taxonomy/,
  );
});
