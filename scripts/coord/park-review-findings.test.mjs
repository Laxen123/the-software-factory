// scripts/park-review-findings.test.mjs — name-pair of a genuinely new module (plan 3967 T2).
//
// The coord seams (publish / disposition) are injectable (mirroring market-plan.mjs's own
// `run` param) precisely so the decision logic — must-fix exclusion, idempotent no-op,
// publish-before-disposition ordering, the batch shape — is testable without a full multi-worktree
// git fixture (record-review.mjs's own plan-1105 branch guard requires running from a REAL
// `worktree-<slug>` checkout, which the shared isolated-plan-repo scaffold below is not).
// The retry CLI also exercises a real isolated master publication and record write.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  isolatedRepoFactory,
  runTool,
  seedPlanStore,
} from '../test-helpers/isolated-plan-repo.mjs';
import { park } from './park-review-findings.mjs';
import { computeFoldTargets } from './parked-line-recheck.mjs';
import {
  buildReviewLedgerLine,
  finishReviewRound,
  insertReviewLedger,
  reviewLedgerTag,
  reviewLedgerSlug,
} from './review-diff-scope.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// Finding fixtures shared by the retry behavior tests.

function finding(overrides = {}) {
  return {
    key: 'F1',
    file: 'scripts/x.mjs',
    line: 12,
    summary: 'a finding',
    verdict: 'PLAUSIBLE',
    kind: 'correctness',
    preExisting: false,
    blocksLand: true,
    disposition: null,
    ...overrides,
  };
}

const makeRepo = isolatedRepoFactory({
  prefix: 'parkfindings',
  basename: '3967-Infra-fastlane-thing.md',
  body: [
    '---',
    "summary: 'Test plan for park-review-findings'",
    'lane: fast',
    '---',
    '',
    '> 🟩 **SEED-WRITE: no**',
    '> 💰 **Cost forecast:** $0',
    '',
    '**Status:** 📋 READY — opened 2026-09-12.',
    '',
    '# 3967-Infra-fastlane-thing',
    '',
    'Body.',
    '',
  ].join('\n'),
  tools: { parkReviewFindings: 'park-review-findings.mjs' },
});

// plan 3967 fix round 3 (defect G, findings 587f8d/85d9e9/ea40f5): the default plan-existence
// probe used to answer from `git ls-files` in THIS checkout's own local index/working tree only —
// blind to origin/master and to any coord write a sibling session pushed. Simulate that exact
// shape: a SIBLING clone of the same `origin` mints plan 4200 and pushes it straight to
// origin/master; `repo.dir` never merges or fetches that commit on its own. A finding already
// dispositioned `plan: 4200` is therefore VALID, but the stale-local probe cannot see it.
test("park(): the default plan-existence check sees a plan pushed to origin/master by ANOTHER checkout, not just this checkout's own local index (defect G, plan 3967 fix round 3)", async () => {
  const repo = makeRepo();
  const sibling = mkdtempSync(join(tmpdir(), 'parkfindings-sibling-'));
  try {
    execFileSync('git', ['clone', '-q', repo.origin, sibling]);
    execFileSync('git', ['-C', sibling, 'config', 'user.email', 't@t.t']);
    execFileSync('git', ['-C', sibling, 'config', 'user.name', 'T']);
    execFileSync('git', ['-C', sibling, 'config', 'commit.gpgsign', 'false']);
    writeFileSync(
      join(sibling, 'docs/superpowers/plans/ready/4200-Some-other-plan.md'),
      ['---', "summary: 'Some other plan'", '---', '', 'Body.', ''].join('\n'),
    );
    execFileSync('git', ['-C', sibling, 'add', '-A']);
    execFileSync('git', ['-C', sibling, 'commit', '-qm', 'add plan 4200']);
    execFileSync('git', ['-C', sibling, 'push', '-q', 'origin', 'master']);

    const ledger = fakeLedgerTracker();
    const disposition = fakeDispositionTracker();
    const rec = {
      sha: 'a'.repeat(40),
      findings: [
        finding({
          key: 'A1',
          verdict: 'PLAUSIBLE',
          disposition: { type: 'plan', planId: '4200' },
        }),
      ],
    };
    const logs = [];
    const result = await park('3967', {
      mainDir: repo.dir,
      readLaneByIdFn: () => 'fast',
      resolveSlugFn: () => '3967-Infra-fastlane-thing',
      readRecordFn: () => ({ record: { planId: '3967', ...rec } }),
      publishLedgerFn: ledger.fn,
      dispositionBatchFn: disposition.fn,
      log: (m) => logs.push(m),
      error: () => {},
    });
    assert.equal(result.code, 0);
    assert.equal(
      ledger.calls.length,
      0,
      'plan 4200 already exists on origin/master — no ledger publication is needed',
    );
    assert.equal(disposition.calls.length, 0);
    assert.match(logs.join('\n'), /already dispositioned/);
  } finally {
    rmSync(sibling, { recursive: true, force: true });
    repo.cleanup();
  }
});

// plan 3967 fix round 3 (defect G, finding 753fa8): the injectable option is a DIRECT
// `planExists(id)` predicate, never a factory a caller must call with `mainDir` first — injecting
// the natural shape must just work, not throw inside classifyFinding.
test('park(): a directly-injected `planExists(id)` predicate is used as-is (finding 753fa8)', async () => {
  const ledger = fakeLedgerTracker();
  const rec = {
    sha: 'a'.repeat(40),
    findings: [
      finding({ key: 'A1', verdict: 'PLAUSIBLE', disposition: { type: 'plan', planId: '9' } }),
    ],
  };
  const logs = [];
  const asked = [];
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: (dir, id) => {
      asked.push([dir, id]);
      return { record: { planId: '3967', ...rec } };
    },
    planExists: (id) => id === '9',
    publishLedgerFn: ledger.fn,
    log: (m) => logs.push(m),
    error: () => {},
  });
  assert.equal(result.code, 0);
  assert.deepEqual(asked, [['/repo', '3967']], 'the record id is reviewSubjectId(slug)');
  assert.equal(ledger.calls.length, 0);
  assert.match(logs.join('\n'), /already dispositioned/);
});

// ─────────────────────────── park() — injected seams, no real subprocess ───────────────────────────

const now = () => new Date('2026-11-09T00:59:00+01:00');
const emptyLedger = '# Infra debt\n\n## Entries\n\n- 2026-11-07 [misc] `older` — existing.\n';
function fakeLedgerTracker() {
  const calls = [];
  let ledger = emptyLedger;
  return {
    calls,
    fn: (args) => {
      const result = insertReviewLedger(ledger, args);
      calls.push({ ...args, ...result });
      if (!args.dry) ledger = result.text;
      return result;
    },
  };
}

// `park()` removes its scratch dir after success, so the batch file this
// fake is handed is only readable DURING the call — the batch content is snapshotted here, not
// left for the test to read back off disk afterwards.
function fakeDispositionTracker() {
  const calls = [];
  return {
    calls,
    fn: (args) => {
      calls.push({ ...args, batch: JSON.parse(readFileSync(args.batchPath, 'utf8')) });
      return {
        status: 0,
        stdout: 'record-review disposition: ledger pointers recorded\n',
        stderr: '',
      };
    },
  };
}

// plan 3967 fix round 1 (finding 4): this tool exists only for the `lane: fast` fastlane
// contract — nothing checked the target plan actually carries that stamp, so an ORDINARY plan's
// open advisory findings could be mechanically parked, clearing FINDINGS_OPEN without that plan
// ever earning the fastlane's reduced review-round process.
test('park(): ordinary rounds park tagged advisory findings alongside open must-fix findings', async () => {
  const ledger = fakeLedgerTracker(),
    disposition = fakeDispositionTracker();
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => null,
    resolveSlugFn: () => '3967-Ordinary-plan',
    readRecordFn: () => ({
      record: {
        planId: '3967',
        round: 2,
        patchId: 'a'.repeat(40),
        findings: [
          finding({ key: 'M1', verdict: 'CONFIRMED' }),
          finding({
            key: 'A1',
            disposition: { type: 'deferred-by-tag' },
            preExisting: true,
            blocksLand: false,
          }),
          finding({ key: 'N1' }),
        ],
      },
    }),
    publishLedgerFn: ledger.fn,
    dispositionBatchFn: disposition.fn,
    planExists: () => true,
    log: () => {},
    error: () => {},
  });
  assert.equal(result.code, 0);
  assert.equal(ledger.calls.length, 1);
  assert.deepEqual(disposition.calls[0].batch, [
    { key: 'A1', kind: 'wontfix', value: 'sub-floor → infra-debt.md 2026-11-08 a-finding' },
  ]);
});

test('park(): idempotent — nothing open exits 0 without publishing', async () => {
  const ledger = fakeLedgerTracker();
  const rec = {
    sha: 'a'.repeat(40),
    findings: [finding({ key: 'D1', disposition: { type: 'fixed' } })],
  };
  const logs = [];
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: () => ({ record: { planId: '3967', ...rec } }),
    publishLedgerFn: ledger.fn,
    log: (m) => logs.push(m),
    error: () => {},
  });
  assert.equal(result.code, 0);
  assert.equal(ledger.calls.length, 0);
  assert.match(logs.join('\n'), /nothing to park|already dispositioned/);
});

test('park(): no recorded review at all exits 0, nothing published', async () => {
  const ledger = fakeLedgerTracker();
  const logs = [];
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: () => ({ record: null }),
    publishLedgerFn: ledger.fn,
    log: (m) => logs.push(m),
    error: () => {},
  });
  assert.equal(result.code, 0);
  assert.equal(ledger.calls.length, 0);
  assert.match(logs.join('\n'), /nothing to park/);
});

test('park(): an unreadable review record refuses (code 1), never treated as absent', async () => {
  const errors = [];
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: () => {
      throw new Error('review-record: reviews ref fetch and remote probe failed');
    },
    log: () => {},
    error: (m) => errors.push(m),
  });
  assert.equal(result.code, 1);
  assert.match(errors.join('\n'), /could not read the review record/);
});

test('park(): --dry writes nothing — no publish, no disposition, code 0', async () => {
  const ledger = fakeLedgerTracker();
  const disposition = fakeDispositionTracker();
  const rec = { sha: 'a'.repeat(40), findings: [finding({ key: 'A1', verdict: 'PLAUSIBLE' })] };
  const logs = [];
  const result = await park('3967', {
    dry: true,
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: () => ({ record: { planId: '3967', ...rec } }),
    publishLedgerFn: ledger.fn,
    dispositionBatchFn: disposition.fn,
    log: (m) => logs.push(m),
    error: () => {},
  });
  assert.equal(result.code, 0);
  assert.equal(ledger.calls.length, 1);
  assert.equal(ledger.calls[0].dry, true);
  assert.equal(disposition.calls.length, 0);
  assert.match(logs.join('\n'), /\[dry\]/);
  assert.match(logs.join('\n'), /Origin: plan 3967 round-1 finding `A1`/);
  assert.match(logs.join('\n'), /sub-floor → infra-debt.md 2026-11-08 a-finding/);
});

test('park(): publishes FIRST, then dispositions every open advisory finding with ledger pointers in one batch', async () => {
  const ledger = fakeLedgerTracker();
  const disposition = fakeDispositionTracker();
  const rec = {
    sha: 'a'.repeat(40),
    findings: [
      finding({ key: 'A1', verdict: 'PLAUSIBLE' }),
      finding({ key: 'A2', verdict: 'REFUTED' }),
    ],
  };
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: () => ({ record: { planId: '3967', ...rec } }),
    publishLedgerFn: ledger.fn,
    dispositionBatchFn: (args) => {
      assert.equal(ledger.calls.length, 1, 'publish completes before dispositions');
      return disposition.fn(args);
    },
    log: () => {},
    error: () => {},
  });
  assert.equal(result.code, 0);
  assert.equal(result.slugs.length, 2);
  assert.equal(ledger.calls.length, 1);
  assert.equal(ledger.calls[0].planId, '3967');
  assert.equal(ledger.calls[0].newEntries.length, 2);
  assert.equal(
    ledger.calls[0].newEntries[0].line,
    '- 2026-11-08 [scripts] `a-finding` — `scripts/x.mjs:12`: a finding (PLAUSIBLE; kind correctness). ' +
      'Fix-now failed on clause (b): parked at review round end of plan 3967, round 1; the owning land merges without it. ' +
      'Origin: plan 3967 round-1 finding `A1`, parked by the review runner.',
  );
  assert.equal(disposition.calls.length, 1);
  assert.equal(disposition.calls[0].slug, '3967-Infra-fastlane-thing');
  assert.deepEqual(disposition.calls[0].batch, [
    { key: 'A1', kind: 'wontfix', value: 'sub-floor → infra-debt.md 2026-11-08 a-finding' },
    { key: 'A2', kind: 'wontfix', value: 'sub-floor → infra-debt.md 2026-11-08 A2-a-finding' },
  ]);
});

test('park(): a publish failure never calls disposition', async () => {
  const disposition = fakeDispositionTracker();
  const rec = { sha: 'a'.repeat(40), findings: [finding({ key: 'A1', verdict: 'PLAUSIBLE' })] };
  const errors = [];
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: () => ({ record: { planId: '3967', ...rec } }),
    publishLedgerFn: () => {
      throw new Error('publish refused');
    },
    dispositionBatchFn: disposition.fn,
    log: () => {},
    error: (m) => errors.push(m),
  });
  assert.equal(result.code, 1);
  assert.equal(disposition.calls.length, 0);
  assert.match(errors.join('\n'), /publish refused/);
  assert.equal(result.retryCommand, "node scripts/park-review-findings.mjs 3967 --repo '/repo'");
  assert.doesNotMatch(result.retryCommand, /\bcd\b/);
  assert.equal(rec.findings[0].disposition, null);
});

test('park(): a disposition failure after a successful publish names the batch file to retry by hand', async () => {
  const ledger = fakeLedgerTracker();
  const rec = { sha: 'a'.repeat(40), findings: [finding({ key: 'A1', verdict: 'PLAUSIBLE' })] };
  const errors = [];
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: () => ({ record: { planId: '3967', ...rec } }),
    publishLedgerFn: ledger.fn,
    dispositionBatchFn: () => ({
      status: 1,
      stdout: '',
      stderr: 'record-review: record owner conflict',
    }),
    log: () => {},
    error: (m) => errors.push(m),
  });
  assert.equal(result.code, 1);
  assert.match(errors.join('\n'), /ledger.*a-finding.*dispositioning the findings failed/);
  assert.match(
    errors.join('\n'),
    /record-review\.mjs disposition --batch .* --slug '3967-Infra-fastlane-thing'/,
  );
});

// plan 3967 fix round 1 (findings 1/2/3): the retry command printed above is USELESS unless the
// batch file it names still exists — the pre-fix `finally` deleted the whole scratch dir
// (batch.json included) before park() ever returned, so the operator's prescribed retry failed
// with ENOENT immediately. The batch file must survive on exactly this failure path.
test('park(): the batch file the retry command names actually survives on disk after a disposition failure', async () => {
  const ledger = fakeLedgerTracker();
  const rec = { sha: 'a'.repeat(40), findings: [finding({ key: 'A1', verdict: 'PLAUSIBLE' })] };
  const errors = [];
  let capturedBatchPath;
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: () => ({ record: { planId: '3967', ...rec } }),
    publishLedgerFn: ledger.fn,
    dispositionBatchFn: ({ batchPath }) => {
      capturedBatchPath = batchPath;
      return { status: 1, stdout: '', stderr: 'record-review: record owner conflict' };
    },
    log: () => {},
    error: (m) => errors.push(m),
  });
  assert.equal(result.code, 1);
  assert.ok(capturedBatchPath, 'dispositionBatchFn must have been called with a batchPath');
  const [, retryPath] = errors.join('\n').match(/disposition --batch '([^']+)' --slug/) || [];
  assert.equal(retryPath, capturedBatchPath, 'the printed retry path must be the real batch path');
  assert.equal(
    existsSync(capturedBatchPath),
    true,
    'the batch file the operator is told to retry with must still exist after park() returns',
  );
  assert.deepEqual(JSON.parse(readFileSync(capturedBatchPath, 'utf8')), [
    { key: 'A1', kind: 'wontfix', value: 'sub-floor → infra-debt.md 2026-11-08 a-finding' },
  ]);
  // finding 95c7a2: this test deliberately exercises the retained-scratch path — clean up the
  // directory it leaves behind rather than littering the test machine's temp filesystem.
  rmSync(dirname(capturedBatchPath), { recursive: true, force: true });
});

// plan 3967 fix round 3 (defect H, findings 9f11eb/9a0beb): round 1's fix for "the printed retry
// command names a file the `finally` already deleted" kept the batch file alive by NOT cleaning up
// on a disposition failure at all — every failed run leaves a FRESH `mkdtempSync` directory behind
// forever, so a retry storm or a repeated owner conflict accumulates one per attempt. Two calls for
// the SAME plan id, both failing disposition, must reuse ONE deterministic scratch path — the
// second attempt overwrites the first's leftover rather than adding a second directory.
test('park(): a repeated disposition failure for the SAME plan reuses one deterministic scratch path — no unbounded temp-dir accumulation (defect H, plan 3967 fix round 3)', async () => {
  const ledger = fakeLedgerTracker();
  const rec = { sha: 'a'.repeat(40), findings: [finding({ key: 'A1', verdict: 'PLAUSIBLE' })] };
  const batchPaths = [];
  const runOnce = () =>
    park('3967', {
      mainDir: '/repo',
      now,
      readLaneByIdFn: () => 'fast',
      resolveSlugFn: () => '3967-Infra-fastlane-thing',
      readRecordFn: () => ({ record: { planId: '3967', ...rec } }),
      publishLedgerFn: ledger.fn,
      dispositionBatchFn: ({ batchPath }) => {
        batchPaths.push(batchPath);
        return { status: 1, stdout: '', stderr: 'record-review: record owner conflict' };
      },
      log: () => {},
      error: () => {},
    });
  try {
    const first = await runOnce();
    const second = await runOnce();
    assert.equal(first.code, 1);
    assert.equal(second.code, 1);
    assert.equal(batchPaths.length, 2);
    assert.equal(
      batchPaths[0],
      batchPaths[1],
      "the SAME plan's retries reuse the SAME deterministic scratch path — the prior attempt's " +
        'leftover is overwritten, not accumulated alongside a fresh one',
    );
    assert.equal(
      existsSync(batchPaths[1]),
      true,
      'the surviving batch file must still exist for the printed retry command',
    );
  } finally {
    rmSync(dirname(batchPaths[0] ?? ''), { recursive: true, force: true });
  }
});

// ─────────────────────────── CLI, real end-to-end on the safe "nothing to park" path ───────────────

test('CLI: missing planId prints usage and exits 2', () => {
  const repo = makeRepo();
  try {
    const res = runTool(repo.dir, [], repo.parkReviewFindings);
    assert.equal(res.code, 2);
    assert.match(`${res.stderr}${res.stdout}`, /usage: node scripts\/park-review-findings\.mjs/);
  } finally {
    repo.cleanup();
  }
});

test('CLI: a plan with no recorded review exits 0 and publishes/dispositions nothing', () => {
  const repo = makeRepo();
  try {
    const res = runTool(repo.dir, ['3967'], repo.parkReviewFindings);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(res.stdout, /nothing to park/);
    // The plan tree carries only the seed plan this scaffold wrote.
    const tracked = repo.g('ls-files', 'docs/superpowers/plans');
    assert.doesNotMatch(tracked, /review-debt-of-3967/);
  } finally {
    repo.cleanup();
  }
});

test('CLI: an unresolvable plan id exits non-zero, naming the id', () => {
  const repo = makeRepo();
  try {
    const res = runTool(repo.dir, ['9999'], repo.parkReviewFindings);
    assert.notEqual(res.code, 0);
    assert.match(`${res.stderr}${res.stdout}`, /could not resolve plan 9999/);
  } finally {
    repo.cleanup();
  }
});

// plan 6924 (Design 2): the printed retry resolves its plan through the plan store, not
// `git ls-files`. Seed the store, then : the plan
// now exists ONLY on the store.
test('park(): resolves a plan that exists only on the plan store (plan 6924)', async () => {
  const repo = makeRepo();
  try {
    seedPlanStore(repo.dir);
    // Out of this checkout's index and tree only: master stays frozen (a master commit would
    // trip the store's legacy-authority-drift check), and `git ls-files` here finds nothing.
    repo.g('rm', '-rq', 'docs/superpowers/plans');
    const errors = [];
    const result = await park('3967', {
      mainDir: repo.dir,
      readRecordFn: () => ({ record: null }),
      log: () => {},
      error: (m) => errors.push(m),
    });
    assert.deepEqual(errors, []);
    assert.equal(result.code, 0);
  } finally {
    repo.cleanup();
  }
});

test('real isolated publish is reused after disposition failure; retries preserve must-fix findings', async () => {
  const repo = makeRepo();
  try {
    const { pathToFileURL } = await import('node:url');
    const copied = (rel) => pathToFileURL(join(repo.dir, 'scripts', rel)).href;
    const store = await import(copied('coord/review-record-store.mjs'));
    const { park: retry } = await import(copied('coord/park-review-findings.mjs'));
    repo.g('config', 'user.name', 'T');
    // Fixture ledger is committed only in the isolated repository.
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(repo.dir, 'docs/handoff'), { recursive: true });
    writeFileSync(join(repo.dir, 'docs/handoff/infra-debt.md'), emptyLedger);
    repo.g('add', 'docs/handoff/infra-debt.md');
    repo.g('commit', '-qm', 'fixture ledger');
    repo.g('push', '-q', 'origin', 'master');
    const head = repo.g('rev-parse', 'HEAD');
    const record = store.buildReviewRecord({
      planId: '3967',
      patchId: 'a'.repeat(40),
      tip: head.trim(),
      round: 1,
      findings: [
        finding({ key: undefined, preExisting: true, blocksLand: false }),
        finding({ key: undefined, line: 13, summary: 'must fix here', verdict: 'CONFIRMED' }),
      ],
      method: { lane: 'gpt-review' },
      writer: { kind: 'runner' },
    });
    store.writeReviewRecord(repo.dir, record);
    const options = { mainDir: repo.dir, now, log: () => {}, error: () => {} };
    const before = repo.g('ls-remote', 'origin', 'refs/heads/master');
    const beforeRecord = store.readReviewRecord(repo.dir, '3967').record;
    const dry = runTool(repo.dir, ['3967', '--dry', '--repo', repo.dir], repo.parkReviewFindings);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /\[dry\].*ledger/);
    assert.match(dry.stdout, /Origin: plan 3967 round-1 finding/);
    assert.match(dry.stdout, /"kind": "wontfix"/);
    assert.equal(repo.g('ls-remote', 'origin', 'refs/heads/master'), before);
    assert.deepEqual(store.readReviewRecord(repo.dir, '3967').record, beforeRecord);
    const failed = await retry('3967', {
      ...options,
      dispositionBatchFn: () => ({ status: 1, stdout: '', stderr: 'simulated failure' }),
    });
    assert.equal(failed.code, 1);
    assert.equal(
      repo.g('show', 'origin/master:docs/handoff/infra-debt.md').match(/Origin: plan 3967/g).length,
      1,
    );
    assert.equal(repo.g('rev-parse', 'HEAD'), head, 'publish leaves the checkout untouched');
    assert.equal(readFileSync(join(repo.dir, 'docs/handoff/infra-debt.md'), 'utf8'), emptyLedger);
    const recovered = await retry('3967', options);
    assert.equal(recovered.code, 0);
    assert.equal(recovered.added, 0);
    const stored = store.readReviewRecord(repo.dir, '3967').record;
    assert.deepEqual(stored.findings[0].disposition, {
      type: 'wontfix',
      reason: 'sub-floor → infra-debt.md 2026-11-08 a-finding',
    });
    assert.equal(stored.findings[1].disposition, null);
    assert.equal(stored.verdict, 'BUGS-FOUND');
    const tip = repo.g('rev-parse', 'origin/master');
    assert.equal((await retry('3967', options)).code, 0);
    assert.equal(repo.g('rev-parse', 'origin/master'), tip);
  } finally {
    repo.cleanup();
  }
});

test('ledger dedupes on plan and key across rounds, retaining the original pointer', () => {
  const args = { planId: '3967', round: 1, date: '2026-11-08', findings: [finding()] };
  const first = insertReviewLedger(emptyLedger, args);
  assert.equal(first.newEntries.length, 1);
  assert.ok(first.text.indexOf('a-finding') < first.text.indexOf('older'));
  const again = insertReviewLedger(first.text, { ...args, round: 2, date: '2026-11-09' });
  assert.equal(again.newEntries.length, 0);
  assert.equal(again.text, first.text);
  assert.equal(again.entries[0].date, '2026-11-08');
  assert.equal(again.entries[0].slug, 'a-finding');
  assert.equal(insertReviewLedger(first.text, { ...args, planId: '3968' }).newEntries.length, 1);
});

// plan 8475: a repeat folds onto a line that carries a cause tag, and the tag stays.
test('a repeat folds onto a tagged line and keeps the tag', () => {
  const args = { planId: '3967', round: 1, date: '2026-11-08', findings: [finding()] };
  const first = insertReviewLedger(emptyLedger, args);
  const { slug, date, line } = first.entries[0];
  const tagged = `${line} Cause: \`some-cause\` (partly).`;
  const again = insertReviewLedger(first.text.replace(line, tagged), {
    ...args,
    round: 2,
    findings: [finding({ key: 'F2' })],
    foldTargets: new Map([['F2', { slug, date, raw: tagged }]]),
  });
  assert.equal(again.newEntries.length, 0);
  const folded = `${tagged} Seen again in round 2 as \`F2\`: a finding.`;
  assert.ok(again.text.split('\n').includes(folded), again.text);
});

test('ledger retry recognizes a struck-through parked entry and preserves its pointer', () => {
  const args = { planId: '3967', round: 1, date: '2026-11-08', findings: [finding()] };
  const first = insertReviewLedger(emptyLedger, args);
  const struck = first.text.replace(
    first.entries[0].line,
    `- ~~${first.entries[0].line.slice(2)}~~`,
  );
  const retry = insertReviewLedger(struck, { ...args, round: 2, date: '2026-11-09' });
  assert.equal(retry.newEntries.length, 0, 'a struck-through origin must not be parked twice');
  assert.equal(retry.text, struck);
  assert.equal(retry.entries[0].date, '2026-11-08');
  assert.equal(retry.entries[0].slug, 'a-finding');
});

for (const prePublishFetchFails of [false, true]) {
  test(`default publisher preserves a concurrent insertion (pre-publish fetch unavailable: ${prePublishFetchFails})`, async (t) => {
    const repo = makeRepo();
    const sibling = mkdtempSync(join(tmpdir(), 'parkfindings-race-'));
    try {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(join(repo.dir, 'docs/handoff'), { recursive: true });
      writeFileSync(join(repo.dir, 'docs/handoff/infra-debt.md'), emptyLedger);
      repo.g('config', 'user.name', 'T');
      repo.g('add', 'docs/handoff/infra-debt.md');
      repo.g('commit', '-qm', 'fixture ledger');
      repo.g('push', '-q', 'origin', 'master');
      execFileSync('git', ['clone', '-q', repo.origin, sibling]);
      execFileSync('git', ['-C', sibling, 'config', 'user.name', 'T']);
      execFileSync('git', ['-C', sibling, 'config', 'user.email', 't@t.t']);
      execFileSync('git', ['-C', sibling, 'config', 'commit.gpgsign', 'false']);
      const { pathToFileURL } = await import('node:url');
      const { park: retry } = await import(
        pathToFileURL(join(repo.dir, 'scripts/coord/park-review-findings.mjs')).href
      );
      const concurrentLine = '- 2026-11-08 [coord] `a-finding` — concurrent finding.';
      let raced = false;
      // Stand in only for subprocess availability/timing: the publisher fetches a real snapshot,
      // then another writer advances the real bare origin before parking can publish.
      const realExecFileSync = childProcess.execFileSync;
      t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
        if (
          prePublishFetchFails &&
          file === 'git' &&
          args.includes('fetch') &&
          args.includes('--no-tags')
        )
          throw new Error('parker pre-publish fetch unavailable');
        const result = realExecFileSync(file, args, options);
        if (!raced && file === 'git' && args.includes('--quiet') && args.includes('fetch')) {
          raced = true;
          const text = emptyLedger.replace('## Entries\n', `## Entries\n${concurrentLine}\n`);
          writeFileSync(join(sibling, 'docs/handoff/infra-debt.md'), text);
          realExecFileSync('git', ['-C', sibling, 'add', 'docs/handoff/infra-debt.md']);
          realExecFileSync('git', ['-C', sibling, 'commit', '-qm', 'concurrent ledger insertion']);
          realExecFileSync('git', ['-C', sibling, 'push', '-q', 'origin', 'master']);
        }
        return result;
      });
      syncBuiltinESMExports();
      const disposition = fakeDispositionTracker();
      const errors = [];
      const result = await retry('3967', {
        mainDir: repo.dir,
        now,
        readLaneByIdFn: () => 'fast',
        resolveSlugFn: () => '3967-Infra-fastlane-thing',
        readRecordFn: () => ({ record: { planId: '3967', round: 1, findings: [finding()] } }),
        planExists: () => true,
        dispositionBatchFn: disposition.fn,
        log: () => {},
        error: (message) => errors.push(message),
      });
      assert.equal(result.code, 0, errors.join('\n'));
      assert.equal(raced, true, 'the remote must advance between fetch and publication');
      assert.equal(result.added, 1);
      const published = repo.g('show', 'origin/master:docs/handoff/infra-debt.md');
      assert.ok(published.includes(concurrentLine), 'the concurrent insertion survives');
      assert.equal((published.match(/Origin: plan 3967/g) ?? []).length, 1);
      assert.equal(disposition.calls.length, 1);
      assert.equal(
        disposition.calls[0].batch[0].value,
        'sub-floor → infra-debt.md 2026-11-08 F1-a-finding',
        'the disposition uses the slug prepared against the published tip',
      );
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(sibling, { recursive: true, force: true });
      repo.cleanup();
    }
  });
}

test('ledger tag mapping and eight-word slugs with collision prefixes', () => {
  for (const [file, expected] of [
    ['scripts/coord/x.test.mjs', 'test'],
    ['backend/tests/x.ts', 'test'],
    ['frontend/__tests__/x.ts', 'test'],
    ['backend/test_x.py', 'test'],
    ['scripts/hooks/x.mjs', 'coord'],
    ['scripts/coord/x.mjs', 'coord'],
    ['scripts/x.mjs', 'scripts'],
    ['backend/src/x.ts', 'backend'],
    ['frontend/src/x.ts', 'frontend'],
    ['docs/x.md', 'misc'],
    ['wiki/x.md', 'misc'],
    ['shared/src/x.ts', 'misc'],
  ])
    assert.equal(reviewLedgerTag(file), expected, file);
  const f = finding({ summary: 'One two three four five six seven eight nine!' });
  assert.equal(reviewLedgerSlug(f, new Set()), 'one-two-three-four-five-six-seven-eight');
  assert.equal(
    reviewLedgerSlug(f, new Set(['one-two-three-four-five-six-seven-eight'])),
    'F1-one-two-three-four-five-six-seven-eight',
  );
});

test('CLI --repo selects a different repository than cwd', () => {
  const source = makeRepo(),
    target = makeRepo();
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'park-cli-cwd-'));
    const res = runTool(cwd, ['3967', '--repo', target.dir, '--dry'], source.parkReviewFindings);
    rmSync(cwd, { recursive: true, force: true });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /nothing to park/);
    const bad = runTool(source.dir, ['3967', '--repo'], source.parkReviewFindings);
    assert.equal(bad.code, 2);
  } finally {
    source.cleanup();
    target.cleanup();
  }
});

// ─────────────── plan 6584 — a finding marked as an operator-named noise family ───────────────
import { classifyFinding, isMustFixFinding } from './review-markers.mjs';
import { computeReviewVerdict } from './review-record-store.mjs';

const NOISE = [
  { date: '2026-11-23', slug: 'test-could-be-faster-or-folded', body: 'A test could be faster.' },
  { date: '2026-11-23', slug: 'number-in-code-names-no-source', body: 'A bound names no source.' },
];

function noiseRecord(findings, writer = { kind: 'runner' }) {
  return { planId: '3967', round: 1, patchId: 'a'.repeat(40), writer, findings };
}

async function parkNoise(findings, extra = {}) {
  const ledger = fakeLedgerTracker();
  const disposition = fakeDispositionTracker();
  const logs = [];
  const result = await park('3967', {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => '3967-Infra-fastlane-thing',
    readRecordFn: () => ({ record: noiseRecord(findings) }),
    publishLedgerFn: ledger.fn,
    dispositionBatchFn: disposition.fn,
    readNoiseFamiliesFn: () => NOISE,
    planExists: () => true,
    log: (m) => logs.push(m),
    error: (m) => logs.push(m),
    ...extra,
  });
  return { result, ledger, disposition, logs: logs.join('\n') };
}

test('noise: a marked leftover gets no ledger line and a noise.md pointer', async () => {
  const { result, ledger, disposition, logs } = await parkNoise([
    finding({ key: 'N1', summary: 'test is slow', noise: 'test-could-be-faster-or-folded' }),
    finding({ key: 'A1', summary: 'an ordinary leftover' }),
  ]);
  assert.equal(result.code, 0);
  assert.equal(ledger.calls.length, 1);
  assert.deepEqual(
    ledger.calls[0].findings.map((f) => f.key),
    ['A1'],
    'only the unmarked leftover is filed',
  );
  assert.deepEqual(disposition.calls[0].batch, [
    {
      key: 'A1',
      kind: 'wontfix',
      value: 'sub-floor → infra-debt.md 2026-11-08 an-ordinary-leftover',
    },
    { key: 'N1', kind: 'wontfix', value: 'noise.md 2026-11-23 test-could-be-faster-or-folded' },
  ]);
  assert.match(
    logs,
    /1 to infra-debt\.md, 1 left out as noise \(test-could-be-faster-or-folded 1\)/,
  );
});

test('noise: a must-fix finding carrying a mark is untouched and still must-fix', async () => {
  const marked = finding({
    key: 'M1',
    verdict: 'CONFIRMED',
    noise: 'test-could-be-faster-or-folded',
  });
  assert.equal(isMustFixFinding(marked), true);
  const { result, ledger, disposition } = await parkNoise([
    marked,
    finding({ key: 'A1', noise: 'number-in-code-names-no-source' }),
  ]);
  assert.equal(result.code, 0);
  assert.equal(ledger.calls.length, 0, 'the one leftover is noise, so no ledger commit');
  assert.deepEqual(disposition.calls[0].batch, [
    { key: 'A1', kind: 'wontfix', value: 'noise.md 2026-11-23 number-in-code-names-no-source' },
  ]);
});

test('noise: a mark naming no family in the file, no mark, or an unreadable file parks as today', async () => {
  const unknown = await parkNoise([finding({ key: 'A1', noise: 'retired-family' })]);
  assert.equal(unknown.ledger.calls[0].findings.length, 1);
  assert.match(unknown.disposition.calls[0].batch[0].value, /^sub-floor → infra-debt\.md /);

  const plain = await parkNoise([finding({ key: 'A1' })], {
    readNoiseFamiliesFn: () => {
      throw new Error('must not be read when nothing is marked');
    },
  });
  assert.equal(plain.result.code, 0);
  assert.match(plain.disposition.calls[0].batch[0].value, /^sub-floor → infra-debt\.md /);

  const unreadable = await parkNoise(
    [finding({ key: 'A1', noise: 'test-could-be-faster-or-folded' })],
    {
      readNoiseFamiliesFn: () => {
        throw new Error('fatal: path not in origin/master');
      },
    },
  );
  assert.equal(unreadable.result.code, 0);
  assert.equal(unreadable.ledger.calls[0].findings.length, 1);
  assert.match(unreadable.disposition.calls[0].batch[0].value, /^sub-floor → infra-debt\.md /);
  assert.match(unreadable.logs, /noise file unreadable/);
});

test('noise: a dry run prints both groups and writes nothing', async () => {
  const { result, ledger, disposition, logs } = await parkNoise(
    [
      finding({ key: 'N1', summary: 'test is slow', noise: 'test-could-be-faster-or-folded' }),
      finding({ key: 'A1', summary: 'an ordinary leftover' }),
      finding({ key: 'M1', summary: 'a must-fix', verdict: 'CONFIRMED' }),
    ],
    { dry: true },
  );
  assert.equal(result.code, 0);
  assert.equal(ledger.calls[0].dry, true);
  assert.equal(disposition.calls.length, 0);
  assert.match(logs, /\[dry\] would leave 1 finding\(s\) out as noise:/);
  assert.match(
    logs,
    /noise\.md 2026-11-23 test-could-be-faster-or-folded ← N1 scripts\/x\.mjs:12: test is slow/,
  );
  assert.match(logs, /\[dry\] would add 1 ledger line\(s\):/);
  assert.doesNotMatch(logs, /a-must-fix|M1 scripts/, 'a must-fix finding is in neither group');
  assert.doesNotMatch(
    logs
      .split('\n')
      .filter((l) => l.startsWith('- '))
      .join('\n'),
    /test is slow/,
    'the noise finding gets no ledger line',
  );
});

test('noise: a round whose leftovers are all marked publishes no ledger commit; a retry writes nothing twice', async () => {
  const first = await parkNoise([
    finding({ key: 'N1', summary: 'slow', noise: 'test-could-be-faster-or-folded' }),
    finding({ key: 'N2', summary: 'no source', noise: 'number-in-code-names-no-source' }),
  ]);
  assert.equal(first.result.code, 0);
  assert.equal(first.ledger.calls.length, 0);
  assert.equal(first.disposition.calls[0].batch.length, 2);
  // The retry reads the record as the first run left it: both findings now carry their wontfix.
  const settled = first.disposition.calls[0].batch.map((b) =>
    finding({
      key: b.key,
      summary: b.key === 'N1' ? 'slow' : 'no source',
      noise: b.value.split(' ').at(-1),
      disposition: { type: 'wontfix', reason: b.value },
    }),
  );
  const retry = await parkNoise(settled);
  assert.equal(retry.result.code, 0);
  assert.equal(retry.ledger.calls.length, 0);
  assert.equal(retry.disposition.calls.length, 0);
});

// ─────────────── plan 9443 — leftovers about tidying or test cost get no ledger line ───────────────

const KEPT = (kind) =>
  `no ledger line: ${kind}, kept in the review record (docs/coord/review.md, Round-end parking)`;

test('9443 park(): tidying and test cost get no ledger line, wrong behaviour does, a must-fix stays open', async () => {
  const small = { blocksLand: false };
  const copyFrom = (angle) => ({ copies: [{ key: 'c', angle }] });
  // Each case: what it changes on a PLAUSIBLE, blocksLand: true finding, and what becomes of it.
  const cases = {
    wrongConfirmed: [{ verdict: 'CONFIRMED', preExisting: true }, 'line'],
    wrongPlausible: [{}, 'line'],
    tidyConfirmed: [{ kind: 'cleanup', verdict: 'CONFIRMED', ...small }, 'tidying'],
    tidyPlausible: [{ kind: 'cleanup', ...small }, 'tidying'],
    costConfirmed: [{ kind: 'test-cost', verdict: 'CONFIRMED', ...small }, 'test cost'],
    costPlausible: [{ kind: 'test-cost', ...small }, 'test cost'],
    tidyTaggedWrong: [{ kind: 'cleanup' }, 'line'],
    tidyNoTag: [{ kind: 'cleanup', blocksLand: undefined }, 'line'],
    tidyOldFault: [{ kind: 'cleanup', verdict: 'CONFIRMED', preExisting: true }, 'line'],
    tidySeenByWrongFinder: [{ kind: 'cleanup', ...small, ...copyFrom('guard-fires') }, 'line'],
    tidySeenByTidyFinder: [{ kind: 'cleanup', ...small, ...copyFrom('reuse') }, 'tidying'],
    noKind: [{ kind: undefined, ...small }, 'line'],
    unknownKind: [{ kind: 'style', ...small }, 'line'],
    mustFix: [{ kind: 'cleanup', verdict: 'CONFIRMED' }, 'open'],
    noisyCost: [{ kind: 'test-cost', ...small, noise: 'test-could-be-faster-or-folded' }, 'noise'],
  };
  const { result, ledger, disposition, logs } = await parkNoise(
    Object.entries(cases).map(([key, [over]]) =>
      finding({ key, summary: `about ${key}`, ...over }),
    ),
  );
  assert.equal(result.code, 0);
  assert.deepEqual(
    ledger.calls.map((c) => c.findings.map((f) => f.key)),
    [Object.keys(cases).filter((key) => cases[key][1] === 'line')],
  );
  const answers = new Map(disposition.calls[0].batch.map((b) => [b.key, b]));
  assert.equal(answers.has('mustFix'), false, 'a must-fix finding gets no answer');
  assert.equal(answers.size, Object.keys(cases).length - 1, 'every leftover gets one');
  for (const [key, { kind, value }] of answers) {
    const want = cases[key][1];
    assert.equal(kind, 'wontfix', key);
    if (want === 'line') assert.match(value, /^sub-floor → infra-debt\.md /, key);
    else if (want === 'noise') assert.match(value, /^noise\.md 2026-11-23 /, key);
    else assert.equal(value, KEPT(want), key);
  }
  assert.match(
    logs,
    /8 to infra-debt\.md, 1 left out as noise .*, 5 kept in the review record \(tidying 3, test cost 2\)/,
  );
});

test('9443 park(): a round where no leftover gets a line publishes no ledger commit; a dry run says what is kept', async () => {
  const only = [finding({ key: 'T1', kind: 'cleanup', blocksLand: false })];
  const { result, ledger, disposition } = await parkNoise(only);
  assert.equal(result.code, 0);
  assert.equal(ledger.calls.length, 0);
  assert.deepEqual(disposition.calls[0].batch, [
    { key: 'T1', kind: 'wontfix', value: KEPT('tidying') },
  ]);
  const dry = await parkNoise(only, { dry: true });
  assert.equal(dry.ledger.calls.length + dry.disposition.calls.length, 0);
  assert.match(
    dry.logs,
    /\[dry\] 0 to infra-debt\.md.*, 1 kept in the review record \(tidying 1\)/,
  );
});

test('noise: after parking the marked finding classifies ok and the verdict and must-fix count hold', async () => {
  const findings = [
    finding({ key: 'M1', verdict: 'CONFIRMED', summary: 'must fix' }),
    finding({ key: 'N1', summary: 'slow', noise: 'test-could-be-faster-or-folded' }),
  ];
  const { disposition } = await parkNoise(findings);
  const reasons = new Map(disposition.calls[0].batch.map((b) => [b.key, b.value]));
  const after = findings.map((f) =>
    reasons.has(f.key) ? { ...f, disposition: { type: 'wontfix', reason: reasons.get(f.key) } } : f,
  );
  assert.equal(classifyFinding(after[1]), 'ok');
  assert.equal(computeReviewVerdict(after), computeReviewVerdict(findings));
  assert.equal(after.filter(isMustFixFinding).length, findings.filter(isMustFixFinding).length);
});

test('noise: a mark on a record the runner did not write is ignored; the finding is parked as today', async () => {
  // review d92835: only the gpt-review runner marks, so a mark arriving through a self-attested or
  // imported write (or a record with no writer) never takes a finding out of the ledger.
  for (const writer of [{ kind: 'self-attested' }, { kind: 'imported' }, null]) {
    const { result, ledger, disposition } = await parkNoise(
      [finding({ key: 'N1', summary: 'test is slow', noise: 'test-could-be-faster-or-folded' })],
      {
        readRecordFn: () => ({
          record: noiseRecord(
            [
              finding({
                key: 'N1',
                summary: 'test is slow',
                noise: 'test-could-be-faster-or-folded',
              }),
            ],
            writer,
          ),
        }),
      },
    );
    assert.equal(result.code, 0);
    assert.equal(ledger.calls[0].findings.length, 1, `writer ${JSON.stringify(writer)}`);
    assert.match(disposition.calls[0].batch[0].value, /^sub-floor → infra-debt\.md /);
  }
});

// ── plan 6868: the round-end re-check, the fold and `reviewed at`, on a real isolated repository ──
// One fixture: round 1 reviewed commit c1, round 2 reviewed commit c2 (lines 8-12 of f.mjs edited),
// a ledger on origin/master holding one round-1 line, and a review record per round in the reviews
// ref (so the anchor read has history). Only the model reader and the cite check are stubs.

const SLUG6868 = '3967-Infra-fastlane-thing';

async function twoRounds({ oldLine = 10, round2 = [], insertedLines = 0 } = {}) {
  const repo = makeRepo();
  const { pathToFileURL } = await import('node:url');
  const copied = (rel) => pathToFileURL(join(repo.dir, 'scripts', rel)).href;
  const store = await import(copied('coord/review-record-store.mjs'));
  const scope = await import(copied('coord/review-diff-scope.mjs'));
  repo.g('config', 'user.name', 'T');
  const body = (edited) =>
    Array.from({ length: 150 }, (_, i) =>
      edited && i >= 7 && i <= 11 ? `edited ${i + 1}` : `code ${i + 1}`,
    ).join('\n') + '\n';
  writeFileSync(join(repo.dir, 'f.mjs'), body(false));
  repo.g('add', 'f.mjs');
  repo.g('commit', '-qm', 'round 1 code');
  const c1 = repo.g('rev-parse', 'HEAD').trim();
  writeFileSync(join(repo.dir, 'f.mjs'), `${'// inserted\n'.repeat(insertedLines)}${body(true)}`);
  repo.g('commit', '-qam', 'round 2 code');
  const c2 = repo.g('rev-parse', 'HEAD').trim();
  const advisory = { key: undefined, preExisting: true, blocksLand: false };
  const mkRecord = (round, tip, findings) =>
    store.buildReviewRecord({
      planId: '3967',
      patchId: (round === 1 ? 'a' : 'b').repeat(40),
      tip,
      round,
      findings,
      method: { lane: 'gpt-review' },
      writer: { kind: 'runner' },
    });
  const rec1 = mkRecord(1, c1, [
    finding({ ...advisory, file: 'f.mjs', line: oldLine, summary: 'the old defect' }),
  ]);
  const oldLineText = scope.buildReviewLedgerLine({
    planId: '3967',
    round: 1,
    finding: rec1.findings[0],
    date: '2026-11-07',
    slug: 'the-old-defect',
    tip: c1,
  });
  mkdirSync(join(repo.dir, 'docs/handoff'), { recursive: true });
  writeFileSync(
    join(repo.dir, 'docs/handoff/infra-debt.md'),
    emptyLedger.replace('## Entries\n', `## Entries\n\n${oldLineText}\n`),
  );
  repo.g('add', 'docs/handoff/infra-debt.md');
  repo.g('commit', '-qm', 'fixture ledger');
  repo.g('push', '-q', 'origin', 'master');
  store.writeReviewRecord(repo.dir, rec1);
  const rec2 = mkRecord(
    2,
    c2,
    round2.map((f) => finding({ ...advisory, ...f })),
  );
  store.writeReviewRecord(repo.dir, rec2);
  const ledger = () => {
    repo.g('fetch', '-q', 'origin');
    return repo.g('show', 'origin/master:docs/handoff/infra-debt.md');
  };
  const roundEnd = (parkingExtra = {}, recheckOptions = {}, extra = {}) =>
    scope.finishReviewRound(
      repo.dir,
      { slug: SLUG6868 },
      {
        writeRecordFn: () => ({
          ok: true,
          record: store.readReviewRecord(repo.dir, '3967').record,
        }),
        error: () => {},
        parkingOptions: {
          mainDir: repo.dir,
          now,
          readLaneByIdFn: () => 'fast',
          planExists: () => true,
          resolveSlugFn: () => SLUG6868,
          ...parkingExtra,
        },
        recheckOptions: { citeFn: () => new Set(), ...recheckOptions },
        ...extra,
      },
    );
  return { repo, store, scope, ledger, roundEnd, c1, c2 };
}
const fixedReader = (quote) => () => ({
  ok: true,
  text: JSON.stringify({ verdict: 'FIXED', quote }),
  costUsd: 0.005,
});

test('round end: a fixed earlier line is dropped by its own commit and the parking field is what it is without the step', async () => {
  const stubbed = await twoRounds();
  const real = await twoRounds();
  try {
    const without = await stubbed.roundEnd({}, {}, { recheckFn: () => ({ ok: true }) });
    const out = await real.roundEnd({}, { readerFn: fixedReader('edited 10') });
    assert.deepEqual(out.parking, without.parking);
    assert.deepEqual(out.recheck.deleted, ['the-old-defect']);
    assert.ok(!real.ledger().includes('`the-old-defect`'));
    assert.match(
      real.repo.g('log', '-1', '--format=%s', 'origin/master'),
      /^docs\(infra-debt\): drop 1 review line\(s\) of plan 3967/,
    );
    assert.match(
      real.repo.g('log', '-1', '--format=%B', 'origin/master'),
      /the-old-defect \(round 1/,
    );
  } finally {
    stubbed.repo.cleanup();
    real.repo.cleanup();
  }
});

test('round end: a reader, git or publish failure leaves the ledger blob alone and the round still returns its parking', async () => {
  const fx = await twoRounds();
  try {
    const blob = () => fx.repo.g('rev-parse', 'origin/master:docs/handoff/infra-debt.md');
    const before = blob();
    const msgs = [];
    const failures = [
      { readerFn: () => ({ ok: false, error: 'timed out' }) },
      {
        fetchFn: () => {
          throw new Error('origin gone');
        },
      },
      {
        readerFn: fixedReader('edited 10'),
        publishFn: () => {
          throw new Error('push rejected');
        },
      },
    ];
    for (const f of failures) {
      const out = await fx.roundEnd({}, f, { error: (m) => msgs.push(m) });
      assert.equal(out.parking.ok, true);
      assert.equal(out.recheck.ok, false);
    }
    assert.equal(blob(), before);
    assert.ok(msgs.length >= 3, 'each failure printed a line');
  } finally {
    fx.repo.cleanup();
  }
});

test('round end: a round-1 line whose region no hunk touches is not read and the blob is unchanged', async () => {
  const fx = await twoRounds({ oldLine: 120 });
  try {
    const before = fx.repo.g('rev-parse', 'origin/master:docs/handoff/infra-debt.md');
    const out = await fx.roundEnd(
      {},
      {
        readerFn: () => {
          throw new Error('the reader must not be called');
        },
      },
    );
    assert.equal(out.recheck.read, 0);
    assert.equal(fx.repo.g('rev-parse', 'origin/master:docs/handoff/infra-debt.md'), before);
  } finally {
    fx.repo.cleanup();
  }
});

test('fold: a precisely mapped repeat and an unrelated neighbor get distinct pointers, and retry writes nothing twice', async () => {
  const fx = await twoRounds({
    oldLine: 100,
    insertedLines: 35,
    round2: [
      { file: 'f.mjs', line: 135, summary: 'the old defect' },
      { file: 'f.mjs', line: 136, summary: 'a different defect nearby' },
    ],
  });
  try {
    const failDisposition = { dispositionBatchFn: () => ({ status: 1, stdout: '', stderr: 'x' }) };
    const failed = await fx.roundEnd(failDisposition);
    assert.equal(failed.parking.ok, false);
    const text = fx.ledger();
    const standing = text.split('\n').find((l) => l.includes('`the-old-defect`'));
    assert.match(standing, /Seen again in round 2 as `[0-9a-z]+`: the old defect\.$/);
    const added = text.split('\n').filter((l) => l.includes('round-2 finding'));
    assert.equal(added.length, 1, 'only the unrelated leftover is a new line');
    assert.match(added[0], new RegExp(`reviewed at \`${fx.c2.slice(0, 12)}\`\\.$`));
    const recovered = await fx.roundEnd();
    assert.equal(recovered.parking.ok, true);
    const final = fx.ledger();
    assert.equal(final, text, 'the retry reuses the folded sentence and the new line');
    const findings = fx.store.readReviewRecord(fx.repo.dir, '3967').record.findings;
    const repeat = findings.find((f) => f.line === 135);
    const unrelated = findings.find((f) => f.line === 136);
    assert.ok(standing.includes(`as \`${repeat.key}\``));
    assert.equal(repeat.disposition.reason, 'sub-floor → infra-debt.md 2026-11-07 the-old-defect');
    assertSeparateLines(
      added.join('\n'),
      [{ key: unrelated.key, value: unrelated.disposition.reason }],
      [unrelated],
    );
    const tip = fx.repo.g('rev-parse', 'origin/master');
    await fx.roundEnd();
    assert.equal(fx.repo.g('rev-parse', 'origin/master'), tip);
    // The new line stays on the ledger contract.
    const path = join(fx.repo.dir, 'fixture-ledger.md');
    writeFileSync(path, final);
    const tool = join(fx.repo.dir, 'scripts/coord/infra-debt-report.mjs');
    const report = JSON.parse(runTool(fx.repo.dir, ['--json', '--ledger', path], tool).stdout);
    assert.deepEqual([report.malformed, report.offContractTags, report.untagged], [[], [], []]);
  } finally {
    fx.repo.cleanup();
  }
});

function assertSeparateLines(text, batch, findings) {
  assert.equal(batch.length, findings.length);
  const pointers = new Set();
  for (const { key, summary } of findings) {
    const row = text.split('\n').find((line) => line.includes(` finding \`${key}\`, parked`));
    assert.ok(row?.includes(summary), `new ledger line for ${key}`);
    const [, date, slug] = row.match(/^- (\S+) \[[^\]]+\] `([^`]+)`/);
    const pointer = `sub-floor → infra-debt.md ${date} ${slug}`;
    assert.equal(batch.find((entry) => entry.key === key)?.value, pointer);
    pointers.add(pointer);
  }
  assert.equal(pointers.size, findings.length);
}

async function parkFoldFixture({ planId, round, findings, standing, current = standing, matches }) {
  const disposition = fakeDispositionTracker();
  const tip = 'c'.repeat(40);
  const code = Array.from({ length: 260 }, (_, i) => `code ${i + 1}`).join('\n');
  let published;
  const slug = `${planId}-fixture`;
  const parkingOptions = {
    mainDir: '/repo',
    now,
    readLaneByIdFn: () => 'fast',
    resolveSlugFn: () => slug,
    foldTargetsFn: (args) => {
      const targets = computeFoldTargets({
        ...args,
        ledgerText: standing,
        revExistsFn: () => true,
        nameStatusFn: () => new Map(),
        showFn: () => code,
      });
      assert.equal(targets.size, matches);
      return targets;
    },
    publishLedgerFn: (args) => {
      published = insertReviewLedger(current, args);
      return published;
    },
    dispositionBatchFn: disposition.fn,
    planExists: () => true,
    log: () => {},
    error: (message) => assert.fail(message),
  };
  const out = await finishReviewRound(
    '/repo',
    { slug },
    {
      writeRecordFn: () => ({ ok: true, record: { planId, round, tip, findings } }),
      parkingOptions,
      recheckFn: () => ({ ok: true }),
      error: parkingOptions.error,
    },
  );
  assert.equal(out.parking.ok, true);
  assert.equal(disposition.calls.length, 1);
  return { published, batch: disposition.calls[0].batch };
}

test('parking replay: nine archived findings get nine new lines and their own pointers', async () => {
  // Ledger history of plans 6948 and 7040, before the Seen again clauses being replayed.
  // The last stored review records supply four locations. Where absent, use a nearby position
  // in the same file to reproduce the incident. The injected Git view maps these anchors unchanged.
  const archived = [
    {
      plan: '6948',
      file: 'frontend/src/lib/display-row/ask.ts',
      anchor: 154,
      standing:
        '- 2026-11-30 [frontend] `base-shot-test-isnonbasevaccinename-does-not-classify-writer-emitted-add-on` — `frontend/src/lib/display-row/ask.ts:154`: Base-shot test (isNonBaseVaccineName) does not classify writer-emitted add-on names botulism, stelkramp and pi as non-base, so they pass as base add-ons. (CONFIRMED; kind correctness). Fix-now failed on clause (b): parked at review round end of plan 6948, round 2; the owning land merges without it. Origin: plan 6948 round-2 finding `fehqus`, parked by the review runner; reviewed at `234844dd9223`.',
      cases: [
        [
          3,
          '1nxzekj',
          null,
          'A named vaccination visit accepts an add-on with no vaccine name, so the code cannot confirm that the add-on is for the visit’s named vaccine.',
        ],
        [
          3,
          '1b5jiy0',
          null,
          'On a no-age vaccination ask ageGroupMatches admits every age tag, so litter or puppy-only base add-ons are summed onto adult visits.',
        ],
        [
          4,
          'fogabk',
          177,
          "The add-on validation call drops 'ask.delivery', so the nested resolver defaults to on-site when checking a home-visit ask.",
        ],
      ],
    },
    {
      plan: '6948',
      file: 'frontend/src/lib/display-row/ask.ts',
      anchor: 131,
      standing:
        "- 2026-11-30 [frontend] `violates-c-users-dev-hobby-claude-md-update-it-in-the-same-commit` — `frontend/src/lib/display-row/ask.ts:131`: Violates C:\\Users\\dev\\Hobby\\CLAUDE.md: “update it in the same commit as any feature add/change/deprecation.” This changes the user-facing vaccination price behavior, but 'docs/FEATURES.md' is absent from the diff. (CONFIRMED; kind cleanup). Fix-now failed on clause (b): parked at review round end of plan 6948, round 2; the owning land merges without it. Origin: plan 6948 round-2 finding `1q1v1j6`, parked by the review runner; reviewed at `234844dd9223`.",
      cases: [
        [
          3,
          '1bv5q1i',
          null,
          'Non-base visit guard keys on qualifiers.vaccine_name, which the writer omits for kennel-cough visits, so the no-sum rule for non-base shots does not fire.',
        ],
        [
          4,
          'n8346k',
          146,
          "wantAge falls back to 'adult' for a foal-tagged ('fol') visit, but 'fol' is written by the pipeline and is not in YOUNG_AGE_GROUPS, so foal add-ons are rejected.",
        ],
      ],
    },
    {
      plan: '7040',
      file: 'backend/scripts/akut-availability/apply-acme-chain-beredskap.py',
      anchor: 225,
      standing:
        '- 2026-11-30 [backend] `gap-bands-reads-only-hours-periods-and-ignores-hours-closeddays-which` — `backend/scripts/akut-availability/apply-acme-chain-beredskap.py:225`: gap_bands reads only hours.periods and ignores hours.closedDays, which the runtime treats as authoritative over periods. (CONFIRMED; kind correctness). Fix-now failed on clause (b): parked at review round end of plan 7040, round 1; the owning land merges without it. Origin: plan 7040 round-1 finding `1tu8kgw`, parked by the review runner; reviewed at `eb53554f32d5`.',
      cases: [
        [
          2,
          '1svgbne',
          null,
          "Reuse 'hours_contract.intervals' to interpret opening and closing times instead of maintaining separate parsing and overnight rules.",
        ],
        [
          2,
          '1civnlk',
          null,
          'The plan-7040 gap_bands change is output-neutral on the committed seed, so none of its new branches changes any committed row.',
        ],
        [
          3,
          'm5ico0',
          202,
          'New \'_gap_skip_reason\' weekday predicate ("no stored weekday hours") has no committed ACME row that satisfies it; only the hand-built tests exercise it.',
        ],
        [
          3,
          '1hnbrbs',
          202,
          'The predicate ignores closedDays as a signal, so a branch closed on every weekday with only weekend periods, or with no periods, gets no weekday gap bands. This reverses the pre-change behavior, and the change is not in the dispositioned list.',
        ],
      ],
    },
  ];
  const pointers = new Set();
  for (const planId of ['6948', '7040']) {
    const rows = archived.filter((row) => row.plan === planId);
    let standing = [emptyLedger, ...rows.map((row) => row.standing), ''].join('\n');
    for (const round of planId === '6948' ? [3, 4] : [2, 3]) {
      const findings = rows.flatMap(({ file, anchor, cases }) =>
        cases
          .filter(([r]) => r === round)
          .map(([, key, line, summary]) =>
            finding({
              key,
              summary,
              file,
              line: line ?? anchor + 2,
              preExisting: true,
              blocksLand: false,
            }),
          ),
      );
      const { published, batch } = await parkFoldFixture({
        planId,
        round,
        findings,
        standing,
        matches: 0,
      });
      assert.equal(published.newEntries.length, findings.length);
      assert.deepEqual(published.foldedSlugs, []);
      assertSeparateLines(published.text, batch, findings);
      for (const { value } of batch) pointers.add(value);
      standing = published.text;
    }
    for (const row of rows) assert.ok(standing.split('\n').includes(row.standing));
  }
  assert.equal(pointers.size, 9);
});

test('parking files a separate line when the fold target is ambiguous or its published row changed', async () => {
  const planId = '3967';
  const repeat = finding({ summary: 'same defect', preExisting: true, blocksLand: false });
  const earlier = (slug, line) =>
    buildReviewLedgerLine({
      planId,
      round: 1,
      date: '2026-11-07',
      slug,
      tip: 'a'.repeat(40),
      finding: { ...repeat, key: slug, line },
    });
  const row = earlier('first', 11);
  const one = [emptyLedger, row, ''].join('\n');
  for (const input of [
    { standing: [one, earlier('second', 13), ''].join('\n'), matches: 0 },
    { standing: [one, earlier('second', 14), ''].join('\n'), matches: 0 },
    { standing: one, current: one.replace('same defect', 'edited defect'), matches: 1 },
    {
      standing: one,
      current: one.replace(row, row.replace('2026-11-07', '2026-11-08')),
      matches: 1,
    },
    { standing: one, current: one.replace('`first` —', '`renamed` —'), matches: 1 },
  ]) {
    const { published, batch } = await parkFoldFixture({
      planId,
      round: 2,
      findings: [repeat],
      ...input,
    });
    assert.deepEqual(published.foldedSlugs, []);
    assert.equal(published.newEntries.length, 1);
    assertSeparateLines(published.text, batch, [repeat]);
    assert.doesNotMatch(published.text, /Seen again/);
  }
});

test('ledger line: `reviewed at` carries 12 hex characters and the Origin text the insert reads is unchanged', () => {
  const line = buildReviewLedgerLine({
    planId: '3967',
    round: 2,
    finding: finding({ key: 'K1' }),
    date: '2026-11-08',
    slug: 'a-finding',
    tip: 'abcdef0123456789'.padEnd(40, '0'),
  });
  assert.match(
    line,
    /Origin: plan 3967 round-2 finding `K1`, parked by the review runner; reviewed at `abcdef012345`\.$/,
  );
  const findings = [finding({ key: 'K1' })];
  const first = insertReviewLedger(emptyLedger, {
    planId: '3967',
    round: 2,
    findings,
    date: '2026-11-08',
    tip: 'f'.repeat(40),
  });
  assert.match(first.text, /reviewed at `f{12}`\./);
  const again = insertReviewLedger(first.text, {
    planId: '3967',
    round: 3,
    findings,
    date: '2026-11-09',
  });
  assert.equal(again.newEntries.length, 0);
});
