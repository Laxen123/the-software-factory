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
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import {
  isolatedRepoFactory,
  seedPlanStore,
  runTool as runStamp,
} from '../test-helpers/isolated-plan-repo.mjs';
// The ONE authority for a claim ref's name (plan 3973 round-2 review fix, finding 438030) —
// never a hand-built `refs/claims/<id>` string. `pushTestClaim` pushes into the live
// branch-shaped namespace (round-3 review fix, findings f4c9b3/12ef2c/06453e) — the refusal
// message must name the ref a claim actually sits in.
import { updatePlanStoreManifest } from './plan-store-ref.mjs'; // front-door-ok: plan 5518 prescribes flipping the retired-view manifest in fixtures.
import { claimRef } from './coord-refs.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
// plan 4071 review fix (T2 caller): assertEvidenceFloorOk's evidenceGatedCategories now
// comes from coord.config.json (the removed EVIDENCE_GATED_CATEGORIES literal) — a fixed,
// portable literal matching today's real vetapp row (plan 3958: same precedent as
// move-plan.test.mjs's/next-plan-id.test.mjs's VETAPP_PLAN_CATEGORIES), rather than a live
// loadCoordConfig read. The public coord-kit's own neutral coord.config.json carries no
// planCategories at all, which degrades to `evidenceGated: []` (coord-config.mjs's own
// DEFAULT_PLAN_CATEGORIES) — a live read would silently stop gating "Pipe" and the refusal
// this test exists to pin would never fire.
const VETAPP_PLAN_CATEGORIES = { evidenceGated: ['Pipe', 'DQ', 'App', 'UI'] };

// Same 💰/🟩-banner fixture shape stamp-exec-model.test.mjs uses (assertCostBannerOk /
// rewriteBlockedByHeader's SEED-WRITE anchor both need it); no `stage:` frontmatter key,
// so assertSpecReviewOk's grandfather clause (a missing stage always passes) applies and
// the tests below don't need to fabricate a spec-pass to reach ready/.
const DEFAULT_BODY = [
  '---',
  'summary: Test plan for stamp-lib',
  'seedWrite: false',
  '---',
  '',
  '> 🟩 **SEED-WRITE: no**',
  '',
  '> 💰 **Cost forecast:** $0 — no LLM/API spend.',
  '',
  '**Status:** 📋 READY — opened 2026-07-02.',
  '',
  '# 1000-Other-foo',
  '',
  'Body.',
  '',
].join('\n');

const makeIsolatedRepo = isolatedRepoFactory({
  prefix: 'stamplib',
  basename: '1000-Other-foo.md',
  body: DEFAULT_BODY,
});

// Plan 5387: origin containment and committed blob identity are separate promises.
for (const rewrite of [false, true]) {
  test(`plan 5387: ${rewrite ? 'rewritten commit fails before postPush' : 'CRLF working body with LF attributes carries stampSha'}`, () => {
    const repo = makeIsolatedRepo();
    const aux = mkdtempSync(join(tmpdir(), 'stamplib-blob-'));
    try {
      writeFileSync(join(repo.dir, '.gitattributes'), '* text=auto eol=lf\n');
      repo.g('config', 'core.attributesFile', join(repo.dir, '.gitattributes'));
      repo.g('add', '.gitattributes');
      repo.g('commit', '-qm', 'configure LF normalization');
      repo.g('push', '-q', 'origin', 'master');
      if (rewrite) {
        // plan 5400 Phase 2 step B: the stamp is a blob-level publish (no `git commit`, so no
        // post-commit hook can amend it any more). What can still make the published blob differ
        // from the body the stamp computed is a clean filter applied when the blob is hashed —
        // here one that replaces every plan file's content outright.
        writeFileSync(
          join(repo.dir, '.gitattributes'),
          '* text=auto eol=lf\ndocs/superpowers/plans/** filter=rewrite\n',
        );
        repo.g(
          'config',
          'filter.rewrite.clean',
          "cat >/dev/null; printf 'rewritten committed body\\n'",
        );
      }
      const axis = axisSnippet('axis-a', 'cloudExec', 'true')
        .replace(
          "seedWrite: false\\ncloudExec: true')",
          "seedWrite: false\\ncloudExec: true').replace(/\\r?\\n/g, '\\r\\n')",
        )
        .replace(
          'preflight: () => {},',
          "preflight: () => {}, postPush: () => console.log('POST_PUSH_RAN'),",
        );
      const harness = writeHarness(
        repo,
        [
          "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
          `const result = await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axis}] });`,
          "console.log('STAMP_SHA:' + result.stampSha);",
        ].join('\n'),
      );
      const res = runStamp(repo.dir, [], harness);
      repo.g('fetch', '-q', 'origin', 'master');
      const sha = repo.g('rev-parse', 'origin/master').trim();
      if (rewrite) {
        assert.notEqual(res.code, 0);
        assert.ok(res.stderr.includes(sha), res.stderr);
        assert.ok(res.stderr.includes(repo.srcRel), res.stderr);
        assert.match(res.stderr, /differs from the written body/);
        assert.doesNotMatch(res.stdout, /POST_PUSH_RAN/);
      } else {
        assert.equal(res.code, 0, res.stderr);
        assert.ok(res.stdout.includes('STAMP_SHA:' + sha), res.stdout);
        assert.match(res.stdout, /POST_PUSH_RAN/);
      }
    } finally {
      repo.cleanup();
      rmSync(aux, { recursive: true, force: true });
    }
  });
}

// plan 4357: commit + push a tracked plan 777 so a `blockedBy: 'plan 777 …'` resolves to a real plan.
function addBlockerPlan(repo) {
  const rel = 'docs/superpowers/plans/ready/777-Other-blocker.md';
  writeFileSync(join(repo.dir, rel), '---\nsummary: x\n---\n\n# 777\n');
  repo.g('add', rel);
  repo.g('commit', '-qm', 'add blocker plan 777');
  repo.g('push', '-q', 'origin', 'master');
}

// A minimal axis literal, inlined into a generated harness script (functions can't cross
// a subprocess boundary, so every harness below is a small standalone .mjs file — same
// shape as writeSpineHarness in stamp-exec-model.test.mjs).
function axisSnippet(name, key, value) {
  return (
    `{ tool: '${name}', regenIndex: false, preflight: () => {}, ` +
    `mutateBody: (body) => body.replace('seedWrite: false', 'seedWrite: false\\n${key}: ${value}'), ` +
    `commitSubject: () => 'docs(plans): stamp 1000-Other-foo.md ${key}: ${value}', ` +
    `dryPreview: () => ['[dry] set ${key}: ${value}'] }`
  );
}

function writeHarness(repo, body) {
  // Written BESIDE the copied stamp-lib.mjs (which plan 3962 Phase 2 moved to scripts/coord/),
  // because the harness source below imports it with a bare './stamp-lib.mjs'.
  const harness = join(dirname(repo.toolPath('stamp-lib.mjs')), 'stamp-lib-t2-harness.mjs');
  writeFileSync(harness, body);
  return harness;
}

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

test('T2: a single-axis call (no `axes`, no `move`) is byte-identical to the pre-3973 shape', () => {
  const repo = makeIsolatedRepo();
  try {
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        "await stampFrontmatterAxis({ idOrName: '1000', dry: false, tool: 'legacy-tool', regenIndex: false,",
        '  preflight: () => {},',
        "  mutateBody: (body) => body.replace('seedWrite: false', 'seedWrite: false\\nexecModel: fable'),",
        "  commitSubject: () => 'docs(plans): stamp 1000-Other-foo.md execModel: fable',",
        "  dryPreview: () => ['[dry] set execModel: fable'] });",
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 0, res.stderr);
    const subject = repo.g('log', '-1', '--format=%s', 'origin/master').trim();
    // The COMBINED-form subject builder must never engage for a single axis with no move —
    // the commit subject is that one axis's own commitSubject(ctx) output, unchanged.
    assert.equal(subject, 'docs(plans): stamp 1000-Other-foo.md execModel: fable');
    assert.match(repo.g('log', '-1', '--format=%B', 'origin/master'), /Coord-Write: legacy-tool/);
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

// plan 4249 — infra-debt 2026-09-26 `stamp-exec-model-reports-pushed-after-lost-nonff-retry`:
// stamp-exec-model printed `! [rejected] HEAD -> master (non-fast-forward)`, then on its retry
// `Everything up-to-date`, then "committed + pushed", exit 0 — with the commit on origin nowhere.
// Reproduced here with REAL git end to end, through a pre-push hook in the isolated repo (plan
// 5400 Phase 2 step B: the stamp is a coordWrite, which never runs `git commit`, so the old
// post-commit hooks never fire; its pushes still run pre-push):
//   push #1: a sibling lands on origin first (the lease push is rejected, a genuine non-ff), and
//     the hook redirects later pushes (remote.origin.pushurl) to a decoy cloned from origin
//     AFTER the sibling;
//   push #2 (the retry, recomputed on the sibling's tip): lands on the decoy, exits 0, while
//     ORIGIN never receives it.
// Before plan 4249 the stamp exited 0 here; now the post-push verify must fail it.
test('plan 4249: a non-ff retry whose push lands somewhere other than origin FAILS the stamp (infra-debt stamp-exec-model shape)', () => {
  const repo = makeIsolatedRepo();
  const aux = mkdtempSync(join(tmpdir(), 'stamplib-lost-'));
  try {
    const fwd = (p) => p.replace(/\\/g, '/');
    const sib = join(aux, 'sib');
    execFileSync('git', ['clone', '-q', repo.origin, sib]);
    const sg = (...a) => execFileSync('git', ['-C', sib, ...a], { encoding: 'utf8' });
    sg('config', 'user.email', 'sib@t.t');
    sg('config', 'user.name', 'sib');
    writeFileSync(join(sib, 'sibling.txt'), 'sibling\n');
    sg('add', 'sibling.txt');
    sg('commit', '-qm', 'sibling lands first');
    const decoy = join(aux, 'decoy.git');
    const hooks = join(aux, 'hooks');
    mkdirSync(hooks);
    const state = join(aux, 'count');
    writeFileSync(
      join(hooks, 'pre-push'),
      [
        '#!/bin/sh',
        `n=$(cat "${fwd(state)}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${fwd(state)}"`,
        'if [ "$n" = 1 ]; then',
        `  (unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX; git -C "${fwd(sib)}" push -q origin master && git clone -q --bare "${fwd(repo.origin)}" "${fwd(decoy)}") || exit 1`,
        `  git config remote.origin.pushurl "${fwd(decoy)}"`,
        'fi',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    repo.g('config', 'core.hooksPath', fwd(hooks));
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('stamp-exec-model', 'execModel', 'fable')}] });`,
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.notEqual(
      res.code,
      0,
      `a lost commit must fail the stamp, never report pushed:\n${res.stdout}`,
    );
    assert.match(
      res.stderr,
      /coordWrite\(stamp-exec-model\): pushed [0-9a-f]+ but origin\/master .*does NOT contain it/,
    );
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('log', '--format=%s', 'origin/master'),
      /sibling lands first/,
      'the non-ff was real',
    );
    assert.doesNotMatch(
      repo.g('show', 'origin/master:docs/superpowers/plans/ready/1000-Other-foo.md'),
      /^execModel: fable$/m,
      'origin never received the stamp',
    );
  } finally {
    repo.cleanup();
    rmSync(aux, { recursive: true, force: true });
  }
});

// plan 4324: applyLaneMoveBody runs the moved body through blocked-by-lib's syncBlockedByMirror
// (the same authority move-plan.mjs uses), so the combined stamp+move sets the
// blockedBy/blockedReason frontmatter mirror on a waiting-blocked/ target and strips it on
// any other target.
test('plan 4324: --move waiting-blocked sets the blockedBy/blockedReason mirror in the same commit', () => {
  // A config-less fixture's mutation-banner label is coord-config's neutral default
  // (DATA-WRITE), and rewriteBlockedByHeader anchors the Blocked-by line on that banner.
  const repo = makeIsolatedRepo({ body: DEFAULT_BODY.replace('SEED-WRITE', 'DATA-WRITE') });
  try {
    addBlockerPlan(repo);
    const boardRel = 'handoff-board.md';
    writeFileSync(
      join(repo.dir, boardRel),
      '<!-- BOARD-START -->\n| Worktree | Tip | State | Plan | Touched | Resume |\n|---|---|---|---|---|---|\n| 1000-Other-foo | tip | 🔄 ACTIVE | `ready/1000-Other-foo.md` | today | resume |\n<!-- BOARD-END -->',
    );
    repo.g('add', boardRel);
    repo.g('commit', '-qm', 'active metadata');
    repo.g('push', '-q', 'origin', 'master');

    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'execModel', 'fable')}], move: { target: 'waiting-blocked', blockedBy: 'plan 777 landing' } });`,
        '',
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.equal(res.code, 0, res.stderr);
    const body = repo.g(
      'show',
      'origin/master:docs/superpowers/plans/waiting-blocked/1000-Other-foo.md',
    );
    assert.match(body, /^\*\*Blocked-by:\*\* plan 777 landing$/m);
    assert.match(body, /^blockedBy: \["\[\[777-Other-blocker\]\]"\]$/m);
    assert.match(body, /^blockedReason: "plan 777 landing"$/m);
    assert.match(
      repo.g('show', 'origin/master:handoff-board.md'),
      /<!-- intent-claim:1000=none -->/,
    );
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

test('4663: stamp+move checks the projected program child before any write', () => {
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval' });
  try {
    const before = repo.g('rev-parse', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-program', 'program', 'test-program')}], move: { target: 'ready' } });`,
      ].join('\n'),
    );
    const res = runStamp(repo.dir, [], harness);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /has a `program:` tag but no `## Inherited premises`/);
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), before);
    assert.equal(
      repo.g('show', 'origin/master:docs/superpowers/plans/pending-approval/1000-Other-foo.md'),
      DEFAULT_BODY,
    );
  } finally {
    repo.cleanup();
  }
});

test('plan 5448: stamp, edit and move publish records while master and a dirty projection stay unchanged', () => {
  const repo = makeIsolatedRepo();
  try {
    const master = repo.g('rev-parse', 'origin/master').trim();
    const harness = writeHarness(
      repo,
      [
        // front-door-ok: the real harness activates its fixture through the documented public import API.
        "import { importPlanStore, readPlanSnapshot } from './plan-store-ref.mjs';",
        "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
        "import { writeFileSync } from 'node:fs';",
        'importPlanStore(process.cwd(), { ready: true });',
        `writeFileSync(${JSON.stringify(repo.srcRel)}, ${JSON.stringify('local projection draft\n')});`,
        `const result = await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'cloudExec', 'true')}] });`,
        "console.log('STAMP:' + result.stampSha);",
        "console.log('BODY:' + readPlanSnapshot(process.cwd()).readPlan('1000').text);",
      ].join('\n'),
    );
    const stamped = runStamp(repo.dir, [], harness);
    assert.equal(stamped.code, 0, stamped.stdout + stamped.stderr);
    assert.match(stamped.stdout, /cloudExec: true/);
    const stampedSha = /STAMP:([a-f0-9]+)/.exec(stamped.stdout)[1];
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), master);
    assert.equal(repo.g('rev-list', '--count', `${master}..origin/master`).trim(), '0');
    const edited = runStamp(
      repo.dir,
      ['1000', '--find', 'Body.', '--replace', 'Edited body.'],
      repo.toolPath('edit-plan.mjs'),
    );
    assert.equal(edited.code, 0, edited.stdout + edited.stderr);
    const moved = runStamp(
      repo.dir,
      [
        '1000',
        'waiting-operator',
        '--blocked-by',
        '[axis: manual] test operator decision',
        '--unblock',
        'manual',
      ],
      repo.toolPath('move-plan.mjs'),
    );
    assert.equal(moved.code, 0, moved.stdout + moved.stderr);
    const inspect = writeHarness(
      repo,
      [
        "import { readPlanSnapshot } from './plan-store-ref.mjs';",
        "const s = readPlanSnapshot(process.cwd()); console.log(JSON.stringify(s.readPlan('1000')));",
      ].join('\n'),
    );
    const observed = runStamp(repo.dir, [], inspect);
    assert.equal(observed.code, 0, observed.stderr);
    const record = JSON.parse(observed.stdout.trim());
    assert.equal(record.statusFolder, 'waiting-operator');
    assert.match(record.text, /Edited body\./);
    assert.equal(repo.g('rev-parse', 'origin/master').trim(), master);
    assert.equal(
      repo.g('rev-list', '--count', `${stampedSha}..refs/remotes/origin/coord/plans`).trim(),
      '2',
    );
    assert.equal(repo.g('status', '--porcelain', '--', repo.srcRel).trim().slice(0, 1), 'M');
  } finally {
    repo.cleanup();
  }
});

for (const phase2Complete of [false, true]) {
  test(`plan 5518: raw STUB status verifies after a store stamp + move (phase2=${phase2Complete})`, () => {
    const repo = makeIsolatedRepo();
    try {
      // The 5519 shape: a STUB-minted Status line and a lane move. The move rewrites the Status
      // line in the computed body, while the store writer keeps the stored raw Status block.
      const pendingRel = 'docs/superpowers/plans/pending-approval/1000-Other-foo.md';
      repo.g('mv', repo.srcRel, pendingRel);
      writeFileSync(
        join(repo.dir, pendingRel),
        DEFAULT_BODY.replace('READY — opened', 'STUB — opened'),
      );
      repo.g('add', pendingRel);
      repo.g('commit', '-qm', 'mint STUB status in pending-approval/');
      repo.g('push', '-q', 'origin', 'master');
      seedPlanStore(repo.dir);
      updatePlanStoreManifest(repo.dir, { phase2Complete, evidence: { fixture: true } });
      const harness = writeHarness(
        repo,
        [
          "process.env.COORD_SESSION_ID = 'fixture-5518';",
          "import { stampFrontmatterAxis } from './stamp-lib.mjs';",
          `await stampFrontmatterAxis({ idOrName: '1000', dry: false, axes: [${axisSnippet('axis-a', 'cloudExec', 'true')}], move: { target: 'ready' } });`,
        ].join('\n'),
      );
      const r = runStamp(repo.dir, [], harness);
      assert.equal(r.code, 0, r.stderr);
    } finally {
      repo.cleanup();
    }
  });
}
