// scripts/coord/move-plan.rename.test.mjs
// New test file justification: per-file cloud chunk budget (plan 4567)
// Slug-rename grammar and move behavior.
import { test } from 'node:test';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  DEFAULT_PLAN_BODY,
  MINIMAL_PLAN_BODY,
  RENAMEABLE_STATUSES,
  VETAPP_PLAN_CATEGORIES,
  VETAPP_PLAN_NAMING,
  assert,
  createMovePlanTestSupport,
  join,
  planRenameGrammar,
  pushTestClaim,
  renameLaneError,
  runMovePlanEnv,
  writeFileSync,
} from './move-plan-test-support.mjs';
const { makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

// ── plan 2719: the sanctioned slug-rename path ────────────────────────────────
// Folded into this file rather than a new rename-plan.test.mjs (the scripts test rule's
// default): --rename is a flag on move-plan, not a new module, so this IS its name-paired
// suite. Pure-verdict tests first, then the end-to-end + refusal paths.

test('planRenameGrammar: a conformant basename passes clean', () => {
  assert.deepEqual(
    planRenameGrammar('2713-UI-se-basta-veterinar-ratings-landing.md', { expectedId: '2713' }),
    { errors: [], warnings: [] },
  );
  // The FABLE- exec-model segment is part of the grammar, not a violation.
  assert.deepEqual(planRenameGrammar('2719-FABLE-Coord-plan-slug-rename-tool.md'), {
    errors: [],
    warnings: [],
  });
  // plan 3341 fix: the SOL- exec-model segment is equally part of the grammar — this
  // used to be rejected by RENAME_BASENAME_RX's fable-only marker alternation.
  assert.deepEqual(planRenameGrammar('2719-SOL-Coord-plan-slug-rename-tool.md'), {
    errors: [],
    warnings: [],
  });
});

test('planRenameGrammar: hard errors — shape, extension, path separator, id, category', () => {
  const errsOf = (n, opts) => planRenameGrammar(n, opts).errors.join('\n');
  assert.match(errsOf('2713-UI-no-extension'), /must end in \.md/);
  assert.match(errsOf('ready/2713-UI-x.md'), /contains a path separator/);
  assert.match(errsOf('not-a-plan-name.md'), /is not a plan basename/);
  assert.match(errsOf('2714-UI-x.md', { expectedId: '2713' }), /claims plan id 2714/);
  // plan 4071 D1: the category check is skipped for an EMPTY allowlist (no gate) — these two
  // must pass the REAL vetapp taxonomy explicitly to exercise the refusal.
  const withAllowlist = { allowlist: VETAPP_PLAN_CATEGORIES.allowlist };
  assert.match(errsOf('2713-ui-lowercase.md', withAllowlist), /not in the plan-2329 taxonomy/);
  assert.match(errsOf('2713-Nope-x.md', withAllowlist), /not in the plan-2329 taxonomy/);
  assert.equal(planRenameGrammar('', {}).errors.length, 1);
});

// The slug charset is the SHARED one (claim-plan-lib's SLUG_CHARSET_RX), deliberately
// permissive: ~20 live plans carry camelCase code identifiers in the slug, so a
// lowercase-kebab hard rule would refuse names the corpus proves are wanted.
test('planRenameGrammar: a camelCase code identifier in the slug is legal, not an error', () => {
  assert.deepEqual(
    planRenameGrammar('2234-Infra-centralize-findChrome-into-cdp-client.md', {
      expectedId: '2234',
    }),
    { errors: [], warnings: [] },
  );
});

// The country token and the Pipe stage token are SOFT — neither is machine-verifiable as
// a rule (only a human knows a plan's country scope; the stage rule is widely unenforced),
// and a hard gate would refuse renames that FIX one convention while tripping the other.
test('planRenameGrammar: country-spelling and Pipe-stage issues WARN, never refuse', () => {
  // plan 4071 D1: both hint tables default to empty/no-op — pass the REAL vetapp rows
  // explicitly to exercise the warnings.
  const gb = planRenameGrammar('2713-UI-gb-thing.md', {
    expectedId: '2713',
    countryTokenHints: VETAPP_PLAN_NAMING.countryTokenHints,
  });
  assert.deepEqual(gb.errors, []);
  assert.match(gb.warnings.join('\n'), /use "uk"/);
  const sweden = planRenameGrammar('2713-UI-sweden-thing.md', {
    expectedId: '2713',
    countryTokenHints: VETAPP_PLAN_NAMING.countryTokenHints,
  });
  assert.deepEqual(sweden.errors, []);
  assert.match(sweden.warnings.join('\n'), /use "se"/);
  const pipe = planRenameGrammar('2713-Pipe-se-thing.md', {
    expectedId: '2713',
    stageTokens: VETAPP_PLAN_NAMING.stageTokens,
  });
  assert.deepEqual(pipe.errors, []);
  assert.match(pipe.warnings.join('\n'), /FIRST slug token should be the pipeline stage/);
  // A Pipe plan that DOES lead with a stage token is clean.
  assert.deepEqual(
    planRenameGrammar('2713-Pipe-extract-se-thing.md', {
      expectedId: '2713',
      stageTokens: VETAPP_PLAN_NAMING.stageTokens,
    }),
    {
      errors: [],
      warnings: [],
    },
  );
});

test('renameLaneError: guards BOTH ends, and names the concrete reason per lane', () => {
  assert.equal(renameLaneError('ready', 'ready', 'x.md'), null);
  assert.equal(renameLaneError('pending-approval', 'waiting-blocked', 'x.md'), null);
  assert.match(renameLaneError('in-progress', 'in-progress', 'x.md'), /source lane is in-progress/);
  assert.match(renameLaneError('ready', 'in-progress', 'x.md'), /destination lane is in-progress/);
  assert.match(renameLaneError('ready', 'archive', 'x.md'), /archive-narrative region/);
  assert.match(renameLaneError('ready', 'parked', 'x.md'), /absent from STATUS_ORDER/);
  // in-progress/ refuses because the branch/worktree/queue slug key on the basename.
  assert.match(renameLaneError('in-progress', 'ready', 'x.md'), /key on the basename/);
  assert.ok(!RENAMEABLE_STATUSES.includes('in-progress'));
});

test('move-plan: --rename with no target renames in place, body byte-identical, INDEX unchanged', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', '--rename', '050-Infra-se-renamed-foo.md'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-se-renamed-foo\.md/, 'renamed plan should be on origin');
    assert.doesNotMatch(tree, /ready\/050-Infra-foo\.md/, 'old basename should be gone');
    // A pure rename is a plain move: no promotion stamp, no Blocked-by rewrite.
    assert.equal(
      repo.g('show', 'origin/master:docs/superpowers/plans/ready/050-Infra-se-renamed-foo.md'),
      DEFAULT_PLAN_BODY,
      'a pure rename must carry the body over byte-identical',
    );
    // The INDEX bullet follows the new basename in the SAME commit (no guard override,
    // no hand git) — the whole point of the tool.
    const index = repo.g('show', 'origin/master:docs/INDEX.md');
    assert.equal(index, repo.g('show', 'origin/master^:docs/INDEX.md'));
    assert.match(
      repo.g('log', '-1', '--format=%s', 'origin/master'),
      /rename 050-Infra-foo\.md → 050-Infra-se-renamed-foo\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a target AND --rename move and rename in ONE commit', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval' });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'ready', '--rename', '050-Infra-se-renamed-foo.md'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-se-renamed-foo\.md/);
    assert.doesNotMatch(tree, /pending-approval\/050-Infra-foo\.md/);
    // A real move still stamps the promotion — only the PURE rename is body-neutral.
    assert.match(
      repo.g('show', 'origin/master:docs/superpowers/plans/ready/050-Infra-se-renamed-foo.md'),
      /\*\*Status:\*\*/,
    );
    assert.equal(
      repo.g('log', '--oneline', 'origin/master').trim().split('\n').length,
      2,
      'move + rename + INDEX must be ONE commit on top of the seed commit',
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --rename refuses a grammar violation and leaves the plan untouched', () => {
  const repo = makeIsolatedRepo();
  // plan 4071 D1/D2: an empty (fixture-default) planCategories.allowlist means no category
  // gate — "nope" would otherwise pass clean. Drop in the REAL vetapp taxonomy so the CLI
  // still refuses it, matching planRenameGrammar's own unit-tested behavior above. Committed +
  // pushed, not just written: move-plan's real CLI works on origin/master's tip (coordWrite
  // publishes in object space), so an uncommitted coord.config.json on repo.dir's working tree
  // would never reach it.
  writeFileSync(
    join(repo.dir, 'coord.config.json'),
    JSON.stringify({ planCategories: { allowlist: VETAPP_PLAN_CATEGORIES.allowlist } }),
  );
  repo.g('add', 'coord.config.json');
  repo.g('commit', '-qm', 'plan 4071 test fixture: gate the plan-category allowlist');
  repo.g('push', '-q', 'origin', 'master');
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', '--rename', '050-nope-bad-category.md'],
      repo.movePlan,
    );
    assert.equal(res.code, 2, `expected fatal exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /naming grammar/);
    assert.match(res.stderr, /not in the plan-2329 taxonomy/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /ready\/050-Infra-foo\.md/,
    );
    assert.equal(
      repo.g('status', '--porcelain', '--untracked-files=no').trim(),
      '',
      'a refused rename must leave a clean tree',
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --rename refuses an in-progress/ plan (branch + queue slug key on the basename)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'in-progress' });
  try {
    const res = runMovePlan(repo.dir, ['050', '--rename', '050-Infra-se-x.md'], repo.movePlan);
    assert.equal(res.code, 2, `expected fatal exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /source lane is in-progress/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /in-progress\/050-Infra-foo\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

// The rename claim gate is STRICTER than the plan-2082 holder guard: ANY held claim
// refuses, self-held included, and --force does NOT waive it — a claim means a live
// worktree/branch/queue slug keyed on this basename, which a rename would orphan.
test('move-plan: --rename refuses a CLAIMED plan even when self-held, and even with --force', () => {
  const repo = makeIsolatedRepo();
  try {
    const self = 'aaaaaaaa-1111-2222-3333-444444444444';
    pushTestClaim(repo, self);
    for (const args of [
      ['050', '--rename', '050-Infra-se-x.md'],
      ['050', '--rename', '050-Infra-se-x.md', '--force'],
    ]) {
      const res = runMovePlanEnv(repo.dir, args, repo.movePlan, {
        CLAUDE_CODE_SESSION_ID: self,
      });
      assert.equal(
        res.code,
        2,
        `expected fatal exit 2 for ${args.join(' ')}\nstderr:${res.stderr}`,
      );
      assert.match(res.stderr, /refs\/heads\/coord\/claims\/050 is HELD/);
      assert.match(res.stderr, /that is YOU, and it still refuses/);
    }
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /ready\/050-Infra-foo\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --rename refuses a basename that already exists', () => {
  const repo = makeIsolatedRepo();
  try {
    // A sibling plan occupying the target basename, pushed to origin so the
    // move's read of origin/master's tree sees it.
    const sibling = 'docs/superpowers/plans/pending-approval/051-Infra-se-taken.md';
    writeFileSync(join(repo.dir, sibling), MINIMAL_PLAN_BODY);
    repo.g('add', sibling);
    repo.g('commit', '-qm', 'sibling plan');
    repo.g('push', '-q', 'origin', 'master');
    const res = runMovePlan(repo.dir, ['050', '--rename', '051-Infra-se-taken.md'], repo.movePlan);
    assert.equal(res.code, 2, `expected fatal exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    // The id mismatch is caught too — both are real reasons the rename cannot proceed.
    assert.match(res.stderr, /already exists|claims plan id 051/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --rename to the SAME name is a self-explaining no-op refusal', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(repo.dir, ['050', '--rename', '050-Infra-foo.md'], repo.movePlan);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /--rename is a no-op/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --rename swallowing the next flag is caught before anything else', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(repo.dir, ['050', '--rename', '--dry'], repo.movePlan);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /invalid --rename "--dry"/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --dry previews a pure rename as a plain move and changes nothing', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', '--rename', '050-Infra-se-renamed-foo.md', '--dry'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stdout, /\[dry\] rewrite body: body untouched \(pure rename/);
    assert.match(res.stdout, /\[dry\] git mv .*050-Infra-foo\.md .*050-Infra-se-renamed-foo\.md/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /ready\/050-Infra-foo\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

// A pure rename must not become a retroactive lane audit: the entry gates belong to a
// lane the plan is not entering. A ready/ plan with no cost banner is still renameable.
test('move-plan: a pure rename skips the destination-lane entry gates', () => {
  const repo = makeIsolatedRepo({ body: MINIMAL_PLAN_BODY });
  try {
    const res = runMovePlan(repo.dir, ['050', '--rename', '050-Infra-se-x.md'], repo.movePlan);
    assert.equal(
      res.code,
      0,
      `a bannerless ready/ plan must still be renameable\nstdout:${res.stdout}\nstderr:${res.stderr}`,
    );
    // ...while an actual MOVE into ready/ still enforces the banner gate.
    const moved = runMovePlan(repo.dir, ['050', 'pending-approval'], repo.movePlan);
    assert.equal(moved.code, 0);
    const back = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(back.code, 2, 'the cost-banner gate must still fire on a real move to ready/');
    assert.match(back.stderr, /Cost forecast/);
  } finally {
    repo.cleanup();
  }
});
