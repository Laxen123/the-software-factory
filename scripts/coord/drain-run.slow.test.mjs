// Plan 5687: these cases are deliberately not push-paired because of their cost; they run in the daily full-suite pass.
// New test file justification: isolate slow fixture-repo cases that the paired file cannot host within its 60-second push budget.
// scripts/coord/drain-run.test.mjs — unit tests for the drain driver's deterministic
// core (plan 231 Phase 2). Pure functions only; the claude -p spawn + git ops
// are exercised via the dry-run runner in the live smoke, not here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFrontmatterScalar } from './build-index-lib.mjs';
// plan 3960 cluster-2/3 review fixes: a REAL isolated repo (a fresh module graph, same
// precedent as the plan-3960 T3 test) is the only way to prove a coord.config.json VALUE
// actually reaches drain-run.mjs's config-derived constants — this test file's own
// already-imported module is vetapp's own unconfigured instance.
import { spawnSync } from 'node:child_process';
// plan 3961 T3.1b fix-now: a bare Windows path (e.g. under a non-C: drive scratch/worktree
// root) embedded as an
import { pathToFileURL } from 'node:url';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parkCostPausePlan, parkLandSeamPlan, quarantineBlockedToOperator } from './drain-run.mjs';
import { importPlanStore, readPlanSnapshot } from './plan-store-ref.mjs';
import { readCloudHandbacks, lastCloudHandbackReason } from './cloud-land-lib.mjs';

import {
  sw,
  runDrain,
  P,
  scriptedOracle,
  ok,
  makeCoordLabelRepo,
  boardWith,
  makeCoordRepo,
  SCRIPTS_DIR_FOR_TEST,
} from '../test-helpers/drain-run-fixtures.mjs';

// plan 3960 review fix (finding 22): buildClaimPlanCell used to hardcode the literal
// `in-progress/<slug>.md` cell text even though claimPlan (drain-run.mjs) moves the file to the
// CONFIGURED IN_PROGRESS_FOLDER — a `lanes.inProgress` rename (e.g. to `active`) made claimPlan
// move the file to `active/<slug>.md` while this cell kept naming `in-progress/<slug>.md`,
// deterministically writing a nonexistent path into the board's Plan/claim cell. Proven with a
// REAL isolated repo (a fresh module graph, per this file's own cluster-2 precedent above) whose
// coord.config.json renames the lane — this test file's own already-imported buildClaimPlanCell
// is vetapp's own unconfigured instance and would trivially pass without proving anything.
test('buildClaimPlanCell: a configured lanes.inProgress rename is what the cell actually names (review fix)', () => {
  const repo = makeCoordLabelRepo();
  try {
    writeFileSync(
      join(repo.dir, 'coord.config.json'),
      JSON.stringify({ lanes: { inProgress: 'active' } }),
    );
    // A real probe SCRIPT FILE (not `-e`) — see the cluster-2 test above for why: drain-run.mjs's
    // own CLI main is guarded by a `process.argv[1] === import.meta.url` self-invocation check.
    const probePath = join(repo.dir, 'probe.mjs');
    const drainRunUrl = pathToFileURL(repo.toolPath('drain-run.mjs')).href;
    writeFileSync(
      probePath,
      [
        `import { buildClaimPlanCell } from ${JSON.stringify(drainRunUrl)};`,
        "const cell = buildClaimPlanCell({ slug: '9700-Infra-x', seedWrite: 'no' }, 'h');",
        'process.stdout.write(JSON.stringify({',
        "  namesConfiguredFolder: cell.includes('`active/9700-Infra-x.md`'),",
        "  namesOldFolder: cell.includes('in-progress/9700-Infra-x.md'),",
        '}));',
      ].join('\n'),
    );
    const probe = spawnSync(process.execPath, [probePath], { cwd: repo.dir, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    const result = JSON.parse(probe.stdout.trim());
    assert.equal(result.namesConfiguredFolder, true);
    assert.equal(result.namesOldFolder, false);
  } finally {
    repo.cleanup();
  }
});

// ── plan 629: park-path wiring (Task 2 status stamp + Task 4 board PAUSED) ──
// parkToWaitingOperator / resumeInProgressLandSeam shell out to git+board, so assert
// the wiring at the source level (the pure stamps are unit-tested in plan-body-state).

// A real claim on the fixture's origin, the shape claim-plan writes (one claim commit on the
// plan's claim ref). Returns the claim sha.
async function pushFixtureClaim(s, planId) {
  const { buildClaimMessage } = await import('./claim-plan-lib.mjs');
  const { claimRef } = await import('./coord-refs.mjs');
  const sha = s
    .g(
      'commit-tree',
      s.g('rev-parse', 'HEAD^{tree}').trim(),
      '-m',
      buildClaimMessage({
        planId,
        sessionUuid: 'fixture',
        host: 'fixture',
        iso: '2020-01-01T00:00:00Z',
      }),
    )
    .trim();
  s.g('update-ref', claimRef(planId), sha);
  s.g('push', '-q', 'origin', claimRef(planId));
  return sha;
}

// plan 5741 task 4 (S24): the pause is a `state` event on the plan's CLAIM (ref-lease
// pauseClaimIfActive), no longer the board row's State cell.
test('plan 629 Task 2/4: parking stamps Status and pauses the plan claim', async () => {
  const { readLease, claimState } = await import('./ref-lease.mjs');
  const slug = '2358-Coord-status-and-pause';
  const from = `docs/superpowers/plans/ready/${slug}.md`;
  const to = `docs/superpowers/plans/waiting-operator/${slug}.md`;
  const s = makeCoordRepo({
    [from]: sw(
      '---\nsummary: park fixture\n---\n\n> 🟩 **SEED-WRITE: NO** — coordination only.\n\n# 2358\n',
    ),
    'handoff-board.md': boardWith(slug, `\`ready/${slug}.md\``, '🔄 ACTIVE'),
  });
  try {
    const sha = await pushFixtureClaim(s, '2358');
    assert.equal(claimState(readLease(s.dir, '2358')), 'ACTIVE', 'precondition: an ACTIVE claim');
    parkCostPausePlan(s.dir, SCRIPTS_DIR_FOR_TEST, { slug }, '2026-10-28', 'cost');
    s.g('fetch', '-q', 'origin', 'master');
    assert.match(s.g('show', `origin/master:${to}`), /\*\*Status:\*\*.*WAITING/);
    const board = s.g('show', 'origin/master:handoff-board.md');
    assert.ok(board.includes(`waiting-operator/${slug}.md`), 'the row is repathed');
    const lease = readLease(s.dir, '2358');
    assert.equal(claimState(lease), 'PAUSED', 'the park paused the plan claim');
    assert.equal(lease.sha, sha, 'on the same claim (an event, not a new holder)');
  } finally {
    s.cleanup();
  }
});

test('fix (finding 7f22d1): parkCostPausePlan names the amount and the ceiling for a genuine over-ceiling pause', () => {
  const readyRel = 'docs/superpowers/plans/ready/2358-Coord-overceil.md';
  const waitingRel = 'docs/superpowers/plans/waiting-operator/2358-Coord-overceil.md';
  const s = makeCoordRepo({ [readyRel]: "---\nsummary: 'x'\n---\n\n# 2358\n" });
  try {
    parkCostPausePlan(
      s.dir,
      SCRIPTS_DIR_FOR_TEST,
      { slug: '2358-Coord-overceil' },
      '2026-07-26',
      'declares $120, over the $100 ceiling',
    );
    s.g('fetch', '-q', 'origin', 'master');
    const committed = s.g('show', `origin/master:${waitingRel}`);
    assert.match(committed, /\$120/);
    assert.match(committed, /\$100/);
  } finally {
    s.cleanup();
  }
});

// plan 2500 hygiene item 6: parkCostPausePlan was the only one of the four structurally
// identical "outside the gate's blast radius" park helpers with a test at this level.
// Table-driven so all four are pinned the same way the fixed test above pins
// parkCostPausePlan, without four near-duplicate test bodies.
const PARK_HELPER_CASES = [
  {
    name: 'parkCostPausePlan',
    fromSubfolder: 'ready',
    run: (s, slug) => parkCostPausePlan(s.dir, SCRIPTS_DIR_FOR_TEST, { slug }, '2026-07-26'),
  },
  {
    name: 'parkLandSeamPlan',
    fromSubfolder: 'in-progress',
    run: (s, slug) =>
      parkLandSeamPlan(s.dir, SCRIPTS_DIR_FOR_TEST, { slug }, '2026-07-26', 'FIXTURE_SEAM', 'x'),
  },
  {
    name: 'quarantineBlockedToOperator',
    fromSubfolder: 'in-progress',
    run: (s, slug) =>
      quarantineBlockedToOperator(s.dir, SCRIPTS_DIR_FOR_TEST, { slug }, '2026-07-26', null),
  },
];

for (const { name, fromSubfolder, run } of PARK_HELPER_CASES) {
  test(`2500: ${name} parks a plan carrying a LIVE Blocked-by without ever entering the gate`, () => {
    const slug = '2358-Coord-x';
    const fromRel = `docs/superpowers/plans/${fromSubfolder}/${slug}.md`;
    const waitingRel = `docs/superpowers/plans/waiting-operator/${slug}.md`;
    const s = makeCoordRepo({
      [fromRel]: `---\nsummary: 'x'\n---\n\n# 2358\n\n**Blocked-by:** plan 2357 — must land first.\n`,
      'docs/superpowers/plans/ready/2357-Coord-blocker.md': "---\nsummary: 'y'\n---\n\n# 2357\n",
    });
    try {
      run(s, slug);
      assert.equal(
        existsSync(join(s.dir, waitingRel)),
        true,
        `${name} must actually move the file to waiting-operator/`,
      );
      assert.equal(existsSync(join(s.dir, fromRel)), false, `and leave ${fromSubfolder}/`);
    } finally {
      s.cleanup();
    }
  });
}

// Fix round 1 (finding G, keys 818ed3/34aae6): quarantineBlockedToOperator, parkLandSeamPlan, and
// parkBoardLintPlan build their Blocked-by text with no `[axis: …]` marker while bypassing the
// move-plan.mjs CLI gate entirely (a direct git write) — coherent only if the text itself carries
// the marker for downstream tooling (/unblock-lane) to classify. Exercises the REAL insertion
// path: `cfg.seedLane` true (so parkToWaitingOperator's Blocked-by insertion fires) and NO
// pre-existing Blocked-by line in the fixture body (so its own template text is what lands),
// unlike the 2500 table above whose fixture already carries a live Blocked-by and never reaches
// the insertion branch at all.
const AXIS_PARK_CASES = [
  {
    name: 'quarantineBlockedToOperator',
    fromSubfolder: 'in-progress',
    run: (s, slug) =>
      quarantineBlockedToOperator(s.dir, SCRIPTS_DIR_FOR_TEST, { slug }, '2026-07-26', null),
  },
  {
    name: 'parkLandSeamPlan',
    fromSubfolder: 'in-progress',
    run: (s, slug) =>
      parkLandSeamPlan(s.dir, SCRIPTS_DIR_FOR_TEST, { slug }, '2026-07-26', 'FIXTURE_SEAM', 'x'),
  },
];

for (const { name, fromSubfolder, run } of AXIS_PARK_CASES) {
  test(`fix round 1 (finding G): ${name}'s Blocked-by carries an [axis: …] marker`, () => {
    const slug = '2358-Coord-z';
    const fromRel = `docs/superpowers/plans/${fromSubfolder}/${slug}.md`;
    const waitingRel = `docs/superpowers/plans/waiting-operator/${slug}.md`;
    const s = makeCoordRepo({
      [fromRel]: sw(
        "---\nsummary: 'x'\n---\n\n> 🟩 **SEED-WRITE: NO** — no seed touched.\n\n# 2358\n",
      ),
    });
    try {
      writeFileSync(
        join(s.dir, 'coord.config.json'),
        JSON.stringify({ seedShardDir: 'backend/src/data/seed' }),
      );
      run(s, slug);
      s.g('fetch', '-q', 'origin', 'master');
      const committed = s.g('show', `origin/master:${waitingRel}`);
      assert.match(committed, /\*\*Blocked-by:\*\* `?\[axis: [a-z-]+\]`?/, name);
    } finally {
      s.cleanup();
    }
  });
}

// Fix round 3 (item 11): quarantinePlan (the gate-failure park) is a private, unexported helper
// — asserted at the source level like the other parkToWaitingOperator-internals tests above,
// since it shells out to git/board and the WIRING (the blockedBy text it builds) is the property
// under test. Its text carried NO `[axis: …]` marker, unlike the three exported park helpers
// (finding G above) — which meant BOTH the park's own Blocked-by line AND the recovery command
// parkToWaitingOperator prints on a failed move (it interpolates this SAME string) were refused
// by move-plan.mjs's own assertBlockedByAxisTagOk gate, since both reuse the one `blockedBy` value.

// Fix round 3 (item 12) preserved a stale existing Blocked-by line's TEXT, only splicing this
// park's own tag onto its front — superseded by the post-S1 review finding below (ce8ec7): the
// parked body must state the CURRENT park reason, not an old one with a fresh tag glued on.
// parkToWaitingOperator now REPLACES the whole line whenever one already exists. Reuses
// PARK_HELPER_CASES' own fixture (a LIVE, untagged Blocked-by) to prove it.
for (const { name, fromSubfolder, run } of PARK_HELPER_CASES) {
  test(`fix (finding ce8ec7): ${name} REPLACES an existing untagged Blocked-by line with THIS park's own reason and axis`, () => {
    const slug = '2358-Coord-w';
    const fromRel = `docs/superpowers/plans/${fromSubfolder}/${slug}.md`;
    const waitingRel = `docs/superpowers/plans/waiting-operator/${slug}.md`;
    const s = makeCoordRepo({
      [fromRel]: `---\nsummary: 'x'\n---\n\n# 2358\n\n**Blocked-by:** plan 2357 — must land first.\n`,
      'docs/superpowers/plans/ready/2357-Coord-blocker.md': "---\nsummary: 'y'\n---\n\n# 2357\n",
    });
    try {
      run(s, slug);
      s.g('fetch', '-q', 'origin', 'master');
      const committed = s.g('show', `origin/master:${waitingRel}`);
      assert.match(committed, /\*\*Blocked-by:\*\*.*\[axis: [a-z0-9-]+\]/, name);
      // the OLD reason must be GONE — the current park's own reason is what's shown, never a
      // stale one from a different, earlier blocker.
      assert.doesNotMatch(committed, /must land first/, name);
    } finally {
      s.cleanup();
    }
  });
}

// Review fix (findings 866415/11f9ab/7c83d6): presence-only validation — an EXISTING marker that
// IS shaped like `[axis: …]` (so the old AXIS_TAG_PRESENT_RX presence check treated it as "fine")
// but names a bogus tag, or an axis wrong for this park's lane, used to be preserved untouched.
// Now that every re-park REPLACES the whole line (finding ce8ec7's fix), a bogus/wrong-lane
// existing marker can no longer survive either — proven directly rather than inferred from the
// ce8ec7 case above, since AXIS_TAG_PRESENT_RX's "presence" bar (which the fix deletes) was only
// ever a problem for a line that DID look tagged.
for (const { name, fromSubfolder, run } of PARK_HELPER_CASES) {
  test(`fix (findings 866415/11f9ab/7c83d6): ${name} REPLACES an existing BOGUS-tagged Blocked-by line, not just an untagged one`, () => {
    const slug = '2358-Coord-bogus';
    const fromRel = `docs/superpowers/plans/${fromSubfolder}/${slug}.md`;
    const waitingRel = `docs/superpowers/plans/waiting-operator/${slug}.md`;
    const s = makeCoordRepo({
      [fromRel]: `---\nsummary: 'x'\n---\n\n# 2358\n\n**Blocked-by:** \`[axis: bogus]\` stale unrelated reason.\n`,
    });
    try {
      run(s, slug);
      s.g('fetch', '-q', 'origin', 'master');
      const committed = s.g('show', `origin/master:${waitingRel}`);
      assert.doesNotMatch(committed, /axis: bogus/, name);
      assert.doesNotMatch(committed, /stale unrelated reason/, name);
      assert.match(committed, /\*\*Blocked-by:\*\*.*\[axis: [a-z0-9-]+\]/, name);
    } finally {
      s.cleanup();
    }
  });
}

// The end-to-end park path, not just the pure helper: a real park through quarantineBlockedToOperator
// against a body with NO H1 and NO banner must leave the plan's YAML frontmatter parseable/intact.
test('R2-1: a real park that INSERTS a Blocked-by line into a body with no H1/banner preserves the YAML summary and body', () => {
  const slug = '2358-Coord-nofm-anchor';
  const fromRel = `docs/superpowers/plans/in-progress/${slug}.md`;
  const waitingRel = `docs/superpowers/plans/waiting-operator/${slug}.md`;
  const originalFrontmatter = "---\nsummary: 'plan 4069 R2-1 fixture'\n---\n";
  const s = makeCoordRepo({
    [fromRel]: `${originalFrontmatter}\nJust body prose with no heading and no Blocked-by line at all.\n`,
  });
  try {
    quarantineBlockedToOperator(s.dir, SCRIPTS_DIR_FOR_TEST, { slug }, '2026-07-26', null);
    s.g('fetch', '-q', 'origin', 'master');
    const committed = s.g('show', `origin/master:${waitingRel}`);
    const fmMatch = committed.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(
      fmMatch,
      'the frontmatter fence must still parse — a corrupted park loses it entirely',
    );
    assert.equal(
      readFrontmatterScalar(committed, 'summary'),
      'plan 4069 R2-1 fixture',
      'the original summary value survives publication inside the fence',
    );
    assert.equal(readFrontmatterScalar(committed, 'unblock'), 'manual');
    assert.doesNotMatch(
      fmMatch[1],
      /Blocked-by/,
      'the Blocked-by line must never land INSIDE the frontmatter fence',
    );
    assert.match(
      committed.slice(fmMatch[0].length),
      /\*\*Blocked-by:\*\*/,
      'the Blocked-by line is present in the body, after the fence',
    );
    assert.match(
      committed.slice(fmMatch[0].length),
      /^Just body prose with no heading and no Blocked-by line at all\.$/m,
      'the original body prose survives the insertion',
    );
  } finally {
    s.cleanup();
  }
});

// Review fix (finding 88908f): the detector only matched the exactly-bolded `**Blocked-by:**`
// form — an unbolded `Blocked-by: …` or blockquoted `> **Blocked-by:** …` line (both sanctioned,
// corpus-attested forms per plan-body-state.mjs's own BLOCKED_RX) went undetected, so the
// insertion branch ran ANYWAY and produced a SECOND Blocked-by-shaped line rather than replacing
// the first.
for (const { name, fromSubfolder, run } of PARK_HELPER_CASES) {
  test(`fix (finding 88908f): ${name} detects an UNBOLDED existing Blocked-by line and replaces it (never duplicates)`, () => {
    const slug = '2358-Coord-unbold';
    const fromRel = `docs/superpowers/plans/${fromSubfolder}/${slug}.md`;
    const waitingRel = `docs/superpowers/plans/waiting-operator/${slug}.md`;
    const s = makeCoordRepo({
      [fromRel]: `---\nsummary: 'x'\n---\n\n# 2358\n\nBlocked-by: plan 2357 — must land first.\n`,
      'docs/superpowers/plans/ready/2357-Coord-blocker.md': "---\nsummary: 'y'\n---\n\n# 2357\n",
    });
    try {
      run(s, slug);
      s.g('fetch', '-q', 'origin', 'master');
      const committed = s.g('show', `origin/master:${waitingRel}`);
      const blockedByCount = (committed.match(/Blocked-by/g) || []).length;
      assert.equal(blockedByCount, 1, `${name}: exactly one Blocked-by line, never a duplicate`);
      assert.match(committed, /\*\*Blocked-by:\*\*.*\[axis: [a-z0-9-]+\]/, name);
    } finally {
      s.cleanup();
    }
  });
}

test('fix (finding 969306): quarantineBlockedToOperator (axis: manual) stamps unblock: manual when the field is absent', () => {
  const fromRel = 'docs/superpowers/plans/in-progress/2358-Coord-unblock2.md';
  const waitingRel = 'docs/superpowers/plans/waiting-operator/2358-Coord-unblock2.md';
  const s = makeCoordRepo({
    [fromRel]: "---\nsummary: 'x'\n---\n\n# 2358\n",
  });
  try {
    quarantineBlockedToOperator(
      s.dir,
      SCRIPTS_DIR_FOR_TEST,
      { slug: '2358-Coord-unblock2' },
      '2026-07-26',
      null,
    );
    s.g('fetch', '-q', 'origin', 'master');
    const committed = s.g('show', `origin/master:${waitingRel}`);
    assert.match(committed, /^unblock:\s*manual\s*$/m);
  } finally {
    s.cleanup();
  }
});

// plan 5741 task 4 (S19/S24): the land-blocked resume no longer writes the board row; it pauses
// the plan's claim after its publish (the old PAUSED intent stamp on the row is gone).
test('claim intent: drain land-blocked resume pauses the plan claim, not the board row', async () => {
  const { buildClaimMessage } = await import('./claim-plan-lib.mjs');
  const { claimRef } = await import('./coord-refs.mjs');
  const { readLease, claimState } = await import('./ref-lease.mjs');
  const slug = '5449-Direct-Pause';
  const planPath = `docs/superpowers/plans/in-progress/${slug}.md`;
  const boardPath = 'docs/handoff/board.md';
  const s = makeCoordRepo({
    'coord.config.json': JSON.stringify({ handoffDir: 'docs/handoff' }),
    [planPath]: sw('---\nstage: specced\n---\n# Direct pause\n'),
    [boardPath]: boardWith(slug, `\`in-progress/${slug}.md\``, '🔄 ACTIVE'),
  });
  try {
    const sha = s
      .g(
        'commit-tree',
        s.g('rev-parse', 'HEAD^{tree}').trim(),
        '-m',
        buildClaimMessage({
          planId: '5449',
          sessionUuid: 'fixture',
          host: 'fixture',
          iso: '2020-01-01T00:00:00Z',
        }),
      )
      .trim();
    s.g('update-ref', claimRef('5449'), sha);
    s.g('push', '-q', 'origin', claimRef('5449'));
    importPlanStore(s.dir, { ready: true });
    const result = await runDrain({
      phase: 3,
      mainDir: s.dir,
      scriptsDir: SCRIPTS_DIR_FOR_TEST,
      oracle: scriptedOracle([{ ...P(slug), path: planPath }]),
      claim: () => {},
      runner: ok(),
      land: async () => ({ code: 14, stdout: 'HANDOFF:DEPLOY_FAILED\n{}' }),
      isBranchMerged: () => true,
      finishLand: async () => ({ code: 16, stdout: 'HANDOFF:PROMOTE_AMBIGUOUS\n{}' }),
      quarantine: () => {},
      persist: () => {},
    });
    assert.equal(result.state.lands_parked[0].disposition, 'resume');
    const snapshot = readPlanSnapshot(s.dir);
    assert.doesNotMatch(snapshot.io.read(boardPath), /intent-claim/, 'no row intent stamp');
    assert.match(snapshot.io.read(planPath), /RESUME-NEEDED/);
    const lease = readLease(s.dir, '5449');
    assert.equal(claimState(lease), 'PAUSED', 'the plan claim is paused');
    assert.equal(lease.sha, sha, 'on the claim the drain judged');
  } finally {
    s.cleanup();
  }
});

test('F4: land-blocked resume publishes without a raw metadata row', async (t) => {
  // This isolated origin has its own fixture owner, independent of native host IDs.
  const priorOwner = process.env.COORD_SESSION_ID;
  process.env.COORD_SESSION_ID = 'fixture';
  t.after(() => {
    if (priorOwner === undefined) delete process.env.COORD_SESSION_ID;
    else process.env.COORD_SESSION_ID = priorOwner;
  });
  const { buildClaimMessage } = await import('./claim-plan-lib.mjs');
  const { claimRef } = await import('./coord-refs.mjs');
  const slug = '5449-Direct-Pause';
  const planPath = `docs/superpowers/plans/in-progress/${slug}.md`;
  const boardPath = 'docs/handoff/board.md';
  const s = makeCoordRepo({
    'coord.config.json': JSON.stringify({ handoffDir: 'docs/handoff' }),
    [planPath]: sw('---\nstage: specced\n---\n# Direct pause\n'),
    [boardPath]: boardWith('unrelated', '`ready/999-Other.md`', '🔄 ACTIVE'),
  });
  try {
    const sha = s
      .g(
        'commit-tree',
        s.g('rev-parse', 'HEAD^{tree}').trim(),
        '-m',
        buildClaimMessage({
          planId: '5449',
          sessionUuid: 'fixture',
          host: 'fixture',
          iso: '2020-01-01T00:00:00Z',
        }),
      )
      .trim();
    s.g('update-ref', claimRef('5449'), sha);
    s.g('push', '-q', 'origin', claimRef('5449'));
    importPlanStore(s.dir, { ready: true });
    const { updatePlanStoreManifest } = await import('./plan-store-ref.mjs');
    updatePlanStoreManifest(s.dir, {
      ready: true,
      phase2Complete: true,
      evidence: { fixture: true },
    });
    const result = await runDrain({
      phase: 3,
      mainDir: s.dir,
      scriptsDir: SCRIPTS_DIR_FOR_TEST,
      oracle: scriptedOracle([{ ...P(slug), path: planPath }]),
      claim: () => {},
      runner: ok(),
      land: async () => ({ code: 14, stdout: 'HANDOFF:DEPLOY_FAILED\n{}' }),
      isBranchMerged: () => true,
      finishLand: async () => ({ code: 16, stdout: 'HANDOFF:PROMOTE_AMBIGUOUS\n{}' }),
      quarantine: () => {},
      persist: () => {},
    });
    assert.equal(result.state.lands_parked[0].disposition, 'resume');
    const snapshot = readPlanSnapshot(s.dir);
    assert.doesNotMatch(snapshot.io.read(boardPath), /5449-Direct-Pause/);
    assert.match(snapshot.io.read(planPath), /RESUME-NEEDED/);
  } finally {
    s.cleanup();
  }
});

for (const remote of ['true', 'false']) {
  test(`5529: operator-checkpoint park cloud=${remote} writes a line only in the cloud and never counts`, () => {
    const slug = '2358-Coord-handback';
    const fromRel = `docs/superpowers/plans/in-progress/${slug}.md`;
    const waitingRel = `docs/superpowers/plans/waiting-operator/${slug}.md`;
    const s = makeCoordRepo({ [fromRel]: "---\nsummary: 'x'\ncloudHandbacks: 1\n---\n\n# 2358\n" });
    const previous = process.env.CLAUDE_CODE_REMOTE;
    const previousId = process.env.COORD_SESSION_ID;
    try {
      process.env.CLAUDE_CODE_REMOTE = remote;
      process.env.COORD_SESSION_ID = '5529-cloud-park';
      quarantineBlockedToOperator(s.dir, SCRIPTS_DIR_FOR_TEST, { slug }, '2026-10-30', 'abc1234');
      s.g('fetch', '-q', 'origin', 'master');
      const body = s.g('show', `origin/master:${waitingRel}`);
      assert.equal(readCloudHandbacks(body), 1); // plan 8457 D1: a park is a wait
      if (remote === 'true') {
        assert.match(
          lastCloudHandbackReason(body),
          /operator approval — blocked at the plan's own operator checkpoint/,
        );
        assert.match(lastCloudHandbackReason(body), /abc1234/);
        assert.match(body, /waiting-operator\/ —/);
      } else assert.equal(lastCloudHandbackReason(body), null);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_REMOTE;
      else process.env.CLAUDE_CODE_REMOTE = previous;
      if (previousId === undefined) delete process.env.COORD_SESSION_ID;
      else process.env.COORD_SESSION_ID = previousId;
      s.cleanup();
    }
  });
}

for (const remoteSession of ['5529-remote-fallback', undefined]) {
  test(`5529: session-id conflict does not abort a cloud park (remote label=${remoteSession ?? 'unknown'})`, () => {
    const slug = '2358-Coord-handback';
    const fromRel = `docs/superpowers/plans/in-progress/${slug}.md`;
    const waitingRel = `docs/superpowers/plans/waiting-operator/${slug}.md`;
    const s = makeCoordRepo({ [fromRel]: "---\nsummary: 'x'\ncloudHandbacks: 1\n---\n\n# 2358\n" });
    const overrides = {
      CLAUDE_CODE_REMOTE: 'true',
      COORD_SESSION_ID: undefined,
      CLAUDE_CODE_SESSION_ID: '5529-claude',
      CODEX_SESSION_ID: '5529-codex',
      CODEX_THREAD_ID: '5529-codex-thread',
      GROK_SESSION_ID: undefined,
      CLAUDE_CODE_REMOTE_SESSION_ID: remoteSession,
    };
    const previous = Object.fromEntries(
      Object.keys(overrides).map((key) => [key, process.env[key]]),
    );
    try {
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      quarantineBlockedToOperator(s.dir, SCRIPTS_DIR_FOR_TEST, { slug }, '2026-10-30', 'abc1234');
      s.g('fetch', '-q', 'origin', 'master');
      const body = s.g('show', `origin/master:${waitingRel}`);
      assert.equal(readCloudHandbacks(body), 1);
      assert.match(body, new RegExp(` ${remoteSession ?? 'unknown'} waiting-operator/ —`));
      assert.equal(s.g('ls-tree', 'origin/master', '--', fromRel), '');
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      s.cleanup();
    }
  });
}
