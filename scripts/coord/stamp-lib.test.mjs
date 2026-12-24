// scripts/stamp-lib.test.mjs — plan 3973 (T2): end-to-end tests for stampFrontmatterAxis's
// combined stamp+move core, against a throwaway isolated git repo (the shared
// test-helpers/isolated-plan-repo.mjs scaffold — plan 1797). stamp-lib.mjs has no CLI of
// its own, so every test here writes a small harness .mjs INTO the copied tool tree (the
// same pattern stamp-exec-model.test.mjs's `writeSpineHarness`/3919 spine tests already use
// for this exact module) and runs it as a subprocess, so `resolveMain()` and the coordWrite
// write (plan 5400 Phase 2 step B) resolve against the isolated repo exactly as a real
// invocation would.
//
// Pure-function coverage for the small module-local helpers stamp-lib.mjs exports
// (resolveSpecPassCost / specCostFrontmatterValue) already lives in
// stamp-exec-model.test.mjs (its only consumer, per the repo's "fold into the consumer's
// test file" rule) — not duplicated here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runTool as runStamp } from '../test-helpers/isolated-plan-repo.mjs';
import { claimRef } from './coord-refs.mjs';
import {
  DEFAULT_BODY,
  makeIsolatedRepo,
  axisSnippet,
  writeHarness,
} from '../test-helpers/stamp-lib-fixtures.mjs';

// plan 4071 review fix (T2 caller): assertEvidenceFloorOk's evidenceGatedCategories now
// comes from coord.config.json (the removed EVIDENCE_GATED_CATEGORIES literal) — a fixed,
// portable literal matching today's real vetapp row (plan 3958: same precedent as
// move-plan.test.mjs's/next-plan-id.test.mjs's VETAPP_PLAN_CATEGORIES), rather than a live
// loadCoordConfig read. The public coord-kit's own neutral coord.config.json carries no
// planCategories at all, which degrades to `evidenceGated: []` (coord-config.mjs's own
// DEFAULT_PLAN_CATEGORIES) — a live read would silently stop gating "Pipe" and the refusal
// this test exists to pin would never fire.
const VETAPP_PLAN_CATEGORIES = { evidenceGated: ['Pipe', 'DQ', 'App', 'UI'] };

// plan 3973 review fix (findings 330895/0b905d): push a parentless claim commit for a plan,
// mirroring move-plan.test.mjs's own pushTestClaim/claim-guard fixture, into the live
// branch-shaped `claimRef` namespace (plan 5364: the retired `refs/claims/<id>` namespace is no
// longer read by planStatus). `refBuilder` stays a parameter so a future fixture change
// (message shape, empty-tree sha) applies from ONE place.
function pushTestClaim(repo, planId, sessionUuid, { refBuilder = claimRef } = {}) {
  const msg = [
    `claim plan=${planId}`,
    `session=${sessionUuid}`,
    'host=test-host',
    'iso=2026-07-19T00:00:00.000Z',
  ].join('\n');
  const sha = repo.g('commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', msg).trim();
  repo.g('push', '-q', 'origin', `${sha}:${refBuilder(planId)}`);
}

// Like runStamp but with an env override, so the claim-guard test can pin
// CLAUDE_CODE_SESSION_ID deterministically regardless of the harness environment (mirrors
// move-plan.test.mjs's runMovePlanEnv).
function runStampEnv(dir, scriptPath, envOverride) {
  const env = { ...process.env };
  for (const name of [
    'COORD_SESSION_ID',
    'CLAUDE_CODE_SESSION_ID',
    'CODEX_SESSION_ID',
    'CODEX_THREAD_ID',
    'GROK_SESSION_ID',
  ])
    delete env[name];
  const r = spawnSync(process.execPath, [scriptPath], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...env, ...envOverride },
  });
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('T2: two axes in one call produce exactly ONE new commit on master', () => {
  const repo = makeIsolatedRepo();
  try {
    const before = repo.g('rev-list', '--count', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}, ${axisSnippet('axis-b', 'cloudExec', 'true')}] });`,
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 0, res.stderr);
    const after = repo.g('rev-list', '--count', 'origin/master').trim();
    assert.equal(Number(after) - Number(before), 1, 'exactly one new commit');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^execModel: fable$/m);
    assert.match(body, /^cloudExec: true$/m);
    // Coord-Write trailer names BOTH axes (plan 1797's audit-trail contract, extended here).
    const subject = repo.g('log', '-1', '--format=%B', 'origin/master');
    assert.match(subject, /Coord-Write: axis-a\+axis-b/);
  } finally {
    repo.cleanup();
  }
});

test('T2: --move to an unsupported target refuses before any mutation — no commit', () => {
  const repo = makeIsolatedRepo();
  try {
    const before = repo.g('rev-parse', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        'try {',
        `  await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'archive' } });`,
        "  console.error('UNEXPECTED_SUCCESS');",
        '} catch (e) {',
        "  console.error('CAUGHT:' + e.message);",
        '  process.exitCode = 1;',
        '}',
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /CAUGHT:.*--move archive is not supported/);
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before);
  } finally {
    repo.cleanup();
  }
});

// plan 5730 Task 2: regression pin on the EXACT refusal text for every target the combined form
// never supports (the text lives in move-plan.mjs's assertCombinedMoveTarget, called by setStatus).
for (const target of ['archive', 'parked', 'in-progress', 'pending-approval']) {
  test(`plan 5730: --move ${target} is refused with the combined-form message, no commit`, () => {
    const repo = makeIsolatedRepo();
    try {
      const before = repo.g('rev-parse', 'origin/master').trim();
      const harness = writeHarness(
        repo,
        [
          "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
          'try {',
          `  await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: '${target}' } });`,
          "  console.error('UNEXPECTED_SUCCESS');",
          '} catch (e) {',
          "  console.error('CAUGHT:' + e.message);",
          '  process.exitCode = 1;',
          '}',
          '',
        ].join('\n'),
      );
      const res = runStamp(repo.dir, [], harness);
      assert.equal(res.code, 1);
      assert.ok(
        res.stderr.includes(
          `CAUGHT:axis-a: --move ${target} is not supported here — only ` +
            'ready|waiting-blocked|waiting-operator|waiting-grill|waiting-date|waiting-trip' +
            ' (archive/parked/in-progress/pending-approval carry terminal-stamp/claim-holder ' +
            'machinery this combined stamp+move does not replicate; use move-plan.mjs directly for those).',
        ),
        res.stderr,
      );
      assert.equal(repo.g('rev-parse', 'origin/master').trim(), before);
    } finally {
      repo.cleanup();
    }
  });
}

test('T2: --move ready folds an axis stamp + lane move into ONE commit', () => {
  const repo = makeIsolatedRepo();
  try {
    const before = repo.g('rev-list', '--count', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'ready' } });`,
        '',
      ].join('\n'),
    );
    // Seed plan starts in ready/ by default (isolatedRepoFactory's startFolder default) —
    // re-target the scaffold to pending-approval/ so the move is a REAL folder change.
    repo.g('mv', repo.srcRel, 'docs/superpowers/plans/pending-approval/1000-Other-foo.md');
    repo.g('commit', '-qm', 're-seed into pending-approval/');
    repo.g('push', '-q', 'origin', 'master');
    const beforeMove = repo.g('rev-list', '--count', 'origin/master').trim();

    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 0, res.stderr);
    const after = repo.g('rev-list', '--count', 'origin/master').trim();
    assert.equal(Number(after) - Number(beforeMove), 1, 'exactly one new commit for stamp+move');
    assert.notEqual(before, after);
    assert.equal(
      repo.g('show', 'origin/master:docs/INDEX.md'),
      repo.g('show', 'origin/master^:docs/INDEX.md'),
      'stamp plus move leaves INDEX unchanged',
    );

    // Lands at ready/, never at its old pending-approval/ location.
    assert.throws(() =>
      repo.g('show', 'origin/master:docs/superpowers/plans/pending-approval/1000-Other-foo.md'),
    );
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^execModel: fable$/m);
    // stampPromotedStatus rewrote the Status line for the promotion.
    assert.match(body, /\*\*Status:\*\* 📋 READY — re-filed pending-approval→ready/);

    const subject = repo.g('log', '-1', '--format=%s', 'origin/master');
    assert.match(subject, /^docs\(plans\): stamp\+move 1000-Other-foo\.md — /);
    assert.match(subject, /move pending-approval\/ → ready\//);
  } finally {
    repo.cleanup();
  }
});

// plan 4122: `git mv` does not create its destination's parent directory, and git
// tracks no empty directory — so a lane that has emptied on origin (every plan
// promoted/moved out, no file left behind) is simply ABSENT from a fresh coord
// checkout until the first file lands there again, and the raw `git mv` fatals
// "destination directory does not exist" (hit 4x live on waiting-grill/, 2026-09-22).
// Reproduce that exact shape: push a commit to origin/master that removes ready/'s
// last tracked file (its `.gitkeep`), so ready/ genuinely does not exist anywhere the
// disposable coord checkout can fetch it from — then --move ready must still succeed,
// via the ensureMvDestDir guard now placed immediately before stamp-lib.mjs's mv.
test('T2: --move into a lane directory absent from the checkout succeeds and creates it (plan 4122)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval' });
  try {
    repo.g('rm', '-q', 'docs/superpowers/plans/ready/.gitkeep');
    repo.g('commit', '-qm', 'empty ready/ lane for the test');
    repo.g('push', '-q', 'origin', 'master');

    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'ready' } });`,
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 0, res.stderr);
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.match(body, /^execModel: fable$/m);
    assert.throws(
      () =>
        repo.g('show', 'origin/master:docs/superpowers/plans/pending-approval/1000-Other-foo.md'),
      'the plan is gone from its old lane',
    );
  } finally {
    repo.cleanup();
  }
});

test("T2: --move waiting-blocked without --blocked-by refuses (assertBlockedByOk-equivalent gate is the CALLER's job, but assertTripConditionOk-style body gates still run) — a bad waiting-trip body refuses with no commit", () => {
  const repo = makeIsolatedRepo();
  try {
    const before = repo.g('rev-parse', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        'try {',
        `  await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'waiting-trip', blockedBy: 'x' } });`,
        "  console.error('UNEXPECTED_SUCCESS');",
        '} catch (e) {',
        "  console.error('CAUGHT:' + e.message);",
        '  process.exitCode = 1;',
        '}',
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /CAUGHT:.*waiting-trip.*trip-condition/);
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before);
  } finally {
    repo.cleanup();
  }
});

// plan 3973 review fix (findings 330895/0b905d): the combined stamp+move path must run
// move-plan.mjs's OWN claim-holder guard (plan 2082) — a plan claimed by ANOTHER session
// must refuse to move here exactly as it does through move-plan.mjs itself, with NO commit.
//
// Round-2 review fix (finding 8f28cd): the refusal must NOT reuse move-plan.mjs's own
// claimHolderError text — that message is branded "move-plan:" and tells the operator to
// "re-run with --force", a flag the combined --move form does not accept. Assert the
// refusal instead names the ACTUAL tool and the real way through (drop --move and run
// move-plan.mjs directly, which DOES have --force).
//
// Round-3 review fix (finding f4c9b3): a claim actually held in the LIVE branch-shaped namespace
// must be named as such, never the retired refs/claims/<id> spelling. (Plan 5364: the legacy
// namespace's twin of this test went with the legacy reader.)
test('T2 review fix: --move refuses a plan CLAIMED by ANOTHER session in the NEW (branch-shaped) namespace — no commit (finding f4c9b3)', () => {
  const repo = makeIsolatedRepo();
  try {
    pushTestClaim(repo, '1000', 'ffffffff-0000-0000-0000-000000000000');
    const before = repo.g('rev-parse', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        'try {',
        `  await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'waiting-blocked', blockedBy: 'x' } });`,
        "  console.error('UNEXPECTED_SUCCESS');",
        '} catch (e) {',
        "  console.error('CAUGHT:' + e.message);",
        '  process.exitCode = 1;',
        '}',
        '',
      ].join('\n'),
    );
    const res = runStampEnv(repo.dir, harness, {
      CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-1111-2222-3333-444444444444',
    });
    assert.equal(res.code, 1, `expected fatal throw\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /CAUGHT:.*axis-a: .*CLAIMED by session ffffffff-0000/);
    assert.match(
      res.stderr,
      /refs\/heads\/coord\/claims\/1000/,
      'names the branch-shaped ref actually held',
    );
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before);
  } finally {
    repo.cleanup();
  }
});

// plan 3973 review fix (findings 5ac1f2/a83e2c): the combined stamp+move path must run
// move-plan.mjs's OWN evidence-floor gate (assertEvidenceFloorOk) — a Pipe/DQ/App/UI plan
// stamped evidence: latent must refuse a --move ready exactly as move-plan.mjs itself
// refuses, with NO commit.
test('T2 review fix: --move ready refuses a Pipe/DQ/App/UI plan stamped evidence: latent — no commit (findings 5ac1f2/a83e2c)', () => {
  const evidenceBody = DEFAULT_BODY.replace(
    'summary: Test plan for stamp-lib',
    'summary: Test plan for stamp-lib\nevidence: latent',
  );
  const repo = makeIsolatedRepo({
    basename: '1000-Pipe-foo.md',
    body: evidenceBody,
    startFolder: 'pending-approval',
  });
  // plan 4071 review fix: the isolated fixture repo carries no coord.config.json of its
  // own, and an absent planCategories.evidenceGated degrades to `[]` — no category gated
  // (D1's degrade direction) — so this refusal would silently stop firing without an
  // explicit config row naming "Pipe" gated, the same way vetapp's own coord.config.json
  // does. stampImpl's mainDir is ff-synced from origin/master (ffMasterFromOrigin) before
  // this file is read, so — exactly like move-plan.test.mjs's plan-4071 fixture — the
  // config must be COMMITTED + PUSHED to origin, not merely written on repo.dir's
  // uncommitted working tree.
  writeFileSync(
    join(repo.dir, 'coord.config.json'),
    JSON.stringify({ planCategories: { evidenceGated: VETAPP_PLAN_CATEGORIES.evidenceGated } }),
  );
  repo.g('add', 'coord.config.json');
  repo.g('commit', '-qm', 'plan 4071 test fixture: gate Pipe on the evidence floor');
  repo.g('push', '-q', 'origin', 'master');
  try {
    const before = repo.g('rev-parse', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        'try {',
        `  await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'ready' } });`,
        "  console.error('UNEXPECTED_SUCCESS');",
        '} catch (e) {',
        "  console.error('CAUGHT:' + e.message);",
        '  process.exitCode = 1;',
        '}',
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 1, `expected fatal throw\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stderr, /CAUGHT:.*evidence: latent/);
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before);
  } finally {
    repo.cleanup();
  }
});

// plan 4357: the combined stamp+move enforces the same "names a real plan" rule as move-plan.
test('plan 4357: --move waiting-blocked with a plan-less --blocked-by refuses and commits nothing', () => {
  const repo = makeIsolatedRepo({ body: DEFAULT_BODY.replace('SEED-WRITE', 'DATA-WRITE') });
  try {
    const before = repo.g('rev-parse', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        'try {',
        `  await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'waiting-blocked', blockedBy: 'master is red' } });`,
        "  console.error('UNEXPECTED_SUCCESS');",
        '} catch (e) {',
        "  console.error('CAUGHT:' + e.message);",
        '  process.exitCode = 1;',
        '}',
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /CAUGHT:.*names a blocking PLAN by number/);
    assert.doesNotMatch(res.stderr, /UNEXPECTED_SUCCESS/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before, 'nothing landed');
  } finally {
    repo.cleanup();
  }
});

// plan 5728: the combined stamp+move asks the SAME lane-entry predicate move-plan does
// (plan-record.mjs admissionBlockers). Before it, this preflight replayed a subset that skipped
// the Blocked-by axis tag and the grill-shape gates, so these two moves were admitted here
// while the standalone move-plan refused them. Each must refuse with move-plan's own text.
function runRefusedMove(repo, moveLiteral) {
  const before = repo.g('rev-parse', 'origin/master').trim();
  const harness = writeHarness(
    repo,
    [
      "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
      'try {',
      `  await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: ${moveLiteral} });`,
      "  console.error('UNEXPECTED_SUCCESS');",
      '} catch (e) {',
      "  console.error('CAUGHT:' + e.message);",
      '  process.exitCode = 1;',
      '}',
      '',
    ].join('\n'),
  );
  const res = runStamp(repo.dir, [], harness);
  repo.g('fetch', '-q', 'origin', 'master');
  return { res, landed: repo.g('rev-parse', 'origin/master').trim() !== before };
}

// Both refusals share one isolated repo: a refused move commits nothing, so the second runs on
// the same untouched tip.
test('plan 5728: --move refuses a Blocked-by lacking an [axis: …] tag and a malformed ## Grill questions, like move-plan', () => {
  const body = DEFAULT_BODY.replace(
    '**Status:** 📋 READY — opened 2026-07-02.',
    '**Status:** 📋 READY — opened 2026-07-02.\n\n## Grill questions\n\n- [axis: product] a bullet, not a numbered item\n',
  );
  const repo = makeIsolatedRepo({ body });
  try {
    const axis = runRefusedMove(
      repo,
      "{ target: 'waiting-operator', blockedBy: 'operator go needed', unblock: 'decision' }",
    );
    assert.notEqual(axis.res.code, 0);
    assert.match(
      axis.res.stderr,
      /CAUGHT:move-plan: --blocked-by must carry an \[axis: <tag>\] marker/,
    );
    assert.equal(axis.landed, false, 'nothing landed');
    const grill = runRefusedMove(repo, "{ target: 'waiting-grill' }");
    assert.notEqual(grill.res.code, 0);
    assert.match(
      grill.res.stderr,
      /CAUGHT:move-plan: "## Grill questions" must be a NUMBERED LIST ONLY/,
    );
    assert.equal(grill.landed, false, 'nothing landed');
    for (const { res } of [axis, grill]) assert.doesNotMatch(res.stderr, /UNEXPECTED_SUCCESS/);
  } finally {
    repo.cleanup();
  }
});

test('plan 4324: --move ready out of waiting-blocked strips the blockedBy/blockedReason mirror', () => {
  const stamped = DEFAULT_BODY.replace(
    'seedWrite: false\n',
    'seedWrite: false\nblockedBy: ["[[777]]"]\nblockedReason: "plan 777 landing"\n',
  ).replace('**Status:** 📋 READY — opened 2026-07-02.', '**Blocked-by:** plan 777 landing');
  const repo = makeIsolatedRepo({ startFolder: 'waiting-blocked', body: stamped });
  try {
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'ready' } });`,
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 0, res.stderr);
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md');
    assert.doesNotMatch(body, /^blocked(By|Reason):/m);
    assert.match(body, /^summary: Test plan for stamp-lib$/m, 'sibling keys survive');
  } finally {
    repo.cleanup();
  }
});

// plan 6860 A1: the combined stamp+move asks the same epic-key gate move-plan does.
const stampMoveReady = ({ epicLine, on }) => {
  const repo = makeIsolatedRepo({
    startFolder: 'pending-approval',
    body: epicLine ? DEFAULT_BODY.replace('---\n', `---\n${epicLine}\n`) : DEFAULT_BODY,
  });
  try {
    writeFileSync(join(repo.dir, 'coord.config.json'), JSON.stringify({ requireEpicKey: on }));
    repo.g('add', 'coord.config.json');
    repo.g('commit', '-qm', 'plan 6860 test fixture: requireEpicKey switch');
    repo.g('push', '-q', 'origin', 'master');
    const before = repo.g('rev-parse', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'claude')}], move: { target: 'ready' } });`,
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    return { res, wrote: repo.g('rev-parse', 'origin/master').trim() !== before };
  } finally {
    repo.cleanup();
  }
};

test('6860 A1: stamp+move refuses a keyless or malformed epic key before any write, naming the fix', () => {
  for (const epicLine of [null, 'epic: two words']) {
    const { res, wrote } = stampMoveReady({ epicLine, on: true });
    assert.notEqual(res.code, 0, `${epicLine}: expected a refusal`);
    assert.match(res.stderr, /`epic:`/);
    assert.match(res.stderr, /node scripts\/edit-plan\.mjs 1000 --set epic=<slug>/);
    assert.equal(wrote, false);
  }
});

test('6860 A1: stamp+move admits epic: none and epic: uk-pages, and any key with the switch off', () => {
  for (const [epicLine, on] of [
    ['epic: none', true],
    ['epic: uk-pages', true],
    [null, false],
  ]) {
    const { res } = stampMoveReady({ epicLine, on });
    assert.equal(res.code, 0, `${epicLine} / ${on}: ${res.stderr}`);
  }
});

// plan 6765: the combined stamp+move into waiting-blocked/ prints the same waits move-plan does.
test('plan 6765: --move waiting-blocked prints the waits with lanes and a NOTE for a blocker resting in waiting-date/', () => {
  const repo = makeIsolatedRepo({ body: DEFAULT_BODY.replace('SEED-WRITE', 'DATA-WRITE') });
  try {
    const blockerRel = 'docs/superpowers/plans/waiting-date/2000-Other-monthly.md';
    writeFileSync(join(repo.dir, blockerRel), '---\nsummary: x\n---\n\n# 2000 monthly\n');
    repo.g('add', blockerRel);
    repo.g('commit', '-qm', 'add blocker plan 2000');
    repo.g('push', '-q', 'origin', 'master');
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'waiting-blocked', blockedBy: 'plan 2000 lands' } });`,
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 0, `stdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(
      res.stderr,
      /stamp-lib: 1000-Other-foo\.md waits on 2000 \(waiting-date\); these are the ids/,
    );
    assert.match(
      res.stderr,
      /stamp-lib: NOTE: blocker 2000 rests in waiting-date\/, so it reaches a land only when that lane lets it go\./,
    );
  } finally {
    repo.cleanup();
  }
});

// ── plan 8627: the combined stamp+move asks for the three lines too ──────────────────────
test('8627: stamp+move refuses an operator park without the lines and writes them with move.why', () => {
  const repo = makeIsolatedRepo({
    coordConfig: {
      requireWhySection: true,
      operatorLaneJudge: { mode: 'off' },
      // the combined move anchors the Blocked-by header on this banner
      mutationBanner: { label: 'SEED-WRITE', flag: '--seed-write' },
    },
  });
  try {
    const before = repo.g('rev-parse', 'origin/master').trim();
    const park = (why) =>
      runRefusedMove(
        repo,
        `{ target: 'waiting-operator', blockedBy: '[axis: policy] which one', unblock: 'decision'${why} }`,
      );
    const refused = park('');
    assert.notEqual(refused.res.code, 0);
    assert.match(refused.res.stderr, /Why it is yours[\s\S]*--why-yours/);
    assert.equal(refused.landed, false);
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before);
    const ok = park(", why: { yours: 'a legal risk', youDo: 'say yes', then: 'it is built' }");
    assert.equal(ok.landed, true, ok.res.stderr);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g(
      'show',
      'origin/master:docs/superpowers/plans/waiting-operator/1000-Other-foo.md',
    );
    assert.match(body, /## Why this waits for you\n\n\*\*Why it is yours:\*\* a legal risk/);
  } finally {
    repo.cleanup();
  }
});
