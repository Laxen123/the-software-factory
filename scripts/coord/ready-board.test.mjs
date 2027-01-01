// scripts/ready-board.test.mjs (plan 2524)
//
// Cases use injected oracle/stamp/claim inputs. The store warning also reads Git config from
// a throwaway repo. That is the whole point of extracting this out of the `/cloud-eligibility` heredoc: the
// classification rules that were hand-patched three times in production are now pinned here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanGitEnv } from '../test-helpers/clean-git-env.mjs';
import { makeIsolatedRepo, seedPlanStore } from '../test-helpers/isolated-plan-repo.mjs';
import { dispWidth } from './box-table.mjs';
import { scrubGitRepoSelectors } from './child-env.mjs';
import { readPlanStamps } from './read-plan-stamps.mjs';
import { publishToRef } from './coord-git.mjs';
import { buildClaimMessage } from './claim-plan-lib.mjs';
import { writeDrainStatus } from './drain-status.mjs';
import { initialQueueDoc } from './landing-queue-lib.mjs';
import { QUEUE_DOC_NAME, QUEUE_REF } from './landing-queue-ref.mjs';
import { planIoOf, readPlanSnapshot, updatePlanStoreManifest } from './plan-store-ref.mjs'; // front-door-ok: plan 5518 prescribes flipping the retired-view manifest in fixtures.
import {
  idOf,
  titleOf,
  stripTitle,
  laneOf,
  shortCode,
  cloudCell,
  buildBoard,
  renderReadyBoard,
  runOracle,
  readClaims,
  loadStamps,
  BOARD_RUN_LANE,
  LANE_LABEL,
  laneLabelFor,
  priorityGlyphFor,
  priorityWeightFor,
  laneRankFor,
  originHeaderLine,
  fuseBrowserTier,
  gatherOracleRuns,
  loadBoardInputs,
  storeWarningLine,
  keptPacksLine,
  main,
  batchSlugByMember,
  landOnlyRows,
  renderLandOnly,
  loadLandOnlyPlans,
} from './ready-board.mjs';

scrubGitRepoSelectors();

const stamp = (o = {}) => ({
  stage: 'specced',
  execModel: 'claude',
  cloudExec: 'true',
  cloudEnv: null,
  loop: null,
  // plan 2520: `priority` is the one stamp whose ABSENCE is not null — the ruled vocabulary's
  // default IS `medium`, so that is what an unstamped plan actually reaches this board as. The
  // fixture matches reality rather than an impossible `null`.
  priority: 'medium',
  folder: 'ready',
  ...o,
});

test('5448: equal code snapshots still report unequal plan authorities and full plan SHA disagreement', () => {
  const base = { originSha: 'code123456', planSource: 'plans', planSha: 'abcdefg111' };
  const changed = { ...base, planSha: 'abcdefg222' };
  assert.match(
    originHeaderLine({ claude: base, claudeBrowser: changed }),
    /plans: plans @ abcdefg.*plan snapshots differ/,
  );
  assert.match(
    originHeaderLine({ claude: base, claudeBrowser: { ...base, planSource: 'legacy' } }),
    /plan snapshots differ/,
  );
  assert.doesNotMatch(originHeaderLine({ claude: base, claudeBrowser: base }), /snapshots differ/);
});

test('idOf pulls the leading plan id; junk slugs read null', () => {
  assert.equal(idOf('2383-Pipe-notes-carry'), '2383');
  assert.equal(idOf('batch-2026-07-26-thing'), null);
  assert.equal(idOf(undefined), null);
});

test('titleOf drops the id and the FABLE- prefix, keeps the category, truncates long slugs', () => {
  assert.equal(titleOf('2383-Pipe-notes-carry'), 'Pipe-notes-carry');
  assert.equal(titleOf('2404-FABLE-Pipe-consensus'), 'Pipe-consensus');
  const long = titleOf('2404-FABLE-Pipe-consensus-se-bundle-detector-reads-prose-prerequisites');
  assert.ok(long.endsWith('…'));
  assert.equal(dispWidth(long), 38);
});

// plan 3341 review (finding B, keys 7bd971/eab05a/873376/0df823/66b70b): stripTitle used to
// strip ONLY a hardcoded `^FABLE-`, so a SOL- plan's title rendered with the raw marker still
// in it (`102-SOL-DQ-alpha` → title `SOL-DQ-alpha` instead of `DQ-alpha`).
test('stripTitle/titleOf also drop a SOL- lane-marker segment, same as FABLE-', () => {
  assert.equal(stripTitle('102-SOL-DQ-alpha'), 'DQ-alpha');
  assert.equal(titleOf('3341-SOL-Infra-sol-executor-lane'), 'Infra-sol-executor-lane');
});

test('laneOf reads execModel from the plan file, falling back to the run only when unstamped', () => {
  const stamps = { 100: stamp({ execModel: 'sol' }), 101: stamp() };
  assert.equal(laneOf('100', stamps, 'claude'), 'sol');
  assert.equal(laneOf('101', stamps, 'claude'), 'claude');
  // A plan with no stamps entry raced out of ready/ mid-run: fall back to the run it came from.
  assert.equal(laneOf('999', stamps, 'claude'), 'claude');
});

// plan 3341: laneOf resolves through the shared fail-closed table instead of a lane binary — a
// `sol` plan reports its own lane, and a genuinely unrecognized value degrades to its raw string
// rather than crashing the whole board.
test('laneOf: sol resolves to its own lane; a genuinely unrecognized value degrades, never throws', () => {
  const stamps = { 102: stamp({ execModel: 'sol' }), 103: stamp({ execModel: 'bogus-lane' }) };
  assert.equal(laneOf('102', stamps, 'claude'), 'sol');
  assert.equal(laneOf('103', stamps, 'claude'), 'bogus-lane');
});

// plan 3341 review (finding C, key ba580c): LANE_LABEL used to be typed here as its own literal,
// independently of batches-view.mjs's own glyph map — same plan, two different colours depending
// on which board rendered it. Both now derive from EXEC_LANE_TABLE (claim-plan-lib.mjs): since
// plan 4551 that is 🟣 claude and 🔶 sol, and no legacy lane name is a label key.
test('LANE_LABEL is sourced from EXEC_LANE_TABLE — 🟣 claude and 🔶 sol, matching batches-view.mjs', () => {
  assert.deepEqual(LANE_LABEL, { claude: '🟣 claude', sol: '🔶 sol' });
  assert.equal(BOARD_RUN_LANE, 'claude');
});

// plan 3341 delta-review follow-up (key 1d63e3): `LANE_LABEL[lane]` used to be a bare index
// into a plain object literal (LANE_LABEL is built by Object.fromEntries, which always
// returns an Object.prototype-having object) — the exact class of bug resolveExecLane
// (claim-plan-lib.mjs) already closed one layer up, reopened one layer down. A row whose
// `lane` is a JS-prototype property name resolved through the prototype chain to a truthy,
// non-string "label" — the Object constructor FUNCTION itself — instead of falling through
// to an honest "unknown" render. laneOf's own catch path (see the "genuinely unrecognized
// value degrades" test above) is exactly how such a lane string reaches this board, so
// `execModel: constructor` is not a contrived input — resolveExecLane's own error message
// echoes the raw execModel value straight through, and this board's laneOf catch does too.
test('laneLabelFor: an own-property lane renders its label; a prototype-chain name renders as a clearly-marked unknown lane, never the inherited value', () => {
  assert.equal(laneLabelFor('claude'), '🟣 claude');
  assert.equal(laneLabelFor('sol'), '🔶 sol');
  for (const poison of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    const label = laneLabelFor(poison);
    assert.ok(
      typeof label === 'string' && label.includes(poison) && !/\[native code\]/.test(label),
      `laneLabelFor(${JSON.stringify(poison)}) leaked a prototype value: ${label}`,
    );
  }
});

test('priorityGlyphFor: a real tier renders its glyph; a prototype-chain name renders as a clearly-marked unknown value, never the inherited function', () => {
  assert.equal(priorityGlyphFor('high'), '⚡');
  assert.equal(priorityGlyphFor('low'), '↓');
  // `medium` is PRIORITY_DEFAULT and renders BLANK on purpose — an unmarked cell is the honest
  // "default priority" render (plan 2582). An absent stamp renders blank for the same reason.
  assert.equal(priorityGlyphFor('medium'), '');
  assert.equal(priorityGlyphFor(undefined), '');
  assert.equal(priorityGlyphFor(''), '');
  // The `?? ''` this replaced only caught null/undefined, so a prototype key resolved to a
  // FUNCTION (not nullish) and the fallback never fired — the Prio cell printed the function's
  // own source text.
  for (const poison of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    const glyph = priorityGlyphFor(poison);
    assert.ok(
      typeof glyph === 'string' && !/\[native code\]/.test(glyph) && !/function/.test(glyph),
      `priorityGlyphFor(${JSON.stringify(poison)}) leaked a prototype value: ${glyph}`,
    );
  }
});

// End-to-end: the SAME poisoned execModel, run through laneOf (the real caller-side path)
// and then through the Lane-column render, must never leak a prototype-chain value into the
// operator-facing board — pinning the bug at the boundary where it was actually observed
// (the rendered table cell), not just at laneLabelFor in isolation.
test('renderReadyBoard: a row whose lane is a prototype-chain name never prints "[native code]" in the Lane column', () => {
  const stamps = { 200: stamp({ execModel: 'constructor' }) };
  const board = buildBoard({
    claude: { eligible: [{ slug: '200-Infra-poisoned-lane' }], excluded: [] },
    stamps,
  });
  const rendered = renderReadyBoard(board);
  assert.ok(!/\[native code\]/.test(rendered), `board leaked a prototype value:\n${rendered}`);
  assert.match(rendered, /unknown lane \(constructor\)/);
});

// plan 3341 review round 2 (finding D, key 17f5cf): before this fix, a row whose `.lane` was a
// genuinely-unresolvable execModel string (laneOf's catch path) was counted in NONE of the named
// buckets, so `counts.total` could exceed their sum — the header could read "Ready plans: 1
// (claude 0 · sol 0) — …" for a board holding exactly one such row, which contradicts itself.
// `counts.other` closes the gap; the breakdown must always sum to total.
test('plan 3341 review round 2 (finding D, key 17f5cf): counts.other accounts for a malformed-lane row so the header never contradicts the total', () => {
  const stamps = { 200: stamp({ execModel: 'constructor' }) };
  const board = buildBoard({
    claude: { eligible: [{ slug: '200-Infra-poisoned-lane' }], excluded: [] },
    stamps,
  });
  assert.equal(board.counts.total, 1);
  assert.equal(board.counts.other, 1);
  assert.equal(
    board.counts.claude + board.counts.sol + board.counts.other,
    board.counts.total,
    'the breakdown must always sum to the total',
  );
  const out = renderReadyBoard(board);
  assert.match(
    out,
    /Ready plans: 1 \(claude 0 · sol 0 · other 1\) — 1 takeable by a cloud drain now\./,
  );
});

// plan 3341 delta-review follow-up: the sort comparator had the SAME bare-lookup shape as
// LANE_LABEL/PRIORITY_GLYPH, on the same two hand/oracle-derived fields, just in the sort path.
// `PRIORITY_SORT_WEIGHT[priority] ?? PRIORITY_SORT_WEIGHT[PRIORITY_DEFAULT]` looked safe for the
// same reason PRIORITY_GLYPH's did: a prototype-chain name resolves to a truthy FUNCTION, so `??`
// never fires and `weight - weight` becomes NaN instead of falling back to PRIORITY_DEFAULT's
// weight.
test("priorityWeightFor: a real tier weighs correctly; a prototype-chain name falls back to PRIORITY_DEFAULT's weight, never NaN", () => {
  assert.equal(priorityWeightFor('high'), 0);
  assert.equal(priorityWeightFor('medium'), 1);
  assert.equal(priorityWeightFor('low'), 2);
  const defaultWeight = priorityWeightFor('medium');
  for (const poison of [
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
    '__proto__',
    undefined,
  ]) {
    const weight = priorityWeightFor(poison);
    assert.equal(
      weight,
      defaultWeight,
      `priorityWeightFor(${JSON.stringify(poison)}) should fall back to PRIORITY_DEFAULT's weight`,
    );
    assert.equal(typeof weight, 'number');
  }
});

// Same shape, on the `lane` string a row carries (laneOf's own catch path can hand back any
// unresolved execModel verbatim) — a prototype-chain lane must sort last (weight 9), never NaN.
test('laneRankFor: a real lane ranks correctly; a prototype-chain name falls back to 9, never NaN', () => {
  const table = { claude: 0, sol: 1 };
  assert.equal(laneRankFor(table, 'claude'), 0);
  assert.equal(laneRankFor(table, 'sol'), 1);
  for (const poison of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    assert.equal(
      laneRankFor(table, poison),
      9,
      `laneRankFor(table, ${JSON.stringify(poison)}) should fall back to 9`,
    );
  }
});

// End-to-end: buildBoard's sort must not throw or misorder when a row's priority AND lane are
// both prototype-chain names — pinning the bug at the boundary where NaN comparators would
// actually surface (Array#sort on the real row set), not just at the two helpers in isolation.
test('buildBoard: sorting never throws and stays stable when priority/lane are prototype-chain names', () => {
  const stamps = {
    300: stamp({ execModel: 'claude', priority: 'high' }),
    301: stamp({ execModel: 'constructor', priority: 'constructor' }),
    302: stamp({ execModel: 'claude', priority: 'low' }),
  };
  const board = buildBoard({
    claude: {
      eligible: [{ slug: '300-Infra-a' }, { slug: '301-Infra-poisoned' }, { slug: '302-Infra-b' }],
      excluded: [],
    },
    stamps,
  });
  assert.equal(board.rows.length, 3);
  // high (300) sorts first; the poisoned row (301, priority falls back to medium's weight)
  // and low (302) both sort after it, in a stable, deterministic order — never NaN-scrambled.
  assert.equal(board.rows[0].id, '300');
  assert.deepEqual(board.rows.map((r) => r.id).sort(), ['300', '301', '302']);
});

test('shortCode splits the cloud gate by WHY — unstamped needs a spec-pass, cloud-false is adjudicated', () => {
  assert.equal(shortCode({ exclude: 'cloud', cloudExec: 'unset' }), 'unstamped');
  assert.equal(shortCode({ exclude: 'cloud', cloudExec: null }), 'unstamped');
  assert.equal(shortCode({ exclude: 'cloud', cloudExec: 'false' }), 'cloud-false');
  assert.equal(shortCode({ exclude: 'blocked' }), 'blocked-by');
  assert.equal(shortCode({ exclude: 'stub' }), 'unspecced');
  assert.equal(shortCode({ exclude: 'operator' }), 'operator-gated');
  assert.equal(
    shortCode({ exclude: 'land-bounced' }),
    'land-bounced',
    'plan 4374: passes through as its own code',
  );
  assert.equal(shortCode({ exclude: null }), null);
});

test('shortCode passes an UNKNOWN oracle code through as itself, never a familiar label', () => {
  // A new gate must be visible as new. Collapsing it into a known code would misreport it.
  assert.equal(shortCode({ exclude: 'webkit-env' }), 'webkit-env');
  assert.equal(shortCode({ exclude: 'brand-new-gate' }), 'brand-new-gate');
});

// plan 4202: an undeclared-provenance refusal gets its OWN cell, never folded into
// 'unspecced' (the bare-stub code) — the fix (re-run /spec-pass, stamp --provenance) is a
// different operator action from "no spec-pass ran at all".
test('shortCode: an oracle "provenance" exclude renders as its own "undeclared-provenance" code, never "unspecced" or ELIGIBLE (plan 4202)', () => {
  assert.equal(shortCode({ exclude: 'provenance' }), 'undeclared-provenance');
  assert.notEqual(shortCode({ exclude: 'provenance' }), 'unspecced');
  assert.equal(
    cloudCell({ eligible: false, code: shortCode({ exclude: 'provenance' }) }),
    '⛔ undeclared-provenance',
  );
});

// ── note 1: lane attribution (the 2026-07-19 misreport) ───────────────────────

test('note 1 (plan 4551): a claude plan blocked for cloudExec lands under CLAUDE, read from its stamp', () => {
  // The regression shape: the lane is read from the plan's own stamp, never inferred from exclude
  // codes or the run.
  const excluded = [{ slug: '2370-FABLE-Pipe-x', exclude: 'cloud', cloudExec: 'unset' }];
  const board = buildBoard({
    claude: { eligible: [], excluded },
    stamps: { 2370: stamp({ execModel: 'claude' }) },
  });
  assert.equal(board.rows.length, 1);
  assert.equal(board.rows[0].lane, 'claude');
  assert.equal(board.counts.claude, 1);
  assert.equal(board.counts.sol, 0);
  assert.equal('fable' in board.counts, false, 'no retired lane bucket');
  assert.equal('sonnet' in board.counts, false, 'no retired lane bucket');
});

test('plan 5390: a retired sonnet stamp renders as an unknown lane and counts under other', () => {
  const board = buildBoard({
    claude: { eligible: [{ slug: '10-Infra-a' }], excluded: [] },
    stamps: { 10: stamp({ execModel: 'sonnet' }) },
  });
  assert.equal(board.rows[0].lane, 'sonnet');
  assert.equal(board.counts.total, 1);
  assert.equal(board.counts.claude, 0);
  assert.equal(board.counts.sol, 0);
  assert.equal(board.counts.other, 1);
  const out = renderReadyBoard(board);
  assert.ok(out.includes('❓ unknown lane (sonnet)'));
  assert.match(out, /Ready plans: 1 \(claude 0 · sol 0 · other 1\)/);
});

test('note 1: a lane-neutral other-lane exclude (plan 4551) renders as its own block, never dropped', () => {
  // The two-lane board dropped the old cross-lane codes as noise. With one pool there is no other
  // run to defer to, so any exclude code — including `other-lane` — must stay visible.
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [{ slug: '2402-Infra-x', exclude: 'other-lane', reason: 'r' }],
    },
    stamps: { 2402: stamp() },
  });
  assert.equal(board.rows.length, 1);
  assert.equal(cloudCell(board.rows[0]), '⛔ other-lane');
});

// ── plan 3341, reversed at the LANE axis by plan 3461: `sol` has no native oracle run (no
// `--lane sol`); a `sol` plan rides the claude run. It is ELIGIBLE there today, but can still be
// excluded by its own environment axis (e.g. `sol-env-trusted` on trusted cloud, permanent).

test('plan 3341/3461: a sol plan excluded on its own env axis renders exactly once, under its own lane', () => {
  const LONG_REASON =
    'execModel: sol — Full-egress cloud codex transport is UNPROVEN (not yet refused-for-cause, ' +
    "just untested): whether codex exec's hook-driven context injection actually fires inside a " +
    'full-egress sandbox is unverified; run that probe, then flip SOL_FULL_EGRESS_CLOUD_SUPPORTED';
  const excluded = [
    { slug: '3341-SOL-Infra-x', exclude: 'sol-env-full-unproven', reason: LONG_REASON },
  ];
  const board = buildBoard({
    claude: { eligible: [], excluded },
    stamps: { 3341: stamp({ execModel: 'sol' }) },
  });
  assert.equal(board.rows.length, 1, 'rendered exactly once');
  assert.equal(board.rows[0].lane, 'sol');
  assert.equal(board.rows[0].code, 'sol-env-full-unproven');
  assert.equal(cloudCell(board.rows[0]), '⛔ sol-env-full-unproven');
  assert.equal(board.counts.sol, 1);
  assert.equal(board.counts.takeable, 0, 'excluded — not takeable, but present and visible');
  // the footnote carries the oracle's reason in full — never shortened, matching every other
  // exclude code's footnote treatment.
  const out = renderReadyBoard(board);
  assert.ok(out.includes(LONG_REASON), 'footnote must carry the full reason string, unshortened');
});

// plan 3461 made `sol` drain-claimable and lane-agnostic: a `sol` plan rides the claude run on
// LOCAL and full-egress cloud, so an all-sol pool is fully takeable.
test('plan 3461: an all-sol pool renders as fully takeable, not 0 takeable — sol is drain-claimable now', () => {
  const board = buildBoard({
    claude: { eligible: [{ slug: '3341-SOL-Infra-x' }], excluded: [] },
    stamps: { 3341: stamp({ execModel: 'sol' }) },
  });
  assert.equal(board.rows.length, 1);
  assert.equal(board.rows[0].lane, 'sol');
  assert.equal(board.rows[0].eligible, true);
  const out = renderReadyBoard(board);
  assert.doesNotMatch(out, /ready\/ is empty/);
  assert.match(out, /Ready plans: 1 \(claude 0 · sol 1\) — 1 takeable by a cloud drain now\./);
});

// A sol plan CAN still render as 0-takeable — when its own environment axis excludes it (trusted
// cloud, permanent) — but that is an environment fact, not a lane refusal. The board must still
// say "N ready, 0 takeable" plainly, never fall through to the "(ready/ is empty.)" message.
test('plan 3341/3461: a sol pool excluded on its env axis (trusted cloud) still renders as N ready / 0 takeable, never as "ready/ is empty"', () => {
  const excluded = [{ slug: '3341-SOL-Infra-x', exclude: 'sol-env-trusted', reason: 'r' }];
  const board = buildBoard({
    claude: { eligible: [], excluded },
    stamps: { 3341: stamp({ execModel: 'sol' }) },
  });
  const out = renderReadyBoard(board);
  assert.doesNotMatch(out, /ready\/ is empty/);
  assert.match(out, /Ready plans: 1 \(claude 0 · sol 1\) — 0 takeable by a cloud drain now\./);
});

// Each of the oracle's sol-lane exclude codes (queue-drain.mjs, plan 3341) passes through
// shortCode unchanged, per the file's existing "unknown code passed through as itself"
// convention — no special-casing needed, and none was added, so a further code needs no new
// branch here either.
test('plan 3341: the sol-lane exclude codes render as written, no garbage/blank cell', () => {
  for (const code of ['sol', 'sol-env-trusted', 'sol-env-full-unproven', 'exec-lane-malformed']) {
    assert.equal(shortCode({ exclude: code }), code);
  }
});

// ── note 3: claims ────────────────────────────────────────────────────────────

test('note 3: a claimed eligible plan renders CLAIMED and is NOT counted takeable', () => {
  const board = buildBoard({
    claude: { eligible: [{ slug: '2481-Infra-x' }, { slug: '2482-Infra-y' }], excluded: [] },
    stamps: { 2481: stamp(), 2482: stamp() },
    claimed: new Set(['2481']),
  });
  const claimedRow = board.rows.find((r) => r.id === '2481');
  assert.equal(cloudCell(claimedRow), '🔒 CLAIMED');
  assert.equal(cloudCell(board.rows.find((r) => r.id === '2482')), '✅ ELIGIBLE');
  assert.equal(board.counts.takeable, 1, 'claimed rows are not takeable now');
});

test('note 3: CLAIMED wins over an exclude code — a held plan’s cloud verdict is moot', () => {
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [{ slug: '2468-Coord-x', exclude: 'cloud', cloudExec: 'false', reason: 'r' }],
    },
    stamps: { 2468: stamp({ cloudExec: 'false' }) },
    claimed: new Set(['2468']),
  });
  assert.equal(cloudCell(board.rows[0]), '🔒 CLAIMED');
});

// ── note 5: batch holds — a runnable train is takeable, a withheld one is not (plan 2643) ────

// The oracle's real hold wording (batchHoldReason, batch-paths.mjs). Kept verbatim so the
// via-train footnote is asserted to carry the actual instruction an operator acts on, not a
// paraphrase this test invented.
const holdReason = (slug) =>
  `member of runnable batch "${slug}" (status: proposed, gate: null) — take the whole train ` +
  'via `claim-plan.mjs batch`, or override with --override-batch-solo "<note>"';

test('note 5: (a) a member of a RUNNABLE batch renders 🚃 via-train and COUNTS as takeable', () => {
  // The misreport: ⛔ everywhere else on this board means "a cloud drain cannot take this", but
  // the drain's batch check MUST take a runnable train — ahead of `.next`. Only the SOLO claim is
  // held, which is also why these ids are absent from `eligible[]` (the plan-2459 hold).
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        { slug: '2634-Pipe-a', exclude: 'batch', reason: holdReason('batch-2026-07-30-tandvard') },
        { slug: '2637-Pipe-b', exclude: 'batch', reason: holdReason('batch-2026-07-30-tandvard') },
      ],
      runnableBatches: [{ slug: 'batch-2026-07-30-tandvard', members: ['2634', '2637'] }],
    },
    stamps: { 2634: stamp(), 2637: stamp() },
  });
  assert.equal(cloudCell(board.rows.find((r) => r.id === '2634')), '🚃 via-train');
  assert.equal(cloudCell(board.rows.find((r) => r.id === '2637')), '🚃 via-train');
  assert.equal(board.counts.takeable, 2, 'a runnable train’s members are takeable NOW');
  assert.equal(board.rows[0].viaTrain, 'batch-2026-07-30-tandvard', 'row names its train');
});

test('note 5: (b) a batch-held member whose train is NOT runnable keeps ⛔ batch and is not takeable', () => {
  // The train was withheld this run (a member not cloud-eligible here, blocked under the hold,
  // or held by another batch) — `runnableBatches` is empty, so the hold IS a real block.
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        { slug: '2634-Pipe-a', exclude: 'batch', reason: holdReason('batch-2026-07-30-tandvard') },
      ],
      runnableBatches: [],
      skippedBatches: [{ slug: 'batch-2026-07-30-tandvard', reason: 'not every member …' }],
    },
    stamps: { 2634: stamp() },
  });
  assert.equal(cloudCell(board.rows[0]), '⛔ batch');
  assert.equal(board.rows[0].viaTrain, null);
  assert.equal(board.counts.takeable, 0, 'a withheld train is not on offer');
});

test('note 5: (c) a CLAIMED member of a runnable batch renders 🔒 — claim beats both verdicts', () => {
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        { slug: '2634-Pipe-a', exclude: 'batch', reason: holdReason('batch-2026-07-30-tandvard') },
      ],
      runnableBatches: [{ slug: 'batch-2026-07-30-tandvard', members: ['2634'] }],
    },
    stamps: { 2634: stamp() },
    claimed: new Set(['2634']),
  });
  assert.equal(cloudCell(board.rows[0]), '🔒 CLAIMED');
  assert.equal(board.counts.takeable, 0, 'someone already holds it');
});

test('note 5: the via-train footnote keeps the oracle’s verbatim reason under a 🚃, never a ⛔', () => {
  // The "take the whole train via claim-plan.mjs batch" instruction is the actionable half of the
  // hold text — it must survive the re-glyphing, and must not be filed under a blocked marker.
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        { slug: '2634-Pipe-a', exclude: 'batch', reason: holdReason('batch-2026-07-30-tandvard') },
        { slug: '2637-Pipe-b', exclude: 'batch', reason: holdReason('batch-2026-07-30-tandvard') },
      ],
      runnableBatches: [{ slug: 'batch-2026-07-30-tandvard', members: ['2634', '2637'] }],
    },
    stamps: { 2634: stamp(), 2637: stamp() },
  });
  const out = renderReadyBoard(board);
  assert.match(out, /🚃 via-train \(2634, 2637\) — member of runnable batch/);
  assert.match(out, /take the whole train via `claim-plan\.mjs batch`/);
  assert.doesNotMatch(out, /⛔ (batch|via-train) \(/, 'no blocked footnote block for these rows');
});

test('note 5: a runnable and a withheld train side by side get their own footnote blocks', () => {
  // Both carry exclude `batch`; only the glyph and the embedded slug separate them. Keying the
  // footnote on the glyph as well as the reason keeps them two blocks even if the oracle's
  // wording ever stopped embedding the slug.
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        { slug: '10-A-a', exclude: 'batch', reason: holdReason('batch-runnable') },
        { slug: '20-B-b', exclude: 'batch', reason: holdReason('batch-withheld') },
      ],
      runnableBatches: [{ slug: 'batch-runnable', members: ['10'] }],
    },
    stamps: { 10: stamp(), 20: stamp() },
  });
  const out = renderReadyBoard(board);
  assert.match(out, /🚃 via-train \(10\) — member of runnable batch "batch-runnable"/);
  assert.match(out, /⛔ batch \(20\) — member of runnable batch "batch-withheld"/);
  assert.equal(board.counts.takeable, 1, 'only the runnable train counts');
});

test('note 5 (plan 4551): a train with two claude members is ONE claude-lane train, both via-train', () => {
  // With one claude lane, any claude-lane plans may share a train; the run's own runnableBatches
  // is the only thing that makes a member via-train.
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        { slug: '10-A-a', exclude: 'batch', reason: holdReason('batch-mixed-train') },
        { slug: '20-FABLE-B-b', exclude: 'batch', reason: holdReason('batch-mixed-train') },
      ],
      runnableBatches: [{ slug: 'batch-mixed-train', members: ['10', '20'] }],
    },
    stamps: { 10: stamp({ execModel: 'claude' }), 20: stamp({ execModel: 'claude' }) },
  });
  assert.equal(cloudCell(board.rows.find((r) => r.id === '10')), '🚃 via-train');
  assert.equal(cloudCell(board.rows.find((r) => r.id === '20')), '🚃 via-train');
  assert.deepEqual(
    board.rows.map((r) => r.lane),
    ['claude', 'claude'],
  );
  assert.equal(board.counts.takeable, 2);
});

test('note 5: only the `batch` code can become 🚃 — another exclude in a runnable train stays ⛔', () => {
  // Defensive pin. A member excluded by a gate ABOVE the batch gate withholds its whole train, so
  // the oracle can never emit this combination today; the assertion keeps a future oracle change
  // from silently re-glyphing an unrelated block.
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [{ slug: '10-A-a', exclude: 'cloud', cloudExec: 'false', reason: 'local-only' }],
      runnableBatches: [{ slug: 'batch-x', members: ['10'] }],
    },
    stamps: { 10: stamp({ cloudExec: 'false' }) },
  });
  assert.equal(cloudCell(board.rows[0]), '⛔ cloud-false');
  assert.equal(board.counts.takeable, 0);
});

test('note 5: an oracle payload with no runnableBatches key at all is handled, never a crash', () => {
  // Every pre-2643 fixture in this file omits the key, and a sibling/older oracle may too.
  const board = buildBoard({
    claude: { eligible: [], excluded: [{ slug: '10-A-a', exclude: 'batch', reason: 'held' }] },
    stamps: { 10: stamp() },
  });
  assert.equal(cloudCell(board.rows[0]), '⛔ batch');
  assert.equal(board.counts.takeable, 0);
});

test('note 5: box alignment holds with a 🚃 via-train cell present', () => {
  const board = buildBoard({
    claude: {
      eligible: [{ slug: '20-B-b' }],
      excluded: [{ slug: '10-A-a', exclude: 'batch', reason: holdReason('batch-x') }],
      runnableBatches: [{ slug: 'batch-x', members: ['10'] }],
    },
    stamps: { 10: stamp(), 20: stamp() },
  });
  const out = renderReadyBoard(board);
  const box = out.split('\n').filter((l) => /^[┌│├└]/.test(l));
  const widths = new Set(box.map((l) => dispWidth(l)));
  assert.equal(widths.size, 1, `box not aligned with a 🚃 row present: widths ${[...widths]}`);
  assert.match(out, /Ready plans: 2 \(claude 2 · sol 0\) — 2 takeable/);
});

// ── plan 4532: the drain-start seed mutex is gone, and with it the oracle's third bucket and the
// board's `⏸` hold glyph. A 🟥 plan the oracle now reports ELIGIBLE while another 🟥 plan lands
// renders as an ordinary takeable row, and nothing on the board ever renders the pause glyph. ──

test('plan 4532: a 🟥 plan the oracle reports eligible during an in-flight land renders ✅ ELIGIBLE, and the board never prints the retired ⏸ hold', () => {
  const board = buildBoard({
    claude: { eligible: [{ slug: '3397-DQ-dk-stage4-x' }], excluded: [] },
    stamps: { 3397: stamp() },
  });
  assert.equal(board.rows.length, 1);
  assert.equal(cloudCell(board.rows[0]), '✅ ELIGIBLE');
  assert.equal(board.counts.takeable, 1);
  const out = renderReadyBoard(board);
  assert.doesNotMatch(out, /⏸/);
});

// The count pin from plan 3438 (the 2026-08-24 regression where an un-ingested oracle bucket
// silently vanished 3 real ready/ plans): every plan id the oracle run mentions in ANY of its
// buckets (eligible, excluded) must render as exactly one row. A future extra bucket added
// upstream fails THIS assertion instead of silently vanishing a plan.
test('plan 3438: rendered row count equals the number of DISTINCT plan ids across every bucket of the run', () => {
  const claude = {
    eligible: [{ slug: '100-Infra-a' }, { slug: '300-Infra-c' }, { slug: '200-FABLE-Pipe-b' }],
    excluded: [{ slug: '400-FABLE-Pipe-d', exclude: 'stub', reason: 'r' }],
  };
  const stamps = {
    100: stamp(),
    200: stamp({ execModel: 'claude' }),
    300: stamp(),
    400: stamp({ execModel: 'claude' }),
  };
  const distinctIds = new Set([...claude.eligible, ...claude.excluded].map((e) => idOf(e.slug)));
  assert.equal(distinctIds.size, 4, 'sanity: fixture actually names 4 distinct ids');
  const board = buildBoard({ claude, stamps });
  assert.equal(board.rows.length, distinctIds.size);
  assert.deepEqual(board.rows.map((r) => r.id).sort(), [...distinctIds].sort());
});

// plan 4551: the header names every recognised lane, always — "claude N · sol N" — in
// EXEC_LANE_TABLE order; `other` only when present. Pinned via renderReadyBoard's counts input
// directly, exercising the render layer in isolation from buildBoard's ingest.
test('plan 4551: renderReadyBoard header always reads "claude N · sol N"', () => {
  const noSol = renderReadyBoard({
    rows: [{ id: '1', slug: '1-A-a', lane: 'claude', priority: 'medium', eligible: true }],
    footnotes: new Map(),
    counts: { total: 1, claude: 1, sol: 0, other: 0, takeable: 1 },
  });
  assert.match(noSol, /Ready plans: 1 \(claude 1 · sol 0\) — 1 takeable/);
  assert.match(noSol, /🟣 claude/);

  const withSol = renderReadyBoard({
    rows: [{ id: '2', slug: '2-SOL-A-a', lane: 'sol', priority: 'medium', eligible: true }],
    footnotes: new Map(),
    counts: { total: 1, claude: 0, sol: 1, other: 0, takeable: 1 },
  });
  assert.match(withSol, /Ready plans: 1 \(claude 0 · sol 1\) — 1 takeable/);
  assert.match(withSol, /🔶 sol/);
});

// ── note 2: the full-env tag ──────────────────────────────────────────────────

test('note 2: a cloudEnv: full plan is TAGGED, not blocked', () => {
  const board = buildBoard({
    claude: { eligible: [{ slug: '2131-Infra-x' }], excluded: [] },
    stamps: { 2131: stamp({ cloudEnv: 'full' }) },
  });
  assert.equal(cloudCell(board.rows[0]), '✅ ELIGIBLE (full)');
  assert.equal(board.counts.takeable, 1, 'full-env is provenance, not a block');
  assert.match(renderReadyBoard(board), /Full-egress runner/);
});

// ── note 2 (post-3823 revision): the browser-env fusion — a THIRD, lane-paired `--env browser`
// tier admits a `cloudEnv: browser` row the two `--env full` runs excluded purely on the env
// axis, tagged `(browser)` exactly like `(full)` (plan 3823 made the browser body the fleet
// default rather than a single-account exception). `fuseBrowserTier` is the pure admission-layer
// mechanism; the end-to-end `buildBoard` tests below pin it at the boundary an operator actually
// reads (the rendered cell and footnote), matching this file's own stated testing philosophy.

test('fuseBrowserTier: promotes a browser-env-excluded id the browser run also reports eligible', () => {
  const fullRes = {
    eligible: [{ slug: '100-Infra-a' }],
    excluded: [{ slug: '200-Infra-b', exclude: 'browser-env', reason: 'r' }],
  };
  const browserRes = { eligible: [{ slug: '200-Infra-b' }], excluded: [] };
  const fused = fuseBrowserTier(fullRes, browserRes);
  assert.deepEqual(
    fused.eligible.map((e) => e.slug),
    ['100-Infra-a', '200-Infra-b'],
  );
  assert.equal(fused.excluded.length, 0, 'the promoted id leaves the excluded bucket entirely');
});

// review round 4 (finding 54b09a): the two oracle calls are independently timed, so the SAME plan
// can reach this fusion under two spellings of its id if a rename lands between them. `idOf` keeps
// whatever padding the basename carried; `canonicalPlanId` — the oracle's own normalizer, and what
// the batch map keys on — strips it. Keying the browser buckets one way and the batch map the other
// meant a padded/unpadded pair hashed to two keys and the browser verdict was silently not found.
test('fuseBrowserTier (round 4): a browser-env candidate matches its browser verdict across zero-padding differences in the two snapshots', () => {
  const promoted = fuseBrowserTier(
    { eligible: [], excluded: [{ slug: '007-Infra-b', exclude: 'browser-env', reason: 'r' }] },
    { eligible: [{ slug: '7-Infra-b' }], excluded: [] },
  );
  assert.deepEqual(
    promoted.eligible.map((e) => e.slug),
    ['007-Infra-b'],
    'promotion keeps the FULL run’s own slug — only the matching key is canonicalized',
  );
  assert.equal(promoted.excluded.length, 0);

  const adopted = fuseBrowserTier(
    { eligible: [], excluded: [{ slug: '7-Infra-b', exclude: 'browser-env', reason: 'r' }] },
    {
      eligible: [],
      excluded: [{ slug: '0007-Infra-b', exclude: 'batch', reason: 'held by batch-x' }],
      runnableBatches: [{ slug: 'batch-x', members: ['07'] }],
    },
  );
  assert.deepEqual(
    adopted.excluded.map((e) => e.exclude),
    ['batch'],
    'the browser run’s later-evaluated verdict is adopted despite the padding difference',
  );
  assert.deepEqual(
    adopted.runnableBatches.map((b) => b.slug),
    ['batch-x'],
    'and the batch backing that adoption is carried through, keyed the same way',
  );
});

test('fuseBrowserTier: an exclude code OTHER than browser-env is never promoted, even if the id happens to appear in the browser run’s eligible[]', () => {
  const fullRes = {
    eligible: [],
    excluded: [{ slug: '200-Infra-b', exclude: 'blocked', reason: 'blocked-by: 100' }],
  };
  // Defensive fixture: the real oracle could never actually produce this shape (a gate ABOVE the
  // env check already excluded the row, so the env-only browser run agrees on `blocked` too) —
  // pinned anyway so a future oracle change can’t silently widen promotion past the one code the
  // env axis owns.
  const browserRes = { eligible: [{ slug: '200-Infra-b' }], excluded: [] };
  const fused = fuseBrowserTier(fullRes, browserRes);
  assert.deepEqual(fused.excluded, fullRes.excluded, 'a non-env exclude reason is untouched');
  assert.equal(fused.eligible.length, 0);
});

// review round 2, finding #3: generalizes the old, narrower "browser-env or nothing" fusion —
// a `browser-env` candidate is the ONE row shape that never reached the LATER gates
// (blocked/operator/stub/batch) under `--env full` at all, because the env gate stopped it
// first (queue-drain's `parsePlanMeta` gate order: cloud → env → … → blocked-by/operator/stub →
// batch). Once the browser run admits it past env, whatever THAT pipeline finds for the
// same id is real, new information — adopted verbatim, never left under the stale env label.
test('fuseBrowserTier: a browser-env-excluded id the browser run excludes for a DIFFERENT, later-evaluated reason adopts that entry verbatim — never the stale browser-env label', () => {
  const fullRes = {
    eligible: [],
    excluded: [{ slug: '200-Infra-b', exclude: 'browser-env', reason: 'needs Chromium' }],
  };
  const browserRes = {
    eligible: [],
    excluded: [{ slug: '200-Infra-b', exclude: 'blocked', reason: 'blocked-by another plan: 100' }],
  };
  const fused = fuseBrowserTier(fullRes, browserRes);
  assert.deepEqual(fused.excluded, [
    { slug: '200-Infra-b', exclude: 'blocked', reason: 'blocked-by another plan: 100' },
  ]);
  assert.equal(fused.eligible.length, 0, 'adopting a block is not a promotion');
});

// plan 4551: review round 2's finding A kept the ORIGINAL browser-env entry when the browser run
// answered with a cross-lane code, because that code meant "the other lane's run reports this
// plan". With one claude pool there is no other run, so every browser-run code — the lane-neutral
// `other-lane` included — is real information about this row and is adopted like any other.
test('fuseBrowserTier (plan 4551): a browser-run exclude of any code, other-lane included, is adopted — no cross-lane exception', () => {
  const fullRes = {
    eligible: [],
    excluded: [{ slug: '200-FABLE-b', exclude: 'browser-env', reason: 'needs Chromium' }],
  };
  const browserEntry = { slug: '200-FABLE-b', exclude: 'other-lane', reason: 'r' };
  const fused = fuseBrowserTier(fullRes, { eligible: [], excluded: [browserEntry] });
  assert.deepEqual(fused.excluded, [browserEntry]);
  assert.equal(fused.eligible.length, 0);
});

// finding C, isolated at the fuseBrowserTier level (the buildBoard-level test below pins the
// SAME thing at the rendered boundary): a runnableBatches entry the browser run reports must
// back an actually-adopted row, or it must not populate the fused via-train mapping at all.
test('fuseBrowserTier (finding C): a browser-run runnableBatches entry that backs NO adopted row is dropped, not merged unconditionally', () => {
  const fullRes = {
    eligible: [],
    // NOT a browser-env candidate — this id never even consults the browser run's excluded[]/
    // eligible[] buckets, so nothing about it is ever "adopted".
    excluded: [{ slug: '10-A-a', exclude: 'blocked', reason: 'blocked-by another plan: 5' }],
  };
  const browserRes = {
    eligible: [],
    excluded: [],
    runnableBatches: [{ slug: 'batch-unrelated', members: ['99'] }],
  };
  const fused = fuseBrowserTier(fullRes, browserRes);
  assert.ok(
    !('runnableBatches' in fused),
    'no adopted row backs this batch, so it must not populate the fused runnableBatches at all',
  );
});

test('fuseBrowserTier (finding C): a runnableBatches entry sharing NO adopted-batch member with an unrelated adopted batch entry is excluded from the merge', () => {
  const fullRes = {
    eligible: [],
    excluded: [{ slug: '10-A-a', exclude: 'browser-env', reason: 'r' }],
  };
  const browserRes = {
    eligible: [],
    // The adopted row (10) is held by batch-x — batch-y is reported alongside it but backs no
    // adopted row at all (its only member, 77, never appears in fullRes.excluded).
    excluded: [{ slug: '10-A-a', exclude: 'batch', reason: holdReason('batch-x') }],
    runnableBatches: [
      { slug: 'batch-x', members: ['10'] },
      { slug: 'batch-y', members: ['77'] },
    ],
  };
  const fused = fuseBrowserTier(fullRes, browserRes);
  assert.deepEqual(fused.runnableBatches, [{ slug: 'batch-x', members: ['10'] }]);
});

test('fuseBrowserTier: a browser-env-excluded id the browser run does not report in EITHER of its buckets keeps its original full-env verdict, unchanged — the safest degrade (a snapshot/timing gap between the two independently-timed calls)', () => {
  const fullRes = {
    eligible: [],
    excluded: [{ slug: '200-Infra-b', exclude: 'browser-env', reason: 'r' }],
  };
  const browserRes = { eligible: [], excluded: [] };
  const fused = fuseBrowserTier(fullRes, browserRes);
  assert.deepEqual(fused, fullRes, 'no information about this id anywhere in the browser run');
});

test('fuseBrowserTier: a browser-env-excluded id whose browser run puts it in a RUNNABLE batch adopts the batch exclude AND merges runnableBatches, so ingest can render it via-train, not a plain block', () => {
  const fullRes = {
    eligible: [],
    excluded: [{ slug: '10-A-a', exclude: 'browser-env', reason: 'needs Chromium' }],
  };
  const browserRes = {
    eligible: [],
    excluded: [{ slug: '10-A-a', exclude: 'batch', reason: 'member of runnable batch "batch-x"' }],
    runnableBatches: [{ slug: 'batch-x', members: ['10'] }],
  };
  const fused = fuseBrowserTier(fullRes, browserRes);
  assert.deepEqual(fused.excluded, browserRes.excluded);
  assert.deepEqual(fused.runnableBatches, [{ slug: 'batch-x', members: ['10'] }]);
});

test('fuseBrowserTier: runnableBatches is a UNION (full-env entries first) — an existing full-env-runnable train is never dropped by the merge', () => {
  const fullRes = {
    eligible: [],
    excluded: [{ slug: '10-A-a', exclude: 'browser-env', reason: 'r' }],
    runnableBatches: [{ slug: 'batch-full', members: ['20'] }],
  };
  const browserRes = {
    eligible: [],
    excluded: [{ slug: '10-A-a', exclude: 'batch', reason: 'r2' }],
    runnableBatches: [{ slug: 'batch-browser', members: ['10'] }],
  };
  const fused = fuseBrowserTier(fullRes, browserRes);
  assert.deepEqual(fused.runnableBatches, [
    { slug: 'batch-full', members: ['20'] },
    { slug: 'batch-browser', members: ['10'] },
  ]);
});

test('fuseBrowserTier: runnableBatches is untouched (no synthesized empty array) when the browser run reports none', () => {
  const fullRes = { eligible: [{ slug: '100-Infra-a' }], excluded: [] };
  const fused = fuseBrowserTier(fullRes, { eligible: [], excluded: [], runnableBatches: [] });
  assert.ok(!('runnableBatches' in fused));
});

test('fuseBrowserTier: the common no-op case leaves the object shape byte-for-byte unchanged', () => {
  const fullRes = { eligible: [{ slug: '100-Infra-a' }], excluded: [] };
  const fused = fuseBrowserTier(fullRes, { eligible: [], excluded: [] });
  assert.deepEqual(fused, fullRes);
});

test('fuseBrowserTier: a missing/failed browser run degrades to the full run’s own verdict, unchanged', () => {
  const fullRes = {
    eligible: [{ slug: '100-Infra-a' }],
    excluded: [{ slug: '200-Infra-b', exclude: 'browser-env', reason: 'r' }],
  };
  assert.equal(fuseBrowserTier(fullRes, undefined), fullRes);
});

test('buildBoard/renderReadyBoard: a cloudEnv: browser plan excluded under --env full renders ✅ ELIGIBLE (browser) once claudeBrowser admits it, and leaves the browser-env footnote', () => {
  const excluded = [{ slug: '1443-Infra-x', exclude: 'browser-env', reason: 'needs Chromium' }];
  const board = buildBoard({
    claude: { eligible: [], excluded },
    claudeBrowser: { eligible: [{ slug: '1443-Infra-x' }], excluded: [] },
    stamps: { 1443: stamp({ cloudEnv: 'browser' }) },
  });
  assert.equal(board.rows.length, 1, 'rendered exactly once, not doubled');
  assert.equal(cloudCell(board.rows[0]), '✅ ELIGIBLE (browser)');
  assert.equal(board.counts.takeable, 1, 'promoted — takeable now');
  const out = renderReadyBoard(board);
  assert.doesNotMatch(
    out,
    /⛔ browser-env/,
    'the old blocked footnote must not survive the promotion',
  );
});

test('buildBoard/renderReadyBoard (plan 4551): a claude-stamped cloudEnv: browser plan is promoted from the one claudeBrowser run and renders under claude', () => {
  const excluded = [{ slug: '3751-FABLE-DQ-x', exclude: 'browser-env', reason: 'needs Chromium' }];
  const board = buildBoard({
    claude: { eligible: [], excluded },
    claudeBrowser: { eligible: [{ slug: '3751-FABLE-DQ-x' }], excluded: [] },
    stamps: { 3751: stamp({ execModel: 'claude', cloudEnv: 'browser' }) },
  });
  assert.equal(board.rows.length, 1);
  assert.equal(board.rows[0].lane, 'claude');
  assert.equal(cloudCell(board.rows[0]), '✅ ELIGIBLE (browser)');
  assert.equal(board.counts.claude, 1);
  assert.equal(board.counts.takeable, 1);
});

// Superseded by finding #3's generalization below: a `browser-env`-excluded row whose browser run
// finds it blocked for a DIFFERENT reason (e.g. `blocked`) now adopts that reason instead of
// staying under the stale `browser-env` label — see "adopts that reason, never the stale
// browser-env label" further down, which replaces what this test used to pin.
test('buildBoard/renderReadyBoard: a cloudEnv: browser plan the browser run does not report in ANY bucket stays under its original full-env verdict, still tagged (browser)', () => {
  const excluded = [{ slug: '9-Infra-x', exclude: 'browser-env', reason: 'needs Chromium' }];
  const board = buildBoard({
    claude: { eligible: [], excluded },
    claudeBrowser: { eligible: [], excluded: [] },
    stamps: { 9: stamp({ cloudEnv: 'browser' }) },
  });
  assert.equal(cloudCell(board.rows[0]), '⛔ browser-env (browser)');
  assert.equal(board.counts.takeable, 0);
  assert.match(renderReadyBoard(board), /⛔ browser-env \(9\) — needs Chromium/);
});

// Review round 2, finding #3: the browser run can find a `browser-env` candidate blocked by ANY
// later gate — pinned end to end at
// the rendered cell, the boundary the operator actually reads.
test('buildBoard/renderReadyBoard: a cloudEnv: browser plan the browser run excludes for a DIFFERENT reason (blocked-by) adopts that reason, never the stale browser-env label', () => {
  const excluded = [{ slug: '9-Infra-x', exclude: 'browser-env', reason: 'needs Chromium' }];
  const board = buildBoard({
    claude: { eligible: [], excluded },
    claudeBrowser: {
      eligible: [],
      excluded: [{ slug: '9-Infra-x', exclude: 'blocked', reason: 'blocked-by another plan: 5' }],
    },
    stamps: { 9: stamp({ cloudEnv: 'browser' }) },
  });
  assert.equal(cloudCell(board.rows[0]), '⛔ blocked-by (browser)');
  assert.equal(board.counts.takeable, 0);
  const out = renderReadyBoard(board);
  assert.match(out, /⛔ blocked-by \(9\) — blocked-by another plan: 5/);
  assert.doesNotMatch(
    out,
    /⛔ browser-env/,
    'the stale env-axis label must not survive the adoption',
  );
});

test('buildBoard/renderReadyBoard: a browser-env-excluded plan whose browser run puts it in a runnable batch renders 🚃 via-train (browser), never a plain block', () => {
  const excluded = [{ slug: '10-Infra-a', exclude: 'browser-env', reason: 'needs Chromium' }];
  const board = buildBoard({
    claude: { eligible: [], excluded },
    claudeBrowser: {
      eligible: [],
      excluded: [{ slug: '10-Infra-a', exclude: 'batch', reason: holdReason('batch-x') }],
      runnableBatches: [{ slug: 'batch-x', members: ['10'] }],
    },
    stamps: { 10: stamp({ cloudEnv: 'browser' }) },
  });
  assert.equal(cloudCell(board.rows[0]), '🚃 via-train (browser)');
  assert.equal(
    board.counts.takeable,
    1,
    'a runnable train is takeable NOW, even reached only via the browser tier',
  );
  const out = renderReadyBoard(board);
  assert.match(out, /🚃 via-train \(10\) — member of runnable batch "batch-x"/);
});

test('buildBoard: omitting claudeBrowser entirely (the pre-3823 caller shape) renders identically to an undefined one — fuseBrowserTier degrades silently', () => {
  const withBrowserArgs = buildBoard({
    claude: { eligible: [{ slug: '100-Infra-a' }], excluded: [] },
    claudeBrowser: undefined,
    stamps: { 100: stamp() },
  });
  const withoutBrowserArgs = buildBoard({
    claude: { eligible: [{ slug: '100-Infra-a' }], excluded: [] },
    stamps: { 100: stamp() },
  });
  assert.deepEqual(withBrowserArgs.rows, withoutBrowserArgs.rows);
  assert.deepEqual(withBrowserArgs.counts, withoutBrowserArgs.counts);
});

test('renderReadyBoard: the (browser) legend line appears only when a row actually carries the tag', () => {
  const withTag = buildBoard({
    claude: { eligible: [{ slug: '1-Infra-a' }], excluded: [] },
    stamps: { 1: stamp({ cloudEnv: 'browser' }) },
  });
  assert.match(renderReadyBoard(withTag), /headless-Chromium egress/);

  const withoutTag = buildBoard({
    claude: { eligible: [{ slug: '1-Infra-a' }], excluded: [] },
    stamps: { 1: stamp() },
  });
  assert.doesNotMatch(renderReadyBoard(withoutTag), /headless-Chromium egress/);
});

// review round 2, finding D: the legend must point the operator at the LIVE check for "does this
// slot actually run the browser body", not only at a dated log that can lag reality in either
// direction — and it must not claim the registry marking a slot equals that slot's live trigger
// already running it.
test('renderReadyBoard (finding D): the (browser) legend names the live check and does not claim every marked slot is already live', () => {
  const board = buildBoard({
    claude: { eligible: [{ slug: '1-Infra-a' }], excluded: [] },
    stamps: { 1: stamp({ cloudEnv: 'browser' }) },
  });
  const out = renderReadyBoard(board);
  assert.match(out, /the trigger-body sync tool in dry-run mode/, 'names the LIVE check');
  assert.match(
    out,
    /does not mean its live trigger already runs that body/,
    'the registry MARKS the slot — that is not the same claim as "already running"',
  );
  assert.match(
    out,
    /the live checks are the trigger-body sync tool in dry-run mode and a live read of the routine/,
    'the legend names only the live checks',
  );
});

// ── priority (plan 2582: full three-tier, not a high/blank boolean) ──────────

test('priority: high sorts first, medium sorts strictly between high and low', () => {
  const board = buildBoard({
    claude: {
      eligible: [{ slug: '100-A-a' }, { slug: '200-B-b' }, { slug: '300-C-c' }],
      excluded: [],
    },
    stamps: {
      100: stamp(), // medium (fixture default)
      200: stamp({ priority: 'high' }),
      300: stamp({ priority: 'low' }),
    },
  });
  assert.deepEqual(
    board.rows.map((r) => r.id),
    ['200', '100', '300'],
    'high, then medium, then low',
  );
  assert.equal(board.rows[0].priority, 'high');
  assert.equal(board.rows[1].priority, 'medium');
  assert.equal(board.rows[2].priority, 'low');
});

test('priority: a plan with no `priority:` field carries the full tier string, not a boolean', () => {
  const board = buildBoard({
    claude: { eligible: [{ slug: '400-A-a' }], excluded: [] },
    // stamp() carrying no `priority` key at all — as read-plan-stamps.mjs's readPriorityTier()
    // would actually normalize an unset field: PRIORITY_DEFAULT, i.e. 'medium'.
    stamps: { 400: { execModel: 'claude' } },
  });
  assert.equal(board.rows[0].priority, 'medium', 'unset priority normalizes to PRIORITY_DEFAULT');
});

test('priority: Prio column renders ⚡ / blank / ↓ for high / medium / low, and unset renders identically to medium', () => {
  const board = buildBoard({
    claude: {
      eligible: [{ slug: '10-A-a' }, { slug: '20-B-b' }, { slug: '30-C-c' }, { slug: '40-D-d' }],
      excluded: [],
    },
    stamps: {
      10: stamp({ priority: 'high' }),
      20: stamp({ priority: 'medium' }),
      30: stamp({ priority: 'low' }),
      // 40 has NO priority key at all — must render identically to the explicit 'medium' row.
      // PRIORITY_DEFAULT (build-index-lib.mjs) is 'medium': the ruled plan-2520 semantics say an
      // absent field MEANS medium, so this is the correct render, not a missing "no data" state.
      40: { execModel: 'claude' },
    },
  });
  // Sort order (high → medium → low → id) puts 40 (unset, normalizes to medium) right after 20
  // (explicit medium), before 30 (low) — asserted here rather than assumed.
  assert.deepEqual(
    board.rows.map((r) => r.id),
    ['10', '20', '40', '30'],
  );

  const out = renderReadyBoard(board);
  // Data rows are every '│'-led line between the header separator and the bottom border.
  const rowLines = out.split('\n').filter((l) => /^│\s+\d+\s+│/.test(l));
  assert.equal(rowLines.length, 4);
  // The leading border gives an empty first cell, so Prio is at index 4.
  const prioCell = (line) => line.split('│')[4].trim();
  assert.equal(prioCell(rowLines[0]), '⚡', 'high (10)');
  assert.equal(prioCell(rowLines[1]), '', 'medium (20)');
  assert.equal(prioCell(rowLines[2]), '', 'unset renders identically to medium (40)');
  assert.equal(prioCell(rowLines[3]), '↓', 'low (30)');
});

test('priority: box alignment holds with a low-priority (↓) row present', () => {
  const board = buildBoard({
    claude: {
      eligible: [{ slug: '10-A-a' }, { slug: '20-B-b' }],
      excluded: [],
    },
    stamps: { 10: stamp({ priority: 'high' }), 20: stamp({ priority: 'low' }) },
  });
  const out = renderReadyBoard(board);
  const box = out.split('\n').filter((l) => /^[┌│├└]/.test(l));
  const widths = new Set(box.map((l) => dispWidth(l)));
  assert.equal(widths.size, 1, `box not aligned with a ↓ row present: widths ${[...widths]}`);
});

// Plan 6988 reverses the plan 2943 F9 and plan 5250 columns while retaining both row fields.
test('6988: approvalGates stays on rows and is hidden from the board', () => {
  const board = buildBoard({
    claude: {
      eligible: [
        { slug: '4610-DQ-cards' },
        { slug: '5230-DQ-multi-gate' },
        { slug: '30-DQ-unstamped' },
      ],
    },
    stamps: {
      4610: readPlanStamps('---\nexecModel: sol\napprovalGates: [cards]\n---\n'),
      5230: readPlanStamps('---\nexecModel: sol\napprovalGates: [holdout, apply]\n---\n'),
    },
  });
  assert.equal(board.rows.find((r) => r.id === '4610').approvalGates, '[cards]');
  assert.equal(board.rows.find((r) => r.id === '5230').approvalGates, '[holdout, apply]');
  assert.equal(board.rows.find((r) => r.id === '30').approvalGates, null);
  assert.doesNotMatch(renderReadyBoard(board), /approvalGates|\[cards\]|\[holdout, apply\]/);
});

test('6988: evidence stays on rows and both columns are hidden when stamped together', () => {
  const board = buildBoard({
    claude: { eligible: [{ slug: '10-DQ-a' }, { slug: '20-DQ-b' }] },
    stamps: { 10: stamp({ evidence: 'latent', approvalGates: '[cards]' }) },
  });
  assert.equal(board.rows[0].evidence, 'latent');
  assert.equal(board.rows[0].approvalGates, '[cards]');
  assert.equal(board.rows[1].evidence, null);
  assert.equal(board.rows[1].approvalGates, null);
  assert.doesNotMatch(renderReadyBoard(board), /Evidence|approvalGates|latent|\[cards\]/);
});

test('6988: an evidence-only stamp is kept on the row and hidden from the board', () => {
  const board = buildBoard({
    claude: { eligible: [{ slug: '10-DQ-a' }] },
    stamps: { 10: stamp({ evidence: 'observed-wave' }) },
  });
  assert.equal(board.rows[0].evidence, 'observed-wave');
  assert.doesNotMatch(renderReadyBoard(board), /Evidence|observed-wave/);
});

test('7062: an unstamped row has all seven columns and a blank Epic cell', () => {
  const board = buildBoard({ claude: { eligible: [{ slug: '30-DQ-c' }] } });
  const lines = renderReadyBoard(board).split('\n');
  assert.match(lines[1], /^┌/);
  assert.deepEqual(
    lines[2]
      .split('│')
      .slice(1, -1)
      .map((cell) => cell.trim()),
    ['Plan', 'Title', 'Lane', 'Prio', 'Epic', 'Cloud', 'Cost'],
  );
  assert.equal(lines[4].split('│')[5].trim(), '');
  assert.doesNotMatch(lines[4], /null/);
});

test('7062: an empty board keeps its count and empty message', () => {
  assert.equal(
    renderReadyBoard(buildBoard({})),
    'Ready plans: 0 (claude 0 · sol 0) — 0 takeable by a cloud drain now.\n(ready/ is empty.)',
  );
});

test('7062: one box shows epic order, board counts, and footnotes', () => {
  const board = buildBoard({
    claude: {
      eligible: [
        { slug: '11-DQ-b-step-one' },
        { slug: '12-DQ-b-no-step' },
        { slug: '21-DQ-a' },
        { slug: '32-DQ-no-epic-key' },
        { slug: '33-DQ-invalid-epic-key' },
        { slug: '31-DQ-epic-none' },
      ],
      excluded: [
        {
          slug: '10-DQ-b-step-two-with-a-much-wider-title',
          exclude: 'operator',
          reason: 'one hold',
        },
      ],
    },
    stamps: {
      10: stamp({ priority: 'high', cloudRepos: 'hobby-main' }),
      31: stamp({ execModel: 'sol' }),
      33: stamp({ priority: 'high' }),
    },
    // loadBoardInputs normalizes the three stand-alone cases before buildBoard sees them.
    epics: {
      10: { epic: 'b-epic', epicStep: 2 },
      11: { epic: 'b-epic', epicStep: 1 },
      12: { epic: 'b-epic', epicStep: null },
      21: { epic: 'a-epic', epicStep: 1 },
      31: { epic: null, epicStep: null },
      33: { epic: null, epicStep: null },
    },
  });
  const lines = renderReadyBoard(board).split('\n');
  assert.deepEqual(
    board.rows.map((r) => r.id),
    ['10', '33', '11', '12', '21', '32', '31'],
  );
  assert.equal(Object.hasOwn(board, 'groups'), false);
  assert.equal(Object.hasOwn(board, 'epicFiles'), false);

  const rows = lines.filter((line) => /^│\s+\d+\s+│/.test(line)).map((line) => line.split('│'));
  assert.deepEqual(
    rows.map((cells) => cells[1].trim()),
    ['21', '11', '10', '12', '33', '32', '31'],
  );
  assert.deepEqual(
    rows.map((cells) => cells[5].trim()),
    ['a-epic · 1', 'b-epic · 1', 'b-epic · 2', 'b-epic', '', '', ''],
  );
  assert.deepEqual(
    lines.filter((line) => !/^[┌│├└]/.test(line)),
    [
      'Ready plans: 7 (claude 6 · sol 1) — 6 takeable by a cloud drain now.',
      '⛔ operator-gated (10) — one hold',
      '(+repo) = the drain must clone that extra repo beside vetapp before working the plan. ' +
        'Not a block while its credential is provisioned — a drain that lacks one skips the plan.',
    ],
  );
  assert.match(lines[1], /^┌/);
  assert.match(lines.at(-3), /^└/);
  const box = lines.filter((line) => /^[┌│├└]/.test(line));
  assert.equal(new Set(box.map(dispWidth)).size, 1);
  assert.equal(lines.filter((line) => line.startsWith('┌')).length, 1);
});

test('7062: a long Epic cell aligns and a step without an epic sorts as stand-alone', () => {
  const board = buildBoard({
    claude: { eligible: ['10', '20', '30', '40', '50'].map((id) => ({ slug: id + '-DQ-a' })) },
    stamps: { 50: stamp({ priority: 'high' }) },
    epics: {
      10: { epic: null, epicStep: 2 },
      20: { epic: 'new-country-readiness' },
      30: { epic: 'new-country-readiness', epicStep: 12 },
      50: { epic: 'new-country-readiness' },
    },
  });
  const box = renderReadyBoard(board)
    .split('\n')
    .filter((line) => /^[┌│├└]/.test(line));
  const rows = box.slice(3, -1).map((line) => line.split('│'));
  assert.deepEqual(
    rows.map((cells) => [cells[1].trim(), cells[5].trim()]),
    [
      ['30', 'new-country-readiness · 12'],
      ['50', 'new-country-readiness'],
      ['20', 'new-country-readiness'],
      ['10', ''],
      ['40', ''],
    ],
  );
  assert.equal(new Set(box.map(dispWidth)).size, 1);
});

// Plan 7062 removed the two title-read tests because the board no longer reads epic files.
test('7062: loadBoardInputs reads epic keys in the stamp walk', () => {
  const dir = 'docs/superpowers/plans/ready';
  const bodies = new Map([
    [`${dir}/7001-Infra-a.md`, 'epic: a-epic\nepicStep: 2'],
    [`${dir}/7002-Infra-none.md`, 'epic: none'],
    [`${dir}/7003-Infra-absent.md`, 'execModel: sol'],
    [`${dir}/7004-Infra-invalid.md`, 'epic: Not A Slug\nepicStep: zero'],
  ]);
  const reads = [];
  const policySha = 'a'.repeat(40);
  const repoRoot = 'C:/fake';
  const inputs = loadBoardInputs({
    repoRoot,
    readSnapshot: () => ({ policySha }),
    ioOf: () => ({
      exists: () => true,
      list: (folder) => [...bodies.keys()].filter((path) => path.startsWith(folder + '/')),
      read: (path) => {
        reads.push(path);
        return `---\n${bodies.get(path)}\n---\n# Fixture\n`;
      },
      prefetch: () => {},
    }),
  });
  assert.deepEqual(Object.keys(inputs), ['stamps', 'snapshot', 'epics', 'claims']);
  assert.deepEqual(reads.sort(), [...bodies.keys()].sort());
  assert.deepEqual(inputs.epics, {
    7001: { epic: 'a-epic', epicStep: 2 },
    7002: { epic: null, epicStep: null },
    7003: { epic: null, epicStep: null },
    7004: { epic: null, epicStep: null },
  });
});

// plan 3955: /ready-plans grows a Cost column — the plan's own 💰 Cost forecast banner
// (queue-drain.mjs's `parseCost`), split into the Cash/Claude axes plan 3748 already defined.
// Cost is a property of the PLAN, not of its takeable-ness, so it rides eligible, excluded,
// and browser-promoted rows alike.

test('3955: a split-banner cost with no cash renders "Claude $Y" alone (plan 8381)', () => {
  const board = buildBoard({
    claude: {
      eligible: [
        {
          slug: '10-DQ-a',
          cost: {
            split: true,
            usd: 0,
            over: false,
            unknown: false,
            claude: { usd: 5, over: false },
          },
        },
      ],
      excluded: [],
    },
    stamps: { 10: stamp() },
  });
  assert.equal(board.rows.find((r) => r.id === '10').cost.split, true);
  const out = renderReadyBoard(board);
  assert.match(out, /│ Claude \$5 +│/);
  assert.doesNotMatch(out, /Cash/);
});

test('plan 8381: a split cost keeps both figures when cash is above zero or "at least" zero', () => {
  const cost = (usd, over, claude) => ({
    split: true,
    usd,
    over,
    unknown: false,
    claude: { usd: claude, over: false },
  });
  const board = buildBoard({
    claude: {
      eligible: [
        { slug: '11-DQ-a', cost: cost(5, false, 55) },
        { slug: '12-DQ-b', cost: cost(0, true, 5) },
      ],
      excluded: [],
    },
    stamps: { 11: stamp(), 12: stamp() },
  });
  const out = renderReadyBoard(board);
  assert.match(out, /│ Cash \$5 · Claude \$55 +│/);
  assert.match(out, /│ Cash >\$0 · Claude \$5 +│/);
});

test('3955: a legacy (unsplit) cost renders one figure with the `>` "at least" prefix', () => {
  const board = buildBoard({
    claude: {
      eligible: [{ slug: '20-DQ-b', cost: { split: false, usd: 2, over: true, unknown: false } }],
      excluded: [],
    },
    stamps: { 20: stamp() },
  });
  const out = renderReadyBoard(board);
  assert.match(out, />\$2/);
});

test('3955: an unknown cost and a row carrying no cost at all both render a BLANK Cost cell — never a fabricated $0', () => {
  const board = buildBoard({
    claude: {
      eligible: [
        { slug: '30-DQ-c', cost: { split: false, usd: null, over: false, unknown: true } },
        { slug: '40-DQ-d' }, // no `cost` key at all
      ],
      excluded: [],
    },
    stamps: { 30: stamp(), 40: stamp() },
  });
  assert.equal(board.rows.find((r) => r.id === '30').cost.unknown, true);
  assert.equal(board.rows.find((r) => r.id === '40').cost, null, 'absent cost normalizes to null');
  const out = renderReadyBoard(board);
  const cell = (id) => {
    const line = out
      .split('\n')
      .find((l) => l.startsWith('│') && new RegExp(`\\b${id}\\b`).test(l));
    const cells = line.split('│');
    return cells[cells.length - 2].trim(); // Cost is the LAST rendered column
  };
  assert.equal(cell('30'), '', 'unknown renders blank, not $0 or "unknown"');
  assert.equal(cell('40'), '', 'no cost key renders blank, not $0 or "null"');
});

test('3955: an EXCLUDED row carrying cost renders it exactly like an eligible row', () => {
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        {
          slug: '50-DQ-e',
          exclude: 'operator',
          reason: 'r',
          cost: { split: false, usd: 3, over: false, unknown: false },
        },
      ],
    },
    stamps: { 50: stamp() },
  });
  assert.equal(board.rows.find((r) => r.id === '50').cost.usd, 3);
  const out = renderReadyBoard(board);
  assert.match(out, /\$3/);
});

test('3955: a browser-promoted row (via fuseBrowserTier) keeps its cost', () => {
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        {
          slug: '60-DQ-f',
          exclude: 'browser-env',
          reason: 'r',
          cost: { split: false, usd: 7, over: false, unknown: false },
        },
      ],
    },
    claudeBrowser: { eligible: [{ slug: '60-DQ-f' }], excluded: [] },
    stamps: { 60: stamp({ cloudEnv: 'browser' }) },
  });
  const row = board.rows.find((r) => r.id === '60');
  assert.equal(row.eligible, true, 'the browser run promoted it');
  assert.equal(row.cost.usd, 7, 'promotion carried the cost through, not just the slug');
  const out = renderReadyBoard(board);
  assert.match(out, /\$7/);
});

test('sort falls through priority → lane (claude first) → id ascending', () => {
  const board = buildBoard({
    claude: {
      eligible: [{ slug: '300-A-a' }, { slug: '100-B-b' }, { slug: '200-SOL-C-c' }],
      excluded: [],
    },
    stamps: { 100: stamp(), 300: stamp({ execModel: 'claude' }), 200: stamp({ execModel: 'sol' }) },
  });
  assert.deepEqual(
    board.rows.map((r) => r.id),
    ['100', '300', '200'],
  );
});

// ── footnotes ─────────────────────────────────────────────────────────────────

test('rows sharing ONE generic cause collapse to a single footnote block naming both', () => {
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        { slug: '1-A-a', exclude: 'cloud', cloudExec: 'unset', reason: 'cloudExec unset — …' },
        { slug: '2-B-b', exclude: 'cloud', cloudExec: 'unset', reason: 'cloudExec unset — …' },
        { slug: '3-C-c', exclude: 'blocked', reason: 'blocked-by another plan: 2402' },
      ],
    },
    stamps: { 1: stamp(), 2: stamp(), 3: stamp() },
  });
  const out = renderReadyBoard(board);
  // `⛔ <code>` also appears in the table CELLS, so count the footnote shape specifically —
  // `⛔ <code> (<ids>)`, which only the footnote block emits.
  assert.equal(out.match(/⛔ unstamped \(/g).length, 1, 'one block, not one per row');
  assert.match(out, /⛔ unstamped \(1, 2\) — cloudExec unset/);
  assert.match(out, /⛔ blocked-by \(3\) — blocked-by another plan: 2402/);
});

test('two plans blocked on DIFFERENT upstreams get their own footnote — never one wrong blocker', () => {
  // The regression: keying footnotes on the short code alone kept only the FIRST plan's reason
  // and printed it under every row sharing the code, so plan 2 was attributed to plan 1's
  // upstream. An operator would then wait on, or investigate, the wrong plan.
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [
        { slug: '1-A-a', exclude: 'blocked', reason: 'blocked-by another plan: 2401' },
        { slug: '2-B-b', exclude: 'blocked', reason: 'blocked-by another plan: 2555' },
      ],
    },
    stamps: { 1: stamp(), 2: stamp() },
  });
  const out = renderReadyBoard(board);
  assert.match(out, /⛔ blocked-by \(1\) — blocked-by another plan: 2401/);
  assert.match(out, /⛔ blocked-by \(2\) — blocked-by another plan: 2555/);
  assert.equal(
    out.match(/⛔ blocked-by \(/g).length,
    2,
    'one block per distinct CAUSE, not per code',
  );
});

test('an unknown exclude code still surfaces its reason rather than swallowing it', () => {
  const board = buildBoard({
    claude: {
      eligible: [],
      excluded: [{ slug: '1-A-a', exclude: 'brand-new-gate', reason: 'some new rule fired' }],
    },
    stamps: { 1: stamp() },
  });
  assert.match(renderReadyBoard(board), /⛔ brand-new-gate \(1\) — some new rule fired/);
});

test('a missing reason renders a placeholder, never "undefined"', () => {
  const board = buildBoard({
    claude: { eligible: [], excluded: [{ slug: '1-A-a', exclude: 'stub' }] },
    stamps: { 1: stamp() },
  });
  const out = renderReadyBoard(board);
  assert.doesNotMatch(out, /undefined/);
  assert.match(out, /\(no reason given\)/);
});

// ── rendering ─────────────────────────────────────────────────────────────────

test('renderReadyBoard: header counts, and every box line the same visual width', () => {
  const board = buildBoard({
    claude: {
      eligible: [{ slug: '2383-Pipe-notes-carry-raw-table-cell-pipes-and-duplicate-amount' }],
      excluded: [
        { slug: '2446-Coord-x', exclude: 'blocked', reason: 'blocked-by: 2402' },
        { slug: '2370-SOL-Pipe-y', exclude: 'cloud', cloudExec: 'unset', reason: 'r' },
      ],
    },
    stamps: {
      2383: stamp({ priority: 'high' }),
      2446: stamp(),
      2370: stamp({ execModel: 'sol' }),
    },
  });
  const lines = renderReadyBoard(board).split('\n');
  assert.match(lines[0], /Ready plans: 3 \(claude 2 · sol 1\) — 1 takeable/);

  const box = lines.filter((l) => /^[┌│├└]/.test(l));
  assert.equal(box.length, 7); // top, header, sep, 3 rows, bottom
  const widths = new Set(box.map((l) => dispWidth(l)));
  assert.equal(widths.size, 1, `box not aligned: widths ${[...widths]}`);
});

test('renderReadyBoard: an empty ready/ says so instead of printing an empty box', () => {
  const board = buildBoard({ claude: {} });
  const out = renderReadyBoard(board);
  assert.match(out, /Ready plans: 0 \(claude 0 · sol 0\) — 0 takeable/);
  assert.match(out, /ready\/ is empty/);
  assert.doesNotMatch(out, /┌/);
});

// plan 5291 review round 1: stamps are read at the exact sha the oracle reported, so rows and
// stamps describe one commit; without a sha they fall back to origin/master, then the tree.
test('loadStamps (plan 5291): reads at the oracle-reported sha, no warning, never touching the tree', () => {
  const calls = [];
  const warnings = [];
  const stamps = loadStamps({
    sha: 'f00dfeed',
    resolveRef: () => assert.fail('a reported sha needs no ref resolution'),
    collectAtRef: (a) => {
      calls.push(a.ref);
      return { 5236: stamp({ cloudEnv: 'browser', folder: 'ready' }) };
    },
    collect: () => assert.fail('the working-tree walk must not run'),
    warn: (m) => warnings.push(m),
  });
  assert.deepEqual(calls, ['f00dfeed']);
  assert.equal(warnings.length, 0);
  assert.equal(stamps[5236].cloudEnv, 'browser');
});

test('loadStamps (plan 5291): no reported sha falls back to origin/master with ONE warning', () => {
  const calls = [];
  const warnings = [];
  loadStamps({
    resolveRef: () => 'abc',
    collectAtRef: (a) => {
      calls.push(a.ref);
      return {};
    },
    collect: () => assert.fail('the working-tree walk must not run'),
    warn: (m) => warnings.push(m),
  });
  assert.deepEqual(calls, ['origin/master']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no origin sha/);
});

test('loadStamps (plan 5291): an unresolvable origin/master falls back to the working-tree walk with a warning per fallback step', () => {
  const warnings = [];
  const local = { 1: stamp() };
  const stamps = loadStamps({
    resolveRef: () => null,
    collect: () => local,
    collectAtRef: () => assert.fail('no ref to read'),
    warn: (m) => warnings.push(m),
  });
  assert.equal(stamps, local);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /no origin sha/);
  assert.match(warnings[1], /origin\/master is not resolvable/);
});

test('loadLandOnlyPlans (plan 5291): reads origin/master and judges each plan on the bytes the ref read; the fallback warns once', () => {
  const body = landPlan({ bounces: 2 });
  const p = 'docs/superpowers/plans/ready/4395-x.md';
  const seenRefs = [];
  const plans = loadLandOnlyPlans({
    resolveRef: () => 'abc',
    collect: () => assert.fail('working tree must not be walked'),
    collectAtRef: ({ ref, onRead }) => {
      seenRefs.push(ref);
      onRead(p, body);
      return { 4395: { path: p, folder: 'ready' } };
    },
  });
  assert.deepEqual(seenRefs, ['origin/master']);
  assert.deepEqual(
    plans.map((x) => [x.id, x.slug, x.content]),
    [['4395', '4395-x', body]],
  );
  const warnings = [];
  loadLandOnlyPlans({
    resolveRef: () => null,
    collect: () => ({}),
    warn: (m) => warnings.push(m),
  });
  assert.equal(warnings.length, 1);
});

// ── failure posture ───────────────────────────────────────────────────────────

test('loadStamps FAILS LOUD — an unreadable corpus must not become a default-lane-only board', () => {
  assert.throws(
    () =>
      loadStamps({
        resolveRef: () => null,
        warn: () => {},
        collect: () => {
          throw new Error('plans root does not exist: /nope');
        },
      }),
    (e) => {
      assert.match(e.message, /NOT printing a board/);
      assert.match(e.message, /wrong cwd/);
      assert.match(e.message, /vetapp-only/);
      return true;
    },
  );
});

test('runOracle recovers the JSON the oracle prints on its exit-1 empty-lane path', async () => {
  const err = Object.assign(new Error('exit 1'), {
    stdout: JSON.stringify({ eligible: [], excluded: [{ slug: '1-A-a', exclude: 'stub' }] }),
  });
  const res = await runOracle(['--cloud'], {
    exec: () => Promise.reject(err),
  });
  assert.equal(res.excluded.length, 1);
});

test('runOracle THROWS when the oracle fails without parseable JSON — no false-empty lane', async () => {
  // An empty lane and a crashed oracle both render "0 takeable"; only one of them means it.
  await assert.rejects(
    () =>
      runOracle(['--cloud'], {
        exec: () => Promise.reject(Object.assign(new Error('boom'), { stderr: 'SyntaxError: …' })),
      }),
    (e) => {
      assert.match(e.message, /NOT printing a\s*\n?board/);
      assert.match(e.message, /queue-drain\.mjs --cloud/);
      return true;
    },
  );
});

// ── review round 2, finding #1: the --env full call stays STRICT; the --env browser call must
// NEVER take the whole board down with it (a browser-tier failure only costs promotions/
// revisions, per note 2) — pinned against a FAKE `runOracle`, never a real spawn.
//

// plan 6316: ONE oracle run (`--board`) carries both views; the board never spawns a second one.
test('gatherOracleRuns (plan 6316): one --board --no-heal run, its full and browser halves become the two views, browserTierStatus ok', async () => {
  const seen = [];
  const fakeRunOracle = (args) => {
    seen.push(args);
    return Promise.resolve({
      full: { eligible: [], excluded: [], marker: 'full' },
      browser: { eligible: [], excluded: [], marker: 'browser' },
    });
  };
  const result = await gatherOracleRuns({ runOracle: fakeRunOracle });
  assert.equal(result.claude.marker, 'full');
  assert.equal(result.claudeBrowser.marker, 'browser');
  assert.equal(result.browserTierStatus, 'ok');
  assert.deepEqual(seen, [['--cloud', '--board', '--no-heal']], 'exactly one oracle spawn');
  assert.ok(
    seen.every((args) => !args.includes('--lane')),
    'no --lane: the default pool IS the claude pool',
  );
});

test('gatherOracleRuns: an oracle failure still propagates (STRICT) — an empty pool must never be indistinguishable from a crash', async () => {
  await assert.rejects(
    () => gatherOracleRuns({ runOracle: () => Promise.reject(new Error('oracle boom')) }),
    /oracle boom/,
  );
});

test('gatherOracleRuns (plan 6316): output with no full half is a real oracle failure and throws', async () => {
  for (const out of [{}, { browser: { eligible: [] } }, { full: null }, null]) {
    await assert.rejects(
      () => gatherOracleRuns({ runOracle: () => Promise.resolve(out) }),
      /printed no `full` view/,
    );
  }
});

test('gatherOracleRuns: a failed BROWSER half degrades to claudeBrowser undefined and browserTierStatus failed — never takes the full view down with it', async () => {
  const fakeRunOracle = () =>
    Promise.resolve({
      full: { eligible: [], excluded: [] },
      browser: null,
      browserError: 'browser view boom',
    });
  const result = await gatherOracleRuns({ runOracle: fakeRunOracle });
  assert.deepEqual(result.claude, { eligible: [], excluded: [] });
  assert.equal(result.claudeBrowser, undefined);
  assert.equal(result.browserTierStatus, 'failed');
  assert.equal(result.browserError, 'browser view boom', 'the real message is kept');
  assert.match(
    originHeaderLine({ claude: { originSha: 'a'.repeat(40) }, ...result }),
    /WARNING: the browser-env view failed this run \(browser view boom\); no browser-only/,
  );
});

// review round 3 (findings a55380 / 21f627): the ONE member→batch map builder, shared by
// `fuseBrowserTier` and `ingest`. First-match-wins on a double-listed id is the property that had
// to stop being duplicated — the roster view resolves the same tiebreak, so a divergence here
// makes this board name a different holding train for the same plan.
test('batchSlugByMember: first listing of a double-listed member wins, ids are canonicalized, and a missing/blank result is an empty map', () => {
  const m = batchSlugByMember({
    runnableBatches: [
      { slug: 'batch-2026-09-09-a', members: ['200', '0201'] },
      { slug: 'batch-2026-09-09-b', members: ['201', '202'] },
    ],
  });
  assert.equal(m.get('200'), 'batch-2026-09-09-a');
  assert.equal(
    m.get('201'),
    'batch-2026-09-09-a',
    'first listing wins, never last — and `0201` canonicalizes onto the same key as `201`',
  );
  assert.equal(m.get('202'), 'batch-2026-09-09-b');
  assert.equal(batchSlugByMember(undefined).size, 0);
  assert.equal(batchSlugByMember({}).size, 0);
  assert.equal(batchSlugByMember({ runnableBatches: [{ slug: 'x' }] }).size, 0);
});

// A `fuseBrowserTier(fullRes, undefined)` round-trip: gatherOracleRuns's degrade output is
// exactly the shape fuseBrowserTier's own documented "missing browser result" branch expects —
// pinned end to end so the two pieces are proven to fit together, not just individually correct.
test('gatherOracleRuns + fuseBrowserTier: a browser-tier failure degrades all the way through to the full run’s own verdict, unchanged', async () => {
  const fullPayload = {
    eligible: [],
    excluded: [{ slug: '200-Infra-b', exclude: 'browser-env', reason: 'r' }],
  };
  const fakeRunOracle = () =>
    Promise.resolve({ full: fullPayload, browser: null, browserError: 'boom' });
  const { claude, claudeBrowser } = await gatherOracleRuns({ runOracle: fakeRunOracle });
  assert.deepEqual(fuseBrowserTier(claude, claudeBrowser), fullPayload);
});

// plan 6316: the board loads the plan store ONCE — the stamps and the claims' phase2Complete come
// from the one snapshot, read at the shas the checker printed.
test('loadBoardInputs (plan 6316): one snapshot read at the printed shas feeds both the stamps and the snapshot', () => {
  const calls = [];
  const snapshot = { manifest: { phase2Complete: true } };
  const io = {
    exists: () => true,
    list: (dir) =>
      ['docs/superpowers/plans/ready/7001-Infra-x.md'].filter((p) => p.startsWith(dir + '/')),
    read: () => '---\nexecModel: sol\n---\n# x\n',
    prefetch: () => {},
  };
  const out = loadBoardInputs({
    sha: 'a'.repeat(40),
    planSha: 'b'.repeat(40),
    repoRoot: 'C:/fake',
    readSnapshot: (root, opts) => {
      calls.push([root, opts]);
      return snapshot;
    },
    ioOf: (root, snap) => {
      assert.equal(snap, snapshot);
      return io;
    },
  });
  assert.deepEqual(calls, [['C:/fake', { plansSha: 'b'.repeat(40), policyRef: 'a'.repeat(40) }]]);
  assert.equal(out.snapshot, snapshot);
  assert.equal(out.stamps['7001']?.folder, 'ready');
  assert.equal(out.stamps['7001']?.execModel, 'sol');
});

test('loadBoardInputs (plan 6316): a failed store load fails as loudly as unreadable stamps', () => {
  assert.throws(
    () =>
      loadBoardInputs({
        repoRoot: 'C:/fake',
        readSnapshot: () => {
          throw new Error('store gone');
        },
      }),
    /could not read the plan stamps[\s\S]*store gone/,
  );
});

test('the board warns at 51 counted packs or 28 sampled loose objects with default limits', () => {
  const counts = { packs: 50, kept: 14, loose: 321, loose17: 27 };
  assert.equal(storeWarningLine(counts), null);
  const packs = storeWarningLine({ ...counts, packs: 51 });
  assert.match(packs, /51 packs, 14 more kept by \.keep files, about 321 loose objects/);
  assert.match(packs, /pack limit 50.*next git command that writes/);
  assert.match(packs, /node scripts\/git-maintenance-guard\.mjs run -- git gc/);
  const loose = storeWarningLine({ ...counts, loose17: 28 });
  assert.match(loose, /loose limit 27 in objects\/17\/ \(28 entries at gc.auto=6700\)/);
  assert.doesNotMatch(loose, /pack limit/);
});

test('the board reports the maintenance lock at any size, independently of the threshold warning', () => {
  const maintenanceLockTime = new Date('2026-11-29T10:08:00Z');
  const lock = /objects\/maintenance\.lock since 2026-11-29T10:08:00\.000Z.*no other self-tidy/;
  const healthy = storeWarningLine({ packs: 1, loose17: 0, maintenanceLockTime });
  assert.match(healthy, lock);
  assert.doesNotMatch(healthy, /has regrown/);
  const overdue = storeWarningLine({ packs: 51, loose17: 0, maintenanceLockTime });
  const lines = overdue.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /has regrown.*after the lock clears/);
  assert.match(lines[1], lock);
});

test('6964: the kept-packs line names the count and limits cleanup to local fetch locks', () => {
  assert.equal(keptPacksLine({ kept: 0 }), null);
  assert.equal(keptPacksLine({ kept: '14' }), null);
  assert.equal(keptPacksLine({ kept: NaN }), null);
  const line = keptPacksLine({ kept: 14 });
  assert.match(line, /14 packs carry a \.keep file/);
  assert.match(line, /node scripts\/heal-main\.mjs --dry to list fetch locks from this computer/);
});

function storeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ready-board-gc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const globalConfig = join(root, 'global.config');
  writeFileSync(globalConfig, '');
  const env = {
    ...cleanGitEnv(),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  // Git init/config are local temp-repo commands. Allow headroom for plan 6958's 10.7 s Windows hook measurement.
  const git = (...args) =>
    execFileSync('git', ['-C', root, '-c', 'maintenance.auto=false', ...args], {
      env,
      timeout: 30000,
    });
  git('init', '--quiet');
  const objects = join(root, '.git', 'objects');
  const packDir = join(objects, 'pack');
  for (let i = 0; i < 64; i++) {
    writeFileSync(join(packDir, `pack-${i}.pack`), '');
    if (i < 14) writeFileSync(join(packDir, `pack-${i}.keep`), '');
  }
  const looseDir = join(objects, '17');
  mkdirSync(looseDir);
  for (let i = 0; i < 27; i++) {
    writeFileSync(join(looseDir, i.toString(16).padStart(38, '0')), '');
  }
  git('config', 'core.hooksPath', '.git/hooks');
  writeFileSync(
    join(root, '.git', 'hooks', 'pre-auto-gc'),
    '#!/usr/bin/env sh\nprintf fired > hook-fired\n',
    { mode: 0o755 },
  );
  const snapshot = () =>
    readdirSync(root, { recursive: true })
      .sort()
      .map((path) => [path, statSync(join(root, path)).mtimeMs]);
  const boardLines = async () => {
    const before = snapshot();
    const lines = [];
    assert.equal(
      await main({
        gather: async () => ({}),
        findMain: () => root,
        loadInputs: () => ({ stamps: {} }),
        getClaims: () => new Set(),
        print: (line) => lines.push(line),
        gitEnv: env,
      }),
      0,
    );
    assert.deepEqual(snapshot(), before);
    return lines;
  };
  const warnings = async () => (await boardLines()).filter((line) => line.startsWith('WARNING:'));

  return { git, warnings, boardLines, objects, packDir, looseDir };
}

test('6964: the board prints the kept-packs line even below the self-tidy limits', async (t) => {
  const { boardLines, packDir } = storeFixture(t);
  const keptLine = keptPacksLine({ kept: 14 });
  assert.equal((await boardLines()).filter((line) => line === keptLine).length, 1);
  for (let i = 0; i < 14; i++) rmSync(join(packDir, `pack-${i}.keep`));
  assert.ok(!(await boardLines()).some((line) => line.includes('heal-main.mjs --dry')));
});

test('the board store check reads effective Git limits without writing or invoking its hook', async (t) => {
  const { git, warnings, objects, packDir, looseDir } = storeFixture(t);
  assert.deepEqual(await warnings(), []);
  const extraPack = join(packDir, 'extra.pack');
  writeFileSync(extraPack, '');
  assert.match((await warnings())[0], /51 packs.*14 more kept.*pack limit 50/);
  rmSync(extraPack);

  writeFileSync(join(looseDir, 'f'.repeat(38)), '');
  assert.match((await warnings())[0], /loose limit 27 in objects\/17\/.*28 entries/);
  git('config', '--global', 'gc.auto', '0');
  assert.match(
    (await warnings())[0],
    /default.*self-tidy is switched off \(gc.auto=0\).*register-scheduled-tasks\.ps1/,
  );
  git('config', 'gc.auto', '8k');
  assert.deepEqual(await warnings(), []);
  git('config', 'gc.autoPackLimit', '49');
  assert.match((await warnings())[0], /pack limit 49.*next git command that writes/);
  git('config', 'gc.autoPackLimit', '0');
  assert.deepEqual(await warnings(), []);
  writeFileSync(join(objects, 'maintenance.lock'), '');
  assert.match((await warnings())[0], /objects\/maintenance\.lock since/);
});

for (const { key, expected, absent } of [
  {
    key: 'maintenance.auto',
    expected: [
      /pack limit 50/,
      /loose limit 27/,
      /unless automatic maintenance is off/,
      /maintenance\.auto could not be read/,
    ],
    absent: /self-tidy is switched off/,
  },
  {
    key: 'gc.auto',
    expected: [/pack limit 50/],
    absent: /loose limit|self-tidy is switched off/,
  },
  {
    key: 'gc.autoPackLimit',
    expected: [/loose limit 27/],
    absent: /pack limit|self-tidy is switched off/,
  },
]) {
  test(`an invalid ${key} preserves independent store warnings and the maintenance lock`, async (t) => {
    const { git, warnings, objects, packDir, looseDir } = storeFixture(t);
    writeFileSync(join(packDir, 'extra.pack'), '');
    writeFileSync(join(looseDir, 'f'.repeat(38)), '');
    writeFileSync(join(objects, 'maintenance.lock'), '');
    git('config', key, 'invalid');
    const lines = (await warnings()).join('\n');
    assert.match(lines, /objects\/maintenance\.lock since/);
    assert.match(lines, /has regrown/);
    for (const pattern of expected) assert.match(lines, pattern);
    assert.doesNotMatch(lines, absent);
  });
}

test('the board names maintenance.auto=false when automatic maintenance is switched off', async (t) => {
  const { git, warnings } = storeFixture(t);
  git('config', 'gc.autoPackLimit', '49');
  git('config', '--global', 'maintenance.auto', 'false');
  assert.match(
    (await warnings())[0],
    /pack limit 49.*self-tidy is switched off \(maintenance\.auto=false\)/,
  );
  git('config', 'maintenance.auto', 'true');
  assert.match((await warnings())[0], /pack limit 49.*next git command that writes/);
});

test('the board still reports a loose threshold and lock when packs are unreadable', async (t) => {
  const { warnings, objects, packDir, looseDir } = storeFixture(t);
  rmSync(packDir, { recursive: true });
  writeFileSync(packDir, '');
  writeFileSync(join(looseDir, 'f'.repeat(38)), '');
  writeFileSync(join(objects, 'maintenance.lock'), '');
  const lines = (await warnings()).join('\n');
  assert.match(lines, /loose limit 27 in objects\/17\/.*28 entries/);
  assert.match(lines, /objects\/maintenance\.lock since/);
});

test('readClaims degrades to "none known" when the claim read fails — never a misattribution', () => {
  assert.equal(
    readClaims({
      heldClaims: () => {
        throw new Error('timed out');
      },
    }).size,
    0,
  );
  assert.deepEqual(
    [...readClaims({ heldClaims: () => ({ 2468: { sha: 'abc' }, 2524: { sha: 'def' } }) })],
    ['2468', '2524'],
  );
});

test('readClaims reports only HELD plans, against the repo root (plan 3756)', () => {
  // The seam is the held-claim reader, not a raw ls-remote: since plan 3756 a released claim
  // leaves its ref in place, so ref existence would mark landed plans as claimed and withhold
  // them from every drain firing. heldClaimsMap resolves the tips and is itself capped.
  let seenDir = null;
  readClaims({
    heldClaims: (dir) => {
      seenDir = dir;
      return {};
    },
  });
  assert.match(seenDir, /vetapp/);
});

// ── plan 3816 fix round (review Fix 3): honest per-run snapshot provenance ────────────────────
// Each oracle call reports the snapshot it itself read (queue-drain.mjs main()'s additive
// `originSha` field); this board renders straight off those payloads instead of a third,
// independently-timed git read. Since plan 4551 the board reads two runs: the claude pool at
// `--env full` (required) and at `--env browser` (optional).

test('originHeaderLine: the claude run alone — a single short sha', () => {
  assert.equal(
    originHeaderLine({ claude: { originSha: 'abcdef1234567890' } }),
    'source: origin/master @ abcdef1',
  );
});

test('originHeaderLine: a missing/null claude originSha renders "(unknown)" — never a partial/guessed sha', () => {
  assert.equal(
    originHeaderLine({ claude: { originSha: null } }),
    'source: origin/master @ (unknown)',
  );
  assert.equal(
    originHeaderLine({ claude: { originSha: null }, claudeBrowser: { originSha: 'abcdef1234' } }),
    'source: origin/master @ (unknown)',
    'the browser run never stands in for the required full-env run',
  );
  assert.equal(
    originHeaderLine({}),
    'source: origin/master @ (unknown)',
    'a wholly malformed payload degrades the same way, never throws',
  );
});

// ── plan 3816 fix round 2, Fix E: compare FULL shas, only shorten for display ──────────────────
// Two DIFFERENT commits that happen to share a 7-char prefix must never render as "agreed".
test('originHeaderLine: two full shas sharing a 7-char prefix but differing beyond it are NOT treated as agreeing (Fix E)', () => {
  assert.equal(
    originHeaderLine({
      claude: { originSha: 'abcdef1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      claudeBrowser: { originSha: 'abcdef1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    }),
    'source: origin/master @ abcdef1 / abcdef1 (snapshots differ)',
    'a 7-char prefix collision must still be reported as differing snapshots, not agreement',
  );
});

test('originHeaderLine: identical FULL shas still render as agreement (display still shortens to 7)', () => {
  assert.equal(
    originHeaderLine({
      claude: { originSha: 'abcdef1111111111111111111111111111111111' },
      claudeBrowser: { originSha: 'abcdef1111111111111111111111111111111111' },
    }),
    'source: origin/master @ abcdef1',
  );
});

test('originHeaderLine: a browser run reading a DIFFERENT snapshot is flagged as differing — the header must not silently ignore it', () => {
  assert.equal(
    originHeaderLine({
      claude: { originSha: 'aaaaaaa1111111111' },
      claudeBrowser: { originSha: 'bbbbbbb2222222222' },
    }),
    'source: origin/master @ aaaaaaa / bbbbbbb (snapshots differ)',
  );
});

test('originHeaderLine: a browser run absent, or present with no sha of its own, does not force (unknown) when the claude run is healthy', () => {
  const sha = 'abcdef1234567890';
  assert.equal(originHeaderLine({ claude: { originSha: sha } }), 'source: origin/master @ abcdef1');
  assert.equal(
    originHeaderLine({ claude: { originSha: sha }, claudeBrowser: { originSha: null } }),
    'source: origin/master @ abcdef1',
  );
});

// ── plan 3816 fix round 2, Fix D / fix round 3: surface fetch degradation and unreadable skips ──
// Both used to log ONLY to the oracle child process's stderr, which runOracle discards on success.
test('originHeaderLine: either run reporting originFetchFailed appends the stale-board warning (Fix D)', () => {
  const sha = 'aaaaaaa1234567890';
  for (const [claude, claudeBrowser] of [
    [
      { originSha: sha, originFetchFailed: true },
      { originSha: sha, originFetchFailed: false },
    ],
    [
      { originSha: sha, originFetchFailed: false },
      { originSha: sha, originFetchFailed: true },
    ],
  ]) {
    assert.equal(
      originHeaderLine({ claude, claudeBrowser }),
      'source: origin/master @ aaaaaaa — WARNING: origin fetch failed, board may be stale',
    );
  }
});

test('originHeaderLine: originFetchFailed false/absent never appends the warning', () => {
  const sha = 'aaaaaaa1234567890';
  assert.equal(
    originHeaderLine({ claude: { originSha: sha, originFetchFailed: false } }),
    'source: origin/master @ aaaaaaa',
  );
  assert.equal(
    originHeaderLine({ claude: { originSha: sha } }),
    'source: origin/master @ aaaaaaa',
    'a payload with no originFetchFailed field at all is non-fatal and warns nothing',
  );
});

test('originHeaderLine: either run reporting originSkippedUnreadable > 0 appends the unreadable-skip warning, the worse count winning', () => {
  const sha = 'aaaaaaa1234567890';
  assert.equal(
    originHeaderLine({ claude: { originSha: sha, originSkippedUnreadable: 1 } }),
    'source: origin/master @ aaaaaaa — WARNING: 1 ready plan(s) unreadable at that snapshot and omitted',
  );
  assert.equal(
    originHeaderLine({
      claude: { originSha: sha, originSkippedUnreadable: 1 },
      claudeBrowser: { originSha: sha, originSkippedUnreadable: 2 },
    }),
    'source: origin/master @ aaaaaaa — WARNING: 2 ready plan(s) unreadable at that snapshot and omitted',
  );
  assert.equal(
    originHeaderLine({ claude: { originSha: sha, originSkippedUnreadable: 0 } }),
    'source: origin/master @ aaaaaaa',
  );
});

test('originHeaderLine: a failed fetch AND an unreadable-blob skip both warn, fetch-failure FIRST', () => {
  assert.equal(
    originHeaderLine({
      claude: {
        originSha: 'aaaaaaa1234567890',
        originFetchFailed: true,
        originSkippedUnreadable: 1,
      },
    }),
    'source: origin/master @ aaaaaaa — WARNING: origin fetch failed, board may be stale' +
      ' — WARNING: 1 ready plan(s) unreadable at that snapshot and omitted',
  );
});

// review round 2, finding #1/E: a FAILED browser tier warns (after the fetch/skip warnings) and
// never forces (unknown); a SKIPPED one (no ready plan needed it) or an ok one never warns.
test('originHeaderLine: browserTierStatus failed warns after the other warnings; skipped/ok/absent never warn', () => {
  const sha = 'abcdef1234567890';
  assert.equal(
    originHeaderLine({ claude: { originSha: sha }, browserTierStatus: 'failed' }),
    'source: origin/master @ abcdef1 — WARNING: the browser-env tier could not be reached this ' +
      'run; no browser-only promotions/revisions applied',
  );
  const withAll = originHeaderLine({
    claude: { originSha: sha, originFetchFailed: true },
    browserTierStatus: 'failed',
  });
  assert.ok(
    withAll.indexOf('origin fetch failed') > -1 &&
      withAll.indexOf('browser-env tier could not be reached') >
        withAll.indexOf('origin fetch failed'),
    'fetch warning still comes before the browser one',
  );
  for (const browserTierStatus of ['skipped', 'ok', undefined]) {
    assert.equal(
      originHeaderLine({ claude: { originSha: sha }, browserTierStatus }),
      'source: origin/master @ abcdef1',
      `${browserTierStatus} never warns`,
    );
  }
});

// ── plan 4398 C2: the land-only section ─────────────────────────────────────────────────────
function landPlan({
  bounces = null,
  landCloudExec = null,
  adopt = 'worktree-4395-x',
  note = false,
} = {}) {
  const body = [
    '---',
    'summary: t',
    'cloudExec: true',
    ...(adopt ? [`adoptBranch: ${adopt}`] : []),
    ...(bounces != null ? [`landBounces: ${bounces}`] : []),
    ...(landCloudExec != null ? [`landCloudExec: ${landCloudExec}`] : []),
    '---',
    '',
    '# T',
  ].join('\n');
  return note ? `${body}\n\n## Cloud-land hand-off 2026-09-29T00:00:00Z\n` : body;
}

// plan 5282: the bounce counter is retired, so a stale `landBounces:` stamp no longer lists a plan.
test('plan 4398: landOnlyRows lists landCloudExec:false plans, nothing else', () => {
  const rows = landOnlyRows([
    { id: '4401', folder: 'ready', slug: '4401-plain', content: landPlan() },
    {
      id: '4395',
      folder: 'ready',
      slug: '4395-x',
      content: landPlan({ bounces: 2, landCloudExec: 'false' }),
    },
    {
      id: '4342',
      folder: 'in-progress',
      slug: '4342-y',
      content: landPlan({ landCloudExec: 'false', adopt: 'worktree-4342-y', note: true }),
    },
    {
      // review ee9610: a bare flip beside an adoptBranch with no hand-off note may name a
      // half-built continuation — not a plan waiting on a land.
      id: '4271',
      folder: 'ready',
      slug: '4271-half',
      content: landPlan({ landCloudExec: 'false', adopt: 'worktree-4271-half' }),
    },
    {
      id: '4399',
      folder: 'ready',
      slug: '4399-once',
      content: landPlan({ bounces: 1, landCloudExec: 'true' }),
    },
  ]);
  assert.deepEqual(
    rows.map((r) => [r.id, r.folder, r.adoptBranch, r.why]),
    [['4342', 'in-progress', 'worktree-4342-y', 'landCloudExec: false']],
  );
});

test('plan 4398: renderLandOnly names each plan and its branch, and says so when there are none', () => {
  assert.match(renderLandOnly([]), /no plan is waiting on a local land/);
  const out = renderLandOnly([
    {
      id: '4395',
      folder: 'ready',
      slug: '4395-x',
      adoptBranch: 'worktree-4395-x',
      why: 'landCloudExec: false',
    },
    { id: '4396', folder: 'ready', slug: '4396-z', adoptBranch: null, why: 'landCloudExec: false' },
  ]);
  assert.match(out, /2 plan\(s\) the cloud will not land/);
  assert.match(out, /4395 {2}ready\/ {2}4395-x {2}— landCloudExec: false; adopt worktree-4395-x/);
  assert.match(out, /4396 .*NO adoptBranch stamped/);
});

test('plan 4398: loadLandOnlyPlans judges each plan on the bytes the shared walker read', () => {
  const files = {
    '/p/ready/4395-x.md': landPlan({ landCloudExec: 'false', note: true }),
    '/p/in-progress/4342-y.md': landPlan(),
  };
  const collect = ({ readFile }) => ({
    4395: {
      path: '/p/ready/4395-x.md',
      folder: 'ready',
      ...(readFile('/p/ready/4395-x.md') && {}),
    },
    4342: {
      path: '/p/in-progress/4342-y.md',
      folder: 'in-progress',
      ...(readFile('/p/in-progress/4342-y.md') && {}),
    },
  });
  const plans = loadLandOnlyPlans({
    collect,
    readFile: (p) => files[p],
    resolveRef: () => null,
    warn: () => {},
  });
  assert.deepEqual(
    plans.map((x) => [x.id, x.folder, x.slug]),
    [
      ['4342', 'in-progress', '4342-y'],
      ['4395', 'ready', '4395-x'],
    ],
  );
  assert.deepEqual(
    landOnlyRows(plans).map((r) => r.id),
    ['4395'],
  );
});

test('054f3e: strict claims-only read preserves tombstones and propagates faults', () => {
  const snapshot = {
    manifest: { phase2Complete: true },
    get reader() {
      throw new Error('board must not be read');
    },
  };
  assert.deepEqual(
    [
      ...readClaims({
        snapshot,
        heldClaims: () => ({ '001': { released: false }, '002': { released: true } }),
      }),
    ],
    ['001'],
  );
  assert.throws(
    () =>
      readClaims({
        snapshot,
        heldClaims: () => {
          throw new Error('unreadable claim');
        },
      }),
    /unreadable claim/,
  );
});

test('5529: hand-back rows without a branch say to claim locally', () => {
  const rows = landOnlyRows([
    {
      id: '5529',
      folder: 'ready',
      slug: '5529-x',
      content:
        '---\ncloudHandbacks: 2\n---\n\n## Cloud hand-backs\n\n- now cloud ready/ — needs local work\n',
    },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'cloud-handbacks');
  assert.match(
    renderLandOnly(rows),
    /— 2 cloud hand-backs — needs local work; no adoptBranch: claim locally to continue/,
  );
});

test('5529: header building guidance appears only with cloud hand-back rows', () => {
  const guidance = 'Cloud hand-back rows may still need building; claim them locally.';
  const handback = landOnlyRows([
    { id: '5529', folder: 'ready', slug: '5529-x', content: '---\ncloudHandbacks: 2\n---\n' },
  ]);
  // Display text must not decide either the guidance or the missing-branch action.
  handback[0].why = 'local work required';
  const landOnly = [
    {
      id: '5530',
      folder: 'ready',
      slug: '5530-x',
      kind: 'land-local-only',
      why: '2 cloud hand-backs — display text only',
      adoptBranch: null,
    },
  ];
  assert.match(renderLandOnly(handback), /no adoptBranch: claim locally to continue/);
  assert.match(renderLandOnly(landOnly), /NO adoptBranch stamped \(find the built branch first\)/);
  assert.ok(renderLandOnly(handback).split('\n')[0].includes(guidance));
  assert.ok(
    renderLandOnly([...landOnly, ...handback])
      .split('\n')[0]
      .includes(guidance),
  );
  assert.ok(!renderLandOnly(landOnly).includes(guidance));
  assert.ok(!renderLandOnly([]).includes(guidance));
});

// ── plan 8131: the board shows the drain's mail-closeout group, never re-decides ──
test('plan 8131: board and drain agree on the mail-closeout group', async () => {
  const { parseDrainMeta, selectEligible } = await import('./queue-drain.mjs');
  const body = (keys) =>
    `---\n${keys.join('\n')}\n---\n\n> 🟩 **SEED-WRITE: NO** — test.\n\n# T\n\nx\n`;
  const files = [
    ['4301-Mail-mail-high.md', body(['priority: high', 'priorityBy: directive mail-request'])],
    ['4303-Other-medium.md', body(['priority: medium'])],
    [
      '4305-Mail-closeout.md',
      body(['priority: high', 'priorityBy: directive mail-request', 'phase: mail-closeout']),
    ],
  ];
  const drain = selectEligible(files.map(([n, c]) => parseDrainMeta(n, c)));
  const stamps = Object.fromEntries(
    files.map(([n, c]) => [idOf(n), { ...readPlanStamps(c), execModel: 'claude' }]),
  );
  const board = buildBoard({ claude: drain, stamps });
  const row = (id) => board.rows.find((r) => r.id === id);

  // Same verdicts as the drain, row by row.
  for (const id of ['4301', '4303']) assert.equal(row(id).eligible, true, id);
  assert.equal(row('4305').mailCloseout, true);
  assert.equal(row('4305').eligible, false);
  assert.equal(board.counts.mailCloseout, 1);
  assert.equal(board.counts.takeable, 2);
  // The close-out row prints a ⛔ footnote for nothing: it has its own group.
  assert.ok(![...board.footnotes.values()].some((f) => f.label === 'mail-closeout'));

  const text = renderReadyBoard(board);
  assert.match(text, /Mail-request close-out \(delivered, continued locally, not buildable\)/);
  assert.match(text, /mail-closeout \(4305\) — mail-closeout: delivered mail-request plan/);
  assert.match(text, /1 more continue locally as mail-request close-outs \(not buildable\)/);
});

// ── plan 9479: one fetch, one listing ─────────────────────────────────────────────────────────

test('plan 9479: the listed tips travel from the checker to the inputs, and the claims read there to readClaims', async () => {
  const boardTips = { claims: { 2468: 'a'.repeat(40) }, queue: 'b'.repeat(40) };
  const gathered = await gatherOracleRuns({
    runOracle: async () => ({ full: {}, browser: {}, boardTips }),
  });
  assert.deepEqual(gathered.boardTips, boardTips);
  assert.equal(
    'boardTips' in (await gatherOracleRuns({ runOracle: async () => ({ full: {}, browser: {} }) })),
    false,
  );
  const claims = new Map([
    ['2468', { released: false }],
    ['2469', { released: true }],
  ]);
  const seen = {};
  const snapshot = { manifest: { phase2Complete: true } };
  const code = await main({
    gather: async () => gathered,
    findMain: () => tmpdir(),
    loadInputs: (opts) => {
      seen.boardTips = opts.boardTips;
      return { stamps: {}, snapshot, epics: {}, claims };
    },
    getClaims: (opts) => {
      seen.claims = opts.claims;
      return new Set();
    },
    print: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(seen, { boardTips, claims });
  const heldClaims = () => assert.fail('the claims were read already');
  assert.deepEqual([...readClaims({ snapshot, claims, heldClaims })], ['2468'], 'released is free');
});

test('plan 9479: loadBoardInputs hands one holder to the plan reader and returns the claims it ends up with', () => {
  const io = { exists: () => true, list: () => [], read: () => null, prefetch: () => {} };
  const load = ({ phase2Complete = true, sourcesOf, ioOf }) =>
    loadBoardInputs({
      repoRoot: 'C:/fake',
      boardTips: 'tips',
      readSnapshot: () => ({ manifest: { phase2Complete } }),
      sourcesOf,
      ioOf,
    });
  const ready = new Map([['1', {}]]);
  let asked = null;
  const reused = load({
    sourcesOf: (...args) => {
      asked = args;
      return { claims: ready };
    },
    ioOf: (_root, _snapshot, { boardSources }) => {
      assert.equal(boardSources.claims, ready);
      return io;
    },
  });
  assert.deepEqual(asked, ['C:/fake', 'tips']);
  assert.equal(reused.claims, ready);
  // Nothing could be reused, and the plan reader had to read the claims itself.
  const read = load({
    sourcesOf: () => ({}),
    ioOf: (_root, _snapshot, { boardSources }) => {
      boardSources.claims = ready;
      return io;
    },
  });
  assert.equal(read.claims, ready);
  // Nobody read them: readClaims does.
  assert.equal(load({ sourcesOf: () => ({}), ioOf: () => io }).claims, null);
  // A legacy store keeps its best-effort read and never looks at the tips.
  const legacy = load({
    phase2Complete: false,
    sourcesOf: () => assert.fail('no tips on a legacy store'),
    ioOf: () => io,
  });
  assert.equal(legacy.claims, null);
});

// The real command against a throwaway repo and origin. Git's own trace counts what ran.
function boardRepo() {
  const plan = (id, extra = [], epic = ['epic: none']) =>
    [
      '---',
      'summary: board test',
      ...epic,
      'stage: specced',
      'specReview: abc1234',
      'execModel: claude',
      'cloudExec: true',
      ...extra,
      '---',
      '',
      '> 🟩 **SEED-WRITE: NO** — test.',
      '> 💰 **Cost forecast:** $0 — no LLM.',
      '',
      `# Plan ${id}`,
      '',
    ].join('\n');
  const repo = makeIsolatedRepo({
    prefix: 'board9479',
    basename: '7401-Infra-free.md',
    body: plan(7401),
  });
  const put = (rel, text) => writeFileSync(join(repo.dir, 'docs/superpowers/plans', rel), text);
  put('ready/7402-Infra-claimed.md', plan(7402));
  put('ready/7403-Infra-released.md', plan(7403, ['cloudEnv: browser']));
  put('ready/7404-Infra-branch.md', plan(7404, [], ['epic: board-epic', 'epicStep: 2']));
  put('in-progress/7405-Infra-busy.md', plan(7405));
  repo.g('add', '-A');
  repo.g('commit', '-qm', 'more plans');
  repo.g('push', '-q', 'origin', 'master');
  seedPlanStore(repo.dir);
  updatePlanStoreManifest(repo.dir, { phase2Complete: true, evidence: { fixture: true } });
  repo.g('rm', '-q', '-r', '--', 'docs/superpowers/plans');
  repo.g('commit', '-qm', 'no tracked plan files');
  repo.g('push', '-q', 'origin', 'master');

  const tree = execFileSync('git', ['-C', repo.dir, 'mktree'], { input: '', encoding: 'utf8' });
  const claim = (id, { released = false } = {}) => {
    const message = buildClaimMessage({
      planId: String(id),
      sessionUuid: 'other-session',
      host: 'host-a',
      iso: '2026-12-30T00:00:00Z',
    });
    const sha = repo
      .g(
        'commit-tree',
        tree.trim(),
        '-m',
        released ? message.replace('claim plan=', 'claim RELEASED plan=') : message,
      )
      .trim();
    repo.g('push', '-q', '--force', 'origin', `${sha}:refs/heads/coord/claims/${id}`);
  };
  claim(7402);
  claim(7403, { released: true });
  claim(7405);
  publishToRef({
    repoDir: repo.dir,
    ref: QUEUE_REF.slice('refs/heads/'.length),
    message: 'queue',
    tool: 'fixture',
    preserveFormatting: true,
    mutate: () => ({ [QUEUE_DOC_NAME]: initialQueueDoc() }),
  });
  repo.g('push', '-q', 'origin', 'HEAD~1:refs/heads/worktree-7404-Infra-branch');
  writeDrainStatus(repo.dir, '7404-Infra-branch', { blockedOn: 'a-guard' });
  const traceDir = mkdtempSync(join(tmpdir(), 'board9479-trace-'));
  let runs = 0;
  const board = () => {
    const trace = join(traceDir, `${++runs}.json`);
    const r = spawnSync(process.execPath, [repo.toolPath('ready-board.mjs')], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, COORD_MAIN_DIR: repo.dir, GIT_TRACE2_EVENT: trace },
    });
    // Only the commands our own processes started: a nested one has its parent's id before a slash.
    const git = readFileSync(trace, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((e) => e.event === 'start' && !e.sid.includes('/'))
      .map((e) =>
        e.argv
          .slice(1)
          .join(' ')
          .replace(/^(-C \S+ )+/, ''),
      );
    return { code: r.status, out: r.stdout, err: r.stderr, git };
  };
  return {
    repo,
    claim,
    board,
    cleanup: () => {
      repo.cleanup();
      rmSync(traceDir, { recursive: true, force: true });
    },
  };
}
const startingWith = (git, word) => git.filter((c) => c.startsWith(`${word} `));
const rowOf = (out, id) => out.split('\n').find((l) => l.includes(`│ ${id} │`)) ?? '';

test('plan 9479: a populated board makes one fetch, one listing and one history read, keeps its stamps and epics, and a claim taken later still shows', () => {
  const f = boardRepo();
  try {
    const first = f.board();
    assert.equal(first.code, 0, first.err);
    const fetches = startingWith(first.git, 'fetch');
    assert.equal(fetches.length, 1, fetches.join('\n'));
    for (const ref of ['master', 'coord/plans', 'coord/claims/*', 'coord/landing-queue'])
      assert.equal(fetches[0].split(`+refs/heads/${ref}:`).length, 2, `${ref} once`);
    assert.match(fetches[0], /claude\/status\/\*/);
    assert.equal(startingWith(first.git, 'ls-remote').length, 1);
    assert.equal(startingWith(first.git, 'rev-list').length, 1);
    assert.deepEqual(startingWith(first.git, 'log'), [], 'no history read per branch');
    // One store load in the checker, one in the board: each lists the store's records once.
    const loads = startingWith(first.git, 'ls-tree').filter((c) => c.endsWith(' records/'));
    assert.equal(loads.length, 2, loads.join('\n'));

    assert.match(rowOf(first.out, 7401), /ELIGIBLE/);
    assert.match(rowOf(first.out, 7402), /claimed/i);
    assert.match(rowOf(first.out, 7403), /ELIGIBLE \(browser\)/, 'a released claim is free');

    // The stamps and epics come from the plan store through the real reader, and are the ones a
    // reader that lists every folder afresh gives.
    assert.match(rowOf(first.out, 7404), /board-epic · 2/);
    const root = f.repo.dir;
    const cached = loadBoardInputs({ repoRoot: root });
    let listed = 0;
    const afresh = loadBoardInputs({
      repoRoot: root,
      ioOf: (dir, snapshot, opts) => ({
        ...planIoOf(dir, snapshot, opts),
        list: (...args) => {
          listed++;
          const pins = { plansSha: snapshot.sha, policyRef: snapshot.policySha };
          return planIoOf(dir, readPlanSnapshot(dir, pins), opts).list(...args);
        },
      }),
    });
    assert.ok(listed > 0);
    assert.deepEqual(cached.stamps, afresh.stamps);
    assert.deepEqual(cached.epics, afresh.epics);
    const none = { epic: null, epicStep: null };
    assert.deepEqual(cached.epics, {
      7401: none,
      7402: none,
      7403: none,
      7404: { epic: 'board-epic', epicStep: 2 },
      7405: none,
    });
    assert.deepEqual(
      Object.entries(cached.stamps).map(([id, s]) => [id, s.folder, s.stage, s.cloudEnv]),
      [
        ['7401', 'ready', 'specced', null],
        ['7402', 'ready', 'specced', null],
        ['7403', 'ready', 'specced', 'browser'],
        ['7404', 'ready', 'specced', null],
        ['7405', 'in-progress', 'specced', null],
      ],
    );

    // The next run sees a claim taken and one released in between.
    f.claim(7401);
    f.claim(7402, { released: true });
    const second = f.board();
    assert.match(rowOf(second.out, 7401), /claimed/i);
    assert.match(rowOf(second.out, 7402), /ELIGIBLE/);
    assert.equal(startingWith(second.git, 'fetch').length, 1);

    // A combined fetch that cannot succeed (no queue on origin) falls back to the separate reads.
    f.repo.g('push', '-q', 'origin', `:${QUEUE_REF}`);
    const third = f.board();
    assert.equal(third.code, 0, third.err);
    assert.equal(third.out, second.out, 'the same board');
    assert.ok(startingWith(third.git, 'fetch').length > 1);
  } finally {
    f.cleanup();
  }
});
