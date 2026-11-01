// New test file justification: per-file cloud chunk budget (plan 4567)
// Waiting-lane validation and blocked-by transitions.
import { test } from 'node:test';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  DEFAULT_PLAN_BODY,
  addBlockerPlan,
  assert,
  createMovePlanTestSupport,
  existsSync,
  join,
  sw,
} from './move-plan-test-support.mjs';
const { makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

// ── waiting-trip without a trip-condition → fail-fast, CLEAN tree ─────────────
// The plan-486 fail-before-`git mv` discipline, extended to the body-dependent
// trip-condition gate: a waiting-trip move whose body has no trip-condition must
// exit non-zero and leave the working tree untouched (no half-applied rename).
test('move-plan: waiting-trip without a trip-condition exits non-zero AND leaves a clean tree', () => {
  const NO_TRIP = [
    '---',
    'summary: x',
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '',
    '**Status:** 📋 READY — opened 2026-06-01.',
    '',
    '# 050-Infra-foo',
    '',
    'Body with no revival signal.',
    '',
  ].join('\n');
  const repo = makeIsolatedRepo({ body: NO_TRIP });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'],
      repo.movePlan,
    );
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /requires a trip-condition/);
    // MAIN's tracked tree untouched (--untracked-files=no excludes the coord-checkout, plan 995).
    assert.equal(
      repo.g('status', '--porcelain', '--untracked-files=no').trim(),
      '',
      'MAIN tracked tree must be clean (no half-move)',
    );
    assert.ok(existsSync(join(repo.dir, repo.srcRel)), 'plan must remain in ready/');
    assert.ok(
      !existsSync(join(repo.dir, `docs/superpowers/plans/waiting-trip/${repo.basename}`)),
      'plan must NOT have moved into waiting-trip/',
    );
  } finally {
    repo.cleanup();
  }
});

// ── waiting-operator without unblock → fail-fast, CLEAN tree ──────────────────
test('move-plan: waiting-operator without an unblock field/flag exits non-zero AND leaves a clean tree', () => {
  const repo = makeIsolatedRepo(); // default body has NO unblock: field
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-operator', '--blocked-by', 'operator decision'],
      repo.movePlan,
    );
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /requires an "unblock: manual\|decision"/);
    assert.equal(
      repo.g('status', '--porcelain', '--untracked-files=no').trim(),
      '',
      'MAIN tracked tree must be clean',
    );
    assert.ok(existsSync(join(repo.dir, repo.srcRel)), 'plan must remain in ready/');
  } finally {
    repo.cleanup();
  }
});

// ── plan 1065: cost is never a blocker — `waiting-operator --unblock cost` → ready/ ──
// An explicit `--unblock cost` into waiting-operator/ is auto-routed to ready/ (the
// drain gates spend, so a cost-gated plan is safe there). It lands as a normal promotion
// — no --blocked-by required, Status restamped READY — and prints a routing notice.
test('move-plan: `waiting-operator --unblock cost` auto-routes to ready/ (plan 1065)', () => {
  // start in pending-approval/ so the redirect to ready/ is a real move (not a ready→ready no-op)
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval' });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-operator', '--unblock', 'cost'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /Routing to ready\//);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan should be routed to ready/ on origin');
    assert.doesNotMatch(
      tree,
      /waiting-operator\/050-Infra-foo\.md/,
      'plan must NOT have parked in waiting-operator/',
    );
    // routed as a promotion: no stale unblock:cost written into the ready/ body
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/050-Infra-foo.md');
    assert.doesNotMatch(body, /^unblock: cost$/m, 'the moot unblock:cost must not be stamped');
  } finally {
    repo.cleanup();
  }
});

test('move-plan: `--unblock COST` (uppercase) routes to ready/ and notes a dropped --blocked-by (plan 1065)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval' });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-operator', '--unblock', 'COST', '--blocked-by', 'operator must $-OK first'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /Routing to ready\//);
    assert.match(`${res.stderr}${res.stdout}`, /dropped/i);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan should be routed to ready/ on origin');
    assert.doesNotMatch(tree, /waiting-operator\/050-Infra-foo\.md/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: `waiting-operator --unblock cost --dry` previews the ready/ redirect (plan 1065)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval' });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-operator', '--unblock', 'cost', '--dry'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /Routing to ready\//);
    // the dry preview is for a ready/ promotion, not a waiting-operator park
    assert.match(res.stdout, /ready\//);
    assert.doesNotMatch(res.stdout, /set unblock: cost/);
  } finally {
    repo.cleanup();
  }
});

// plan 1260 (review finding 1): the `--unblock cost` → ready/ reroute (plan 1065) collides
// with the new banner gate when the plan is BANNERLESS. The reroute must NOT silently land a
// bannerless plan in ready/; it is refused, the notice flags the banner requirement (coherent,
// not self-contradicting), and the plan stays put.
test('move-plan: `--unblock cost` on a bannerless plan is refused, notice flags the banner (plan 1260)', () => {
  const BANNERLESS_BODY = [
    '---',
    'summary: cost-gated but no banner',
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '',
    '**Status:** 📋 READY — opened 2026-07-02.',
    '',
    '# 050-Infra-foo',
    '',
    'Body.',
    '',
  ].join('\n');
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: BANNERLESS_BODY });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-operator', '--unblock', 'cost'],
      repo.movePlan,
    );
    const io = `${res.stderr}${res.stdout}`;
    assert.notEqual(res.code, 0, `expected non-zero\n${io}`);
    // the reroute notice acknowledges the banner requirement (no bald "success" before the refusal)
    assert.match(io, /Routing to ready\//);
    assert.match(io, /must carry a 💰 Cost forecast banner/);
    // and the promotion is actually refused
    assert.match(io, /no parseable 💰 Cost forecast banner/);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(
      tree,
      /pending-approval\/050-Infra-foo\.md/,
      'plan must remain in pending-approval/ on origin',
    );
    assert.doesNotMatch(tree, /ready\/050-Infra-foo\.md/, 'bannerless plan must NOT reach ready/');
  } finally {
    repo.cleanup();
  }
});

// ── waiting-operator WITH --unblock decision → sets the frontmatter + moves ──
test('move-plan: a waiting-operator move with --unblock decision sets the frontmatter and moves', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(
      repo.dir,
      [
        '050',
        'waiting-operator',
        '--blocked-by',
        '[axis: policy] operator decision',
        '--unblock',
        'decision',
      ],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const movedRel = `docs/superpowers/plans/waiting-operator/${repo.basename}`;
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /waiting-operator\/050-Infra-foo\.md/,
      'plan should be in waiting-operator/ on origin',
    );
    const body = repo.g('show', `origin/master:${movedRel}`);
    assert.match(body, /^unblock: decision$/m, 'unblock: decision must be in the frontmatter');
    assert.match(
      body,
      /\*\*Blocked-by:\*\* \[axis: policy\] operator decision/,
      'Blocked-by line must be set',
    );
  } finally {
    repo.cleanup();
  }
});

// ── promotion from waiting-blocked → ready drops stale Blocked-by + restamps Status
test('move-plan: a promotion (waiting-blocked → ready) drops the stale Blocked-by and restamps Status', () => {
  const BLOCKED_BODY = [
    '---',
    'summary: x',
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '> 💰 **Cost forecast:** $0 — no LLM spend.', // plan 1260: needed to promote into ready/
    '',
    '**Status:** 🔄 IN PROGRESS — picked up 2026-06-01 by `H` in `worktree-050`.',
    '**Blocked-by:** plan 246 landing',
    '',
    '# 050-Infra-foo',
    '',
    'Body.',
    '',
  ].join('\n');
  const repo = makeIsolatedRepo({ startFolder: 'waiting-blocked', body: BLOCKED_BODY });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const movedRel = `docs/superpowers/plans/ready/${repo.basename}`;
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan should be in ready/ on origin');
    assert.doesNotMatch(
      tree,
      /waiting-blocked\/050-Infra-foo\.md/,
      'plan should no longer be in waiting-blocked/ on origin',
    );
    const body = repo.g('show', `origin/master:${movedRel}`);
    assert.ok(
      !body.includes('**Blocked-by:**'),
      'the stale Blocked-by must be dropped on promotion',
    );
    assert.match(
      body,
      /\*\*Status:\*\* 📋 READY — re-filed waiting-blocked→ready \d{4}-\d{2}-\d{2}\./,
      'Status must be restamped as a ready promotion',
    );
    assert.ok(!body.includes('🔄 IN PROGRESS'), 'the old IN PROGRESS status must be gone');
  } finally {
    repo.cleanup();
  }
});

// ── plan 4324: the blockedBy/blockedReason frontmatter mirror rides every move ──
test('move-plan: a move INTO waiting-blocked/ stamps the blockedBy/blockedReason mirror in the same commit', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: DEFAULT_PLAN_BODY });
  try {
    addBlockerPlan(repo);
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-blocked', '--blocked-by', 'plan 051 (the **shared** seam) landing'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g(
      'show',
      `origin/master:docs/superpowers/plans/waiting-blocked/${repo.basename}`,
    );
    assert.match(body, /^blockedBy: \["\[\[051-Infra-blocker\]\]"\]$/m);
    assert.match(body, /^blockedReason: "plan 051 \(the shared seam\) landing"$/m);
    assert.match(body, /^\*\*Blocked-by:\*\* plan 051 \(the \*\*shared\*\* seam\) landing$/m);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a move OUT of waiting-blocked/ strips the blockedBy/blockedReason mirror', () => {
  const STAMPED = [
    '---',
    'summary: x',
    'blockedBy: ["[[246-Infra-upstream]]"]',
    'blockedReason: "plan 246 landing"',
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '> 💰 **Cost forecast:** $0 — no LLM spend.',
    '',
    '**Status:** ⏸ WAITING — re-filed ready→waiting-blocked 2026-06-01.',
    '**Blocked-by:** plan 246 landing',
    '',
    '# 050-Infra-foo',
    '',
    'Body.',
    '',
  ].join('\n');
  const repo = makeIsolatedRepo({ startFolder: 'waiting-blocked', body: STAMPED });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', `origin/master:docs/superpowers/plans/ready/${repo.basename}`);
    assert.doesNotMatch(
      body,
      /^blockedBy:/m,
      'blockedBy must be stripped on leaving waiting-blocked/',
    );
    assert.doesNotMatch(body, /^blockedReason:/m, 'blockedReason must be stripped too');
    assert.match(body, /^summary: x$/m, 'sibling frontmatter keys survive');
  } finally {
    repo.cleanup();
  }
});
