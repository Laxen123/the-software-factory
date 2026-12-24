// New test file justification: per-file cloud chunk budget (plan 4567)
// Waiting-lane validation and blocked-by transitions.
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readPlanSnapshot } from './plan-store-ref.mjs';
import { isStampCurrent } from './operator-lane-judge.mjs';
import { promotionSpendHold } from './plan-cost-banner.mjs';
import { approvalGateParkLine } from './plan-record.mjs';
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

// ── plan 6923: `unblock:` belongs to waiting-operator only ──
const OPERATOR_BODY = [
  '---',
  'summary: x',
  'unblock: decision',
  '---',
  '',
  sw('> 🟩 **SEED-WRITE: no**'),
  '> 💰 **Cost forecast:** $0 — no LLM spend.',
  '',
  '**Status:** 🙋 WAITING-OPERATOR — parked 2026-06-01.',
  '**Blocked-by:** operator decision',
  '',
  '# 050-Infra-foo',
  '',
  'Body.',
  '',
].join('\n');

test('move-plan: a figureless money park moves to ready, clears unblock, and writes no spend yes', () => {
  const repo = makeIsolatedRepo({
    startFolder: 'waiting-operator',
    coordConfig: { operatorSpendCeilingUsd: 100 },
    body: OPERATOR_BODY.replace('$0 — no LLM spend.', 'Cash $0 · Claude $150').replace(
      '**Blocked-by:** operator decision',
      '**Blocked-by:** [axis: money] operator decision',
    ),
  });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(
      res.stderr,
      /move-plan: spend yes NOT recorded for claude — the money park line names no figure for it; record it with node scripts\/stamp-spend-yes\.mjs if the operator said yes/,
    );
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', `origin/master:docs/superpowers/plans/ready/${repo.basename}`);
    assert.doesNotMatch(body, /^unblock:/m);
    assert.doesNotMatch(body, /^spendYes(?:Cash|Claude|On):/m);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a plan leaving waiting-operator to waiting-blocked/ no longer carries unblock: (plan 6923)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'waiting-operator', body: OPERATOR_BODY });
  try {
    addBlockerPlan(repo);
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-blocked', '--blocked-by', 'plan 051 landing'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g(
      'show',
      `origin/master:docs/superpowers/plans/waiting-blocked/${repo.basename}`,
    );
    assert.doesNotMatch(body, /^unblock:/m);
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

// ── plan 6032: the operator-lane door ─────────────────────────────────────────────────────
// Through move-plan's front door on an isolated plan repo. The judge's runner is a stub script
// (COORD_OPERATOR_LANE_JUDGE_CMD), never a real `claude`; the fixture's coord.config.json sets
// the judge mode under test.

const JUDGE_STUB = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "const prompt = readFileSync(0, 'utf8');",
  'if (process.env.STUB_JUDGE_LOG) appendFileSync(process.env.STUB_JUDGE_LOG, `${prompt}\\n=====\\n`);',
  "if (process.env.STUB_JUDGE_FAIL) { process.stderr.write('boom'); process.exit(3); }",
  'process.stdout.write(JSON.stringify({ result: process.env.STUB_JUDGE_REPLY, total_cost_usd: 0 }));',
].join('\n');

function withJudgeStub({ reply, fail = false }, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'lane-judge-stub-'));
  const stub = join(dir, 'judge-stub.mjs');
  const log = join(dir, 'calls.log');
  writeFileSync(stub, JUDGE_STUB);
  const saved = {};
  const set = {
    COORD_OPERATOR_LANE_JUDGE_CMD: stub,
    STUB_JUDGE_REPLY: JSON.stringify(reply ?? { items: [] }),
    STUB_JUDGE_LOG: log,
    STUB_JUDGE_FAIL: fail ? '1' : undefined,
  };
  for (const [k, v] of Object.entries(set)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn({
      calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('=====\n').length - 1 : 0),
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const judgeRepo = (mode, body = DEFAULT_PLAN_BODY) =>
  makeIsolatedRepo({ body, coordConfig: { operatorLaneJudge: { mode } } });

const parkOperator = (repo, blockedBy, extra = []) =>
  runMovePlan(
    repo.dir,
    ['050', 'waiting-operator', '--blocked-by', blockedBy, '--unblock', 'decision', ...extra],
    repo.movePlan,
  );

function committedBody(repo, lane) {
  return readPlanSnapshot(repo.dir).io.read(`docs/superpowers/plans/${lane}/${repo.basename}`);
}

const OP = (n, reason = 'a product choice') => ({ n, verdict: 'operator', reason, option: null });
const SESSION = (n, option = 'option (a)') => ({
  n,
  verdict: 'session',
  reason: 'a technical fork',
  option,
});

test('6032: an all-operator park passes and the verdict is stamped in the same commit', () => {
  const repo = judgeRepo('refuse');
  try {
    withJudgeStub({ reply: { items: [OP(1)] } }, ({ calls }) => {
      const res = parkOperator(repo, '[axis: product] keep the item on the list, or drop it?');
      assert.equal(res.code, 0, `stdout:${res.stdout}\nstderr:${res.stderr}`);
      assert.equal(calls(), 1, 'the judge is called exactly once per move');
    });
    const body = committedBody(repo, 'waiting-operator');
    assert.match(
      body,
      /## Operator-lane judge\n\n- Verdict: judged — model sonnet, \d{4}-\d\d-\d\d, mode refuse, lane waiting-operator\//,
    );
    assert.match(body, /- Q1 \[axis: product\] operator — a product choice/);
    // review b015be: the move-time fingerprint matches the Blocked-by the move committed.
    assert.equal(isStampCurrent(body, { to: 'waiting-operator' }), true);
  } finally {
    repo.cleanup();
  }
});

test('6032: in refuse mode a session verdict refuses the park, naming the reason and the next step', () => {
  const repo = judgeRepo('refuse');
  try {
    withJudgeStub({ reply: { items: [SESSION(1, 'extract the runner')] } }, () => {
      const res = parkOperator(
        repo,
        '[axis: policy] extract the runner, or copy it? (recommended: extract)',
      );
      assert.notEqual(res.code, 0, res.stdout);
      assert.match(res.stderr, /lane-door judge/);
      assert.match(res.stderr, /would pick: extract the runner/);
      assert.match(res.stderr, /## Session decisions/);
      assert.match(res.stderr, /--operator-park/);
    });
    assert.ok(existsSync(join(repo.dir, repo.readyRel)), 'plan should remain in ready/');
  } finally {
    repo.cleanup();
  }
});

test('6032: in stamp mode (the landed mode) a session verdict is stamped and the move goes through', () => {
  const repo = judgeRepo('stamp');
  try {
    withJudgeStub({ reply: { items: [SESSION(1)] } }, () => {
      const res = parkOperator(repo, '[axis: policy] extract the runner, or copy it?');
      assert.equal(res.code, 0, `stdout:${res.stdout}\nstderr:${res.stderr}`);
    });
    const body = committedBody(repo, 'waiting-operator');
    assert.match(body, /- Verdict: judged — .*mode stamp/);
    assert.match(
      body,
      /- Q1 \[axis: policy\] session — a technical fork \(would pick: option \(a\)\)/,
    );
  } finally {
    repo.cleanup();
  }
});

test('6032: a mixed grill park is refused naming only the session questions', () => {
  const body =
    DEFAULT_PLAN_BODY.trimEnd() +
    '\n\n## Grill questions\n\n1. [axis: product] Show "Ring för tider" or hide the row?\n   Recommend: show.\n2. [axis: policy] Which file holds the helper?\n';
  const repo = judgeRepo('refuse', body);
  try {
    withJudgeStub({ reply: { items: [OP(1), SESSION(2)] } }, () => {
      const res = runMovePlan(
        repo.dir,
        ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
        repo.movePlan,
      );
      assert.notEqual(res.code, 0, res.stdout);
      assert.match(res.stderr, /1 of 2 parked question/);
      assert.match(res.stderr, /Q2 /);
      assert.doesNotMatch(res.stderr, /Q1 /);
      assert.match(res.stderr, /only the 1 operator question/);
    });
  } finally {
    repo.cleanup();
  }
});

// plan 6563: on a plan that declares a gate, only the gate tool's own card park skips the judge.
const GATED_BODY =
  DEFAULT_PLAN_BODY.replace(
    'summary: Test plan for the move-plan happy path\n---',
    'summary: Test plan for the move-plan happy path\napprovalGates: [prices]\n---',
  ).trimEnd() + '\n\n## Approval gate prices\n\nBranch: worktree-050-Infra-foo\nItems: 1\n';

test('6563: a grill park on a plan that declares approvalGates is judged and stamped', () => {
  const body = GATED_BODY + '\n## Grill questions\n\n1. [axis: product] Show the row or hide it?\n';
  const repo = judgeRepo('refuse', body);
  try {
    withJudgeStub({ reply: { items: [OP(1)] } }, ({ calls }) => {
      const res = runMovePlan(
        repo.dir,
        ['050', 'waiting-grill', '--blocked-by', 'see ## Grill questions'],
        repo.movePlan,
      );
      assert.equal(res.code, 0, `stdout:${res.stdout}\nstderr:${res.stderr}`);
      assert.equal(calls(), 1, 'the judge reads a non-card park on a gated plan');
    });
    assert.match(
      committedBody(repo, 'waiting-grill'),
      /## Operator-lane judge\n\n- Verdict: judged/,
    );
  } finally {
    repo.cleanup();
  }
});

test('6563: the approval-gate card park skips the judge and commits no stamp', () => {
  const repo = judgeRepo('refuse', GATED_BODY);
  try {
    withJudgeStub({ reply: { items: [SESSION(1)] } }, ({ calls }) => {
      const res = parkOperator(repo, approvalGateParkLine('prices', 'worktree-050-Infra-foo'));
      assert.equal(res.code, 0, `stdout:${res.stdout}\nstderr:${res.stderr}`);
      assert.equal(calls(), 0, 'the gate card is never judged');
    });
    assert.doesNotMatch(committedBody(repo, 'waiting-operator'), /## Operator-lane judge/);
  } finally {
    repo.cleanup();
  }
});

test('6032: a judge runner failure lets the park through, stamped unjudged', () => {
  const repo = judgeRepo('refuse');
  try {
    withJudgeStub({ fail: true }, () => {
      const res = parkOperator(repo, '[axis: product] keep or drop?');
      assert.equal(res.code, 0, `stdout:${res.stdout}\nstderr:${res.stderr}`);
    });
    assert.match(committedBody(repo, 'waiting-operator'), /- Verdict: unjudged \(exit 3: boom\)/);
  } finally {
    repo.cleanup();
  }
});

test('6032: --operator-park lets a park through a session verdict and writes its reason', () => {
  const repo = judgeRepo('refuse');
  try {
    withJudgeStub({ reply: { items: [SESSION(1)] } }, () => {
      const res = parkOperator(repo, '[axis: policy] extract or copy?', [
        '--operator-park',
        'the operator asked for this park',
      ]);
      assert.equal(res.code, 0, `stdout:${res.stdout}\nstderr:${res.stderr}`);
    });
    assert.match(
      committedBody(repo, 'waiting-operator'),
      /- Override: --operator-park "the operator asked for this park"/,
    );
  } finally {
    repo.cleanup();
  }
});

test('6032: --operator-park is refused outside the two operator lanes', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(repo.dir, ['050', 'parked', '--operator-park', 'x'], repo.movePlan);
    assert.equal(res.code, 2, res.stdout);
    assert.match(res.stderr, /--operator-park applies only/);
  } finally {
    repo.cleanup();
  }
});

test('6032 D2: a plain wait on another plan is refused with a pointer to waiting-blocked/', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = parkOperator(
      repo,
      '[axis: policy] waits on plan 4884 (live-check phase 1) to land',
    );
    assert.notEqual(res.code, 0, res.stdout);
    assert.match(res.stderr, /a wait on plan 4884, not a question for the operator/);
    assert.match(res.stderr, /050 waiting-blocked --blocked-by "plan 4884/);
    assert.ok(existsSync(join(repo.dir, repo.readyRel)), 'plan should remain in ready/');
  } finally {
    repo.cleanup();
  }
});

test('6032 D2: an unchanged re-park into waiting-operator/ is refused, naming the previous park', () => {
  const repo = makeIsolatedRepo();
  try {
    const q = '[axis: product] keep the item on the list, or drop it?';
    const first = parkOperator(repo, q);
    assert.equal(first.code, 0, `first park\nstdout:${first.stdout}\nstderr:${first.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const prevSha = repo.g('rev-parse', 'origin/master').trim();
    const out = runMovePlan(repo.dir, ['050', 'pending-approval'], repo.movePlan);
    assert.equal(out.code, 0, out.stderr);
    const again = parkOperator(repo, `  ${q}  `);
    assert.notEqual(again.code, 0, again.stdout);
    assert.match(again.stderr, /previous waiting-operator\/ park/);
    assert.ok(again.stderr.includes(prevSha), prevSha);
    const changed = parkOperator(repo, '[axis: product] keep the item, now that its site is back?');
    assert.equal(changed.code, 0, `a changed question parks\nstderr:${changed.stderr}`);
  } finally {
    repo.cleanup();
  }
});

test('6032 S1 (plan 6039): the landed coord.config.json judge mode is refuse', () => {
  const cfg = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', '..', 'coord.config.json'), 'utf8'),
  );
  assert.equal(cfg.operatorLaneJudge?.mode, 'refuse');
});

test('6032: an isolated plan repo never reaches a real claude (the scaffold pins the seam to none)', () => {
  assert.equal(process.env.COORD_OPERATOR_LANE_JUDGE_CMD, 'none');
  const repo = judgeRepo('refuse');
  try {
    const res = parkOperator(repo, '[axis: product] keep or drop?');
    assert.equal(res.code, 0, res.stderr);
    assert.match(
      committedBody(repo, 'waiting-operator'),
      /- Verdict: unjudged \(no judge runner\)/,
    );
  } finally {
    repo.cleanup();
  }
});

// ── plan 6673: waiting-date/ needs a date the lane reader can read ────────────
test('move-plan: waiting-date without a readable date is refused with a clean tree; --blocked-by "YYYY-MM-DD: why" passes', () => {
  const repo = makeIsolatedRepo({ body: DEFAULT_PLAN_BODY });
  try {
    const refused = runMovePlan(
      repo.dir,
      ['050', 'waiting-date', '--blocked-by', 'calendar, someday'],
      repo.movePlan,
    );
    assert.notEqual(refused.code, 0, `${refused.stdout}${refused.stderr}`);
    assert.match(`${refused.stderr}${refused.stdout}`, /\*\*Trip-date:\*\* YYYY-MM-DD/);
    assert.equal(repo.g('status', '--porcelain', '--untracked-files=no').trim(), '');
    assert.ok(existsSync(join(repo.dir, repo.srcRel)), 'plan must remain in ready/');

    const ok = runMovePlan(
      repo.dir,
      ['050', 'waiting-date', '--blocked-by', '2026-12-05: monthly tick'],
      repo.movePlan,
    );
    assert.equal(ok.code, 0, `${ok.stdout}${ok.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /waiting-date\/050-Infra-foo\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

// ── plan 6765: a move into waiting-blocked/ prints the waits it reads (print only) ──
test('move-plan: a move INTO waiting-blocked/ prints the waits with lanes, and a NOTE for a blocker resting in waiting-date/ (plan 6765)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: DEFAULT_PLAN_BODY });
  try {
    addBlockerPlan(repo);
    // the old 6726 shape: a monthly plan named for context sits in waiting-date/
    const monthlyRel = 'docs/superpowers/plans/waiting-date/3446-Infra-monthly.md';
    writeFileSync(join(repo.dir, monthlyRel), '---\nsummary: x\n---\n\n# 3446 monthly\n');
    repo.g('add', monthlyRel);
    repo.g('commit', '-qm', 'add monthly plan 3446');
    repo.g('push', '-q', 'origin', 'master');
    const res = runMovePlan(
      repo.dir,
      [
        '050',
        'waiting-blocked',
        '--blocked-by',
        'plan 051 lands; it protects a week saved after plan 3446 refresh',
      ],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(
      res.stderr,
      /move-plan: 050-Infra-foo\.md waits on 051 \(ready\), 3446 \(waiting-date\); these are the ids the land step reads/,
    );
    assert.match(
      res.stderr,
      /move-plan: NOTE: blocker 3446 rests in waiting-date\/, so it reaches a land only when that lane lets it go\./,
    );
    assert.ok(!/NOTE: blocker 051/.test(res.stderr), 'a ready/ blocker draws no NOTE');
  } finally {
    repo.cleanup();
  }
});

for (const [
  to,
  tags,
  existing,
  ceilingFails,
  expected,
  forecast = 150,
  parked = ' (Claude $150)',
] of [
  ['ready', '[axis: money]', '', false, 150],
  ['ready', '[axis: money]', '', false, null, 150, ''],
  ['ready', '[axis: money]', '', false, 150, 400, ' (Claude $150)'],
  ['ready', '[axis: hold] [axis: money]', '', false, 150],
  ['waiting-blocked', '[axis: money]', '', false, 150],
  ['waiting-date', '[axis: money]', '', false, 150],
  ['ready', '[axis: product]', '', false, null],
  ['ready', '[axis: money]', 'spendYesClaude: 200\n', false, 200],
  ['ready', '[axis: money]', '', true, null],
]) {
  test(`setStatus spend yes: ${to}, ${tags}, existing ${existing || 'none'}, read fails ${ceilingFails}, forecast ${forecast}, parked ${parked || 'none'}`, async () => {
    const { setStatus } = await import('./move-plan.mjs');
    const content = `---\nsummary: test\n${existing}---\n\n> 💰 **Cost forecast:** Cash $0 · Claude $${forecast}\n\n**Blocked-by:** ${tags} approval${parked}\n`;
    const date = '2026-11-30';
    const result = setStatus(content, {
      from: 'waiting-operator',
      to,
      blockedBy: 'plan 051 landing',
      date,
      basename: '050-Infra-test.md',
      planRels: ['docs/superpowers/plans/ready/051-Infra-blocker.md'],
      spendCeilingUsd: () => {
        assert.match(tags, /axis: money/);
        if (ceilingFails) throw new Error('unreadable ceiling');
        return 100;
      },
    });
    assert.equal(
      result.content.match(/^spendYesClaude: (\d+)$/m)?.[1] ?? null,
      expected?.toString() ?? null,
    );
    assert.deepEqual(result.stamped, expected === 150 ? ['claude'] : []);
    assert.equal(result.content.includes(`spendYesOn: ${date}`), expected === 150);
    assert.equal(Boolean(result.spendWarning), ceilingFails);
    if (to === 'ready') {
      assert.match(result.content, /📋 READY/);
      assert.doesNotMatch(result.content, /^\*\*Blocked-by:\*\*/m);
    }
    if (forecast === 400)
      assert.equal(
        promotionSpendHold('050-Infra-test.md', result.content, 100)?.text,
        'Claude $400',
      );
  });
}

// ── plan 8627: a park for the operator says why, what to do and what happens then ────────
const WHY_ON = { requireWhySection: true, operatorLaneJudge: { mode: 'off' } };
const WHY_FLAGS = [
  '--why-yours',
  'it may cost over $500',
  '--why-you-do',
  'say yes or no to the spend',
  '--why-then',
  'the work is built',
];
const WHY_SECTION =
  /^# 050-Infra-foo\n\n## Why this waits for you\n\n\*\*Why it is yours:\*\* it may cost over \$500\n\n\*\*What you do:\*\* say yes or no to the spend\n\n\*\*What happens then:\*\* the work is built\n/m;
const originTip = (repo) => (
  repo.g('fetch', '-q', 'origin', 'master'),
  repo.g('rev-parse', 'origin/master').trim()
);

test('8627: a park without the three lines stops; with the flags the section lands under the title; a move out removes it', () => {
  const repo = makeIsolatedRepo({ coordConfig: WHY_ON });
  try {
    const before = originTip(repo);
    const refused = parkOperator(repo, '[axis: money] the spend');
    assert.equal(refused.code, 2, `${refused.stdout}\n${refused.stderr}`);
    for (const text of ['Why it is yours', 'What you do', 'What happens then', '--why-you-do'])
      assert.ok(refused.stderr.includes(text), refused.stderr);
    assert.equal(originTip(repo), before, 'nothing written');

    const dry = parkOperator(repo, '[axis: money] the spend', [...WHY_FLAGS, '--dry']);
    assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
    assert.match(dry.stdout, /\[dry\] .*Why this waits for you/);
    assert.equal(originTip(repo), before);

    const ok = parkOperator(repo, '[axis: money] the spend', WHY_FLAGS);
    assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
    originTip(repo);
    assert.match(committedBody(repo, 'waiting-operator'), WHY_SECTION);

    const out = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(out.code, 0, `${out.stdout}\n${out.stderr}`);
    originTip(repo);
    assert.doesNotMatch(committedBody(repo, 'ready'), /Why this waits for you|Why it is yours/);
  } finally {
    repo.cleanup();
  }
});

test('8627: the three flags go together, take real text and fit only an operator-lane park', () => {
  const repo = makeIsolatedRepo({ coordConfig: WHY_ON });
  try {
    const before = originTip(repo);
    const two = parkOperator(repo, '[axis: money] the spend', WHY_FLAGS.slice(0, 4));
    assert.equal(two.code, 2);
    assert.match(two.stderr, /all three or none/);
    const hole = parkOperator(repo, '[axis: money] the spend', [...WHY_FLAGS.slice(0, 5), 'TBD']);
    assert.equal(hole.code, 2);
    assert.match(hole.stderr, /--why-then/);
    const elsewhere = runMovePlan(repo.dir, ['050', 'ready', ...WHY_FLAGS], repo.movePlan);
    assert.equal(elsewhere.code, 2);
    assert.match(elsewhere.stderr, /apply only to a waiting-operator\/ or waiting-grill\/ park/);
    assert.equal(originTip(repo), before);
  } finally {
    repo.cleanup();
  }
});

test('8627: with the switch off a park without the lines goes through, adding no section', () => {
  const repo = makeIsolatedRepo({ coordConfig: { operatorLaneJudge: { mode: 'off' } } });
  try {
    const res = parkOperator(repo, '[axis: money] the spend');
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    originTip(repo);
    assert.doesNotMatch(committedBody(repo, 'waiting-operator'), /Why this waits for you/);
  } finally {
    repo.cleanup();
  }
});

test('8627: a lane the judge finds better is noted and stops nothing', () => {
  const repo = judgeRepo('refuse');
  try {
    withJudgeStub({ reply: { items: [OP(1)], lane: 'waiting-grill' } }, () => {
      const dry = parkOperator(repo, '[axis: policy] which of the two', ['--dry']);
      assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
      assert.match(`${dry.stdout}${dry.stderr}`, /note: the judge finds that waiting-grill\//);
      const res = parkOperator(repo, '[axis: policy] which of the two');
      assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
      assert.equal(
        `${res.stdout}${res.stderr}`.match(/note: the judge finds that waiting-grill\//g)?.length,
        1,
      );
    });
    originTip(repo);
    assert.match(committedBody(repo, 'waiting-operator'), /## Operator-lane judge/);
  } finally {
    repo.cleanup();
  }
});
