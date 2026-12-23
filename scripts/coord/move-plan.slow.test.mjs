// New test file justification: isolate slow fixture-repo cases so the existing name-paired file stays within its push budget.
// Plan 5687: these cases are deliberately not push-paired (cost); they run in the daily full-suite pass.
import { test } from 'node:test';
import { readPlanSnapshot } from './plan-store-ref.mjs';
import { seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
import {
  DEFAULT_LANE,
  DEFAULT_PLAN_BODY,
  addBlockerPlan,
  assert,
  installOneShotNonFfHook,
  join,
  readFileSync,
  writeFileSync,
} from './move-plan-test-support.mjs';
import { runMovePlanEnv } from './move-plan-test-support.mjs';
import { parseDrainMeta, selectEligible } from './queue-drain.mjs';
import { landOnlyRows, renderLandOnly } from './ready-board.mjs';
import { readCloudHandbacks, lastCloudHandbackReason } from './cloud-land-lib.mjs';
import { DEFAULT_SEG, makeIsolatedRepo, runMovePlan } from '../test-helpers/move-plan-fixtures.mjs';

test('3b7878: unarchive dry-run and real move work without the split ledger', () => {
  const repo = makeIsolatedRepo({ startFolder: 'archive' });
  try {
    const indexPath = join(repo.dir, 'docs/INDEX.md');
    const keep = '- `049-Infra-old.md` — archived 2026-10-18 (session 1), merged `abc1234`.';
    const drop = `- \`${repo.basename}\` — archived 2026-10-18 (session 1), merged \`abc1234\`.`;
    writeFileSync(
      indexPath,
      readFileSync(indexPath, 'utf8').replace(
        'Archived plans: [PLANS-INDEX.md](PLANS-INDEX.md).',
        ['Moved to `docs/superpowers/plans/archive/`:', '', keep, drop].join('\n'),
      ),
    );
    repo.g('rm', 'docs/PLANS-INDEX.md');
    repo.g('add', 'docs/INDEX.md');
    repo.g('commit', '-qm', 'legacy archive index fixture');
    repo.g('push', '-q', 'origin', 'master');
    const args = ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'];
    const dry = runMovePlan(repo.dir, [...args, '--dry'], repo.movePlan);
    assert.equal(dry.code, 0, `${dry.stdout}\n${dry.stderr}`);
    assert.doesNotMatch(dry.stdout, /archive row/);
    assert.ok(readFileSync(indexPath, 'utf8').includes(drop), 'dry run leaves the row intact');

    const moved = runMovePlan(repo.dir, args, repo.movePlan);
    assert.equal(moved.code, 0, `${moved.stdout}\n${moved.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const index = repo.g('show', 'origin/master:docs/INDEX.md');
    assert.ok(index.includes(drop), 'the frozen legacy archive row is retained');
    assert.ok(index.includes(keep), 'other archive rows survive regeneration');
    assert.equal(index, repo.g('show', 'origin/master^:docs/INDEX.md'));
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.doesNotMatch(tree, /^docs\/PLANS-INDEX\.md$/m);
    assert.match(tree, /waiting-trip\/050-Infra-foo\.md$/m);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: CLI accepts waiting-blocked when --blocked-by names a real plan (id + condition text)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: DEFAULT_PLAN_BODY });
  try {
    addBlockerPlan(repo);
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-blocked', '--blocked-by', 'plan 051 lands, then master green'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
  } finally {
    repo.cleanup();
  }
});

// Plan 3656: the Tier-0 backfill stamps whatever lane scripts/exec-model-default.json
// names, so the promotion's filename segment (none for `sonnet`, a marker for
// `fable`/`sol`) is derived from that toggle. The rename-in-the-same-commit property
// this test guards still matters for the explicit-FABLE case below.
test('move-plan: ready promotion backfills exempt-mechanical to the default lane, matching filename segment', () => {
  const body = DEFAULT_PLAN_BODY.replace(
    '---\nsummary: Test plan for the move-plan happy path\n---',
    '---\nsummary: Test plan for the move-plan happy path\nstage: stub\nspecReview: exempt-mechanical\n---',
  );
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const rel = `docs/superpowers/plans/ready/050-${DEFAULT_SEG}Infra-foo.md`;
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, new RegExp(`ready/050-${DEFAULT_SEG}Infra-foo\\.md`));
    assert.match(
      repo.g('show', `origin/master:${rel}`),
      new RegExp(`^execModel: ${DEFAULT_LANE}$`, 'm'),
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: an explicit lane wins over the exempt-mechanical default backfill', () => {
  // The lane that is NOT the toggle's, so the assertion cannot pass by coincidence (plan 4551).
  const explicit = DEFAULT_LANE === 'sol' ? 'claude' : 'sol';
  const seg = '';
  const body = DEFAULT_PLAN_BODY.replace(
    '---\nsummary: Test plan for the move-plan happy path\n---',
    `---\nsummary: Test plan for the move-plan happy path\nstage: stub\nspecReview: exempt-mechanical\nexecModel: ${explicit}\n---`,
  );
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const rel = `docs/superpowers/plans/ready/050-${seg}Infra-foo.md`;
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, new RegExp(`ready/050-${seg}Infra-foo\\.md`));
    const written = repo.g('show', `origin/master:${rel}`);
    assert.match(written, new RegExp(`^execModel: ${explicit}$`, 'm'));
    assert.doesNotMatch(written, new RegExp(`^execModel: ${DEFAULT_LANE}$`, 'm'));
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a missing INDEX does not block a move', () => {
  const repo = makeIsolatedRepo();
  try {
    repo.g('rm', '-q', 'docs/INDEX.md');
    repo.g('commit', '-qm', 'drop index');
    repo.g('push', '-q', 'origin', 'master');
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /waiting-trip\/050-Infra-foo\.md/);
    assert.doesNotMatch(tree, /^docs\/INDEX\.md$/m);
    assert.equal(repo.g('status', '--porcelain', '--untracked-files=no').trim(), '');
  } finally {
    repo.cleanup();
  }
});

// plan 492 / 995. The plan-492 scenario — an UNCOMMITTED edit in MAIN's working tree carried
// through `git mv` and lost on a non-ff rollback — is STRUCTURALLY ELIMINATED by plan-995
// isolation: the standalone move now runs in the disposable coord-checkout (a fresh reset of
// origin/master), so it never reads MAIN's working tree, and an uncommitted MAIN edit simply
// isn't part of the move. What still matters, and is exercised here, is that the non-ff RETRY
// itself is correct: a forced single non-ff during the push must leave nothing half-applied and
// the retry must re-land the move on origin. Since plan 5400 Phase 2 step B the move is a
// coordWrite from the repo itself (no checkout to roll back): the lease rejection recomputes
// the move on the sibling's tip. The one-shot pre-push hook lives in .git/hooks.
test('move-plan: a promotion survives a forced non-ff retry and lands on origin (plan 492/995)', () => {
  const repo = makeIsolatedRepo();
  try {
    installOneShotNonFfHook(repo.dir, repo.origin);
    // Promote ready/ → in-progress/. The hook fires on attempt 1's push → non-ff → rollback →
    // attempt 2 lands.
    const res = runMovePlan(repo.dir, ['050', 'in-progress'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);

    repo.g('fetch', '-q', 'origin', 'master');
    // Sanity: the race actually fired (the sibling's neutral commit reached origin) — so
    // a green here means the rollback-retry path was exercised, not that we skipped it.
    assert.match(
      repo.g('ls-tree', '--name-only', 'origin/master').toString(),
      /sibling-neutral\.txt/,
      'the forced non-ff must have happened (sibling commit on origin)',
    );
    // The promotion landed on origin: in-progress/, gone from ready/.
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(
      tree,
      /in-progress\/050-Infra-foo\.md/,
      'plan should be in in-progress/ on origin',
    );
    assert.doesNotMatch(
      tree,
      /ready\/050-Infra-foo\.md/,
      'plan should no longer be in ready/ on origin',
    );
    // MAIN's tracked tree is untouched by the isolated move.
    assert.equal(
      repo.g('status', '--porcelain', '--untracked-files=no').trim(),
      '',
      'MAIN tracked tree should be untouched',
    );
  } finally {
    repo.cleanup();
  }
});

test('plan 5485: ready move stamps its pending body and keeps exit code zero', () => {
  const repo = makeIsolatedRepo({ startFolder: 'in-progress' });
  try {
    seedPlanStore(repo.dir);
    const branch = `worktree-${repo.basename.replace(/\.md$/, '')}`;
    repo.g('push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
    const r = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, new RegExp(`adoptBranch: ${branch}`));
    const snapshot = readPlanSnapshot(repo.dir);
    const record = snapshot.readPlan('050');
    assert.equal(record.statusFolder, 'ready');
    const body = snapshot.io.read(record.path);
    assert.match(body, new RegExp(`adoptBranch: ${branch}`));
  } finally {
    repo.cleanup();
  }
});

test('5529: two published cloud hand-backs exclude the plan and name its last reason locally', () => {
  const repo = makeIsolatedRepo({
    startFolder: 'in-progress',
    body: DEFAULT_PLAN_BODY.replace(
      'summary:',
      'cloudExec: true\ncloudEnv: full\nstage: specced\nspecReview: abc1234\nsummary:',
    ),
  });
  try {
    seedPlanStore(repo.dir);
    const move = (target, remote, extra = []) => {
      const r = runMovePlanEnv(repo.dir, ['050', target, ...extra], repo.movePlan, {
        CLAUDE_CODE_REMOTE: remote,
        COORD_SESSION_ID: 'handback-session',
      });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const snap = readPlanSnapshot(repo.dir);
      return snap.io.read(snap.readPlan('050').path);
    };
    let body = move('ready', 'true', ['--blocked-by', 'first attempt']);
    assert.equal(readCloudHandbacks(body), 1);
    const options = { cloudOnly: true, requestedLane: 'claude', lane: 'full' };
    assert.equal(parseDrainMeta(repo.basename, body, options).exclude, null);
    move('in-progress', 'true');
    body = move('ready', 'true', ['--blocked-by', 'needs local recovery']);
    assert.equal(readCloudHandbacks(body), 2);
    const meta = parseDrainMeta(repo.basename, body, options);
    assert.equal(meta.exclude, 'cloud-handbacks');
    assert.match(meta.excludeReason, /2 cloud hand-backs.*needs local recovery/);
    assert.equal(selectEligible([meta], {}).reason, 'all_cloud_handbacks');
    assert.match(
      renderLandOnly(
        landOnlyRows([{ id: '050', slug: '050-Infra-foo', folder: 'ready', content: body }]),
      ),
      /050.*2 cloud hand-backs.*needs local recovery/,
    );
  } finally {
    repo.cleanup();
  }
});

for (const [source, target, remote, count, extra] of [
  // plan 8457 D1: a wait writes its line and leaves the count
  ['in-progress', 'waiting-blocked', 'true', 0, ['--blocked-by', 'plan 051 landing']],
  ['in-progress', 'archive', 'true', 0, ['--delivered', '--archive-note', 'x']],
  ['pending-approval', 'ready', 'true', 0, []],
  ['in-progress', 'ready', 'false', 0, []],
])
  test(`5529: ${source} → ${target}, cloud=${remote}, count=${count}`, () => {
    const repo = makeIsolatedRepo({ startFolder: source });
    try {
      if (target === 'waiting-blocked') addBlockerPlan(repo);
      seedPlanStore(repo.dir);
      const r = runMovePlanEnv(repo.dir, ['050', target, ...extra], repo.movePlan, {
        CLAUDE_CODE_REMOTE: remote,
      });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const snap = readPlanSnapshot(repo.dir);
      const body = snap.io.read(snap.readPlan('050').path);
      assert.equal(readCloudHandbacks(body), count);
      if (target === 'waiting-blocked')
        assert.equal(lastCloudHandbackReason(body), 'plan 051 landing');
    } finally {
      repo.cleanup();
    }
  });

// plan 6244 A1: the local-leg door — one commit carries the move, the false stamp, the restore
// marker and the hand-back line.
test('6244: in-progress → ready --local-leg stamps cloudExec false + restore marker in ONE commit', () => {
  const repo = makeIsolatedRepo({
    startFolder: 'in-progress',
    body: DEFAULT_PLAN_BODY.replace(
      'summary:',
      'cloudExec: true\ncloudEnv: full\nstage: specced\nspecReview: abc1234\nsummary:',
    ),
  });
  try {
    seedPlanStore(repo.dir);
    const refsBefore = repo.g('ls-remote', 'origin');
    const r = runMovePlanEnv(
      repo.dir,
      ['050', 'ready', '--local-leg', 'run the local sweep leg'],
      repo.movePlan,
      { CLAUDE_CODE_REMOTE: 'true', COORD_SESSION_ID: 'handback-session' },
    );
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const refsAfter = repo.g('ls-remote', 'origin');
    const parse = (s) =>
      new Map(
        s
          .trim()
          .split('\n')
          .map((l) => l.split('\t').reverse()),
      );
    const before = parse(refsBefore);
    const moved = [...parse(refsAfter)].filter(([ref, sha]) => before.get(ref) !== sha);
    assert.equal(moved.length, 1, `exactly one ref moves: ${JSON.stringify(moved)}`);
    const [[ref, sha]] = moved;
    if (before.has(ref))
      assert.equal(repo.g('rev-list', '--count', `${before.get(ref)}..${sha}`).trim(), '1');
    const snap = readPlanSnapshot(repo.dir);
    const record = snap.readPlan('050');
    assert.equal(record.statusFolder, 'ready');
    const body = snap.io.read(record.path);
    assert.match(body, /^cloudExec: false$/m);
    assert.match(body, /^cloudExecRestore: true$/m);
    assert.match(body, /^cloudEnv: full$/m);
    assert.doesNotMatch(body, /^cloudExecRubric:/m);
    assert.match(body, /\*\*cloudExec: false\*\* — .*run the local sweep leg/);
    assert.equal(readCloudHandbacks(body), 0); // plan 8457 D1
    assert.equal(lastCloudHandbackReason(body), 'run the local sweep leg');
  } finally {
    repo.cleanup();
  }
});

// plan 6244 A2: anywhere else the door refuses and writes nothing.
for (const [source, target] of [
  ['pending-approval', 'ready'],
  ['in-progress', 'waiting-blocked'],
  ['in-progress', 'waiting-operator'],
])
  test(`6244: --local-leg refuses ${source} → ${target} and writes nothing`, () => {
    const repo = makeIsolatedRepo({ startFolder: source });
    try {
      if (target === 'waiting-blocked') addBlockerPlan(repo);
      seedPlanStore(repo.dir);
      const refsBefore = repo.g('ls-remote', 'origin');
      const extra = target === 'ready' ? [] : ['--blocked-by', 'plan 051 landing'];
      const r = runMovePlanEnv(
        repo.dir,
        ['050', target, '--local-leg', 'x', ...extra],
        repo.movePlan,
        { CLAUDE_CODE_REMOTE: 'true' },
      );
      assert.notEqual(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stderr, /--local-leg/);
      assert.equal(repo.g('ls-remote', 'origin'), refsBefore, 'no ref moved');
    } finally {
      repo.cleanup();
    }
  });

// plan 6713: a data pass whose own branch on origin gained a file-changing commit since the last
// recorded hand-back tip hands back to ready/ without counting; everything else counts as before.
import { execFileSync as execGit } from 'node:child_process';

for (const spendClass of ['data-pass', 'code-change'])
  test(`6713: cloud hand-backs of a ${spendClass} plan with branch progress`, () => {
    const repo = makeIsolatedRepo({
      startFolder: 'in-progress',
      body: DEFAULT_PLAN_BODY.replace(
        'summary:',
        `cloudExec: true\ncloudEnv: full\nstage: specced\nspecReview: abc1234\nspendClass: ${spendClass}\nsummary:`,
      ),
    });
    try {
      seedPlanStore(repo.dir);
      const branch = `worktree-${repo.basename.replace(/\.md$/, '')}`;
      const git = (args, input) =>
        execGit('git', ['-C', repo.dir, ...args], { encoding: 'utf8', input }).trim();
      // A commit on top of `parent` adding one file (null: an empty commit), or a merge.
      const commit = (parent, file, { mergeWith = null } = {}) => {
        let tree = git(['rev-parse', `${parent}^{tree}`]);
        if (file) {
          const blob = git(['hash-object', '-w', '--stdin'], file);
          tree = git(['mktree'], `${git(['ls-tree', parent])}\n100644 blob ${blob}\t${file}\n`);
        }
        const parents = mergeWith ? ['-p', parent, '-p', mergeWith] : ['-p', parent];
        return git(['commit-tree', tree, ...parents, '-m', file || 'no change']);
      };
      const push = (sha) => git(['push', '-q', '-f', 'origin', `${sha}:refs/heads/${branch}`]);
      const move = (target) => {
        const r = runMovePlanEnv(repo.dir, ['050', target], repo.movePlan, {
          CLAUDE_CODE_REMOTE: 'true',
          COORD_SESSION_ID: 'handback-session',
        });
        assert.equal(r.code, 0, r.stdout + r.stderr);
        const snap = readPlanSnapshot(repo.dir);
        return snap.io.read(snap.readPlan('050').path);
      };
      const options = { cloudOnly: true, requestedLane: 'claude', lane: 'full' };
      const base = git(['rev-parse', 'master']);

      const tip1 = commit(base, 'slice-1.txt');
      push(tip1);
      let body = move('ready');
      const tip2 = commit(tip1, 'slice-2.txt');
      move('in-progress');
      push(tip2);
      body = move('ready');
      if (spendClass === 'code-change') {
        // plan 8457 D2: new commits are progress here too, up to three times in one cycle.
        assert.equal(readCloudHandbacks(body), 0);
        const tip3 = commit(tip2, 'slice-3.txt');
        move('in-progress');
        push(tip3);
        body = move('ready');
        assert.equal(readCloudHandbacks(body), 0);
        assert.equal(parseDrainMeta(repo.basename, body, options).exclude, null);
        const tip4 = commit(tip3, 'slice-4.txt');
        move('in-progress');
        push(tip4);
        body = move('ready');
        assert.equal(readCloudHandbacks(body), 1);
        assert.match(body, new RegExp(`${branch}@${tip4} progress from ${tip3} — handed back`));
        return;
      }
      assert.equal(readCloudHandbacks(body), 0);
      assert.match(body, new RegExp(`${branch}@${tip1} progress from origin/master — handed back`));
      assert.match(body, new RegExp(`${branch}@${tip2} progress from ${tip1} — handed back`));
      assert.equal(lastCloudHandbackReason(body), 'handed back');
      assert.equal(parseDrainMeta(repo.basename, body, options).exclude, null);

      // an empty commit is not progress
      const tip3 = commit(tip2, null);
      move('in-progress');
      push(tip3);
      body = move('ready');
      assert.equal(readCloudHandbacks(body), 1);
      assert.match(body, new RegExp(`${branch}@${tip3} — handed back`));

      // nor is a merge of origin/master
      git(['fetch', '-q', 'origin', 'master']);
      move('in-progress');
      const tip4 = commit(tip3, null, {
        mergeWith: git(['rev-parse', 'refs/remotes/origin/master']),
      });
      push(tip4);
      body = move('ready');
      assert.equal(readCloudHandbacks(body), 2);
      assert.equal(parseDrainMeta(repo.basename, body, options).exclude, 'cloud-handbacks');
    } finally {
      repo.cleanup();
    }
  });
