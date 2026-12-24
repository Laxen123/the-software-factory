// New test file justification: per-file cloud chunk budget (plan 4567)
// Lock-free preflight and spend admission.
import { test } from 'node:test';
import { readCoordOpJournal } from './coord-git.mjs';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  DEFAULT_PLAN_BODY,
  addBlockerPlan,
  assert,
  assertPromotionSpendOk,
  createMovePlanTestSupport,
  existsSync,
  join,
  rmSync,
  spawnSync,
  spentGoClauseNote,
  startJournalCount,
} from './move-plan-test-support.mjs';
const { makeRepoWithPlan, makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

// ── plan 4136 E4: the preflight refuses a validation-only failure before any write. Since plan
// 5400 Phase 2 step B there is no coord-write lock at all (a move is one coordWrite), so the
// evidence is that nothing reached origin and no publish was journaled; the VALID-move test
// proves the origin assertion can fail. ─────────────────────────────────────────────────────
const originMaster = (repo) => repo.g('ls-remote', 'origin', 'refs/heads/master').split('\t')[0];

test('move-plan (plan 4136): a content-gate refusal (waiting-operator missing --unblock) publishes nothing', () => {
  const repo = makeIsolatedRepo(); // default body has NO unblock: field
  try {
    const before = startJournalCount(repo.dir);
    const tip = originMaster(repo);
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-operator', '--blocked-by', 'operator decision'],
      repo.movePlan,
    );
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /requires an "unblock: manual\|decision"/);
    assert.equal(originMaster(repo), tip, 'a content-gate refusal must never publish');
    assert.equal(startJournalCount(repo.dir), before, 'no coord-write lock is ever taken');
    assert.ok(existsSync(join(repo.dir, repo.srcRel)), 'plan must remain in ready/');
  } finally {
    repo.cleanup();
  }
});

test('move-plan (plan 4136): a pure argument error (unknown target) publishes nothing', () => {
  const repo = makeRepoWithPlan();
  try {
    const before = startJournalCount(repo.dir);
    const tip = originMaster(repo);
    const res = runMovePlan(repo.dir, ['050', 'drafting']);
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /invalid target "drafting"/);
    assert.equal(originMaster(repo), tip, 'a pure argument error must never publish');
    assert.equal(startJournalCount(repo.dir), before, 'no coord-write lock is ever taken');
  } finally {
    repo.cleanup();
  }
});

test('move-plan (plan 4136 / 5400): a VALID move publishes ONE commit, takes no lock, leaves no coord checkout (proves the origin assertion can fail)', () => {
  const repo = makeIsolatedRepo();
  try {
    const before = startJournalCount(repo.dir);
    const tip = originMaster(repo);
    const res = runMovePlan(repo.dir, ['050', 'in-progress'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    const after = originMaster(repo);
    assert.notEqual(after, tip, 'a real move must reach origin');
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('rev-list', '--count', `${tip}..origin/master`).trim(), '1');
    assert.match(repo.g('log', '-1', '--format=%B', 'origin/master'), /Coord-Write: move-plan/);
    assert.equal(startJournalCount(repo.dir), before + 1, 'one publish is journaled (plan 5540)');
    const journal = readCoordOpJournal(repo.dir).filter((entry) => entry.tool === 'move-plan');
    assert.deepEqual(
      journal.map(({ phase, ref }) => ({ phase, ref })),
      [
        { phase: 'start', ref: 'master' },
        { phase: 'done', ref: 'master' },
      ],
    );
    assert.ok(journal[0].token);
    assert.equal(journal[1].token, journal[0].token);
    assert.ok(journal.every((entry) => entry.waitMs === undefined));
    assert.equal(existsSync(join(repo.dir, '.claude', 'coord-worktree')), false);
  } finally {
    repo.cleanup();
  }
});

// plan 4249: move-plan's master push is verified against origin. The push is redirected
// (remote.origin.pushurl) to a decoy clone, so git reports success while ORIGIN never receives
// the move — the move must fail loudly, never report "pushed".
test('plan 4249: move-plan fails (pushUnverified) when its push "succeeds" but the commit never reached origin', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval' });
  const decoy = `${repo.origin}-decoy`;
  try {
    spawnSync('git', ['clone', '-q', '--bare', repo.origin, decoy]);
    repo.g('config', 'remote.origin.pushurl', decoy.replace(/\\/g, '/'));
    const before = repo.g('ls-remote', repo.origin, 'refs/heads/master').split('\t')[0];
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.notEqual(res.code, 0, `a lost move must not exit 0\nstdout:${res.stdout}`);
    assert.match(
      res.stderr,
      /move-plan: coordWrite\(move-plan\): pushed [0-9a-f]+ but origin\/master .*does NOT contain it/,
    );
    assert.equal(
      repo.g('ls-remote', repo.origin, 'refs/heads/master').split('\t')[0],
      before,
      'origin never moved',
    );
  } finally {
    rmSync(decoy, { recursive: true, force: true });
    repo.cleanup();
  }
});

// plan 4534: only the waiting-blocked ready route is a prerequisite release.
test('plan 4534: waiting-blocked cloud spend refusal names operator command', () => {
  const body = '---\ncloudExec: true\n---\n> 💰 **Cost forecast:** Cash $0 · Claude $150\n';
  assert.throws(
    () => assertPromotionSpendOk('waiting-blocked', 'ready', body, '900-Coord-test.md', 100),
    // Single quotes: a shell would read the "$100" of a double-quoted text as "00".
    /move-plan.mjs 900 waiting-operator --blocked-by '\[axis: money\].*\$100.*' --unblock decision --why-yours '.*\$100.*' --why-you-do '.+' --why-then '.+'/,
  );
  assert.doesNotThrow(() =>
    assertPromotionSpendOk('waiting-operator', 'ready', body, '900-Coord-test.md', 100),
  );
  assert.doesNotThrow(() =>
    assertPromotionSpendOk(
      'waiting-blocked',
      'ready',
      body.replace('true', 'false'),
      '900-Coord-test.md',
      100,
    ),
  );
});
test('plan 4534: separate-go NOTE is advisory on waiting-blocked only', () => {
  for (const clause of [
    'separate go',
    'separate execution go',
    'separate operator go',
    'execution go',
    'operator approval',
    'operator go',
    'never auto-promote',
  ]) {
    assert.match(
      spentGoClauseNote('waiting-blocked', `plan 500 lands; then ${clause}`),
      /NOTE.*waiting-operator/,
    );
  }
  assert.equal(spentGoClauseNote('waiting-blocked', 'plan 500 lands'), null);
  assert.equal(spentGoClauseNote('waiting-operator', 'plan 500 lands; separate go'), null);
});

test('review round 3: go NOTE states the ruling without asserting what the detected number means', () => {
  for (const reason of [
    'plan 500 lands; then separate go',
    'plan 150 lands; operator approval for the 150 USD spend',
    'plan 500 lands; separate execution go for 500 items',
    'plan 150 lands; operator go for 150 kr',
    'plan 4511 lands; unrelated work needs separate go',
  ]) {
    const note = spentGoClauseNote('waiting-blocked', reason);
    assert.match(note, /waiting-operator\//, reason);
    assert.doesNotMatch(note, /will not hold the plan once the named plans land/, reason);
    assert.match(note, /a separate-go clause does not hold a waiting-blocked plan/, reason);
  }
  for (const reason of [
    'operator approval for the 150 USD spend',
    'separate execution go for 500 items',
    'operator go for 150 kr',
  ]) {
    assert.equal(spentGoClauseNote('waiting-blocked', reason), null, reason);
  }
});

test('plan 4534: CLI go-clause NOTE prints with exit zero', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: DEFAULT_PLAN_BODY });
  try {
    addBlockerPlan(repo);
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-blocked', '--blocked-by', 'plan 051 lands; then separate execution go'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stderr, /NOTE.*waiting-operator/);
  } finally {
    repo.cleanup();
  }
});

for (const [folder, code] of [
  ['waiting-blocked', 2],
  ['waiting-operator', 0],
]) {
  test(`plan 4534: CLI ${folder} to ready cloud over-ceiling exits ${code}`, () => {
    const body =
      DEFAULT_PLAN_BODY.replace('summary:', 'cloudExec: true\nunblock: decision\nsummary:').replace(
        '$0 — no LLM spend.',
        'Cash $0 · Claude $150',
      ) + '\n**Blocked-by:** [axis: money] operator go\n';
    const repo = makeIsolatedRepo({ startFolder: folder, body });
    try {
      const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
      assert.equal(res.code, code, res.stderr);
      if (code === 2) {
        assert.match(res.stderr, /move-plan.mjs 050 waiting-operator/);
        assert.ok(existsSync(join(repo.dir, `docs/superpowers/plans/${folder}/050-Infra-foo.md`)));
      } else {
        repo.g('fetch', '-q', 'origin');
        const promoted = repo.g(
          'show',
          'origin/master:docs/superpowers/plans/ready/050-Infra-foo.md',
        );
        assert.match(promoted, /Claude \$150/);
      }
    } finally {
      repo.cleanup();
    }
  });
}
