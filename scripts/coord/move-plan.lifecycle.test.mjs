// New test file justification: per-file cloud chunk budget (plan 4567)
// Plan release, respec, archive, parked, and index lifecycle.
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
// front-door-ok: the plan 8072 A4 gate table runs the hand-archive promoter in process, one case per gate without an isolated repo each; the CLI path is covered by the A2 tests.
import { archivePromotionChanges } from './move-plan.mjs';
// front-door-ok: plan 8627 reads the parked body with the reader the lane gate itself uses
import { missingWhyLines } from './plan-body-state.mjs';
import { isolatedRepoFactory, runTool } from '../test-helpers/isolated-plan-repo.mjs';
import {
  DEFAULT_PLAN_BODY,
  SPECCED_BODY,
  assert,
  assertRespecOk,
  createMovePlanTestSupport,
  existsSync,
  join,
  readFileSync,
  rmSync,
  runMovePlanEnv,
  sw,
  writeFileSync,
} from './move-plan-test-support.mjs';
const { makeIsolatedRepo, runMovePlan } = createMovePlanTestSupport({
  isolatedRepoFactory,
  runTool,
});

// plan 8300: a hand archive names exactly one outcome.
const DELIVERED = ['--delivered', '--archive-note', 'x'];

// ── plan 1022/1371: release a stub to the orchestrator (pending-approval → ready) ──
// The documented release valve — a fresh mint lands in pending-approval/ (not auto-
// drainable); `move-plan <id> ready` hands it to the autonomous drain. A promotion
// (non-waiting target): drops no blocker, restamps Status to a READY promotion from
// pending-approval.
test('move-plan: pending-approval → ready releases a stub (the plan-1022/1371 orchestrator-handoff path)', () => {
  const DRAFT_BODY = [
    '---',
    'summary: a freshly minted draft',
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '> 💰 **Cost forecast:** $0 — no LLM spend.', // plan 1260: needed to release into ready/
    '',
    '**Status:** 📋 READY — opened 2026-06-24.',
    '',
    '# 050-Infra-foo',
    '',
    'Body.',
    '',
  ].join('\n');
  const repo = makeIsolatedRepo({ startFolder: 'pending-approval', body: DRAFT_BODY });
  try {
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan should be released into ready/ on origin');
    assert.doesNotMatch(
      tree,
      /pending-approval\/050-Infra-foo\.md/,
      'plan should no longer be in pending-approval/ on origin',
    );
    const body = repo.g('show', `origin/master:docs/superpowers/plans/ready/${repo.basename}`);
    assert.match(
      body,
      /\*\*Status:\*\* 📋 READY — re-filed pending-approval→ready \d{4}-\d{2}-\d{2}\./,
      'Status restamped as a ready promotion from pending-approval',
    );
  } finally {
    repo.cleanup();
  }
});

// ── plan 1260: a bannerless promotion into ready/ is refused end-to-end, clean tree ──
// The whole point of the plan: catch the missing banner AT PROMOTION TIME (so the promoter
// fixes it), not at the next unrelated session's push (where lint-plan-cost-forecast blocks
// repo-wide). Fail-fast in the producer BEFORE the `git mv`, so the plan stays put on origin.
test('move-plan: a bannerless promotion into ready/ is refused AND leaves a clean tree (plan 1260)', () => {
  const BANNERLESS_BODY = [
    '---',
    'summary: a draft without a cost banner',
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
    const res = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(
      `${res.stderr}${res.stdout}`,
      /no parseable 💰 Cost forecast banner/,
      'the refusal must name the missing banner',
    );
    assert.match(
      `${res.stderr}${res.stdout}`,
      /Cost forecast:\*\* Cash \$0 · Claude \$0/,
      'the refusal must show an example banner (shared help)',
    );
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(
      tree,
      /pending-approval\/050-Infra-foo\.md/,
      'plan must remain in pending-approval/ on origin',
    );
    assert.doesNotMatch(
      tree,
      /ready\/050-Infra-foo\.md/,
      'plan must NOT have been promoted to ready/',
    );
  } finally {
    repo.cleanup();
  }
});

// ── plan 3975 (T2b): move-plan <id> pending-approval --respec "<reason>" ──
// The sanctioned way to send a SPECCED plan back to pending-approval/ for a fresh
// spec-pass — withdraws stage: specced + specReview + specReviewBy and rewrites the
// Status line to the stub form, in ONE write/commit. Without --respec, the existing
// plan-1371 D7 refusal (a specced plan may not rest in pending-approval/) still stands.

test('8627: a respec out of waiting-operator/ drops the three lines of the park', () => {
  const body = SPECCED_BODY.replace(
    /^# .+$/m,
    (h1) =>
      `${h1}\n\n## Why this waits for you\n\n**Why it is yours:** a\n\n**What you do:** b\n\n**What happens then:** c`,
  );
  const repo = makeIsolatedRepo({ startFolder: 'waiting-operator', body });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'pending-approval', '--respec', 'a fresh look'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const after = repo.g(
      'show',
      `origin/master:docs/superpowers/plans/pending-approval/${repo.basename}`,
    );
    assert.doesNotMatch(after, /Why this waits for you|What happens then/);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: pending-approval --respec withdraws stage: specced + specReview + specReviewBy and stamps the stub Status line, in one write', () => {
  const repo = makeIsolatedRepo({ startFolder: 'ready', body: SPECCED_BODY });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'pending-approval', '--respec', 'operator wants a fresh look at scope'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(
      tree,
      /pending-approval\/050-Infra-foo\.md/,
      'plan lands in pending-approval/ on origin',
    );
    assert.doesNotMatch(tree, /ready\/050-Infra-foo\.md/, 'plan left ready/');
    const body = repo.g(
      'show',
      `origin/master:docs/superpowers/plans/pending-approval/${repo.basename}`,
    );
    assert.match(body, /^stage: stub$/m, 'stage withdrawn to stub');
    assert.doesNotMatch(body, /^specReview:/m, 'specReview dropped outright');
    assert.doesNotMatch(body, /^specReviewBy:/m, 'specReviewBy dropped outright');
    assert.match(
      body,
      /\*\*Status:\*\* 📋 STUB — re-filed ready→pending-approval \d{4}-\d{2}-\d{2} \(--respec: operator wants a fresh look at scope\)\./,
      'Status line rewritten to the stub form, naming the respec reason',
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: WITHOUT --respec, a specced plan sent to pending-approval/ still hits the D7 refusal, tree unchanged', () => {
  const repo = makeIsolatedRepo({ startFolder: 'ready', body: SPECCED_BODY });
  try {
    const res = runMovePlan(repo.dir, ['050', 'pending-approval'], repo.movePlan);
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(
      `${res.stderr}${res.stdout}`,
      /stage: specced in pending-approval\//,
      'the refusal must name the stage/folder violation',
    );
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan must remain in ready/ on origin');
    assert.doesNotMatch(
      tree,
      /pending-approval\/050-Infra-foo\.md/,
      'plan must NOT have reached pending-approval/',
    );
  } finally {
    repo.cleanup();
  }
});

test('assertRespecOk: --respec is refused against any target other than pending-approval', () => {
  assert.throws(() => assertRespecOk('ready', 'some reason'), /only applies to a pending-approval/);
  assert.throws(
    () => assertRespecOk('waiting-operator', 'some reason'),
    /only applies to a pending-approval/,
  );
});

test('assertRespecOk: a flag-shaped or empty --respec reason is refused', () => {
  assert.throws(
    () => assertRespecOk('pending-approval', '--dry'),
    /looks like a flag, not a reason/,
  );
  assert.throws(() => assertRespecOk('pending-approval', ''), /looks like a flag, not a reason/);
});

test('assertRespecOk: no-ops when --respec was not passed at all, regardless of target', () => {
  assert.doesNotThrow(() => assertRespecOk('ready', undefined));
  assert.doesNotThrow(() => assertRespecOk('pending-approval', undefined));
});

// ── --no-push is rejected (plan 995; for every caller since plan 5400) ──
// A move is one coordWrite built from blobs: no checkout ever holds a committed-but-unpushed
// copy for anyone to push later. The wrapper fails fast instead of pretending to stage it.
test('move-plan: --no-push under a caller-set COORD_MAIN_DIR is refused too, nothing published (plan 5400)', () => {
  const repo = makeIsolatedRepo();
  try {
    const tip = repo.g('ls-remote', 'origin', 'refs/heads/master').split('\t')[0];
    const res = runMovePlanEnv(repo.dir, ['050', 'in-progress', '--no-push'], repo.movePlan, {
      COORD_MAIN_DIR: repo.dir,
    });
    assert.equal(res.code, 2, `expected exit 2\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /--no-push is not supported/);
    assert.equal(repo.g('ls-remote', 'origin', 'refs/heads/master').split('\t')[0], tip);
    assert.equal(repo.g('status', '--porcelain', '--untracked-files=no').trim(), '');
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --no-push standalone exits non-zero AND moves nothing (plan 995)', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(repo.dir, ['050', 'in-progress', '--no-push'], repo.movePlan);
    assert.notEqual(res.code, 0, `expected non-zero\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(`${res.stderr}${res.stdout}`, /--no-push is not supported/);
    // nothing moved: origin still has the plan in ready/, MAIN tracked tree untouched
    repo.g('fetch', '-q', 'origin', 'master');
    const tree = repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    assert.match(tree, /ready\/050-Infra-foo\.md/, 'plan must remain in ready/ on origin');
    assert.doesNotMatch(tree, /in-progress\/050-Infra-foo\.md/, 'plan must NOT have moved');
    assert.equal(
      repo.g('status', '--porcelain', '--untracked-files=no').trim(),
      '',
      'MAIN tracked tree must be untouched',
    );
  } finally {
    repo.cleanup();
  }
});

// ── archive flips Status → ✅ COMPLETED and drops a LAND_BLOCKED parking note ──
test('move-plan: archiving flips Status → ✅ COMPLETED and drops a LAND_BLOCKED Blocked-by', () => {
  const LAND_BLOCKED_BODY = [
    '---',
    'summary: x',
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '',
    '**Status:** 📋 READY — opened 2026-06-01.',
    '**Blocked-by:** drain land seam LAND_BLOCKED 2026-06-14 — held.',
    '',
    '# 050-Infra-foo',
    '',
    'Body.',
    '',
  ].join('\n');
  const repo = makeIsolatedRepo({ startFolder: 'in-progress', body: LAND_BLOCKED_BODY });
  try {
    const res = runMovePlan(repo.dir, ['050', 'archive', ...DELIVERED], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const movedRel = `docs/superpowers/plans/archive/${repo.basename}`;
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /archive\/050-Infra-foo\.md/,
      'plan should be in archive/ on origin',
    );
    const body = repo.g('show', `origin/master:${movedRel}`);
    assert.match(
      body,
      /\*\*Status:\*\* ✅ COMPLETED — archived \d{4}-\d{2}-\d{2} \(move-plan\)\./,
      'archived body must read ✅ COMPLETED',
    );
    assert.ok(!body.includes('LAND_BLOCKED'), 'the LAND_BLOCKED parking note must be dropped');
    assert.ok(!body.includes('**Blocked-by:**'), 'no Blocked-by line should survive into archive/');
  } finally {
    repo.cleanup();
  }
});

// ── --dry reports the planned body rewrite per target (plan 619) ──────────────
test('move-plan: --dry reports the body rewrite for a promotion and for an archive', () => {
  const repo = makeIsolatedRepo();
  try {
    const promote = runMovePlan(repo.dir, ['050', 'in-progress', '--dry'], repo.movePlan);
    assert.equal(promote.code, 0);
    assert.match(promote.stdout, /\[dry\] rewrite body: Status → 🔄 IN PROGRESS promotion stamp/);
    assert.doesNotMatch(promote.stdout, /regenerate docs\/INDEX\.md/);
    const archive = runMovePlan(repo.dir, ['050', 'archive', ...DELIVERED, '--dry'], repo.movePlan);
    assert.equal(archive.code, 0);
    assert.match(archive.stdout, /\[dry\] rewrite body: Status → ✅ COMPLETED/);
  } finally {
    repo.cleanup();
  }
});

// plan 2587 review finding (CONFIRMED): the --dry preview for a ready/ promotion used to
// hardcode `📋 READY` while the real write goes through the now stage-aware
// stampPromotedStatus, so a `stage: stub` + `specReview: exempt-mechanical` promotion — a
// combination assertSpecReviewOk legitimately permits — was PREVIEWED as READY and then
// WRITTEN as STUB. Both branches now read the same shared statusTokenForStage helper.
test('move-plan: --dry preview of a ready/ promotion follows the stage stamp, not a hardcoded READY (plan 2587)', () => {
  const stubBody = [
    '---',
    'summary: Test plan for the dry-preview stage split',
    'stage: stub',
    'specReview: exempt-mechanical',
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '> 💰 **Cost forecast:** $0 — no LLM spend.',
    '',
    '**Status:** 📋 STUB — opened 2026-06-01.',
    '',
    '# 050-Infra-foo',
    '',
    'Body.',
    '',
  ].join('\n');
  const stub = makeIsolatedRepo({ startFolder: 'waiting-blocked', body: stubBody });
  try {
    const res = runMovePlan(stub.dir, ['050', 'ready', '--dry'], stub.movePlan);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /\[dry\] rewrite body: Status → 📋 STUB promotion stamp/);
    assert.ok(
      !/rewrite body: Status → 📋 READY/.test(res.stdout),
      'a stage: stub promotion must not be previewed as READY',
    );
  } finally {
    stub.cleanup();
  }

  // …and a specced plan still previews READY, matching what stampPromotedStatus writes.
  const specced = makeIsolatedRepo({
    startFolder: 'waiting-blocked',
    body: stubBody.replace('stage: stub', 'stage: specced'),
  });
  try {
    const res = runMovePlan(specced.dir, ['050', 'ready', '--dry'], specced.movePlan);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /\[dry\] rewrite body: Status → 📋 READY promotion stamp/);
  } finally {
    specced.cleanup();
  }
});

// ── parked/ (plan 1426): a PLAIN move — body untouched, none of archive's terminal
// treatment (no ✅-COMPLETED stamp, no dropped Blocked-by) ─────────────────────────
test('move-plan: moving to parked/ is a plain move — body carried over byte-identical', () => {
  const repo = makeIsolatedRepo({ startFolder: 'in-progress' });
  try {
    const res = runMovePlan(repo.dir, ['050', 'parked'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /parked\/050-Infra-foo\.md/,
      'plan should be in parked/ on origin',
    );
    const body = repo.g('show', `origin/master:docs/superpowers/plans/parked/${repo.basename}`);
    assert.equal(body, DEFAULT_PLAN_BODY, 'body must be byte-identical — no stamp of any kind');
    assert.ok(!body.includes('✅ COMPLETED'), 'parked must never get the archive completion stamp');
  } finally {
    repo.cleanup();
  }
});

test('move-plan: --dry for a parked/ target reports a plain move, not a promotion stamp', () => {
  const repo = makeIsolatedRepo();
  try {
    const res = runMovePlan(repo.dir, ['050', 'parked', '--dry'], repo.movePlan);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /\[dry\] rewrite body: body untouched \(plain move/);
  } finally {
    repo.cleanup();
  }
});

// ── plan 1452: the target status folder may not exist on disk at all — git cannot
// track an empty directory, so a lane that has never held a file (a fresh sibling's
// parked/, a sibling with zero archived plans) is simply absent from a fresh
// checkout, and `git mv` does NOT create the destination directory for you. Delete
// the target folder from the tracked tree first (simulating that never-yet-populated
// lane) and confirm the move still succeeds — move-plan must mkdir it before the mv.
test('move-plan: moving into a target status folder that does not exist on disk succeeds and creates it (plan 1452)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'in-progress' });
  try {
    // Remove parked/ entirely from the tracked tree + disk, then push — origin/master
    // (and the disposable coord-checkout the standalone move runs in) now has no
    // parked/ directory at all, exactly like a lane that has never held a file.
    repo.g('rm', '-rq', 'docs/superpowers/plans/parked/.gitkeep');
    rmSync(join(repo.dir, 'docs/superpowers/plans/parked'), { recursive: true, force: true });
    repo.g('commit', '-qm', 'remove parked/ (simulate a never-yet-populated lane)');
    repo.g('push', '-q', 'origin', 'master');
    assert.ok(
      !existsSync(join(repo.dir, 'docs/superpowers/plans/parked')),
      'sanity: parked/ must be gone before the move',
    );

    const res = runMovePlan(repo.dir, ['050', 'parked'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /parked\/050-Infra-foo\.md/,
      'plan should be in the freshly created parked/ on origin',
    );
  } finally {
    repo.cleanup();
  }
});

// Un-parking (parked → any lane) must work as a NORMAL move — driven by the TARGET,
// not the source folder, so a promotion out of parked/ gets the ordinary promotion
// stamp exactly like a promotion out of ready/ or waiting-*/.
test('move-plan: un-parking (parked/ → in-progress/) is a normal promotion move', () => {
  const repo = makeIsolatedRepo({ startFolder: 'parked' });
  try {
    const res = runMovePlan(repo.dir, ['050', 'in-progress'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g(
      'show',
      `origin/master:docs/superpowers/plans/in-progress/${repo.basename}`,
    );
    assert.match(
      body,
      /\*\*Status:\*\* 🔄 IN PROGRESS/,
      'un-parked plan gets the normal promotion stamp',
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a normal move leaves INDEX unchanged and publishes one move commit', () => {
  const repo = makeIsolatedRepo();
  try {
    const before = repo.g('show', 'origin/master:docs/INDEX.md');
    const res = runMovePlan(repo.dir, ['050', 'in-progress'], repo.movePlan);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('show', 'origin/master:docs/INDEX.md'), before);
    assert.match(
      repo.g('log', 'origin/master', '-1', '--format=%s'),
      /move 050-Infra-foo\.md ready\/ → in-progress\//,
    );
    assert.doesNotMatch(
      repo.g('show', '--name-only', '--format=', 'origin/master'),
      /docs\/INDEX\.md/,
    );
  } finally {
    repo.cleanup();
  }
});

const ARCHIVE_ROW_050 =
  '- `050-Infra-foo.md` — archived 2026-10-18 (session 1), merged `9f47628aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.';
const ARCHIVE_ROW_OTHER =
  '- `049-Infra-gone.md` — archived 2026-10-17 (session 1), merged `1234567aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.';

function seedArchiveRows(repo, rows) {
  const p = join(repo.dir, 'docs/PLANS-INDEX.md');
  const before = readFileSync(p, 'utf8');
  const anchor = 'Moved to `docs/superpowers/plans/archive/` — nothing yet.\n';
  assert.ok(before.includes(anchor), 'sanity: scaffold carries the archive intro');
  writeFileSync(p, before.replace(anchor, `${anchor}\n${rows.join('\n')}\n`));
  repo.g('commit', '-qam', 'seed archive rows');
  repo.g('push', '-q', 'origin', 'master');
}

test('move-plan: unarchive leaves the frozen ledger unchanged', () => {
  const body = DEFAULT_PLAN_BODY.replace(
    '---\n',
    '---\narchivedAt: 2026-10-01\nmergedSha: deadbeef\narchiveNote: Old closure.\n',
  );
  const repo = makeIsolatedRepo({ startFolder: 'archive', body });
  try {
    seedArchiveRows(repo, [ARCHIVE_ROW_050, ARCHIVE_ROW_OTHER]);
    const before = repo.g('show', 'origin/master:docs/PLANS-INDEX.md');
    const dry = runMovePlan(repo.dir, ['050', 'parked', '--dry'], repo.movePlan);
    assert.equal(dry.code, 0, dry.stderr);
    assert.doesNotMatch(dry.stdout, /archive row/);
    const res = runMovePlan(repo.dir, ['050', 'parked'], repo.movePlan);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.equal(repo.g('show', 'origin/master:docs/PLANS-INDEX.md'), before);
    assert.doesNotMatch(
      repo.g('show', 'origin/master:docs/superpowers/plans/parked/050-Infra-foo.md'),
      /^(archivedAt|mergedSha|archiveNote):/m,
      'reopening clears the previous closure provenance',
    );
    assert.doesNotMatch(
      repo.g('show', '--name-only', '--format=', 'origin/master'),
      /docs\/(PLANS-)?INDEX\.md/,
    );
    const archived = runMovePlan(repo.dir, ['050', 'archive', ...DELIVERED], repo.movePlan);
    assert.equal(archived.code, 0, `${archived.stdout}\n${archived.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const next = repo.g('show', 'origin/master:docs/superpowers/plans/archive/050-Infra-foo.md');
    assert.match(next, /^archivedAt:/m);
    assert.doesNotMatch(next, /^mergedSha:/m);
    assert.match(next, /^archiveNote: ['"]?x['"]?$/m, 'the new closure carries its own note');
  } finally {
    repo.cleanup();
  }
});

test('move-plan: archive stamps the plan metadata and preserves its body and frozen ledger', () => {
  const repo = makeIsolatedRepo({
    body: DEFAULT_PLAN_BODY.replace(
      '---\n',
      '---\nmergedSha: deadbeef\narchiveNote: Old closure.\n',
    ),
  });
  try {
    const before = repo.g('show', 'origin/master:docs/PLANS-INDEX.md');
    const note = 'Superseded by plan 999: operator decision.';
    const args = ['050', 'archive', '--delivered', '--archive-note', note];
    const invalid = runMovePlan(
      repo.dir,
      ['050', 'ready', '--archive-note', 'reason', '--dry'],
      repo.movePlan,
    );
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /--archive-note requires an archive target/);
    const dry = runMovePlan(repo.dir, [...args, '--dry'], repo.movePlan);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /stamp archivedAt \+ archiveNote/);
    const res = runMovePlan(repo.dir, args, repo.movePlan);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/archive/050-Infra-foo.md');
    assert.match(body, /^archivedAt: ['"]?\d{4}-\d{2}-\d{2}['"]?$/m);
    assert.match(body, /^archiveNote: .*Superseded by plan 999: operator decision\./m);
    assert.doesNotMatch(body, /^mergedSha:/m, 'manual closure carries no previous delivery');
    assert.match(body, /✅ COMPLETED/);
    assert.equal(repo.g('show', 'origin/master:docs/PLANS-INDEX.md'), before);
  } finally {
    repo.cleanup();
  }
});

test('move-plan: archive --folded-into writes the foldedInto key; refused off archive or for an unknown id (plan 6442)', () => {
  const repo = makeIsolatedRepo();
  try {
    const target = 'docs/superpowers/plans/in-progress/060-Infra-target.md';
    writeFileSync(join(repo.dir, target), DEFAULT_PLAN_BODY);
    repo.g('add', '-A');
    repo.g('commit', '-qm', 'seed fold target');
    repo.g('push', '-q', 'origin', 'master');
    const offArchive = runMovePlan(
      repo.dir,
      ['050', 'ready', '--folded-into', '060', '--dry'],
      repo.movePlan,
    );
    assert.equal(offArchive.code, 2);
    assert.match(offArchive.stderr, /--folded-into requires an archive target/);
    const notAnId = runMovePlan(
      repo.dir,
      ['050', 'archive', '--folded-into', 'soon'],
      repo.movePlan,
    );
    assert.equal(notAnId.code, 2);
    assert.match(notAnId.stderr, /--folded-into takes a plan id/);
    for (const bad of ['999', '050']) {
      const res = runMovePlan(
        repo.dir,
        ['050', 'archive', '--folded-into', bad, '--archive-note', 'x'],
        repo.movePlan,
      );
      assert.notEqual(res.code, 0, `--folded-into ${bad} must be refused`);
      assert.match(res.stderr, new RegExp(`--folded-into ${bad} refused`));
    }
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(
      repo.g('ls-tree', '-r', '--name-only', 'origin/master'),
      /plans\/ready\/050-Infra-foo\.md/,
      'a refused fold moves nothing',
    );
    const dry = runMovePlan(
      repo.dir,
      ['050', 'archive', '--folded-into', '060', '--archive-note', 'x', '--dry'],
      repo.movePlan,
    );
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /\+ foldedInto 060/);
    const res = runMovePlan(
      repo.dir,
      ['050', 'archive', '--folded-into', '060', '--archive-note', 'Folded into plan 060.'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/archive/050-Infra-foo.md');
    assert.match(body, /^foldedInto: "060"$/m);
    const reopened = runMovePlan(repo.dir, ['050', 'parked'], repo.movePlan);
    assert.equal(reopened.code, 0, `${reopened.stdout}\n${reopened.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.doesNotMatch(
      repo.g('show', 'origin/master:docs/superpowers/plans/parked/050-Infra-foo.md'),
      /^foldedInto:/m,
      'reopening clears the fold with the rest of the closure provenance',
    );
  } finally {
    repo.cleanup();
  }
});

test('move-plan: a move that does not start in archive/ leaves the archive region byte-identical (plan 4982)', () => {
  const repo = makeIsolatedRepo();
  try {
    seedArchiveRows(repo, [ARCHIVE_ROW_050, ARCHIVE_ROW_OTHER]);
    // The archive rows, in order (the scaffold has no specs block yet, so the regen appends one
    // after the region — compare the rows, not the raw tail).
    const tail = (s) =>
      s
        .slice(s.indexOf('Moved to `docs/superpowers/plans/archive/`'))
        .split('\n')
        .filter((l) => l.startsWith('- `'));
    const before = tail(repo.g('show', 'origin/master:docs/PLANS-INDEX.md').toString());
    const res = runMovePlan(repo.dir, ['050', 'in-progress'], repo.movePlan);
    assert.equal(res.code, 0, `expected exit 0\nstdout:${res.stdout}\nstderr:${res.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.deepEqual(tail(repo.g('show', 'origin/master:docs/PLANS-INDEX.md').toString()), before);
    assert.equal(before.length, 2, 'sanity: both seeded rows were read');
  } finally {
    repo.cleanup();
  }
});

// ── plan 8072 gap 1: a hand archive re-checks the plans waiting on it, in the SAME commit ──────
// The live case: plan 7432 (NL-14) waited on 7426, 7428 and 7431. 7426 and 7428 landed; 7431 (a
// domain purchase, no code) was archived by hand and 7432 sat in waiting-blocked/ for 11 days.
const NL_SPECCED = (title) =>
  [
    '---',
    `summary: ${title}`,
    'stage: specced',
    'specReview: abc123def456',
    'specReviewBy: fable-5.1/medium',
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    '> 💰 **Cost forecast:** $0 — no LLM spend.',
    '',
    '**Status:** 📋 READY — opened 2026-12-01.',
    '',
    `# ${title}`,
    '',
  ].join('\n');
const SHIPPED_ARCHIVE = (title) =>
  NL_SPECCED(title).replace(
    /\*\*Status:\*\*.*$/m,
    '**Status:** ✅ COMPLETED — archived 2026-12-06 (done-worktree).',
  );
const WAITER_7432 = NL_SPECCED('7432-Infra-nl-14-workspace')
  .replace('stage: specced', 'stage: specced\nblockedSince: 2026-12-05')
  .replace(
    /\*\*Status:\*\*.*$/m,
    '**Status:** ⏸ WAITING-BLOCKED\n\n**Blocked-by:** plans 7426, 7428 and 7431 (the Dutch domain and mail first)',
  );
const P = 'docs/superpowers/plans';
function makeNlRepo({ open7428 = false } = {}) {
  const repo = makeIsolatedRepo({
    startFolder: 'ready',
    basename: '7431-Biz-nl-buy-domain.md',
    body: NL_SPECCED('7431-Biz-nl-buy-domain'),
  });
  const files = {
    [`${P}/archive/7426-Infra-nl-12-dns.md`]: SHIPPED_ARCHIVE('7426-Infra-nl-12-dns'),
    [open7428 ? `${P}/ready/7428-Infra-nl-13-mail.md` : `${P}/archive/7428-Infra-nl-13-mail.md`]:
      open7428 ? NL_SPECCED('7428-Infra-nl-13-mail') : SHIPPED_ARCHIVE('7428-Infra-nl-13-mail'),
    [`${P}/waiting-blocked/7432-Infra-nl-14-workspace.md`]: WAITER_7432,
  };
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(repo.dir, rel), content);
  repo.g('add', '-A');
  repo.g('commit', '-qm', 'seed the NL chain');
  repo.g('push', '-q', 'origin', 'master');
  return repo;
}
const originTree = (repo) => {
  repo.g('fetch', '-q', 'origin', 'master');
  return repo.g('ls-tree', '-r', '--name-only', 'origin/master');
};

test('8072 A2: archiving 7431 by hand releases 7432 in the same commit (7426 and 7428 shipped)', () => {
  const repo = makeNlRepo();
  try {
    const res = runMovePlan(
      repo.dir,
      ['7431', 'archive', '--delivered', '--archive-note', 'no code so no worktree or land'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `stdout:${res.stdout}\nstderr:${res.stderr}`);
    assert.match(
      res.stdout,
      /released 7432-Infra-nl-14-workspace\.md waiting-blocked\/ → ready\/ \(last plan-blocker 7431 archived\)/,
    );
    const tree = originTree(repo);
    assert.match(tree, /archive\/7431-Biz-nl-buy-domain\.md/);
    assert.match(tree, /ready\/7432-Infra-nl-14-workspace\.md/);
    assert.doesNotMatch(tree, /waiting-blocked\/7432/);
    const changed = repo.g('show', '--name-only', '--format=', 'origin/master');
    assert.match(changed, /archive\/7431-Biz-nl-buy-domain\.md/, 'the archive rides the commit');
    assert.match(changed, /ready\/7432-Infra-nl-14-workspace\.md/, 'so does the release');
    const body = repo.g('show', `origin/master:${P}/ready/7432-Infra-nl-14-workspace.md`);
    assert.match(body, /re-filed waiting-blocked→ready .* \(unblocked-by: 7431 @ hand-archive\)/);
    assert.doesNotMatch(body, /^\*\*Blocked-by:\*\*/m);
    assert.doesNotMatch(body, /^blocked(?:By|Reason|Since):/m);
  } finally {
    repo.cleanup();
  }
});

test('8072 A2: --dry previews the same release and writes nothing', () => {
  const repo = makeNlRepo();
  try {
    const before = originTree(repo);
    const res = runMovePlan(repo.dir, ['7431', 'archive', ...DELIVERED, '--dry'], repo.movePlan);
    assert.equal(res.code, 0, res.stderr);
    assert.match(
      res.stdout,
      /\[dry\] move-plan: released 7432-Infra-nl-14-workspace\.md waiting-blocked\/ → ready\//,
    );
    assert.equal(originTree(repo), before, 'a preview publishes nothing');
  } finally {
    repo.cleanup();
  }
});

test('8072 A2: an archive that is not the last open blocker moves nobody', () => {
  const repo = makeNlRepo({ open7428: true });
  try {
    const res = runMovePlan(repo.dir, ['7431', 'archive', ...DELIVERED], repo.movePlan);
    assert.equal(res.code, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /released/);
    const tree = originTree(repo);
    assert.match(tree, /waiting-blocked\/7432-Infra-nl-14-workspace\.md/);
    assert.match(tree, /archive\/7431-Biz-nl-buy-domain\.md/);
  } finally {
    repo.cleanup();
  }
});

test('8072 A2: a failed publish leaves both plans unmoved; the retry moves 7432 once', async () => {
  const repo = makeNlRepo();
  try {
    const before = originTree(repo);
    const mod = await import(pathToFileURL(repo.movePlan).href);
    const { readPlanSnapshotForWrite } = await import(
      pathToFileURL(join(repo.dir, 'scripts', 'coord', 'plan-store-ref.mjs')).href
    );
    const snap = readPlanSnapshotForWrite(repo.dir, { boardSources: {} });
    const originUrl = repo.g('remote', 'get-url', 'origin').trim();
    repo.g('remote', 'set-url', 'origin', join(repo.dir, 'no-such-origin.git'));
    assert.throws(() =>
      mod.movePlanInProcess({
        mainDir: repo.dir,
        planId: '7431',
        target: 'archive',
        flags: DELIVERED,
        takeSnapshot: () => snap,
        claimStatus: { held: false },
      }),
    );
    repo.g('remote', 'set-url', 'origin', originUrl);
    assert.equal(originTree(repo), before, 'neither the archive nor the release published');
    const res = runMovePlan(repo.dir, ['7431', 'archive', ...DELIVERED], repo.movePlan);
    assert.equal(res.code, 0, res.stderr);
    assert.equal((res.stdout.match(/released 7432/g) || []).length, 1, 'reported once');
    const tree = originTree(repo);
    assert.equal((tree.match(/7432-Infra-nl-14-workspace\.md/g) || []).length, 1);
    assert.match(tree, /ready\/7432-Infra-nl-14-workspace\.md/);
  } finally {
    repo.cleanup();
  }
});

test('8072 A2: a sibling moving 7432 first forces a recompute; the archive then releases nobody', async () => {
  const repo = makeNlRepo();
  try {
    const mod = await import(pathToFileURL(repo.movePlan).href);
    const { readPlanSnapshotForWrite } = await import(
      pathToFileURL(join(repo.dir, 'scripts', 'coord', 'plan-store-ref.mjs')).href
    );
    const boardSources = {};
    const stale = readPlanSnapshotForWrite(repo.dir, { boardSources });
    // The sibling: 7432 re-filed by hand after the stale snapshot was taken.
    const sib = runMovePlan(repo.dir, ['7432', 'ready'], repo.movePlan);
    assert.equal(sib.code, 0, sib.stderr);
    const logged = [];
    const realLog = console.log;
    console.log = (...a) => logged.push(a.join(' '));
    try {
      mod.movePlanInProcess({
        mainDir: repo.dir,
        planId: '7431',
        target: 'archive',
        flags: DELIVERED,
        takeSnapshot: () => stale,
        boardSources,
        claimStatus: { held: false },
      });
    } finally {
      console.log = realLog;
    }
    assert.ok(!logged.some((l) => /released 7432/.test(l)), logged.join('\n'));
    const tree = originTree(repo);
    assert.match(tree, /archive\/7431-Biz-nl-buy-domain\.md/);
    assert.equal((tree.match(/7432-Infra-nl-14-workspace\.md/g) || []).length, 1);
    assert.match(tree, /ready\/7432-Infra-nl-14-workspace\.md/);
  } finally {
    repo.cleanup();
  }
});

// ── plan 8300: a hand archive names how the plan ended ─────────────────────────────────────────
const OUTCOME_SWITCHES = [
  '--delivered',
  '--not-built',
  '--folded-into <id>',
  '--mail-closeout-verified',
];

test('8300 A1: an archive with no, two or an unexplained outcome exits 2 and publishes nothing', () => {
  const repo = makeNlRepo({ open7428: true });
  try {
    const before = originTree(repo);
    const tip = repo.g('rev-parse', 'origin/master');
    for (const extra of [
      [],
      ['--archive-note', 'x'],
      ['--delivered', '--not-built', '--archive-note', 'x'],
      ['--delivered', '--folded-into', '7428', '--archive-note', 'x'],
      ['--delivered', '--mail-closeout-verified', '--archive-note', 'x'],
      ['--delivered'],
      ['--not-built'],
      ['--folded-into', '7428'],
    ]) {
      for (const dry of [[], ['--dry']]) {
        const args = ['7431', 'archive', ...extra, ...dry];
        const res = runMovePlan(repo.dir, args, repo.movePlan);
        const label = `${args.join(' ')}\n${res.stdout}\n${res.stderr}`;
        assert.equal(res.code, 2, label);
        for (const s of OUTCOME_SWITCHES)
          assert.match(res.stderr, new RegExp(`^\\s+${s}\\s`, 'm'), label);
      }
    }
    for (const flag of ['--delivered', '--not-built']) {
      const res = runMovePlan(repo.dir, ['7431', 'ready', flag, '--dry'], repo.movePlan);
      assert.equal(res.code, 2, res.stderr);
      assert.match(res.stderr, new RegExp(`${flag} requires an archive target`));
    }
    assert.equal(originTree(repo), before);
    assert.equal(repo.g('rev-parse', 'origin/master'), tip, 'no refused call publishes');
  } finally {
    repo.cleanup();
  }
});

test('8300 A2: --not-built leaves the waiter in waiting-blocked/ and prints it', () => {
  const repo = makeNlRepo();
  try {
    const args = ['7431', 'archive', '--not-built', '--archive-note', 'dropped'];
    const before = originTree(repo);
    const dry = runMovePlan(repo.dir, [...args, '--dry'], repo.movePlan);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /\[dry\] rewrite body: Status → ⛔ CLOSED, not built,/);
    assert.match(
      dry.stdout,
      /\[dry\] move-plan: 7432-Infra-nl-14-workspace\.md still waits on 7431/,
    );
    assert.equal(originTree(repo), before, 'a preview publishes nothing');
    const res = runMovePlan(repo.dir, args, repo.movePlan);
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /^move-plan: 7432-Infra-nl-14-workspace\.md still waits on 7431/m);
    assert.doesNotMatch(res.stdout, /released/);
    assert.match(originTree(repo), /waiting-blocked\/7432-Infra-nl-14-workspace\.md/);
    const body = repo.g('show', `origin/master:${P}/archive/7431-Biz-nl-buy-domain.md`);
    assert.match(
      body,
      /^\*\*Status:\*\* ⛔ CLOSED, not built \(see archiveNote\) — archived \d{4}-\d{2}-\d{2} \(move-plan\)\.$/m,
    );
  } finally {
    repo.cleanup();
  }
});

test('8300 A2: --folded-into an open plan releases nobody and writes the folded line', () => {
  const repo = makeNlRepo();
  try {
    const target = `${P}/ready/7440-Infra-target.md`;
    writeFileSync(join(repo.dir, target), NL_SPECCED('7440-Infra-target'));
    repo.g('add', '-A');
    repo.g('commit', '-qm', 'seed fold target');
    repo.g('push', '-q', 'origin', 'master');
    const res = runMovePlan(
      repo.dir,
      ['7431', 'archive', '--folded-into', '7440', '--archive-note', 'taken over'],
      repo.movePlan,
    );
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /released|still waits/);
    assert.match(originTree(repo), /waiting-blocked\/7432-Infra-nl-14-workspace\.md/);
    const body = repo.g('show', `origin/master:${P}/archive/7431-Biz-nl-buy-domain.md`);
    assert.match(
      body,
      /^\*\*Status:\*\* 🗄️ FOLDED into plan 7440, not built \(see archiveNote\) — /m,
    );
    assert.match(body, /^foldedInto: "7440"$/m);
  } finally {
    repo.cleanup();
  }
});

// ── plan 8072 A4: the hand-archive promoter routes through every release gate ──────────────────
// archivePromotionChanges is called in process over an in-memory tree; the mainDir is a plain
// folder with only a coord config, so origin is unreadable (the branch-sync failure case).
const A4P = 'docs/superpowers/plans';
const A4_DONE = '---\n---\n\n**Status:** ✅ COMPLETED — archived 2026-12-17 (move-plan).\n';
const A4_WAITER = ({
  fm = '',
  cost = '> 💰 **Cost forecast:** $0 — fixture.',
  line = 'plan 7431',
  tail = '',
} = {}) =>
  [
    '---',
    'summary: a waiter',
    'stage: specced',
    'specReview: abc123def456',
    'specReviewBy: fable-5.1/medium',
    'blockedBy: ["[[7431-Biz-nl-buy-domain]]"]',
    'blockedReason: "plan 7431"',
    'blockedSince: 2026-12-05',
    fm.trimEnd(),
    '---',
    '',
    sw('> 🟩 **SEED-WRITE: no**'),
    cost,
    '',
    '**Status:** ⏸ WAITING-BLOCKED',
    '',
    `**Blocked-by:** ${line}`,
    '',
    tail,
  ]
    .filter((l, i) => !(i === 8 && l === ''))
    .join('\n');
function a4Run(waiterBase, waiterBody, extra = {}) {
  const files = {
    [`${A4P}/archive/7431-Biz-nl-buy-domain.md`]: A4_DONE,
    [`${A4P}/waiting-blocked/${waiterBase}`]: waiterBody,
    ...extra,
  };
  const io = {
    list: (dir = '', { recursive = false } = {}) =>
      Object.keys(files).filter(
        (p) => p.startsWith(`${dir}/`) && (recursive || !p.slice(dir.length + 1).includes('/')),
      ),
    read: (p) => files[p] ?? null,
  };
  const mainDir = mkdtempSync(join(tmpdir(), 'a4-archive-'));
  writeFileSync(
    join(mainDir, 'coord.config.json'),
    JSON.stringify({ operatorSpendCeilingUsd: 100 }),
  );
  try {
    return archivePromotionChanges(
      mainDir,
      io,
      { planCategories: { evidenceGated: ['Pipe', 'DQ', 'App', 'UI'] } },
      {},
      { archivedId: '7431', date: '2026-12-17' },
    );
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
}
const a4Lane = (r, base) => {
  const dest = Object.keys(r.changes).find((p) => p.endsWith(`/${base}`) && r.changes[p] !== null);
  return dest ? dest.split('/').slice(-2)[0] : 'waiting-blocked';
};

for (const { label, base = '7432-Infra-nl-14.md', body, lane, check, extra } of [
  {
    label: 'a clean specced waiter → ready/, adoptBranch kept when origin is unreadable',
    body: A4_WAITER({ fm: 'adoptBranch: worktree-7432-Infra-nl-14' }),
    lane: 'ready',
    check: (text) => {
      assert.match(text, /unblocked-by: 7431 @ hand-archive/);
      assert.match(text, /^adoptBranch: worktree-7432-Infra-nl-14$/m);
      assert.doesNotMatch(text, /^blocked(?:By|Reason|Since):/m);
      assert.doesNotMatch(text, /^\*\*Blocked-by:\*\*/m);
    },
  },
  {
    label: 'an unspecced stub → pending-approval/',
    body: A4_WAITER().replace(
      'stage: specced\nspecReview: abc123def456\nspecReviewBy: fable-5.1/medium',
      'stage: stub',
    ),
    lane: 'pending-approval',
    check: (text) =>
      assert.match(
        text,
        /CLEARED 2026-12-17 — last plan-blocker 7431 archived; awaiting spec-pass/,
      ),
  },
  {
    label: 'a missing cost banner → waiting-operator/',
    body: A4_WAITER({ cost: '' }),
    lane: 'waiting-operator',
    check: (text) => assert.match(text, /^unblock: /m),
  },
  {
    label: 'a latent product finding → waiting-operator/ (evidence floor)',
    base: '7433-DQ-nl-latent.md',
    body: A4_WAITER({ fm: 'evidence: latent' }),
    lane: 'waiting-operator',
  },
  {
    label: 'an open grill question → waiting-operator/',
    body: A4_WAITER({
      tail: '## Grill questions\n\n1. [axis: policy] Which mailbox?\n   Recommended: the shared one.\n',
    }),
    lane: 'waiting-operator',
    check: (text) => assert.match(text, /^unblock: decision$/m),
  },
  {
    label: "a 6-yes cloud stamp waits for the operator's yes",
    body: A4_WAITER({ fm: 'cloudExec: false\ncloudExecRubric: [6-yes]' }),
    lane: 'waiting-operator',
    check: (text) => assert.match(text, /\[axis: hold\]/),
  },
  {
    label: 'a cloud plan over the spend ceiling → waiting-operator/ under money',
    body: A4_WAITER({
      fm: 'cloudExec: true',
      cost: '> 💰 **Cost forecast:** Cash $500 · Claude $0 — fixture.',
    }),
    lane: 'waiting-operator',
    check: (text) => assert.match(text, /\[axis: money\]/),
  },
  {
    label: '8627: a solely undelivered blocker leaves the waiter where it is',
    body: A4_WAITER({ line: 'plans 7431 and 7420' }),
    extra: {
      [`${A4P}/archive/7420-Infra-nl-10.md`]: `---\nmergedSha: "${'a'.repeat(40)}"\narchivedAt: 2026-12-04\ndelivery: not-delivered\n---\n\n**Status:** ✅ COMPLETED — archived 2026-12-04 (done-worktree).\n`,
    },
    lane: 'waiting-blocked',
  },
  {
    label: 'an undelivered blocker with no land evidence stays too',
    body: A4_WAITER({ line: 'plans 7431 and 7420' }),
    extra: {
      [`${A4P}/archive/7420-Infra-nl-10.md`]:
        '---\ndelivery: unverified\n---\n\n**Status:** ✅ COMPLETED — archived 2026-12-04 (done-worktree).\n',
    },
    lane: 'waiting-blocked',
  },
]) {
  test(`8072 A4: hand archive — ${label}`, () => {
    const r = a4Run(base, body, extra);
    assert.equal(a4Lane(r, base), lane, JSON.stringify({ lines: r.lines, warnings: r.warnings }));
    if (lane !== 'waiting-blocked') {
      assert.equal(r.changes[`${A4P}/waiting-blocked/${base}`], null, 'the old path leaves');
      assert.equal(r.lines.filter((l) => /released/.test(l)).length, 1);
    } else {
      // 8627: nothing is written, and the plan is named with the command that releases it.
      assert.deepEqual(r.changes, {});
      assert.ok(
        r.warnings.some((w) =>
          w.includes('node scripts/done-worktree.mjs --correct-delivery 7420 --report'),
        ),
        r.warnings.join('\n'),
      );
    }
    // 8627: every park for the operator carries the three lines.
    if (lane === 'waiting-operator')
      assert.deepEqual(missingWhyLines(r.changes[`${A4P}/${lane}/${base}`]), []);
    if (check) check(r.changes[`${A4P}/${lane}/${base}`]);
  });
}

// ── plan 8131: the archive guard of the mail-request close-out phase ───────────────────────────
const MAIL_RECEIPT = `'{"sha":"${'a'.repeat(40)}","branch":"worktree-050-Infra-foo","landedAt":"2026-12-21T10:00:00.000Z"}'`;
const MAIL_CLOSEOUT_BODY = SPECCED_BODY.replace(
  'specReviewBy: fable-5.1/medium\n',
  `specReviewBy: fable-5.1/medium\nmailRequests: m-1\nphase: mail-closeout\nmergeReceipt: ${MAIL_RECEIPT}\n`,
);

test('plan 8131: a mail-closeout plan archives only with --mail-closeout-verified', () => {
  const repo = makeIsolatedRepo({ startFolder: 'ready', body: MAIL_CLOSEOUT_BODY });
  try {
    const tree = () => repo.g('ls-tree', '-r', '--name-only', 'origin/master');
    // A plain hand archive (an abandonment) and a fold are both refused: neither proves delivery.
    const hand = runMovePlan(
      repo.dir,
      ['050', 'archive', '--delivered', '--archive-note', 'abandoned by hand'],
      repo.movePlan,
    );
    assert.notEqual(hand.code, 0, `${hand.stdout}\n${hand.stderr}`);
    assert.match(hand.stderr, /mail-closeout phase[\s\S]*project mail close-out command/);
    const fold = runMovePlan(
      repo.dir,
      ['050', 'archive', '--folded-into', '060', '--mail-closeout-verified', '--dry'],
      repo.movePlan,
    );
    assert.equal(fold.code, 2);
    assert.match(fold.stderr, /cannot combine with --folded-into/);
    const offArchive = runMovePlan(
      repo.dir,
      ['050', 'ready', '--mail-closeout-verified', '--dry'],
      repo.movePlan,
    );
    assert.equal(offArchive.code, 2);
    assert.match(offArchive.stderr, /--mail-closeout-verified requires an archive target/);
    repo.g('fetch', '-q', 'origin', 'master');
    assert.match(tree(), /ready\/050-Infra-foo\.md/, 'still open in ready/');
    // The verified archive (only the project mail close-out command passes it) goes through, with its note.
    const ok = runMovePlan(
      repo.dir,
      [
        '050',
        'archive',
        '--mail-closeout-verified',
        '--archive-note',
        'Mail request closed: change live, confirmation sent.',
      ],
      repo.movePlan,
    );
    assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    const body = repo.g('show', 'origin/master:docs/superpowers/plans/archive/050-Infra-foo.md');
    assert.match(body, /^archiveNote: .*Mail request closed/m);
    assert.match(body, /^mergeReceipt: /m, 'the receipt rides into the archive');
  } finally {
    repo.cleanup();
  }
});

test('plan 8131: --mail-closeout-verified is refused on a plan not in the phase (no general override)', () => {
  const repo = makeIsolatedRepo({ startFolder: 'ready', body: SPECCED_BODY });
  try {
    const res = runMovePlan(
      repo.dir,
      ['050', 'archive', '--mail-closeout-verified', '--archive-note', 'x'],
      repo.movePlan,
    );
    assert.notEqual(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /applies only to a plan in the mail-closeout phase/);
  } finally {
    repo.cleanup();
  }
});

test('plan 8131: the waiting-operator park and the return to ready/ keep phase and mergeReceipt', () => {
  const repo = makeIsolatedRepo({ startFolder: 'ready', body: MAIL_CLOSEOUT_BODY });
  try {
    const park = runMovePlan(
      repo.dir,
      [
        '050',
        'waiting-operator',
        '--blocked-by',
        '[axis: manual] Only the confirmation send (or a waiver) remains for mail request m-1.',
        '--unblock',
        'manual',
        '--operator-park',
        'mail-request close-out: each send needs its own operator yes (plan 8131)',
      ],
      repo.movePlan,
    );
    assert.equal(park.code, 0, `${park.stdout}\n${park.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    let body = repo.g(
      'show',
      'origin/master:docs/superpowers/plans/waiting-operator/050-Infra-foo.md',
    );
    assert.match(body, /^phase: mail-closeout$/m);
    assert.match(
      body,
      new RegExp(`^mergeReceipt: ${MAIL_RECEIPT.replace(/[{}"[\]]/g, '\\$&')}$`, 'm'),
    );
    assert.match(body, /^unblock: manual$/m);
    const back = runMovePlan(repo.dir, ['050', 'ready'], repo.movePlan);
    assert.equal(back.code, 0, `${back.stdout}\n${back.stderr}`);
    repo.g('fetch', '-q', 'origin', 'master');
    body = repo.g('show', 'origin/master:docs/superpowers/plans/ready/050-Infra-foo.md');
    assert.match(body, /^phase: mail-closeout$/m);
    assert.match(body, /^mergeReceipt: /m);
    assert.match(body, /^mailRequests: m-1$/m);
  } finally {
    repo.cleanup();
  }
});

test('plan 8131: a mail-closeout plan cannot move to in-progress/ or another lane', () => {
  const repo = makeIsolatedRepo({ startFolder: 'ready', body: MAIL_CLOSEOUT_BODY });
  try {
    const res = runMovePlan(repo.dir, ['050', 'in-progress', '--dry'], repo.movePlan);
    assert.notEqual(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /mail-closeout phase[\s\S]*project mail close-out command/);
    const parked = runMovePlan(repo.dir, ['050', 'parked', '--dry'], repo.movePlan);
    assert.notEqual(parked.code, 0, `${parked.stdout}\n${parked.stderr}`);
    assert.match(parked.stderr, /mail-closeout phase/);
  } finally {
    repo.cleanup();
  }
});
