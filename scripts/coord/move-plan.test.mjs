// scripts/coord/move-plan.test.mjs
// Blocked-by, target validation, and core move routing.
import { test } from 'node:test';
import { readPlanSnapshot } from './plan-store-ref.mjs';
import {
  isolatedRepoFactory,
  seedPlanStore,
  runTool,
} from '../test-helpers/isolated-plan-repo.mjs';
import {
  BANNER,
  BLOCKER_PLANS,
  DEFAULT_LANE,
  DEFAULT_PLAN_BODY,
  MOVE_PLAN,
  MUTATION_BANNER_LABEL,
  VALID_TARGETS,
  addBlockerPlan,
  assert,
  assertBlockedByNamesPlanOk,
  assertBlockedByOk,
  createMovePlanTestSupport,
  existsSync,
  installOneShotNonFfHook,
  isNonFastForward,
  join,
  pathToFileURL,
  readFileSync,
  resolvePlanRel,
  rewriteBlockedByHeader,
  spawnSync,
  writeFileSync,
} from './move-plan-test-support.mjs';
const DEFAULT_SEG = '';
const { makeRepoWithPlan, makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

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

test('rewriteBlockedByHeader inserts after the banner for a waiting-* target', () => {
  const content = [BANNER, '', '# Title', 'body'].join('\n');
  const out = rewriteBlockedByHeader(content, 'waiting-blocked', 'plan 246 landing');
  assert.match(
    out,
    new RegExp(
      `${MUTATION_BANNER_LABEL}: YES.*\\n\\n\\*\\*Blocked-by:\\*\\* plan 246 landing\\n`,
      's',
    ),
  );
  assert.ok(out.indexOf('**Blocked-by:**') < out.indexOf('# Title'));
});

// plan 2892 review round 2 (CONFIRMED): when the anchor is the LAST line of an
// unterminated body, `content.indexOf('\n', idx)` returns -1 and the old
// `slice(0, bannerEnd + 1)` collapsed to slice(0, 0) — the ENTIRE body was discarded and
// the Blocked-by header landed at offset zero. Both anchor branches had the arithmetic.
test('2892 R2: an anchor on the final UNTERMINATED line does not truncate the body', () => {
  const content = `# T\n\n> \u{1F7E9} **${MUTATION_BANNER_LABEL}: NO** \u2014 none`; // no trailing newline
  const out = rewriteBlockedByHeader(content, 'waiting-blocked', 'plan 246 landing');
  assert.match(out, /^# T$/m, 'the H1 must survive');
  assert.match(out, new RegExp(`${MUTATION_BANNER_LABEL}: NO`), 'the banner must survive');
  assert.match(out, /\*\*Blocked-by:\*\* plan 246 landing/);
  assert.ok(
    out.indexOf('# T') < out.indexOf('**Blocked-by:**'),
    'the header must come AFTER the anchor, not at offset zero',
  );
});

test('2892 R2: the seedLane-off H1 fallback survives the same final-line shape', () => {
  const out = rewriteBlockedByHeader('# T', 'waiting-blocked', 'plan 246 landing', {
    seedLane: false,
  });
  assert.match(out, /^# T$/m);
  assert.ok(out.indexOf('# T') < out.indexOf('**Blocked-by:**'));
});

test('rewriteBlockedByHeader replaces an existing Blocked-by line in place', () => {
  const content = [BANNER, '', '**Blocked-by:** old reason', '', '# Title'].join('\n');
  const out = rewriteBlockedByHeader(content, 'waiting-trip', 'new reason');
  assert.match(out, /\*\*Blocked-by:\*\* new reason/);
  assert.ok(!out.includes('old reason'));
  assert.equal((out.match(/\*\*Blocked-by:\*\*/g) || []).length, 1);
});

test('rewriteBlockedByHeader leaves the body unchanged when promoting (non-waiting target)', () => {
  const content = [BANNER, '', '**Blocked-by:** plan 246', '', '# Title'].join('\n');
  assert.equal(rewriteBlockedByHeader(content, 'ready', undefined), content);
  assert.equal(rewriteBlockedByHeader(content, 'in-progress', undefined), content);
});

test('rewriteBlockedByHeader requires --blocked-by for a waiting-* target', () => {
  assert.throws(
    () => rewriteBlockedByHeader(`${BANNER}\n# T`, 'waiting-operator', undefined),
    /requires --blocked-by/,
  );
});

test('rewriteBlockedByHeader rejects a flag-shaped blocked-by (parseArgs footgun)', () => {
  assert.throws(
    () => rewriteBlockedByHeader(`${BANNER}\n# T`, 'waiting-trip', '--dry'),
    /looks like a flag/,
  );
});

test('assertBlockedByOk: no-op for a non-waiting (promotion) target, with or without a reason', () => {
  assert.doesNotThrow(() => assertBlockedByOk('ready', undefined));
  assert.doesNotThrow(() => assertBlockedByOk('in-progress', undefined));
  assert.doesNotThrow(() => assertBlockedByOk('archive', 'ignored historical reason'));
});

test('assertBlockedByOk: waiting-* target requires a --blocked-by reason', () => {
  assert.throws(() => assertBlockedByOk('waiting-blocked', undefined), /requires --blocked-by/);
  assert.throws(() => assertBlockedByOk('waiting-trip', ''), /requires --blocked-by/);
});

test('assertBlockedByOk: waiting-* target rejects a flag-shaped reason (parseArgs footgun)', () => {
  assert.throws(() => assertBlockedByOk('waiting-operator', '--dry'), /looks like a flag/);
});

test('assertBlockedByOk: waiting-* target with a real reason passes', () => {
  assert.doesNotThrow(() => assertBlockedByOk('waiting-trip', 'plan 246 landing'));
});

// ── plan 4357: a waiting-blocked/ Blocked-by must name a real blocking PLAN ──────────────────

test('assertBlockedByNamesPlanOk: refuses a condition-only line for waiting-blocked/, naming the fix', () => {
  assert.throws(
    () =>
      assertBlockedByNamesPlanOk(
        'waiting-blocked',
        'master is red',
        '050-Infra-foo.md',
        BLOCKER_PLANS,
      ),
    (e) =>
      e.fatal === true &&
      /names a blocking PLAN by number/.test(e.message) &&
      /next-plan-id\.mjs claim/.test(e.message),
  );
});

test('assertBlockedByNamesPlanOk: refuses an id that resolves to no plan file, and a self-only id', () => {
  assert.throws(
    () =>
      assertBlockedByNamesPlanOk(
        'waiting-blocked',
        'plan 9876 lands',
        '050-Infra-foo.md',
        BLOCKER_PLANS,
      ),
    /names a blocking PLAN/,
  );
  assert.throws(
    () =>
      assertBlockedByNamesPlanOk(
        'waiting-blocked',
        'plan 050 itself',
        '050-Infra-foo.md',
        BLOCKER_PLANS,
      ),
    /names a blocking PLAN/,
  );
});

test('assertBlockedByNamesPlanOk: accepts a real id, with or without condition text', () => {
  assert.doesNotThrow(() =>
    assertBlockedByNamesPlanOk(
      'waiting-blocked',
      'plan 4345 lands',
      '050-Infra-foo.md',
      BLOCKER_PLANS,
    ),
  );
  assert.doesNotThrow(() =>
    assertBlockedByNamesPlanOk(
      'waiting-blocked',
      'plan 4345 lands, then master green on the sanity suite',
      '050-Infra-foo.md',
      BLOCKER_PLANS,
    ),
  );
});

test('assertBlockedByNamesPlanOk: other waiting folders and promotions are unaffected', () => {
  for (const t of [
    'waiting-operator',
    'waiting-trip',
    'waiting-date',
    'waiting-grill',
    'ready',
    'parked',
  ])
    assert.doesNotThrow(() =>
      assertBlockedByNamesPlanOk(t, 'no plan id at all', '050-Infra-foo.md', BLOCKER_PLANS),
    );
});

test('move-plan: CLI refuses waiting-blocked with a condition-only --blocked-by and leaves a clean tree', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: DEFAULT_PLAN_BODY });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-blocked', '--blocked-by', 'master is red'],
      repo.movePlan,
    );
    assert.notEqual(
      res.code,
      0,
      `expected non-zero exit\nstdout:${res.stdout}\nstderr:${res.stderr}`,
    );
    assert.match(`${res.stderr}${res.stdout}`, /names a blocking PLAN by number/);
    assert.equal(repo.g('status', '--porcelain', '--untracked-files=no').trim(), '');
    assert.ok(existsSync(join(repo.dir, repo.srcRel)), 'plan must stay where it was');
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

test('move-plan: CLI refuses waiting-blocked with an id that resolves to no plan', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: DEFAULT_PLAN_BODY });
  try {
    const bad = runMovePlan(
      repo.dir,
      ['050', 'waiting-blocked', '--blocked-by', 'plan 9876 lands'],
      repo.movePlan,
    );
    assert.notEqual(bad.code, 0);
    assert.match(`${bad.stderr}${bad.stdout}`, /names a blocking PLAN by number/);
  } finally {
    repo.cleanup();
  }
});

// plan 3960 cluster-6 review fix: assertBlockedByOk (and rewriteBlockedByHeader,
// stampClaimInProgress's TERMINAL_PARK_TARGETS sibling logic) used to detect a "waiting" target
// with a literal `/^waiting-/` STRING-PREFIX test — so a coord.config.json renaming a waiting
// lane to a folder that does not happen to start with "waiting-" (nothing in coord-config.mjs's
// lane validation requires that spelling) would silently stop requiring --blocked-by for that
// lane, even though it is still, in every other sense (coord-config.mjs's `lanes.waitingBlocked`
// role), a waiting lane. Reading the configured lane ROLES instead of the string prefix closes
// that gap. Proven with a REAL isolated repo (a fresh module graph, per the plan-3960 T3 test's
// own precedent) whose coord.config.json renames `lanes.waitingBlocked` to "frozen" — a name
// that does NOT start with "waiting-".
test('assertBlockedByOk: a renamed waiting lane (not spelled "waiting-…") still requires --blocked-by (cluster-6 review fix)', () => {
  const repo = makeIsolatedRepo();
  try {
    writeFileSync(
      join(repo.dir, 'coord.config.json'),
      JSON.stringify({ lanes: { waitingBlocked: 'frozen' } }),
    );
    const probePath = join(repo.dir, 'probe.mjs');
    writeFileSync(
      probePath,
      [
        `import { assertBlockedByOk } from ${JSON.stringify(pathToFileURL(repo.movePlan).href)};`,
        'let threwOnRenamed = false;',
        'try {',
        "  assertBlockedByOk('frozen', undefined);",
        '} catch {',
        '  threwOnRenamed = true;',
        '}',
        'let threwOnUnrelated = false;',
        'try {',
        "  assertBlockedByOk('parked', undefined);", // an ordinary non-waiting lane: still no-op
        '} catch {',
        '  threwOnUnrelated = true;',
        '}',
        'process.stdout.write(JSON.stringify({ threwOnRenamed, threwOnUnrelated }));',
      ].join('\n'),
    );
    const probe = spawnSync(process.execPath, [probePath], { cwd: repo.dir, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    const result = JSON.parse(probe.stdout.trim());
    assert.equal(
      result.threwOnRenamed,
      true,
      'the renamed waiting lane must still require --blocked-by',
    );
    assert.equal(result.threwOnUnrelated, false, 'an ordinary non-waiting lane stays a no-op');
  } finally {
    repo.cleanup();
  }
});

test('resolvePlanRel matches by exact basename, by id, and errors on ambiguity / miss', () => {
  const plans = [
    'docs/superpowers/plans/ready/247-SEO-foo.md',
    'docs/superpowers/plans/waiting-trip/232-DQ-bar.md',
    'docs/superpowers/plans/archive/232-DQ-old.md',
  ];
  assert.equal(
    resolvePlanRel(plans, '247-SEO-foo.md'),
    'docs/superpowers/plans/ready/247-SEO-foo.md',
  );
  assert.equal(resolvePlanRel(plans, '247'), 'docs/superpowers/plans/ready/247-SEO-foo.md');
  assert.throws(() => resolvePlanRel(plans, '232'), /ambiguous/);
  assert.throws(() => resolvePlanRel(plans, '999'), /no plan matches/);
});

test('resolvePlanRel: a 4-digit id resolves to its own plan, never a 3-digit-prefix collision (plan 1002)', () => {
  const plans = [
    'docs/superpowers/plans/archive/100-2026-05-16-card-ux-followups.md',
    'docs/superpowers/plans/waiting-operator/1001-Other-acct-foo.md',
  ];
  // The rollover bug: `/^(\d{3})/` truncated "1001" → "100" and resolved the WRONG
  // (archived 100-*) plan. A bare 4-digit id must resolve to the 4-digit plan.
  assert.equal(
    resolvePlanRel(plans, '1001'),
    'docs/superpowers/plans/waiting-operator/1001-Other-acct-foo.md',
  );
  // …and the 3-digit id still resolves to its own plan, not the 4-digit one.
  assert.equal(
    resolvePlanRel(plans, '100'),
    'docs/superpowers/plans/archive/100-2026-05-16-card-ux-followups.md',
  );
});

test('resolvePlanRel: a year-valued id does not collide with dated legacy archive basenames (plan 2039)', () => {
  const plans = [
    'docs/superpowers/plans/archive/2026-05-17-adaptive-bouncing-castle-uiux-session.md',
    'docs/superpowers/plans/archive/2026-05-23-another-dated-note.md',
    'docs/superpowers/plans/archive/2026-06-01-yet-another-dated-note.md',
    'docs/superpowers/plans/archive/2026-06-15-fourth-dated-note.md',
    'docs/superpowers/plans/ready/2026-FABLE-price-thing.md',
  ];
  // The dated basenames are a `YYYY-MM-DD-slug.md` legacy shape with no real id — their
  // "05-17-" etc. right after "2026-" is only a MONTH-DAY continuation, which the shared
  // idClaimPattern exclusion recognizes and skips, resolving the real id-2026 plan uniquely.
  assert.equal(
    resolvePlanRel(plans, '2026'),
    'docs/superpowers/plans/ready/2026-FABLE-price-thing.md',
  );
  // The exact-basename fast path still resolves a dated file by its full name.
  assert.equal(
    resolvePlanRel(plans, '2026-05-17-adaptive-bouncing-castle-uiux-session.md'),
    'docs/superpowers/plans/archive/2026-05-17-adaptive-bouncing-castle-uiux-session.md',
  );
  // A genuinely duplicated id (two real `2026-<letter>…` plans) still throws ambiguous.
  const dupPlans = [...plans, 'docs/superpowers/plans/waiting-blocked/2026-Other-duplicate-id.md'];
  assert.throws(() => resolvePlanRel(dupPlans, '2026'), /ambiguous/);
});

test('resolvePlanRel: a malformed/unrecognized id-prefixed basename still counts as an ambiguity candidate, never silently dropped', () => {
  // idClaimPattern excludes ONLY the proven false-positive shape (a bare
  // `YYYY-MM-DD-` continuation with no real id) — anything else that starts with
  // `<id>-`, however unconventional, must still surface as a collision rather than
  // vanish from the scan (a review-caught risk of an allow-list-only anchor).
  const plans = [
    'docs/superpowers/plans/ready/2026-FABLE-price-thing.md',
    'docs/superpowers/plans/waiting-operator/2026-24-hour-vet-audit.md',
  ];
  assert.throws(() => resolvePlanRel(plans, '2026'), /ambiguous/);
});

test('rewriteBlockedByHeader: seedLane off + no SEED-WRITE banner ⇒ insert after H1, no throw', () => {
  const content = '# 050-X-foo\n\nSome body.\n';
  const out = rewriteBlockedByHeader(content, 'waiting-blocked', 'plan 999 first', {
    seedLane: false,
  });
  assert.match(out, /\*\*Blocked-by:\*\* plan 999 first/);
  assert.match(out, /^# 050-X-foo/m);
});

test("rewriteBlockedByHeader: seedLane on + no banner ⇒ still throws (today's behavior)", () => {
  assert.throws(
    () => rewriteBlockedByHeader('# 050-X-foo\n\nbody\n', 'waiting-blocked', 'r'),
    /no SEED-WRITE banner/,
  );
});

test('VALID_TARGETS covers the seven active folders plus archive', () => {
  for (const t of [
    'in-progress',
    'ready',
    'waiting-blocked',
    'waiting-operator',
    'waiting-grill',
    'waiting-date',
    'waiting-trip',
    'archive',
  ]) {
    assert.ok(VALID_TARGETS.includes(t), `${t} missing`);
  }
});

// plan 1371 (D5): `drafting/` is retired from the taxonomy WHOLE — replaced by
// `pending-approval/` as the sanctioned resting spot for a fresh mint (D1/D2/D4).
// VALID_TARGETS is derived from STATUS_ORDER (build-index-lib.mjs), so this pins the
// swap at the move-plan surface: the new name is a legal move target, the old one isn't.
test('VALID_TARGETS: pending-approval/ is accepted, drafting/ is rejected (plan 1371)', () => {
  assert.ok(
    VALID_TARGETS.includes('pending-approval'),
    'pending-approval missing from VALID_TARGETS',
  );
  assert.ok(!VALID_TARGETS.includes('drafting'), 'drafting must be retired from VALID_TARGETS');
});

// plan 1426: parked/ is a legal move target/source (a plain, reversible freeze) even
// though it is NOT a STATUS_ORDER member — VALID_TARGETS adds it explicitly alongside
// archive.
test('VALID_TARGETS: parked/ is accepted (plan 1426)', () => {
  assert.ok(VALID_TARGETS.includes('parked'), 'parked missing from VALID_TARGETS');
});

// End-to-end smoke (plan 1371): the CLI itself rejects `drafting` with the same message
// shape as any other unknown target, naming pending-approval among the valid options.
test('move-plan: CLI rejects "drafting" as an unknown target, naming valid options', () => {
  const repo = makeRepoWithPlan();
  try {
    const res = runMovePlan(repo.dir, ['050', 'drafting']);
    assert.notEqual(
      res.code,
      0,
      `expected non-zero exit\nstdout:${res.stdout}\nstderr:${res.stderr}`,
    );
    const io = `${res.stderr}${res.stdout}`;
    assert.match(io, /invalid target "drafting"/);
    assert.match(io, /pending-approval/);
  } finally {
    repo.cleanup();
  }
});

// Task 1 (plan 486) — the half-applied-rename regression. A move into a waiting-*
// target WITHOUT --blocked-by must fail BEFORE any filesystem mutation, leaving a
// clean working tree. On the pre-fix code the `git mv` ran first and the throw from
// the header rewrite was uncaught, stranding a staged rename (and breaking the retry
// with "already in <target>/"). Bit 4 sessions / 5 plans on 2026-06-08/09.
test('move-plan: waiting-* target without --blocked-by exits non-zero AND leaves a clean tree', () => {
  const repo = makeRepoWithPlan();
  try {
    const res = runMovePlan(repo.dir, ['050', 'waiting-trip']);
    // (a) non-zero exit, with the requires-blocked-by message
    assert.notEqual(
      res.code,
      0,
      `expected non-zero exit\nstdout:${res.stdout}\nstderr:${res.stderr}`,
    );
    assert.match(`${res.stderr}${res.stdout}`, /requires --blocked-by/);
    // (b) MAIN's tracked tree CLEAN — no staged rename, no INDEX churn, no half-move.
    // --untracked-files=no excludes the disposable .claude/coord-worktree the plan-995
    // wrapper materialises even on a validation-error path (it resolves the coord-checkout
    // before mainImpl runs its arg validation); we only care that no TRACKED file moved.
    const status = repo.g('status', '--porcelain', '--untracked-files=no').trim();
    assert.equal(status, '', `expected a clean tree, got:\n${status}`);
    // file still in ready/, NOT in waiting-trip/
    assert.ok(existsSync(join(repo.dir, repo.readyRel)), 'plan should remain in ready/');
    assert.ok(
      !existsSync(join(repo.dir, 'docs/superpowers/plans/waiting-trip', repo.basename)),
      'plan must NOT have moved into waiting-trip/',
    );
  } finally {
    repo.cleanup();
  }
});

// Done-criterion (plan 486): a NORMAL move with a valid --blocked-by still works
// end-to-end — mv → Blocked-by header → build-index → commit → push — and leaves a
// clean tree. Runs the COPIED tool tree so the spawned build-index touches the temp
// repo, not the real one.
test('move-plan: a valid waiting-* move runs end-to-end (mv → header → build-index → commit → push)', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-trip', '--blocked-by', 'plan 999 landing'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    // The move is isolated in the coord-checkout → it lands on origin/master, NOT in MAIN's
    // working tree (plan 995). Assert the outcome on origin, like the 989 claim-plan tests.
    repo.g('fetch', '-q', 'origin', 'master');
    const movedRel = `docs/superpowers/plans/waiting-trip/${repo.basename}`;
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(
      tree,
      /waiting-trip\/050-Infra-foo\.md/,
      'plan should be in waiting-trip/ on origin',
    );
    assert.doesNotMatch(
      tree,
      /ready\/050-Infra-foo\.md/,
      'plan should no longer be in ready/ on origin',
    );
    // Blocked-by header inserted (read the committed body on origin)
    assert.match(
      repo.g('show', `origin/master:${movedRel}`),
      /\*\*Blocked-by:\*\* plan 999 landing/,
    );
    // INDEX regenerated with the bullet pointing at the new path
    assert.equal(
      repo.g('show', 'origin/master:docs/INDEX.md'),
      repo.g('show', 'origin/master^:docs/INDEX.md'),
    );
    // MAIN's tracked tree is untouched by the isolated move.
    assert.equal(
      repo.g('status', '--porcelain', '--untracked-files=no').trim(),
      '',
      'MAIN tracked tree should be untouched',
    );
    assert.match(
      repo.g('log', 'origin/master', '-1', '--format=%s').trim(),
      /move 050-Infra-foo\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

// plan 1362 (D2) — a promotion auto-stamps the lane's filename segment as PART of the
// SAME `git mv` when the plan's frontmatter already carries execModel: sol but the filename
// doesn't (a legacy plan, or one whose spec-pass ran post-mint) — never a separate follow-up
// commit (E2). Since plan 4551 only `sol` carries a segment: a claude-lane stamp (incl. the
// grandfathered fable) promotes with NO marker and never gains a FABLE- one.
test('move-plan: promoting a plan with execModel: sol keeps its basename (plan 1362)', () => {
  const SOL_BODY = DEFAULT_PLAN_BODY.replace(
    '---\nsummary: Test plan for the move-plan happy path\n---',
    '---\nsummary: Test plan for the move-plan happy path\nexecModel: sol\n---',
  );
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: SOL_BODY });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.doesNotMatch(res.stdout, /renamed to/);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan renamed + moved on origin');
    assert.doesNotMatch(tree, /ready\/050-SOL-Infra-foo\.md$/m, 'no unstamped duplicate in ready/');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/050-Infra-foo.md');
    assert.match(body, /^execModel: sol$/m);
    assert.equal(
      repo.g('show', 'origin/master:docs/INDEX.md'),
      repo.g('show', 'origin/master^:docs/INDEX.md'),
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: promoting a grandfathered execModel: fable / sonnet plan adds NO marker and leaves the stamp as written (plan 4551)', () => {
  for (const stamp of ['fable', 'sonnet', 'claude']) {
    const BODY = DEFAULT_PLAN_BODY.replace(
      '---\nsummary: Test plan for the move-plan happy path\n---',
      `---\nsummary: Test plan for the move-plan happy path\nexecModel: ${stamp}\n---`,
    );
    const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: BODY });
    try {
      const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
      assert.equal(
        res.code,
        0,
        `${stamp}: expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`,
      );
      assert.doesNotMatch(res.stdout, /renamed to/);
      repo.g('fetch', '-q', 'origin', 'master');
      const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
      assert.match(tree, /ready\/050-Infra-foo\.md$/m, `${stamp}: promoted with no marker`);
      assert.doesNotMatch(tree, /FABLE-|SOL-/, `${stamp}: no marker of either kind`);
      const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/050-Infra-foo.md');
      assert.match(body, new RegExp(`^execModel: ${stamp}$`, 'm'));
    } finally {
      repo.cleanup();
    }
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

// plan 4202: a real specReview sha stamped with specReviewBy: undeclared must refuse the
// SAME as a bare stub would — a spec-pass of unknown provenance cannot be drained. Nothing
// may land in ready/ on origin, and no rename/mutation may survive the refusal.
test('move-plan: refuses to promote a plan with specReview + specReviewBy: undeclared to ready/ (plan 4202)', () => {
  const body = DEFAULT_PLAN_BODY.replace(
    '---\nsummary: Test plan for the move-plan happy path\n---',
    '---\nsummary: Test plan for the move-plan happy path\nstage: specced\nspecReview: 9f8e7d6\nspecReviewBy: undeclared\n---',
  );
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body });
  try {
    const before = repo.g('rev-parse', 'origin/master').trim();
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.notEqual(
      res.code,
      0,
      `expected a non-zero exit\nstdout:${res.stdout}\nstderr:${res.stderr}`,
    );
    assert.match(res.stderr, /specReviewBy: undeclared/);
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before, 'no commit landed');
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.doesNotMatch(tree, /ready\/050-Infra-foo\.md/, 'nothing landed in ready/');
    assert.match(tree, /pending-approval\/050-Infra-foo\.md/, 'plan stays in pending-approval/');
  } finally {
    repo.cleanup();
  }
});

test('move-plan: in-progress/ is never auto-stamped, even with execModel: sol (worktree-coupled basename)', () => {
  const SOL_BODY = DEFAULT_PLAN_BODY.replace(
    '---\nsummary: Test plan for the move-plan happy path\n---',
    '---\nsummary: Test plan for the move-plan happy path\nexecModel: sol\n---',
  );
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: SOL_BODY });
  try {
    const res = runMovePlan(repo.dir, ['050', 'in-progress'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.doesNotMatch(res.stdout, /renamed to/);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /in-progress\/050-Infra-foo\.md/, 'unstamped basename preserved');
    assert.doesNotMatch(tree, /SOL-/, 'no auto-stamp in in-progress/');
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

// plan 5400 Phase 2 step B: move-plan has no push, commit or rollback of its own any more — the
// move is one coordWrite, whose lease rejection (the non-ff class, isNonFastForward's
// vocabulary) is handled inside the primitive. A hand-rolled non-ff regex or a private push
// coming back would reopen the plan-478/492/868 rollback class this retired.
test('move-plan: no private push/rollback — the coordWrite primitive owns the non-ff retry', () => {
  const source = readFileSync(MOVE_PLAN, 'utf8');
  assert.match(source, /coordWrite\(/);
  assert.doesNotMatch(source, /\['push',/);
  assert.doesNotMatch(source, /withCoordCheckout\(|commitOnlyPaths\(|'--soft', 'HEAD~1'/);
  assert.doesNotMatch(source, /\/non-fast-forward\|fetch first\|rejected\/i/);
  assert.equal(
    isNonFastForward({ stderr: 'fatal: Not possible to fast-forward, aborting.' }),
    true,
  );
});

// Plan 5394: exercise argv refusals through the CLI, before any plan mutation.
test('strict argv: move-plan refuses missing and flag-shaped rename/reason values', () => {
  const repo = makeRepoWithPlan();
  try {
    for (const [args, message] of [
      [['050', '--rename'], /--rename.*missing its value/],
      [['050', '--rename', '--dry'], /invalid --rename/],
      [['050', 'waiting-trip', '--blocked-by', '--dry'], /invalid --blocked-by/],
      [['050', 'pending-approval', '--respec', '--dry'], /invalid --respec/],
    ]) {
      const result = runMovePlan(repo.dir, args);
      assert.equal(result.code, 2, result.stderr);
      assert.match(result.stderr, message);
    }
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

import { runMovePlanEnv } from './move-plan-test-support.mjs';
import { parsePlanMeta, selectEligible } from './queue-drain.mjs';
import { landOnlyRows, renderLandOnly } from './ready-board.mjs';
import { readCloudHandbacks, lastCloudHandbackReason } from './cloud-land-lib.mjs';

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
    assert.equal(parsePlanMeta(repo.basename, body, options).exclude, null);
    move('in-progress', 'true');
    body = move('ready', 'true', ['--blocked-by', 'needs local recovery']);
    assert.equal(readCloudHandbacks(body), 2);
    const meta = parsePlanMeta(repo.basename, body, options);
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
  ['in-progress', 'waiting-blocked', 'true', 1, ['--blocked-by', 'plan 051 landing']],
  ['in-progress', 'archive', 'true', 0, []],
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
      if (count) assert.equal(lastCloudHandbackReason(body), 'plan 051 landing');
    } finally {
      repo.cleanup();
    }
  });
