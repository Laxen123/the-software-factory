// Plan 5687: these cases are deliberately not push-paired because of their cost; they run in the daily full-suite pass.
// New test file justification: isolate slow fixture-repo cases that the paired file cannot host within its 60-second push budget.
// plan 5588: the operator's Codex account switch never reaches this file's Codex spawns.
import { isolateCodexAccount } from '../test-helpers/codex-account-isolation.mjs';
import { scrubGitRepoSelectors } from './child-env.mjs';
// scripts/gpt-review.test.mjs (plan 2663)
// Justification (CLAUDE.md pre-commit growth-valve rule): gpt-review.mjs is a
// genuinely new scripts/ module (the codex-CLI GPT review runner) with no
// existing name-paired test file — this is its name-pair, not a new file for
// an existing module.
//
// Tests ONLY the pure parts: scope-block assembly, canonFile normalization,
// (file,line) grouping, the escalate-on-refute classification tables, the
// findings-shaping (key + verdict), and the "tokens used" trailer parse. No
// codex subprocess is spawned — mocking a real transport call would just
// assert the mock, and the transport itself is exercised by the smoke
// acceptance run (a real `codex exec` call), never by this unit suite.
//
// plan 3637 narrows that last sentence to what it was always defending: no REAL
// codex is spawned. runCodex's exit-code gate cannot be reached from a pure part —
// the condition under test IS a process outcome — so its tests spawn a controlled
// node stand-in in codex's place, the same fake-binary shape this file already uses
// for git. runCodex itself runs unmodified there, so those tests assert the
// transport's own handling, not a mock of it.
//
// plan 2766 — same rule for the Claude data-grounding arm: no real `claude -p`
// call. classifyClaudeArmResult() is the pure soft-fail classifier that would
// otherwise run against runClaudeArm()'s output — it accepts the SAME shape
// runClaudeArm() returns (`{error}` or `{envelope}`, the single
// `--output-format json` envelope), so a test double covers the soft-fail
// path, the checkpoint-tag shape, and candidate-shape-reaches-verify without
// spawning anything.
//
// ROUND 3 (post-incident, post-repo-sweep): the arm's PRIMARY defense against
// a Stop-hook epilogue clobbering its answer is now `--settings
// disableAllHooks` on the transport (repo precedent: backend/scripts/lib/
// claude_hooks.py's DISABLE_HOOKS_ARGS) — an earlier round built a bespoke
// stream-json/NDJSON multi-event parser to defend against the same failure;
// that parser (parseStreamJsonLines) is REMOVED, deliberately, per the
// "don't invent a mechanism this repo already has" call. extractDelimited
// CandidatesJson stays as a cheap SECONDARY layer (prose-tolerance within the
// ONE envelope `result` string) — its coverage below is scoped precisely to
// what it can and cannot do now that there is only one string to parse, not
// a multi-block stream (see its header comment in gpt-review.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
// ─── plan 2665: cloud codex self-bootstrap ──────────────────────────────────
// Pure-parts testing only, per the header contract: authPath/installFn/env are
// injected, so no real HOME write, no real npm install, no codex spawn.
import { rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join as joinPath } from 'node:path';
// ─── Empty-range guard (plan 3193) ─────────────────────────────────────────
// A review launched from the MAIN checkout while the diff lives on a worktree
// branch resolves an empty range. That used to exit 0 with a pass-shaped
// stats.json — feedable straight to `record-review.mjs PASS --review-stats`,
// i.e. a PASS marker on a diff no reviewer read. These cover the hard failure,
// the diagnosis that points at the right worktree, and the ONE legitimate empty
// case (artifacts-only) that must still pass.
import { spawnSync } from 'node:child_process';
import {
  EXIT_LANDED_RANGE,
  EXIT_REVIEW_ROUND_CAP,
  reviewLaunchCapDecision,
} from './gpt-review.mjs';
// plan 3618 — reviewLaunchCapDecision's second-consecutive-run: denial shares this exact
// function with the call site (scripts/gpt-review.mjs main()); imported here so the new cases
// below can prove the SAME message the call site would actually print.
import { capDenialMessage } from './review-round-cap.mjs';

import {
  GPT_REVIEW_PATH,
  launchCapRepo,
  emptyRangeRepo,
  divergedFixtureBase,
  landedRangeRepo,
  envWithoutCodexAuth,
  pathScopeRepo,
} from '../test-helpers/gpt-review-fixtures.mjs';

isolateCodexAccount();

scrubGitRepoSelectors();

test('gpt-review launch cap: launches 1-4 proceed; launch 5 exits 5 before any subprocess', () => {
  const r = launchCapRepo();
  try {
    for (let ordinal = 1; ordinal <= 4; ordinal++) {
      assert.deepEqual(
        reviewLaunchCapDecision(r.dir, {
          slug: '3527-SOL-review-round-cap',
          branch: 'worktree-3527-SOL-review-round-cap',
        }),
        { planId: '3527', launchOrdinal: ordinal, denied: false },
        `launch ${ordinal} must be allowed`,
      );
    }

    const denied = r.run();
    assert.equal(denied.status, EXIT_REVIEW_ROUND_CAP, denied.stderr);
    assert.match(denied.stderr, /review-round cap: denying launch 5 for plan 3527/);
    assert.equal(
      existsSync(r.spawnLog),
      false,
      'the denied launch must not start the stubbed codex/finder seam',
    );
    assert.equal(
      r.g(['rev-list', '--count', 'refs/review-rounds/3527']),
      '5',
      'the denied launch is still counted in the local ledger',
    );
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('gpt-review launch cap: --repo branch and cap ignore ambient Git selectors', () => {
  const target = launchCapRepo();
  const ambient = emptyRangeRepo();
  try {
    for (let ordinal = 1; ordinal <= 4; ordinal++) {
      assert.equal(
        reviewLaunchCapDecision(target.dir, {
          slug: '3527-SOL-review-round-cap',
          branch: 'worktree-3527-SOL-review-round-cap',
        }).launchOrdinal,
        ordinal,
      );
    }
    const denied = target.run(
      ['--repo', target.dir],
      joinPath(target.dir, 'ambient-selector-out'),
      {
        GIT_DIR: joinPath(ambient, '.git'),
        GIT_WORK_TREE: ambient,
      },
    );
    assert.equal(denied.status, EXIT_REVIEW_ROUND_CAP, denied.stderr);
    assert.match(denied.stderr, /denying launch 5 for plan 3527/);
  } finally {
    rmSync(target.dir, { recursive: true, force: true });
    rmSync(ambient, { recursive: true, force: true });
  }
});

test('gpt-review --past-cap: launch 5 proceeds, increments, stamps the ref verbatim, and persists the automatic stats channel', () => {
  const reason = 'run: queue rebase introduced "new" surfaces; review-round:99';
  const r = launchCapRepo('worktree-3527-SOL-review-round-cap', { artifactOnly: true });
  const context = {
    slug: '3527-SOL-review-round-cap',
    branch: 'worktree-3527-SOL-review-round-cap',
  };
  try {
    for (let ordinal = 1; ordinal <= 4; ordinal++) {
      assert.equal(reviewLaunchCapDecision(r.dir, context).launchOrdinal, ordinal);
    }
    const outDir = joinPath(r.dir, 'past-cap-out');
    const allowed = r.run(['--past-cap', reason], outDir);
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(existsSync(r.spawnLog), false, 'artifact-only completion starts no model process');
    assert.equal(r.g(['rev-list', '--count', 'refs/review-rounds/3527']), '5');
    const refMessage = r.g(['log', '-1', '--format=%B', 'refs/review-rounds/3527']);
    assert.ok(
      refMessage.includes(`past-cap-reason:\n${reason}`),
      'the ref commit body must contain the caller reason verbatim',
    );
    assert.deepEqual(JSON.parse(readFileSync(joinPath(outDir, 'stats.json'), 'utf8')).pastCap, {
      reason,
    });
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

// plan 3618: a second consecutive `run:` escape is a DENY, not a warning — proven here through
// the SAME reviewLaunchCapDecision() the CLI's main() calls, in this file's existing
// throwaway-repo harness (the guard hook's mirror-image cases live in
// scripts/review-round-cap-guard.test.mjs).
test('reviewLaunchCapDecision: a second consecutive run: escape past the cap is denied, with the count the call site feeds to capDenialMessage', () => {
  const r = launchCapRepo();
  const context = {
    slug: '3527-SOL-review-round-cap',
    branch: 'worktree-3527-SOL-review-round-cap',
  };
  try {
    for (let ordinal = 1; ordinal <= 4; ordinal++) {
      assert.equal(reviewLaunchCapDecision(r.dir, context).launchOrdinal, ordinal);
    }
    const first = reviewLaunchCapDecision(r.dir, {
      ...context,
      pastCapReason: 'run: first escape',
    });
    assert.deepEqual(first, { planId: '3527', launchOrdinal: 5, denied: false });

    const second = reviewLaunchCapDecision(r.dir, {
      ...context,
      pastCapReason: 'run: second in a row',
    });
    assert.deepEqual(second, {
      planId: '3527',
      launchOrdinal: 6,
      denied: true,
      consecutiveEscapes: 2,
    });
    // Mirrors main()'s own call site exactly: capDenialMessage(...,
    // consecutiveEscapes: launchDecision.consecutiveEscapes).
    const message = capDenialMessage({
      planId: second.planId,
      launchOrdinal: second.launchOrdinal,
      pastCapFlagName: '--past-cap',
      consecutiveEscapes: second.consecutiveEscapes,
    });
    assert.match(message, /past-cap escape #2 in the current streak/);
    assert.match(message, /mode-switch failure/);
    // plan 3618 finding D2: the denial is decided ATOMICALLY inside recordLaunch's own CAS
    // loop, on a deny it returns WITHOUT calling update-ref — the ledger must be unchanged.
    assert.equal(r.g(['rev-list', '--count', 'refs/review-rounds/3527']), '5');
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('reviewLaunchCapDecision: simplify: then run: is allowed — different exits do not trip the consecutive-run guard', () => {
  const r = launchCapRepo();
  const context = {
    slug: '3527-SOL-review-round-cap',
    branch: 'worktree-3527-SOL-review-round-cap',
  };
  try {
    for (let ordinal = 1; ordinal <= 4; ordinal++) {
      assert.equal(reviewLaunchCapDecision(r.dir, context).launchOrdinal, ordinal);
    }
    const first = reviewLaunchCapDecision(r.dir, {
      ...context,
      pastCapReason: 'simplify: drop the fragile bit',
    });
    assert.deepEqual(first, { planId: '3527', launchOrdinal: 5, denied: false });

    const second = reviewLaunchCapDecision(r.dir, {
      ...context,
      pastCapReason: 'run: ship the simplified change',
    });
    assert.deepEqual(second, { planId: '3527', launchOrdinal: 6, denied: false });
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('reviewLaunchCapDecision: the FIRST run: past the cap is allowed and carries no fabricated escape count', () => {
  const r = launchCapRepo();
  const context = {
    slug: '3527-SOL-review-round-cap',
    branch: 'worktree-3527-SOL-review-round-cap',
  };
  try {
    for (let ordinal = 1; ordinal <= 4; ordinal++) {
      assert.equal(reviewLaunchCapDecision(r.dir, context).launchOrdinal, ordinal);
    }
    const decision = reviewLaunchCapDecision(r.dir, {
      ...context,
      pastCapReason: 'run: ship the tiny unreviewed delta',
    });
    assert.deepEqual(decision, { planId: '3527', launchOrdinal: 5, denied: false });
    assert.equal(
      decision.consecutiveEscapes,
      undefined,
      'the bound is ONE — a first run: carries no escape count for the call site to report',
    );
    // The call site only calls capDenialMessage when denied — but proving what it WOULD pass
    // here (undefined) still produces the base at-cap message, never a fabricated mode-switch
    // note, ties this decision's shape directly to capDenialMessage's contract.
    const message = capDenialMessage({
      planId: decision.planId,
      launchOrdinal: decision.launchOrdinal,
      pastCapFlagName: '--past-cap',
      consecutiveEscapes: decision.consecutiveEscapes,
    });
    assert.doesNotMatch(message, /mode-switch/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

// plan 3967 fix round 3 (defect F, findings ee26d4/49bd4d/ed9cc7/70e2cf): round 2 made this seam
// APPLY the fastlane cap but never carried the plan's lane out on the denied path, so main()'s
// capDenialMessage({...}) call built the GENERIC default-cap message for a fastlane plan's second
// launch — pointing the reader at --past-cap instead of the required one-round/park contract.
test("reviewLaunchCapDecision + capDenialMessage: a lane: fast plan's cap denial names the lane and scripts/park-review-findings.mjs", () => {
  const r = launchCapRepo();
  const context = {
    slug: '3527-SOL-review-round-cap',
    branch: 'worktree-3527-SOL-review-round-cap',
  };
  const deps = { readLaneByIdFn: () => 'fast' };
  try {
    const first = reviewLaunchCapDecision(r.dir, context, deps);
    assert.equal(first.denied, false);
    const second = reviewLaunchCapDecision(r.dir, context, deps);
    assert.equal(second.denied, true);
    assert.equal(
      second.lane,
      'fast',
      "the denied decision must carry the plan's own lane so the call site can build the fastlane denial message",
    );
    // Mirrors main()'s own call site exactly (scripts/gpt-review.mjs's capDenialMessage(...) call).
    const message = capDenialMessage({
      planId: second.planId,
      launchOrdinal: second.launchOrdinal,
      pastCapFlagName: '--past-cap',
      consecutiveEscapes: second.consecutiveEscapes,
      lane: second.lane,
    });
    assert.match(message, /plan 3527 is `lane: fast`/);
    assert.match(message, /park-review-findings\.mjs/);

    // Cross-check the OTHER half of plan 3967's own acceptance criterion directly against
    // capDenialMessage: a default-lane denial (no `lane` passed, exactly what every pre-3967
    // caller and the round-4-marker test above still do) must stay byte-identical — no fastlane
    // note at all.
    const defaultMessage = capDenialMessage({
      planId: '3527',
      launchOrdinal: 5,
      pastCapFlagName: '--past-cap',
    });
    assert.doesNotMatch(defaultMessage, /lane: fast/);
    assert.doesNotMatch(defaultMessage, /park-review-findings/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

// plan 3967 fix round 4 (defect F, second denial path). `reviewLaunchCapDecision` has TWO denial
// returns, and round 3 only carried `lane` out of one of them. This covers the other: the
// object-shaped return, which is `recordLaunch`'s own ATOMIC second-consecutive-`run:`-escape
// denial. It matters more than the path round 3 fixed, not less — a fastlane plan's cap is round
// 1, so an executor who hits the denial and reaches for the documented `--past-cap "run: …"`
// escape lands on exactly this branch, and before this fix it was handed the generic default-cap
// guidance instead of being told to park with scripts/park-review-findings.mjs.
test("reviewLaunchCapDecision + capDenialMessage: a lane: fast plan's CONSECUTIVE-ESCAPE denial also names the lane", () => {
  const r = launchCapRepo();
  const context = {
    slug: '3527-SOL-review-round-cap',
    branch: 'worktree-3527-SOL-review-round-cap',
  };
  const deps = { readLaneByIdFn: () => 'fast' };
  try {
    reviewLaunchCapDecision(r.dir, context, deps); // launch 1 — allowed
    // Launch 2 and 3 both escape with `run:`; recordLaunch denies the SECOND consecutive one
    // atomically, returning an object rather than a bare ordinal.
    reviewLaunchCapDecision(r.dir, { ...context, pastCapReason: 'run: first escape' }, deps);
    const denied = reviewLaunchCapDecision(
      r.dir,
      { ...context, pastCapReason: 'run: second escape' },
      deps,
    );
    assert.equal(denied.denied, true, 'the second consecutive run: escape must be denied');
    assert.ok(
      denied.consecutiveEscapes >= 2,
      `expected the object-shaped consecutive-escape denial, got ${JSON.stringify(denied)}`,
    );
    assert.equal(
      denied.lane,
      'fast',
      'the consecutive-escape denial must carry the lane too — it is the denial a fastlane plan actually reaches',
    );
    const message = capDenialMessage({
      planId: denied.planId,
      launchOrdinal: denied.launchOrdinal,
      pastCapFlagName: '--past-cap',
      consecutiveEscapes: denied.consecutiveEscapes,
      lane: denied.lane,
    });
    assert.match(message, /plan 3527 is `lane: fast`/);
    assert.match(message, /park-review-findings\.mjs/);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

// The ORDINARY shape of this repo, and the guard's own first regression: a branch off master,
// and origin/master advancing underneath it while the branch is NOT rebased. With 5-7 parallel
// sessions landing constantly this is the normal case, not an edge — and it is precisely what
// an un-normalized rev-list containment test mis-reads, because `git rev-list A...B` is the
// symmetric difference (it counts master's own new commit) while `git diff A...B` — what is
// actually reviewed — is merge-base-based and does not.
function divergedRepo() {
  // No rebase: the branch is left diverged from the advanced origin/master, which is the
  // ordinary steady state of this repo and the shape the un-normalized guard mis-read.
  const { dir } = divergedFixtureBase('gptrev-diverged-');
  return { dir };
}

test('gpt-review (integration): the default range (origin/master...HEAD) is a clean no-op tripwire post-rebase — no refusal', () => {
  const { dir } = landedRangeRepo();
  const outDir = joinPath(dir, 'out');
  const res = spawnSync(process.execPath, [GPT_REVIEW_PATH, '--no-detach', '--out', outDir], {
    cwd: dir,
    encoding: 'utf8',
    env: envWithoutCodexAuth(),
  });
  assert.notEqual(
    res.status,
    EXIT_LANDED_RANGE,
    `the default range must never itself be a landed range; stderr: ${res.stderr}`,
  );
  assert.doesNotMatch(res.stderr, /RANGE COVERS ALREADY-LANDED/);
  rmSync(dir, { recursive: true, force: true });
});

// THE regression this guard nearly shipped: `.claude/commands/gpt-review.md` documents
// `--range "origin/master...HEAD"` as the standard invocation, and origin/master having moved
// since the branch point is the normal state of this repo. An un-normalized rev-list count
// refuses here with "1 commit(s) ... already in origin/master" while the reviewed diff
// (`git diff --name-only origin/master...HEAD`) contains only feature.txt — blocking the
// mandatory pre-land review on essentially every ordinary call.
test('gpt-review (integration): the DOCUMENTED triple-dot --range does NOT refuse when origin/master merely moved ahead', () => {
  const { dir } = divergedRepo();
  const outDir = joinPath(dir, 'out');
  // Sanity-pin the fixture: the reviewed diff is the caller's own file and nothing else.
  const reviewed = execFileSync('git', ['-C', dir, 'diff', '--name-only', 'origin/master...HEAD'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(reviewed, 'feature.txt');
  const res = spawnSync(
    process.execPath,
    [GPT_REVIEW_PATH, '--no-detach', '--range', 'origin/master...HEAD', '--out', outDir],
    { cwd: dir, encoding: 'utf8', env: envWithoutCodexAuth() },
  );
  assert.notEqual(
    res.status,
    EXIT_LANDED_RANGE,
    `the documented standard invocation must never be refused; stderr: ${res.stderr}`,
  );
  assert.doesNotMatch(res.stderr, /RANGE COVERS ALREADY-LANDED/);
  rmSync(dir, { recursive: true, force: true });
});

test('gpt-review (integration): --end-ref marks a landed range as a deliberate historical replay — no refusal', () => {
  const { dir, staleBase, headSha } = landedRangeRepo();
  const outDir = joinPath(dir, 'out');
  const res = spawnSync(
    process.execPath,
    [
      GPT_REVIEW_PATH,
      '--no-detach',
      '--range',
      `${staleBase}..${headSha}`,
      '--end-ref',
      headSha,
      '--out',
      outDir,
    ],
    { cwd: dir, encoding: 'utf8', env: envWithoutCodexAuth() },
  );
  assert.notEqual(
    res.status,
    EXIT_LANDED_RANGE,
    `--end-ref is the recognized opt-out; stderr: ${res.stderr}`,
  );
  assert.doesNotMatch(res.stderr, /RANGE COVERS ALREADY-LANDED/);
  rmSync(dir, { recursive: true, force: true });
});

test('gpt-review: pre-bind codex exit clears foreign artifacts but keeps same-identity artifacts', () => {
  const dir = pathScopeRepo();
  const outDir = joinPath(dir, 'out');
  const run = () =>
    spawnSync(process.execPath, [GPT_REVIEW_PATH, '--no-detach', '--out', outDir], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...envWithoutCodexAuth(), GPT_REVIEW_CODEX_BIN: '/nonexistent' },
    });
  try {
    assert.equal(run().status, 2);
    for (const name of ['stats.json', 'findings.json', 'summary.md'])
      writeFileSync(joinPath(outDir, name), 'same');
    assert.equal(run().status, 2);
    for (const name of ['stats.json', 'findings.json', 'summary.md'])
      assert.equal(readFileSync(joinPath(outDir, name), 'utf8'), 'same');
    writeFileSync(joinPath(dir, 'scripts', 'keep.mjs'), 'export const keep = 2;\n');
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', [
      '-C',
      dir,
      '-c',
      'user.email=f@x',
      '-c',
      'user.name=f',
      'commit',
      '-qm',
      'next',
    ]);
    assert.equal(run().status, 2);
    for (const name of ['stats.json', 'findings.json', 'summary.md'])
      assert.equal(existsSync(joinPath(outDir, name)), false);
    assert.equal(existsSync(joinPath(outDir, 'diff.patch')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
