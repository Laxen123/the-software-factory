// scripts/mine-sonnet-lane-executor-telemetry.test.mjs — plan 2488.
//
// The regression pin for the LAST inline frontmatter parser in this repo's scripts/. Plan 2423
// built `read-plan-stamps.mjs` and swapped this miner's `cloudExec` read onto it, deliberately
// leaving `execModel`/`stage`/`specReview` on hand-rolled `body.match(/^key:\s*(\S+)/m)` regexes
// read off an LF-ONLY fence (`text.match(/^---\n([\s\S]*?)\n---/)`). Both defects are real and
// this file pins both, because this miner LABELS THE ARMS that `queue-drain.mjs` routed — a
// reader that disagrees with the oracle silently mislabels the very comparison plan 2346 exists
// to measure:
//
//  1. THE LF-ONLY FENCE (the plan-1650 class): a CRLF-EOL plan body yields `fm === null`, so
//     EVERY stamp reads absent and the plan lands in the `unclassified` arm. Committed plans are
//     `eol=lf` today, so this fails silently rather than loudly — exactly the shape that survives
//     unnoticed. `readFrontmatterScalar` splits on /\r?\n/.
//  2. THE `\S+` FIRST-TOKEN CAPTURE: `queue-drain.mjs` compares the WHOLE `execModel:` scalar to
//     'fable', so a decorated stamp like `execModel: fable CONFIRMED — …` routes to the SONNET
//     lane — while the `\S+` capture stopped at the first space, read it as bare `fable`, and
//     labelled it fable-arm. Oracle agreement, not merely "one parser", is the point (see
//     read-plan-stamps.mjs's header).
//     MEASURED SCOPE (2026-07-26), so the pin is not oversold: this divergence is LATENT, not
//     live. See read-plan-stamps.mjs's `DECORATED_EXECMODEL_VALUES_MEASURED` export for the
//     measured corpus count (plan 2495 put that fact in ONE place instead of four) — every one
//     of those values is `fable # <comment>` shaped, so the capture stops at the space, the
//     scalar read strips the comment, and both land on `fable`. Zero frontmatter values in the
//     tree make the two readers disagree today. The `# `-less shape is one humans do write in
//     plan PROSE (archive/1587's spec verdict: `execModel: fable CONFIRMED — the composer IS
//     it`; that file's actual frontmatter is a bare `fable`), and this test is what stops the
//     first one to reach a frontmatter block from silently re-splitting the lane verdict.
//
// buildPlanIndex takes its plans root as a parameter purely so these tests can hand it a fixture
// tree; the miner's own call still uses the module default.
//
// Plan 2495: buildPlanIndex() now delegates its tree walk to collectPlanStamps()
// (read-plan-stamps.mjs) instead of hand-rolling a second one, so these are now an END-TO-END pin
// (the delegation is wired correctly + buildPlanIndex's own re-shaping) rather than a pin on a
// private parser. The underlying CRLF/decorated-value correctness lives in
// read-plan-stamps.test.mjs; keeping both here too is deliberate — this file is what catches a
// future buildPlanIndex change that stops calling collectPlanStamps correctly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { buildPlanIndex } from './mine-sonnet-lane-executor-telemetry.mjs';

// A plan-shaped body whose `summary:` is inflated the way real plans are, mirroring
// read-plan-stamps.test.mjs's fixture so both pins exercise the same byte geometry.
function planContent({ keys = [], eol = '\n' } = {}) {
  const summary = `A summary long enough to push the stamps past a head slice. ${'x'.repeat(2000)}`;
  return ['---', `summary: '${summary}'`, ...keys, '---', '', '# A plan', ''].join(eol);
}

function makeTree(files) {
  const root = mkdtempSync(join(tmpdir(), 'mine-telemetry-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function withTree(files, fn) {
  const root = makeTree(files);
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('buildPlanIndex keys by plan id and carries the status folder', () => {
  withTree(
    {
      'ready/2482-Coord-thing.md': planContent({
        keys: ['stage: specced', 'execModel: sonnet', 'cloudExec: true', 'specReview: 1b9b59952'],
      }),
    },
    (root) => {
      const rec = buildPlanIndex(root).get('2482');
      assert.equal(rec.execModel, 'sonnet');
      assert.equal(rec.stage, 'specced');
      assert.equal(rec.cloudExec, 'true');
      assert.equal(rec.specReview, '1b9b59952');
      assert.equal(rec.planType, 'specced');
      assert.equal(rec.dir, 'ready');
    },
  );
});

// PIN 1 — the LF-only fence. RED before this plan: every stamp read null and the plan fell into
// the `unclassified` arm with the note "no plan frontmatter".
test('buildPlanIndex reads a CRLF plan file (plan 1650 class — the LF-only fence)', () => {
  withTree(
    {
      'ready/2482-Coord-crlf.md': planContent({
        keys: ['stage: specced', 'execModel: sonnet', 'cloudExec: false', 'specReview: 1b9b59952'],
        eol: '\r\n',
      }),
    },
    (root) => {
      const rec = buildPlanIndex(root).get('2482');
      assert.equal(rec.execModel, 'sonnet', 'CRLF frontmatter must not read as absent');
      assert.equal(rec.stage, 'specced');
      assert.equal(rec.cloudExec, 'false');
      assert.equal(rec.specReview, '1b9b59952');
    },
  );
});

// PIN 2 — oracle agreement on a decorated stamp. queue-drain.mjs compares the whole scalar to
// 'fable', so it routes these to the SONNET lane; the retired `\S+` capture said bare 'fable'.
test('buildPlanIndex does not truncate a decorated execModel to its first token', () => {
  withTree(
    {
      // Synthetic ids: no plan in the tree carries these values IN FRONTMATTER today (see the
      // measured-scope note in the header) — the pin is against the shape, not against a row.
      'archive/9001-FABLE-decorated.md': planContent({
        keys: ['execModel: fable CONFIRMED — the composer IS it'],
      }),
      'archive/9002-FABLE-punctuated.md': planContent({ keys: ['execModel: fable.'] }),
    },
    (root) => {
      const index = buildPlanIndex(root);
      assert.equal(index.get('9001').execModel, 'fable confirmed — the composer is it');
      assert.equal(index.get('9002').execModel, 'fable.');
      // …and the retired `\S+` capture stopped at the first space, so the CONFIRMED stamp came
      // out as the bare fable arm while the oracle had routed it to the sonnet lane. (`fable.`
      // survived `\S+` intact and is here as the near-miss twin — the capture is wrong about
      // WHERE it stops, not about every decorated value.)
      assert.equal(
        ('execModel: fable CONFIRMED — the composer IS it'.match(/^execModel:\s*(\S+)/m) || [])[1],
        'fable',
        'the retired capture truncated this to the bare fable arm',
      );
    },
  );
});

test('buildPlanIndex lower-cases execModel/stage the way queue-drain normalizes them', () => {
  withTree(
    { 'ready/2482-Coord-cased.md': planContent({ keys: ['execModel: Sonnet', 'stage: Specced'] }) },
    (root) => {
      const rec = buildPlanIndex(root).get('2482');
      assert.equal(rec.execModel, 'sonnet');
      assert.equal(rec.stage, 'specced');
    },
  );
});

// A trailing YAML inline comment on a hand-stamp is real and in-tree today
// (`specReview: exempt-mechanical # no judgment call — reuse plan-605 tooling on 2 known rows`).
// The `\S+` capture got 'exempt-mechanical' by accident of tokenization; the scalar read gets it
// by stripping the comment, which is also what assert-pipeline-field-specreview.mjs does.
test('buildPlanIndex strips a trailing inline comment from specReview (planType stays mechanical)', () => {
  withTree(
    {
      'ready/2482-Coord-mech.md': planContent({
        keys: ['specReview: exempt-mechanical # no judgment call — reuse plan-605 tooling'],
      }),
    },
    (root) => {
      const rec = buildPlanIndex(root).get('2482');
      assert.equal(rec.specReview, 'exempt-mechanical');
      assert.equal(rec.planType, 'mechanical');
    },
  );
});

test('buildPlanIndex: an absent frontmatter block reads every stamp null, planType unknown', () => {
  withTree({ 'ready/2482-Coord-bare.md': '# A plan with no frontmatter\n\nbody\n' }, (root) => {
    const rec = buildPlanIndex(root).get('2482');
    assert.equal(rec.execModel, null);
    assert.equal(rec.stage, null);
    assert.equal(rec.cloudExec, null);
    assert.equal(rec.specReview, null);
    assert.equal(rec.planType, 'unknown');
  });
});

// An empty `specReview:` must be indistinguishable from an absent one — readFrontmatterScalar
// returns '' for both, and a bare '' would make planType read 'unknown' either way, but the
// RECORD would carry '' instead of null and quietly change the JSON the mining report emits.
test('buildPlanIndex: an empty specReview scalar reads null, not empty string', () => {
  withTree({ 'ready/2482-Coord-empty.md': planContent({ keys: ['specReview:'] }) }, (root) => {
    const rec = buildPlanIndex(root).get('2482');
    assert.equal(rec.specReview, null);
    assert.equal(rec.planType, 'unknown');
  });
});

test('buildPlanIndex ignores non-.md files and un-numbered plan names', () => {
  withTree(
    {
      'ready/2482-Coord-thing.md': planContent({ keys: ['execModel: sonnet'] }),
      'ready/README.md': '# not a plan\n',
      'ready/2483-notes.txt': planContent({ keys: ['execModel: fable'] }),
    },
    (root) => {
      assert.deepEqual([...buildPlanIndex(root).keys()], ['2482']);
    },
  );
});

// PLAN 2495 acceptance criterion 3: a plan file must be frontmatter-parsed AT MOST ONCE per miner
// pass. Before this plan, buildPlanIndex read each file once but then parsed it TWICE — once via
// readPlanStamps(text) (for stage/execModel/cloudExec/…) and a SECOND time via a standalone
// readFrontmatterScalar(text, 'specReview') call — and that was on top of a wholly separate
// hand-rolled tree walk duplicating collectPlanStamps()'s own. Now buildPlanIndex delegates the
// whole walk (one readFileSync per plan, specReview read alongside the other stamps in the same
// collectPlanStamps loop iteration) instead of doing any of its own file I/O. Pin the read count,
// not just the parsed values, so a future regression that re-introduces a second per-file read
// goes red here even if it happens to produce the same output.
test('buildPlanIndex reads each plan file exactly once per pass (plan 2495: no second frontmatter parse)', () => {
  withTree(
    {
      'ready/2482-Coord-thing.md': planContent({
        keys: ['execModel: sonnet', 'specReview: 1b9b59952'],
      }),
      'archive/1000-Coord-old.md': planContent({ keys: ['execModel: fable'] }),
    },
    (root) => {
      const readCounts = new Map();
      const countingReadFile = (p) => {
        readCounts.set(p, (readCounts.get(p) || 0) + 1);
        return readFileSync(p, 'utf8');
      };
      const index = buildPlanIndex(root, { readFile: countingReadFile });
      assert.equal(index.get('2482').specReview, '1b9b59952');
      assert.equal(index.size, 2, 'both the active and archived plan must still be indexed');
      assert.deepEqual(
        [...readCounts.values()],
        readCounts.size ? Array(readCounts.size).fill(1) : [],
        'every plan file must be read exactly once',
      );
      assert.equal(readCounts.size, 2, 'both fixture files must have been read');
    },
  );
});

// ── plan 2460 Phase 2: executor-provenance stamp — parseExecutor + classifyArm ────
// classifyArm had ZERO coverage before this plan (only buildPlanIndex was pinned above),
// so these are new scaffolding, not an extension of an existing suite.

import {
  parseExecutor,
  classifyArm,
  isClaudeLaneStamp,
  cloudExecShapeMismatch,
} from './mine-sonnet-lane-executor-telemetry.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

function sessionStub({ host = 'DESKTOP-X', executorLine = null } = {}) {
  const lines = [
    '# 2026-07-26 (session 9001 — pick up plan 2460: 2460-x)',
    '',
    '**Status:** ✅ COMPLETED — closed via done-worktree.',
    '**Plan:** `docs/superpowers/plans/archive/2460-x.md`',
    `**Host:** \`${host}\``,
  ];
  if (executorLine) lines.push(executorLine);
  lines.push('**Branch:** `worktree-2460-x`', '');
  return lines.join('\n');
}

test('parseExecutor: round-trips the composer-written Executor line', () => {
  const text = sessionStub({
    executorLine: '**Executor:** `cloud-drain` · model `claude-sonnet-5`',
  });
  assert.deepEqual(parseExecutor(text), {
    dispatchMode: 'cloud-drain',
    modelId: 'claude-sonnet-5',
  });
});

test('parseExecutor: a pre-cutover stub with no Executor line reads both fields null', () => {
  const text = sessionStub(); // no executorLine
  assert.deepEqual(parseExecutor(text), { dispatchMode: null, modelId: null });
});

test('classifyArm: each dispatch mode stamp maps to its arm prefix + family, confidence high', () => {
  const cases = [
    ['cloud-drain', 'claude-sonnet-5', 'cloud-sonnet'],
    ['orchestrate-worker', 'claude-opus-5', 'local-orchestrate-opus'],
    ['local-drain-inline', 'fable', 'local-drain-fable'],
    ['interactive', 'unlabeled', 'interactive-unlabeled'],
  ];
  for (const [dispatchMode, modelId, expectedArm] of cases) {
    const r = classifyArm({ execModel: null, cloudExec: null, host: null, dispatchMode, modelId });
    assert.equal(r.arm, expectedArm, `${dispatchMode}/${modelId}`);
    assert.equal(r.confidence, 'high');
  }
});

test('classifyArm: family mapping — opus/sonnet/fable/unlabeled/other', () => {
  const fam = (modelId) => classifyArm({ dispatchMode: 'interactive', modelId }).arm;
  assert.equal(fam('claude-opus-5'), 'interactive-opus');
  assert.equal(fam('claude-sonnet-5'), 'interactive-sonnet');
  assert.equal(fam('claude-fable-5'), 'interactive-fable');
  assert.equal(fam('unlabeled'), 'interactive-unlabeled');
  assert.equal(fam('claude-haiku-4-5'), 'interactive-other');
});

test('classifyArm: NO stamp (dispatchMode null) falls through to the pre-2460 heuristic UNCHANGED', () => {
  // Same three shapes the pre-existing (unexported-until-now) heuristic already handled —
  // this is the regression guard: every pre-cutover record must classify exactly as before.
  const cloudSonnet = classifyArm({
    execModel: 'sonnet',
    cloudExec: 'true',
    host: 'cloud-fable-full',
    dispatchMode: null,
    modelId: null,
  });
  assert.equal(cloudSonnet.arm, 'cloud-sonnet');
  assert.equal(cloudSonnet.confidence, 'high');

  const ambiguousSonnet = classifyArm({
    execModel: 'sonnet',
    cloudExec: 'true',
    host: 'EXAMPLE-HOST',
    dispatchMode: null,
    modelId: null,
  });
  assert.equal(ambiguousSonnet.arm, 'local-sonnet-ambiguous');
  assert.equal(ambiguousSonnet.confidence, 'low');

  const localFable = classifyArm({
    execModel: 'fable',
    cloudExec: null,
    host: 'DESKTOP-T20',
    dispatchMode: null,
    modelId: null,
  });
  assert.equal(localFable.arm, 'local-fable');
  assert.equal(localFable.confidence, 'low');

  const unclassified = classifyArm({
    execModel: null,
    cloudExec: null,
    host: null,
    dispatchMode: null,
    modelId: null,
  });
  assert.equal(unclassified.arm, 'unclassified');
});

// plan 4551: the merged `claude` stamp classifies without crashing; old sonnet/fable stamps keep
// their own arms (asserted above).
test('classifyArm: plan 4551 claude stamp -> cloud-claude / local-claude, never cloud by elimination', () => {
  const base = { execModel: 'claude', cloudExec: null, dispatchMode: null, modelId: null };
  const cloud = classifyArm({ ...base, host: 'cloud-fable-full' });
  assert.equal(cloud.arm, 'cloud-claude');
  assert.equal(cloud.confidence, 'low');
  assert.equal(classifyArm({ ...base, host: 'DESKTOP-T20' }).arm, 'local-claude');
  const unknownHost = classifyArm({ ...base, host: null });
  assert.equal(unknownHost.arm, 'local-claude');
  assert.match(unknownHost.note, /no host recorded/);
});

// plan 3341, reversed by plan 3414/3461 (part 3b corrects part 3's own miss on the LOCAL half):
// sol's local/cloud split used to be a mirror of fable's — a LOCAL host was the unambiguous
// case (high confidence, no drain could ever produce it) and a cloud-shaped one was the
// anomaly (no confidence at all). Plan 3414 added the `sol-single` one-shot cloud routine, and
// plan 3461 made `sol` drain-claimable by the sonnet-full/fable-full cloud drains AND by
// `/local-drain` — so BOTH shapes are now multi-pathway, not just the cloud one: a local-shaped
// sol landing can come from an interactive pickup-plan session (the only pathway before this
// land) OR an autonomous /local-drain claim (new), and this classifier's inputs (host/
// cloudExec/execModel) cannot tell those two pathways apart any more than it can tell apart
// cloud-sol's three. `confidence` measures pathway-identification, not writer identity — both
// local-sol pathways write via `codex exec` (pickup-plan §8.7) either way, so "Sol wrote it" is
// never in doubt, but "was this actually an attended interactive session" (the whole point of
// the sol-lane doctrine) now is. So `local-sol` drops from 'high' to 'low' too, matching
// `cloud-sol` — neither shape gets to claim single-pathway certainty any more.
test('classifyArm: sol — local and cloud are BOTH now multi-pathway (plan 3461 made /local-drain a second local pathway), never "unambiguous"', () => {
  const localSol = classifyArm({
    execModel: 'sol',
    cloudExec: null,
    host: 'DESKTOP-T20',
    dispatchMode: null,
    modelId: null,
  });
  assert.equal(localSol.arm, 'local-sol');
  assert.equal(localSol.confidence, 'low');
  assert.match(localSol.note, /pickup-plan/);
  assert.match(localSol.note, /local-drain/);

  const cloudSol = classifyArm({
    execModel: 'sol',
    cloudExec: null,
    host: 'cloud-fable-full',
    dispatchMode: null,
    modelId: null,
  });
  assert.equal(cloudSol.arm, 'cloud-sol');
  assert.equal(cloudSol.confidence, 'low');
  assert.doesNotMatch(cloudSol.note, /\banomalous\b/);
  assert.match(cloudSol.note, /sonnet-full|fable-full/);
  assert.match(cloudSol.note, /sol-single/);
});

// vetapp plan 3461 review cluster 3, finding C: `shape === 'local' ? … : 'cloud-sol'` used to
// fold an UNKNOWN host shape (no host recorded at all) into `cloud-sol` by elimination — an
// unsupported assertion of cloud provenance. An unknown host must land in the same non-cloud
// bucket the sonnet branch already groups it into, never `cloud-sol`.
test('classifyArm: sol — an unknown host shape (no host recorded) is NOT asserted as cloud-sol', () => {
  const unknownHostSol = classifyArm({
    execModel: 'sol',
    cloudExec: null,
    host: null,
    dispatchMode: null,
    modelId: null,
  });
  assert.equal(unknownHostSol.arm, 'local-sol');
  assert.equal(unknownHostSol.confidence, 'low');
  assert.match(unknownHostSol.note, /no host recorded/);
});

// vetapp plan 3461 review cluster 3b: the FABLE branch had the identical bug, and worse —
// `shape === 'local' ? … : 'cloud-fable'` folded an unknown host into `cloud-fable` at
// `confidence: 'high'`, asserting both a provenance AND a single-pathway certainty the data
// does not support. Fixed the same way as sol: unknown groups with local-fable, at the SAME
// low confidence a known-local host already gets (this file's confidence vocabulary has no
// tier below 'low' short of 'none', which does not fit an ordinary missing-Host-line gap).
test('classifyArm: fable — an unknown host shape (no host recorded) is NOT asserted as cloud-fable at high confidence', () => {
  const unknownHostFable = classifyArm({
    execModel: 'fable',
    cloudExec: null,
    host: null,
    dispatchMode: null,
    modelId: null,
  });
  assert.equal(unknownHostFable.arm, 'local-fable');
  assert.equal(unknownHostFable.confidence, 'low');
  assert.match(unknownHostFable.note, /no host recorded/);

  // Regression guard: a KNOWN cloud-shaped host must still classify cloud-fable at high
  // confidence — the fix narrows the cloud test to explicit shapes, it must not touch the
  // genuine cloud case.
  const cloudFable = classifyArm({
    execModel: 'fable',
    cloudExec: null,
    host: 'cloud-fable-full',
    dispatchMode: null,
    modelId: null,
  });
  assert.equal(cloudFable.arm, 'cloud-fable');
  assert.equal(cloudFable.confidence, 'high');
  assert.equal(cloudFable.note, null);
});

// vetapp plan 3461 review cluster 3, finding D: a dispatchMode VALUE that is present but not
// one ARM_PREFIX_BY_DISPATCH_MODE recognizes (a stale/renamed enum member) used to fall
// straight through to the host-shape heuristic with no signal the stamp existed at all —
// indistinguishable from the pre-cutover "no stamp" case. It must now carry a note flagging
// the unusable stamp while still letting host shape attempt a classification.
test('classifyArm: an unrecognized dispatchMode value is NOT a silent fall-through — it notes the unusable stamp', () => {
  const r = classifyArm({
    execModel: 'sonnet',
    cloudExec: 'true',
    host: 'cloud-fable-full',
    dispatchMode: 'some-retired-mode',
    modelId: 'claude-sonnet-5',
  });
  // Host shape still resolves the arm (cloud-shaped host, execModel sonnet) ...
  assert.equal(r.arm, 'cloud-sonnet');
  assert.equal(r.confidence, 'high');
  // ... but the note now flags that a stamp was present and unusable, rather than reading
  // identical to a record with no dispatchMode stamp at all.
  assert.match(r.note, /some-retired-mode/);
  assert.match(r.note, /DISPATCH_MODES/);
});

// vetapp plan 3461 review round 2: `ARM_PREFIX_BY_DISPATCH_MODE[dispatchMode]` was a plain
// bracket lookup, so a dispatchMode of "constructor" or "toString" resolved truthy off
// Object.prototype — minting a nonsense arm from the inherited function value AND bypassing
// the unrecognized-mode fallback above entirely (its `if (prefix)` never sees a falsy value
// for these). Both must now be treated as unrecognized, same as any other unknown mode.
test('classifyArm: a dispatchMode of "constructor" or "toString" is treated as unrecognized, not resolved off Object.prototype', () => {
  for (const dispatchMode of ['constructor', 'toString']) {
    const r = classifyArm({
      execModel: 'sonnet',
      cloudExec: 'true',
      host: 'cloud-fable-full',
      dispatchMode,
      modelId: 'claude-sonnet-5',
    });
    // Falls through to the host-shape heuristic (same as any unrecognized mode) rather than
    // minting an arm from the inherited Object.prototype value.
    assert.equal(r.arm, 'cloud-sonnet', dispatchMode);
    assert.match(r.note, new RegExp(dispatchMode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(r.note, /DISPATCH_MODES/);
  }
});

// sonnet-review 2026-07-26 (plan 2460 finding): ARM_PREFIX_BY_DISPATCH_MODE must cover every
// entry in DISPATCH_MODES (claim-plan-lib.mjs) or a future vocabulary addition silently
// degrades to the pre-stamp heuristic instead of failing loudly. The module itself asserts
// this coverage at load time; re-import it here (a fresh module instance) and confirm it
// loads without throwing — the coverage check IS the regression guard, this just pins that
// today's DISPATCH_MODES/ARM_PREFIX_BY_DISPATCH_MODE pair is actually in sync.
test('ARM_PREFIX_BY_DISPATCH_MODE covers every DISPATCH_MODES entry (module loads clean)', async () => {
  const { DISPATCH_MODES } = await import('./claim-plan-lib.mjs');
  // classifyArm returning 'high' confidence for every mode (not falling through to a
  // heuristic-shaped low-confidence arm) is the externally-observable proof of coverage.
  for (const dispatchMode of DISPATCH_MODES) {
    const r = classifyArm({
      execModel: null,
      cloudExec: null,
      host: null,
      dispatchMode,
      modelId: 'unlabeled',
    });
    assert.equal(
      r.confidence,
      'high',
      `dispatchMode "${dispatchMode}" must map to a high-confidence arm`,
    );
  }
});

// review finding 8957af: the cloudExecVsHostShape counters must count the canonical claude lane.
test('cloudExecShapeMismatch counts claude-stamped plans (and old sonnet/fable/absent), not sol', () => {
  for (const execModel of ['claude', 'sonnet', 'fable', null, '', '  ']) {
    assert.equal(isClaudeLaneStamp(execModel), true, String(execModel));
    assert.equal(
      cloudExecShapeMismatch({ execModel, cloudExec: 'false', shape: 'cloud' }),
      'falseFromCloud',
    );
    assert.equal(
      cloudExecShapeMismatch({ execModel, cloudExec: 'true', shape: 'local' }),
      'trueFromLocal',
    );
  }
  assert.equal(
    cloudExecShapeMismatch({ execModel: 'claude', cloudExec: 'true', shape: 'cloud' }),
    null,
  );
  assert.equal(isClaudeLaneStamp('sol'), false);
  assert.equal(
    cloudExecShapeMismatch({ execModel: 'sol', cloudExec: 'true', shape: 'local' }),
    null,
  );
});

import { main as mineTelemetry } from './mine-sonnet-lane-executor-telemetry.mjs';
import { makeBareOrigin } from '../test-helpers/coord-git-fixtures.mjs';
import { buildReviewRecord, writeReviewRecord } from './review-record-store.mjs';

test('miner reads verdict, counts and dispositions from coord/reviews before legacy markers', () => {
  const o = makeBareOrigin();
  try {
    mkdirSync(join(o.dir, 'docs/superpowers/plans/archive'), { recursive: true });
    const sessions = join(o.dir, 'docs/handoff/sessions');
    mkdirSync(sessions, { recursive: true });
    const name = '2026-11-08-session-5800.md';
    writeFileSync(
      join(sessions, name),
      '**Plan:** `docs/superpowers/plans/archive/5800-x.md`\n' +
        '**Status:** ✅ COMPLETED — closed via done-worktree\nReview: PASS:self-read @ abc1234\n',
    );
    writeReviewRecord(
      o.dir,
      buildReviewRecord({
        planId: '5800',
        patchId: 'abc1234',
        method: { lane: 'gpt-review', counts: { f: 12, v: 4, adj: 1 } },
        writer: { kind: 'runner' },
        findings: [
          { file: 'scripts/a.mjs', summary: 'fixed issue', disposition: { type: 'fixed' } },
          { file: 'scripts/b.mjs', summary: 'open issue' },
          {
            file: 'scripts/advisory.mjs',
            summary: 'style only',
            verdict: 'PLAUSIBLE',
            kind: 'style',
          },
          {
            file: 'scripts/c.mjs',
            summary: 'accepted issue',
            disposition: { type: 'wontfix', reason: 'accepted' },
          },
          {
            file: 'scripts/d.mjs',
            summary: 'filed issue',
            disposition: { type: 'plan', planId: '5801' },
          },
        ],
      }),
    );
    const out = [];
    mineTelemetry({ repoDir: o.dir, json: true, log: (s) => out.push(s) });
    const report = JSON.parse(out[0]);
    const rec = report.records[0];
    assert.equal(rec.reviewVerdict, 'BUGS-FOUND');
    assert.equal(rec.reviewMethod, 'gpt-review');
    assert.equal(rec.finders, 12);
    assert.equal(rec.verifiers, 4);
    assert.equal(rec.adjudicated, 1);
    assert.equal(rec.findingsTotal, 5);
    assert.equal(rec.findingsFixed, 1);
    assert.equal(rec.findingsWontfix, 1);
    assert.equal(rec.findingsFiledPlan, 1);
    assert.equal(rec.findingsOpen, 1);
  } finally {
    o.cleanup();
  }
});

test('9443 miner: an old review line with no stored record keeps its verdict, gets no finding counts and is counted', () => {
  const o = makeBareOrigin();
  try {
    mkdirSync(join(o.dir, 'docs/superpowers/plans/archive'), { recursive: true });
    const sessions = join(o.dir, 'docs/handoff/sessions');
    mkdirSync(sessions, { recursive: true });
    const name = '2026-11-08-session-5800.md';
    writeFileSync(
      join(sessions, name),
      '**Plan:** `docs/superpowers/plans/archive/5800-x.md`\n' +
        '**Status:** ✅ COMPLETED — closed via done-worktree\nReview: NITS:sonnet-review f=9 v=1 adj=0 @ abc1234\n',
    );
    // A finished session with no review line at all is not one of them.
    writeFileSync(
      join(sessions, '2026-11-08-session-5801.md'),
      '**Plan:** `docs/superpowers/plans/archive/5801-y.md`\n' +
        '**Status:** ✅ COMPLETED — closed via done-worktree\n',
    );
    const out = [];
    mineTelemetry({ repoDir: o.dir, json: true, log: (s) => out.push(s) });
    const { summary, records } = JSON.parse(out[0]);
    const rec = records[0];
    assert.equal(rec.reviewVerdict, 'NITS');
    assert.equal(rec.reviewMethod, 'sonnet-review');
    assert.equal(rec.finders, 9);
    assert.deepEqual([rec.findingsTotal, rec.findingsFixed, rec.findingsOpen], [null, null, null]);
    assert.equal(summary.reviewsWithoutStoredFindings.sessions, 1);
    assert.match(summary.reviewsWithoutStoredFindings.note, /git history/);
  } finally {
    o.cleanup();
  }
});

test('miner reads a batch subject record for every member session row', () => {
  const o = makeBareOrigin();
  try {
    mkdirSync(join(o.dir, 'docs/superpowers/plans/archive'), { recursive: true });
    const sessions = join(o.dir, 'docs/handoff/sessions');
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, '2026-11-08-session-batch.md'),
      '**Branch:** `worktree-batch-5800-5801`\n' +
        '**Members:**\n- `docs/superpowers/plans/archive/5800-x.md` (plan 5800)\n' +
        '- `docs/superpowers/plans/archive/5801-y.md` (plan 5801)\n\n' +
        '**Status:** ✅ COMPLETED — closed via done-worktree\n',
    );
    writeReviewRecord(
      o.dir,
      buildReviewRecord({
        planId: 'batch-5800-5801',
        patchId: 'abc1234',
        findings: [],
        method: { lane: 'self-read' },
        writer: { kind: 'self-attested' },
      }),
    );
    const out = [];
    mineTelemetry({ repoDir: o.dir, json: true, log: (s) => out.push(s) });
    const records = JSON.parse(out[0]).records;
    assert.deepEqual(
      records.map((r) => r.planId),
      ['5800', '5801'],
    );
    assert.deepEqual(
      records.map((r) => r.reviewVerdict),
      ['PASS', 'PASS'],
    );
    assert.deepEqual(
      records.map((r) => r.findingsTotal),
      [0, 0],
    );
  } finally {
    o.cleanup();
  }
});
