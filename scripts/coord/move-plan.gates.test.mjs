import { seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
import { readPlanSnapshot } from './plan-store-ref.mjs';
// New test file justification: per-file cloud chunk budget (plan 4567)
// Move body gates and ready promotion rules.
import { test } from 'node:test';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  claimRef,
  DEFAULT_PLAN_BODY,
  DEFAULT_LANE,
  LATENT_PIPE_BODY,
  VETAPP_PLAN_CATEGORIES,
  addBlockerPlan,
  assert,
  assertCostBannerOk,
  assertEvidenceFloorOk,
  assertSpecReviewOk,
  assertTripConditionOk,
  assertUnblockOk,
  createMovePlanTestSupport,
  join,
  sw,
  writeFileSync,
} from './move-plan-test-support.mjs';
const { makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

// ───────────────────────── plan 619: body-state-sync ─────────────────────────

// ── assertTripConditionOk (pure) ─────────────────────────────────────────────
test('assertTripConditionOk: no-op for non-waiting-trip targets', () => {
  for (const t of ['ready', 'in-progress', 'archive', 'waiting-blocked', 'waiting-operator'])
    assert.doesNotThrow(() => assertTripConditionOk(t, '# T\n\nno trip here'));
});

test('assertTripConditionOk: waiting-trip requires a trip-condition; passes when present', () => {
  assert.throws(
    () => assertTripConditionOk('waiting-trip', '# T\n\nno revival signal'),
    /requires a trip-condition/,
  );
  assert.doesNotThrow(() =>
    assertTripConditionOk('waiting-trip', '## Trip-condition\n\nrevive if X recurs'),
  );
});

// ── assertUnblockOk (pure) ───────────────────────────────────────────────────
test('assertUnblockOk: no-op for non-waiting-operator targets', () => {
  for (const t of ['ready', 'in-progress', 'archive', 'waiting-blocked', 'waiting-trip'])
    assert.doesNotThrow(() => assertUnblockOk(t, '# T', undefined));
});

test('assertUnblockOk: waiting-operator requires an unblock field or a valid --unblock flag', () => {
  // no flag, no frontmatter field → throws (cost is no longer offered — plan 1065)
  assert.throws(
    () => assertUnblockOk('waiting-operator', '# T\n\nbody', undefined),
    /requires an "unblock: manual\|decision"/,
  );
  // a valid flag → passes (setUnblock writes it in the body rewrite)
  assert.doesNotThrow(() => assertUnblockOk('waiting-operator', '# T', 'decision'));
  // an existing valid frontmatter field → passes
  assert.doesNotThrow(() =>
    assertUnblockOk('waiting-operator', '---\nunblock: manual\n---\n# T', undefined),
  );
  // an invalid flag → throws
  assert.throws(
    () => assertUnblockOk('waiting-operator', '# T', 'nonsense'),
    /--unblock must be one of/,
  );
  // an existing invalid field → throws
  assert.throws(
    () => assertUnblockOk('waiting-operator', '---\nunblock: bogus\n---\n# T', undefined),
    /is invalid/,
  );
});

// plan 1065: cost is never an operator hold. assertUnblockOk rejects a `cost` value
// arriving as either a --unblock flag or an existing body frontmatter, pointing to ready/.
test('assertUnblockOk: cost is rejected for waiting-operator (flag and existing frontmatter)', () => {
  assert.throws(
    () => assertUnblockOk('waiting-operator', '# T', 'cost'),
    /cost is not an operator hold/,
  );
  assert.throws(
    () => assertUnblockOk('waiting-operator', '---\nunblock: cost\n---\n# T', undefined),
    /cost is not an operator hold/,
  );
});

// ── plan 1260: a ready/ target must carry a parseable Cost forecast banner ────
test('assertCostBannerOk: no-op for non-ready targets (banner not required there)', () => {
  for (const t of ['in-progress', 'archive', 'waiting-blocked', 'waiting-operator', 'waiting-trip'])
    assert.doesNotThrow(() => assertCostBannerOk(t, '# T\n\nbody', '050-Infra-foo.md'));
});

test('assertCostBannerOk: ready target refuses a bannerless body, passes a bannered one', () => {
  assert.throws(
    () =>
      assertCostBannerOk('ready', sw('> 🟩 **SEED-WRITE: no**\n\n# T\n\nbody'), '050-Infra-foo.md'),
    /no parseable 💰 Cost forecast banner/,
  );
  assert.doesNotThrow(() =>
    assertCostBannerOk(
      'ready',
      sw('> 🟩 **SEED-WRITE: no**\n> 💰 **Cost forecast:** $0 — no LLM spend.\n\n# T\n\nbody'),
      '050-Infra-foo.md',
    ),
  );
});

// ── plan 1292: a ready/ target must have cleared spec-pass (stage/specReview gate) ──
test('assertSpecReviewOk: no-op for non-ready targets, even on a bare stub', () => {
  const stub = '---\nstage: stub\n---\n# T\n\nbody';
  for (const t of ['in-progress', 'archive', 'waiting-blocked', 'waiting-operator', 'waiting-trip'])
    assert.doesNotThrow(() => assertSpecReviewOk(t, stub, '050-Infra-foo.md'));
});

test('assertSpecReviewOk: ready target refuses stage: stub without a specReview stamp', () => {
  assert.throws(
    () => assertSpecReviewOk('ready', '---\nstage: stub\n---\n# T\n\nbody', '050-Infra-foo.md'),
    /stage: stub without a specReview stamp/,
  );
});

// plan 8296: a sha on a stub is left over from before it was sent back, so ready/ refuses it.
test('assertSpecReviewOk: ready target refuses stage: stub with a sha-shaped specReview', () => {
  assert.throws(
    () =>
      assertSpecReviewOk(
        'ready',
        '---\nstage: stub\nspecReview: 328a351c0\n---\n# T\n\nbody',
        '050-Infra-foo.md',
      ),
    /its specReview: 328a351c0 is no review of this text/,
  );
});

test('assertSpecReviewOk: ready target allows stage: stub with specReview: exempt-mechanical', () => {
  assert.doesNotThrow(() =>
    assertSpecReviewOk(
      'ready',
      '---\nstage: stub\nspecReview: exempt-mechanical\n---\n# T\n\nbody',
      '050-Infra-foo.md',
    ),
  );
});

test('assertSpecReviewOk: ready target allows a missing/empty stage field (legacy grandfather)', () => {
  assert.doesNotThrow(() =>
    assertSpecReviewOk('ready', '# T\n\nno frontmatter at all', '050-Infra-foo.md'),
  );
  assert.doesNotThrow(() =>
    assertSpecReviewOk('ready', '---\nsummary: hi\n---\n# T\n\nbody', '050-Infra-foo.md'),
  );
});

test('assertSpecReviewOk: ready target allows stage: specced regardless of specReview', () => {
  assert.doesNotThrow(() =>
    assertSpecReviewOk('ready', '---\nstage: specced\n---\n# T\n\nbody', '050-Infra-foo.md'),
  );
});

// plan 4202: assertSpecReviewOk delegates to the shared specReviewGateError, which now also
// refuses a real specReview sha stamped with specReviewBy: undeclared — a spec-pass of
// unknown provenance must not promote to ready/ any more than a bare stub can.
test('assertSpecReviewOk: ready target refuses stage: specced with specReview + specReviewBy: undeclared (plan 4202)', () => {
  assert.throws(
    () =>
      assertSpecReviewOk(
        'ready',
        '---\nstage: specced\nspecReview: 9f8e7d6\nspecReviewBy: undeclared\n---\n# T\n\nbody',
        '050-Infra-foo.md',
      ),
    /specReviewBy: undeclared/,
  );
});

test('assertSpecReviewOk: a DECLARED specReviewBy (or none at all — legacy) still passes', () => {
  assert.doesNotThrow(() =>
    assertSpecReviewOk(
      'ready',
      '---\nstage: specced\nspecReview: 9f8e7d6\nspecReviewBy: fable-5.1/high\n---\n# T\n\nbody',
      '050-Infra-foo.md',
    ),
  );
  assert.doesNotThrow(() =>
    assertSpecReviewOk(
      'ready',
      '---\nstage: specced\nspecReview: 9f8e7d6\n---\n# T\n\nbody',
      '050-Infra-foo.md',
    ),
  );
});

// ── plan 1292 bugfix: assertSpecReviewOk now delegates to the shared
// specReviewGateError, which is case-insensitive on `stage` and strips a
// trailing YAML comment off `specReview` before checking it's non-empty.
test('assertSpecReviewOk: case-insensitive stage compare (STUB / Stub still gate)', () => {
  assert.throws(
    () => assertSpecReviewOk('ready', '---\nstage: STUB\n---\n# T\n\nbody', '050-Infra-foo.md'),
    /stage: stub without a specReview stamp/,
  );
  assert.doesNotThrow(() =>
    assertSpecReviewOk('ready', '---\nstage: SPECCED\n---\n# T\n\nbody', '050-Infra-foo.md'),
  );
});

test('assertSpecReviewOk: a comment-suffixed specReview still satisfies the gate', () => {
  assert.doesNotThrow(() =>
    assertSpecReviewOk(
      'ready',
      '---\nstage: stub\nspecReview: exempt-mechanical # no judgment call here\n---\n# T\n\nbody',
      '050-Infra-foo.md',
    ),
  );
});

// ── plan 2943: the evidence-floor promotion gate ──────────────────────────────
// plan 4071 T2/D1/D2: the gated-category list moved from the module-level
// EVIDENCE_GATED_CATEGORIES literal to coord.config.json's planCategories.evidenceGated, and
// assertEvidenceFloorOk now takes it as a PARAMETER (default `[]` — D1: empty means no category
// is gated). Every call below that means to exercise the REAL gate threads VETAPP_PLAN_CATEGORIES
// .evidenceGated through explicitly; the byte-identity of that list against the taxonomy is
// pinned in build-index-lib.test.mjs (the leaf module that now owns assertEvidenceFloorOk).
test('assertEvidenceFloorOk: no-op for non-ready targets, even latent + a gated category', () => {
  const latent = '---\nevidence: latent\n---\n# T\n\nbody';
  for (const t of ['in-progress', 'archive', 'waiting-blocked', 'waiting-operator', 'waiting-trip'])
    assert.doesNotThrow(() =>
      assertEvidenceFloorOk(t, latent, '050-Pipe-foo.md', VETAPP_PLAN_CATEGORIES.evidenceGated),
    );
});

test('assertEvidenceFloorOk: ready target REFUSES a gated category stamped evidence: latent', () => {
  for (const category of VETAPP_PLAN_CATEGORIES.evidenceGated) {
    assert.throws(
      () =>
        assertEvidenceFloorOk(
          'ready',
          '---\nevidence: latent\n---\n# T\n\nbody',
          `050-${category}-foo.md`,
          VETAPP_PLAN_CATEGORIES.evidenceGated,
        ),
      /evidence: latent/,
      `expected a refusal for category ${category}`,
    );
  }
});

test('assertEvidenceFloorOk: the refusal names both return paths and the stamp command', () => {
  assert.throws(
    () =>
      assertEvidenceFloorOk(
        'ready',
        '---\nevidence: latent\n---\n# T\n\nbody',
        '050-Pipe-foo.md',
        VETAPP_PLAN_CATEGORIES.evidenceGated,
      ),
    (e) =>
      /fold it to a line/.test(e.message) &&
      /upgrade the class/.test(e.message) &&
      /stamp-evidence\.mjs/.test(e.message),
  );
});

test('assertEvidenceFloorOk: ready target allows a gated category with an observed-* class', () => {
  for (const value of ['observed-wave', 'observed-live', 'observed-measured', 'operator']) {
    assert.doesNotThrow(() =>
      assertEvidenceFloorOk(
        'ready',
        `---\nevidence: ${value}\n---\n# T\n\nbody`,
        '050-Pipe-foo.md',
        VETAPP_PLAN_CATEGORIES.evidenceGated,
      ),
    );
  }
});

test('assertEvidenceFloorOk: a MISSING evidence key never refuses (forward-only, grandfathered pool)', () => {
  assert.doesNotThrow(() =>
    assertEvidenceFloorOk(
      'ready',
      '---\nsummary: hi\n---\n# T\n\nbody',
      '050-Pipe-foo.md',
      VETAPP_PLAN_CATEGORIES.evidenceGated,
    ),
  );
  assert.doesNotThrow(() =>
    assertEvidenceFloorOk(
      'ready',
      '# T with no frontmatter at all\n\nbody',
      '050-Pipe-foo.md',
      VETAPP_PLAN_CATEGORIES.evidenceGated,
    ),
  );
});

test('assertEvidenceFloorOk: Infra/Coord plans route unaffected regardless of the stamp', () => {
  for (const category of ['Infra', 'Coord']) {
    assert.doesNotThrow(() =>
      assertEvidenceFloorOk(
        'ready',
        '---\nevidence: latent\n---\n# T\n\nbody',
        `050-${category}-foo.md`,
        VETAPP_PLAN_CATEGORIES.evidenceGated,
      ),
    );
  }
});

test('assertEvidenceFloorOk: SEO/Biz/Other plans are deliberately ungated for now', () => {
  for (const category of ['SEO', 'Biz', 'Other']) {
    assert.doesNotThrow(() =>
      assertEvidenceFloorOk(
        'ready',
        '---\nevidence: latent\n---\n# T\n\nbody',
        `050-${category}-foo.md`,
        VETAPP_PLAN_CATEGORIES.evidenceGated,
      ),
    );
  }
});

test('assertEvidenceFloorOk: plan 2896 — MAIL is ungated BY CONSTRUCTION, not "for now"', () => {
  // Distinct from the SEO/Biz/Other case above, which is a not-yet decision. A MAIL plan is
  // minted by the record-correction intake flow with `--evidence observed-live` always — a
  // record reporting on the live site IS a live observation — so `evidence: latent` can never occur
  // on one and gating the category would only add a trap. The runbook (§ Mail-originated
  // plans) says "do not fix that by adding it"; this pins the promise so a later sweep that
  // adds MAIL to coord.config.json's planCategories.evidenceGated goes red here instead of
  // silently blocking the one plan class a stranger is waiting on.
  assert.ok(
    !VETAPP_PLAN_CATEGORIES.evidenceGated.includes('MAIL'),
    'MAIL must stay out of planCategories.evidenceGated (plan 2896 ruling)',
  );
  assert.doesNotThrow(() =>
    assertEvidenceFloorOk(
      'ready',
      '---\nevidence: latent\n---\n# T\n\nbody',
      '050-MAIL-foo.md',
      VETAPP_PLAN_CATEGORIES.evidenceGated,
    ),
  );
});

test('assertEvidenceFloorOk: case-insensitive on the evidence value (LATENT still gates)', () => {
  assert.throws(() =>
    assertEvidenceFloorOk(
      'ready',
      '---\nevidence: LATENT\n---\n# T\n\nbody',
      '050-Pipe-foo.md',
      VETAPP_PLAN_CATEGORIES.evidenceGated,
    ),
  );
});

test('assertEvidenceFloorOk: a FABLE- exec-model segment is stripped before matching the category', () => {
  assert.throws(
    () =>
      assertEvidenceFloorOk(
        'ready',
        '---\nevidence: latent\n---\n# T\n\nbody',
        '050-FABLE-DQ-foo.md',
        VETAPP_PLAN_CATEGORIES.evidenceGated,
      ),
    /category "DQ"/,
  );
  // an exempt category still routes unaffected even carrying the FABLE- segment
  assert.doesNotThrow(() =>
    assertEvidenceFloorOk(
      'ready',
      '---\nevidence: latent\n---\n# T\n\nbody',
      '050-FABLE-Infra-foo.md',
      VETAPP_PLAN_CATEGORIES.evidenceGated,
    ),
  );
});

// plan 4071 D1: an OMITTED evidenceGatedCategories degrades to `[]` — "no category is gated" —
// never "reject everything". Kept distinct from the unit test in build-index-lib.test.mjs (that
// one pins the leaf function's default in isolation; this one pins that move-plan.mjs's
// re-exported reference behaves identically).
test('assertEvidenceFloorOk: an omitted evidenceGatedCategories parameter never refuses (D1 default is empty)', () => {
  assert.doesNotThrow(() =>
    assertEvidenceFloorOk('ready', '---\nevidence: latent\n---\n# T\n\nbody', '050-Pipe-foo.md'),
  );
});

test('assertEvidenceFloorOk: a malformed/legacy basename no-ops rather than refusing', () => {
  assert.doesNotThrow(() =>
    assertEvidenceFloorOk(
      'ready',
      '---\nevidence: latent\n---\n# T\n\nbody',
      'not-a-plan-name.md',
      VETAPP_PLAN_CATEGORIES.evidenceGated,
    ),
  );
});

// End-to-end: the real CLI wires assertEvidenceFloorOk into the ready/ promotion path.

test('move-plan: a Pipe plan stamped evidence: latent is refused at the ready/ promotion (plan 2943)', () => {
  const repo = makeIsolatedRepo({
    startFolder: 'waiting-blocked',
    basename: '050-Pipe-foo.md',
    body: LATENT_PIPE_BODY,
  });
  // plan 4071 D1/D2: the isolated fixture repo carries no coord.config.json of its own, and an
  // absent planCategories.evidenceGated degrades to `[]` — no category gated — so the CLI would
  // NOT refuse this promotion without an explicit config row naming "Pipe" gated, the same way
  // vetapp's own coord.config.json does. UNLIKE the direct-import buildClaimOps/probe fixtures
  // elsewhere in this file, move-plan's real CLI (`main()`) works on the fresh origin/master
  // tip (coordWrite publishes in object space; a disposable coord checkout before plan 5400) —
  // so an uncommitted coord.config.json on repo.dir's working tree is invisible to it; it must be committed + pushed to origin, exactly like the seed plan file.
  writeFileSync(
    join(repo.dir, 'coord.config.json'),
    JSON.stringify({ planCategories: { evidenceGated: VETAPP_PLAN_CATEGORIES.evidenceGated } }),
  );
  repo.g('add', 'coord.config.json');
  repo.g('commit', '-qm', 'plan 4071 test fixture: gate Pipe on the evidence floor');
  repo.g('push', '-q', 'origin', 'master');
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.notEqual(
      res.code,
      0,
      `expected non-zero exit\nstdout:${res.stdout}\nstderr:${res.stderr}`,
    );
    assert.match(`${res.stderr}${res.stdout}`, /evidence: latent/);
    assert.match(`${res.stderr}${res.stdout}`, /stamp-evidence\.mjs/);
    const status = repo.g('status', '--porcelain', '--untracked-files=no').trim();
    assert.equal(status, '', `expected a clean tree, got:\n${status}`);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: the SAME Pipe plan promotes fine once re-stamped observed-* (plan 2943)', () => {
  const repo = makeIsolatedRepo({
    startFolder: 'waiting-blocked',
    basename: '050-Pipe-foo.md',
    body: LATENT_PIPE_BODY.replace('evidence: latent', 'evidence: observed-wave'),
  });
  try {
    seedPlanStore(repo.dir);
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const plan = readPlanSnapshot(repo.dir).readPlan('050');
    assert.equal(plan.statusFolder, 'ready', 'plan should be in ready/ on origin');
    assert.equal(plan.basename, '050-Pipe-foo.md', 'plan 5395: promotion keeps the basename');
    assert.match(plan.text, new RegExp(`^execModel: ${DEFAULT_LANE}$`, 'm'));
  } finally {
    repo.cleanup();
  }
});

test('move-plan: an Infra plan stamped evidence: latent still promotes (exempt family, plan 2943)', () => {
  const repo = makeIsolatedRepo({
    startFolder: 'waiting-blocked',
    basename: '050-Infra-foo.md',
    body: LATENT_PIPE_BODY.replace('# 050-Pipe-foo', '# 050-Infra-foo'),
  });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
  } finally {
    repo.cleanup();
  }
});

// ── plan 2973: cloudExec-unstamped WARN at the ready/ entry point ────────────
// DEFAULT_PLAN_BODY carries no `cloudExec:` key, so the plain-happy-path promotion
// above already exercises the warn case incidentally; these tests pin the warning
// TEXT and the silent case explicitly, and prove the promotion outcome is IDENTICAL
// either way (never a refusal, never a changed exit code).

test('move-plan: promoting a cloudExec-less plan to ready/ emits ONE stderr warning naming the stamp command, and still succeeds', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval' });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /cloudExec: frontmatter key/);
    assert.match(res.stderr, /node scripts\/stamp-cloud-exec\.mjs 050 true /);
    assert.match(
      res.stderr,
      /node scripts\/stamp-cloud-exec\.mjs 050 false --reason "<why not cloud-safe>"/,
    );
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan should still land in ready/ on origin');
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a plan stamped cloudExec: false promotes to ready/ silently — false is a deliberate verdict, not absence', () => {
  const repo = makeIsolatedRepo({
    startFolder: 'pending-approval',
    body: DEFAULT_PLAN_BODY.replace(
      'summary: Test plan for the move-plan happy path',
      'summary: Test plan for the move-plan happy path\ncloudExec: false',
    ),
  });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.doesNotMatch(res.stderr, /cloudExec: frontmatter key/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a plan stamped cloudExec: true promotes to ready/ silently', () => {
  const repo = makeIsolatedRepo({
    startFolder: 'pending-approval',
    body: DEFAULT_PLAN_BODY.replace(
      'summary: Test plan for the move-plan happy path',
      'summary: Test plan for the move-plan happy path\ncloudExec: true',
    ),
  });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.doesNotMatch(res.stderr, /cloudExec: frontmatter key/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: promoting a cloudExec-less plan to a NON-ready target (waiting-blocked/) emits no cloudExec warning', () => {
  const repo = makeIsolatedRepo({
    startFolder: 'pending-approval',
    body: DEFAULT_PLAN_BODY,
  });
  try {
    addBlockerPlan(repo);
    const res = runMovePlan(
      repo.dir,
      ['050', 'waiting-blocked', '--blocked-by', 'plan 051 (an unrelated dependency)'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.doesNotMatch(res.stderr, /cloudExec: frontmatter key/);
  } finally {
    repo.cleanup();
  }
});

// Plan 6860: the epic-key gate through the real CLI. The switch lives in coord.config.json, which
// the CLI reads from the origin tip, so the fixture commits and pushes it like the seed plan.
const withEpicKeySwitch = (repo, on) => {
  writeFileSync(join(repo.dir, 'coord.config.json'), JSON.stringify({ requireEpicKey: on }));
  repo.g('add', 'coord.config.json');
  repo.g('commit', '-qm', 'plan 6860 test fixture: requireEpicKey switch');
  repo.g('push', '-q', 'origin', 'master');
};
const epicKeyRun = ({ startFolder, epicLine = null, on = true }) => {
  const repo = makeIsolatedRepo({
    startFolder,
    body:
      epicLine === null
        ? DEFAULT_PLAN_BODY
        : DEFAULT_PLAN_BODY.replace('---\n', `---\n${epicLine}\n`),
  });
  try {
    withEpicKeySwitch(repo, on);
    const before = repo.g('rev-parse', 'origin/master').trim();
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    const after = repo.g('rev-parse', 'origin/master').trim();
    return { res, out: res.stderr + res.stdout, wrote: after !== before };
  } finally {
    repo.cleanup();
  }
};

test('6860 A1: epic-key refuses a keyless or malformed key from pending-approval/ and parked/, naming the fix', () => {
  for (const startFolder of ['pending-approval', 'parked']) {
    for (const epicLine of [null, 'epic: two words']) {
      const { res, out, wrote } = epicKeyRun({ startFolder, epicLine });
      assert.notEqual(res.code, 0, `${startFolder} / ${epicLine}: expected a refusal`);
      assert.equal(wrote, false, 'a refusal writes nothing');
      assert.match(out, /`epic:`/);
      assert.match(out, /epic: none/);
      assert.match(out, /a slug such as `uk-pages`/);
      assert.match(out, /node scripts\/edit-plan\.mjs 050 --set epic=<slug>/);
    }
  }
});

test('6860 A1: epic: none and epic: uk-pages are admitted from pending-approval/ with no epic file present', () => {
  for (const epicLine of ['epic: none', 'epic: uk-pages']) {
    const { res, out } = epicKeyRun({ startFolder: 'pending-approval', epicLine });
    assert.equal(res.code, 0, `${epicLine}: ${out}`);
  }
});

test('6860 A1: with the switch off, a keyless plan is admitted from pending-approval/ and parked/', () => {
  for (const startFolder of ['pending-approval', 'parked']) {
    const { res, out } = epicKeyRun({ startFolder, on: false });
    assert.equal(res.code, 0, `${startFolder}: ${out}`);
  }
});

test('6860 A2: a keyless plan moves back to ready/ from in-progress/ and from the waiting lanes, switch on', () => {
  for (const startFolder of ['in-progress', 'waiting-blocked', 'waiting-date']) {
    const { res, out } = epicKeyRun({ startFolder });
    assert.doesNotMatch(out, /epic-key|`epic:`/, `${startFolder}: the key was judged`);
    assert.equal(res.code, 0, `${startFolder}: ${out}`);
  }
});

// plan 5476 T3: move-plan's adopt-stamp step reads no snapshot of its own and decides on the body
// the move publishes, so a ready/ promotion stamps `adoptBranch:` from a pushed worktree branch in
// the move's own commit, with no "could not read" warning (the old temp-path read always failed).
test('move-plan (plan 5476 T3): `<id> ready` stamps adoptBranch from a pushed worktree branch, with no could-not-read warning', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval' });
  try {
    seedPlanStore(repo.dir);
    const branch = 'worktree-050-Infra-foo';
    repo.g('checkout', '-q', '-b', branch);
    writeFileSync(join(repo.dir, 'work.txt'), 'in-flight work\n');
    repo.g('add', 'work.txt');
    repo.g('commit', '-qm', 'work in progress');
    repo.g('push', '-q', 'origin', branch);
    repo.g('checkout', '-q', 'master');
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.doesNotMatch(res.stderr, /could not read/, res.stderr);
    assert.match(
      res.stderr,
      /adopt stamp — 050-Infra-foo\.md → adoptBranch: worktree-050-Infra-foo/,
    );
    const plan = readPlanSnapshot(repo.dir).readPlan('050');
    assert.equal(plan.statusFolder, 'ready');
    assert.match(plan.text, /^adoptBranch: worktree-050-Infra-foo$/m);
  } finally {
    repo.cleanup();
  }
});

const questions = '  - Color?\n  * None\n    of these names?';
const openDiscussion = '## Still open with the operator\n' + questions + '\n';
const draftBody = DEFAULT_PLAN_BODY.replace('📋 READY', '📋 STUB')
  .replace('summary:', 'stage: stub\nsummary:')
  .replace('Body.', '**Blocked-by:** plan 051 before launch.');

test('draft moves keep a blocker, refuse open choices and release the settled plan for review', (t) => {
  const repo = makeIsolatedRepo({
    startFolder: 'pending-approval',
    body: draftBody + '\n' + openDiscussion,
  });
  t.after(() => repo.cleanup());
  const previous = process.env.COORD_MAIN_DIR;
  process.env.COORD_MAIN_DIR = repo.dir;
  t.after(() => {
    if (previous === undefined) delete process.env.COORD_MAIN_DIR;
    else process.env.COORD_MAIN_DIR = previous;
  });
  seedPlanStore(repo.dir);
  const run = (tool, ...args) => runTool(repo.dir, args, repo.toolPath(tool + '.mjs'));
  const move = (lane, ...args) => run('move-plan', '050', lane, ...args);
  const lock = (...args) => run('spec-sweep-lock', 'acquire', ...args, '--run', 'other');
  const ok = (r) => {
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  assert.deepEqual(JSON.parse(ok(lock('--plans', '050'))).taken, ['50']);
  assert.match(move('drafts').stderr, /spec-pass lock/);
  ok(run('spec-sweep-lock', 'release', '--plans', '050', '--run', 'other'));
  ok(move('drafts'));
  const draft = readPlanSnapshot(repo.dir).readPlan('050');
  assert.equal(draft.statusFolder, 'drafts');
  assert.match(draft.text, /\*\*Blocked-by:\*\* plan 051 before launch\./);
  for (const lane of [
    'ready',
    'in-progress',
    'waiting-blocked',
    'waiting-operator',
    'waiting-grill',
    'waiting-date',
    'waiting-trip',
  ]) {
    const refused = move(
      lane,
      ...(lane.startsWith('waiting-') ? ['--blocked-by', 'plan 051'] : []),
    );
    assert.notEqual(refused.code, 0, lane);
    assert.match(refused.stderr, /still being discussed/, lane + ' ' + refused.stderr);
  }
  const refusal = move('pending-approval');
  assert.notEqual(refusal.code, 0);
  assert.match(refusal.stderr, /Color\?[\s\S]*None of these names\?/);
  const claim = run(
    'claim-plan',
    'acquire',
    '050',
    '--slug',
    '050-Infra-foo',
    '--seed-write',
    'no',
  );
  assert.notEqual(claim.code, 0);
  assert.match(claim.stderr, /still being discussed/);
  const edit = run('edit-plan', '050', '--find', questions, '--replace', '  - none');
  assert.match(ok(edit), /move-plan.mjs 050 pending-approval/);
  ok(move('pending-approval'));
  const plan = readPlanSnapshot(repo.dir).readPlan('050');
  assert.equal(plan.statusFolder, 'pending-approval');
  assert.doesNotMatch(plan.text, /Still open/);
  assert.match(plan.text, /\*\*Blocked-by:\*\* plan 051 before launch\./);
  assert.match(move('drafts').stderr, /one bullet/);
  assert.deepEqual(JSON.parse(ok(lock('--pending'))).taken, ['50']);
});

test('draft moves refuse a foreign claim and a reviewed plan', (t) => {
  const repo = makeIsolatedRepo({
    startFolder: 'pending-approval',
    body: draftBody + '\n' + openDiscussion,
  });
  t.after(() => repo.cleanup());
  repo.g('push', '-q', 'origin', 'HEAD:' + claimRef('050'));
  const claimed = runMovePlan(repo.dir, ['050', 'drafts'], repo.movePlan);
  assert.notEqual(claimed.code, 0);
  assert.match(claimed.stderr, /claim record|held by/);
  const reviewed = makeIsolatedRepo({
    startFolder: 'parked',
    body: draftBody.replace('stage: stub', 'stage: specced') + '\n' + openDiscussion,
  });
  t.after(() => reviewed.cleanup());
  const stamped = runMovePlan(reviewed.dir, ['050', 'drafts'], reviewed.movePlan);
  assert.notEqual(stamped.code, 0);
  assert.match(stamped.stderr, /already reviewed/);
});
