// scripts/mine-spec-pass-effort-arms.test.mjs
//
// NEW TEST FILE JUSTIFICATION (repo rule: a new scripts/*.test.mjs needs one): this is the
// name-pair of a genuinely new module, `scripts/mine-spec-pass-effort-arms.mjs`. There is no
// existing name-paired file that could host these cases.
//
// What is worth testing here is the MINING SEMANTICS, not the numbers: every assertion below
// pins a decision that, if it silently flipped, would produce a readout that still LOOKS
// plausible — the failure mode plan 3047's readout has to be trusted against.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseArmLabel,
  parseNameStatusLog,
  parseSpecStampDiffLog,
  planRefFromPath,
  buildFolderTimelines,
  buildSpecStampTimes,
  rollupPlan,
  rollupArmCost,
  aggregate,
  subjectPrefix,
  isoWeekKey,
  buildReport,
  renderMarkdown,
  BOUNCE_FOLDERS,
  RULED_EFFORT_TIERS,
  specTsForArm,
  parseArgs,
  // plan 3609 E3
  parseSpecCostValue,
  sumCostTokens,
  buildCostDeltas,
} from './mine-spec-pass-effort-arms.mjs';

test('parseArmLabel collapses the three spellings of the fable model into one arm', () => {
  // The whole contrast this experiment exists to make is high vs xhigh WITHIN one model. Leaving
  // `fable`, `fable-5` and `claude-fable-5` split would shard the high arm into three
  // under-powered cells, which reads as "no arm has enough n" rather than as a labeling bug.
  for (const raw of ['fable/high', 'fable-5/high', 'claude-fable-5/high']) {
    assert.deepEqual(parseArmLabel(raw), { model: 'fable-5', effort: 'high', declared: true, raw });
  }
  assert.equal(parseArmLabel('claude-opus-5/xhigh').model, 'opus-5');
});

test('parseArmLabel keeps `undeclared` as its own stratum, not as a missing value', () => {
  const arm = parseArmLabel('undeclared');
  assert.equal(arm.declared, false);
  assert.equal(arm.effort, null);
  // Absent is different from undeclared: absent means the plan predates the stamp.
  assert.equal(parseArmLabel(null), null);
  assert.equal(parseArmLabel('   '), null);
});

test('parseArmLabel never rewrites the effort half', () => {
  // A new tier must surface as itself. Normalizing it into a known bucket would silently merge a
  // fourth arm into a third.
  assert.equal(parseArmLabel('fable-5/ultra').effort, 'ultra');
});

test('planRefFromPath ignores non-plan files under the plans tree', () => {
  assert.deepEqual(planRefFromPath('docs/superpowers/plans/ready/3047-Coord-thing.md'), {
    id: '3047',
    folder: 'ready',
  });
  // A category subfolder keeps the STATUS as the folder, matching collectPlanStamps().
  assert.deepEqual(planRefFromPath('docs/superpowers/plans/parked/denmark/900-DQ-x.md'), {
    id: '900',
    folder: 'parked',
  });
  assert.equal(planRefFromPath('docs/superpowers/plans/README.md'), null);
  assert.equal(planRefFromPath('docs/superpowers/batches/b1/batch.md'), null);
  assert.equal(planRefFromPath(null), null);
});

const LOG = [
  'C\t300\tccc',
  '',
  'R098\tdocs/superpowers/plans/ready/810-App-x.md\tdocs/superpowers/plans/archive/810-App-x.md',
  'C\t200\tbbb',
  '',
  'R098\tdocs/superpowers/plans/waiting-grill/810-App-x.md\tdocs/superpowers/plans/ready/810-App-x.md',
  'C\t100\taaa',
  '',
  'A\tdocs/superpowers/plans/pending-approval/810-App-x.md',
].join('\n');

test('buildFolderTimelines reads git log newest-first and emits the timeline oldest-first', () => {
  const tl = buildFolderTimelines(parseNameStatusLog(LOG)).get('810');
  assert.deepEqual(
    tl.map((e) => [e.ts, e.folder]),
    [
      [100, 'pending-approval'],
      [200, 'ready'],
      [300, 'archive'],
    ],
  );
});

test('buildFolderTimelines collapses a rename WITHIN one status folder', () => {
  // The `stamp execModel: fable` pass renames `NNN-Pipe-…` → `NNN-FABLE-Pipe-…` in place. That is
  // not a lifecycle transition; counting it would inflate every arm's churn by roughly the same
  // amount and make the churn column meaningless.
  const log = [
    'C\t200\tbbb',
    '',
    'R095\tdocs/superpowers/plans/pending-approval/810-Pipe-x.md\tdocs/superpowers/plans/pending-approval/810-FABLE-Pipe-x.md',
    'C\t100\taaa',
    '',
    'A\tdocs/superpowers/plans/pending-approval/810-Pipe-x.md',
  ].join('\n');
  const tl = buildFolderTimelines(parseNameStatusLog(log)).get('810');
  assert.equal(tl.length, 1);
  assert.equal(tl[0].folder, 'pending-approval');
});

test('parseSpecStampDiffLog credits ONLY the file whose own hunk adds the stamp line', () => {
  // A spec-sweep commit stamps many plans and often renames others in the same commit. Crediting
  // the whole commit would hand an unstamped plan an EARLIER spec time than it really had, which
  // (because the rollup takes the earliest) silently inflates its bounce count with transitions
  // that predate its spec-pass.
  const diffLog = [
    'C\t500\tsweep',
    '',
    'diff --git a/docs/superpowers/plans/pending-approval/811-App-a.md b/docs/superpowers/plans/pending-approval/811-App-a.md',
    '--- a/docs/superpowers/plans/pending-approval/811-App-a.md',
    '+++ b/docs/superpowers/plans/pending-approval/811-App-a.md',
    '@@ -3,0 +4 @@',
    '+specReviewBy: fable-5/high',
    'diff --git a/docs/superpowers/plans/ready/812-App-b.md b/docs/superpowers/plans/in-progress/812-App-b.md',
    '--- a/docs/superpowers/plans/ready/812-App-b.md',
    '+++ b/docs/superpowers/plans/in-progress/812-App-b.md',
    '@@ -1 +1 @@',
    '-Status: ready',
    '+Status: in-progress',
  ].join('\n');
  const events = parseSpecStampDiffLog(diffLog);
  assert.deepEqual(
    events.map((e) => e.path),
    ['docs/superpowers/plans/pending-approval/811-App-a.md'],
  );
  const times = buildSpecStampTimes(events);
  assert.deepEqual(times.get('811'), [{ ts: 500, value: 'fable-5/high' }]);
  assert.equal(times.has('812'), false);
});

test('parseSpecStampDiffLog does not mistake the +++ header for an added line', () => {
  const diffLog = [
    'C\t500\tx',
    '',
    'diff --git a/docs/superpowers/plans/ready/813-App-c.md b/docs/superpowers/plans/ready/813-App-c.md',
    '+++ b/docs/superpowers/plans/ready/813-App-c.md',
    '@@ -1 +1 @@',
    '-summary: old',
    '+summary: new',
  ].join('\n');
  assert.deepEqual(parseSpecStampDiffLog(diffLog), []);
});

test('buildSpecStampTimes returns EVERY stamp event per plan, oldest first', () => {
  // Not a single timestamp: a re-specced plan has more than one stamp, and choosing among them
  // needs the stamped VALUE (specTsForArm). Collapsing to a min here would throw that away and
  // re-introduce the undeclared-then-declared conflation gpt-review [11] found.
  const events = [
    {
      ts: 900,
      sha: 'late',
      path: 'docs/superpowers/plans/ready/814-App-d.md',
      value: 'fable-5/xhigh',
    },
    {
      ts: 400,
      sha: 'early',
      path: 'docs/superpowers/plans/pending-approval/814-App-d.md',
      value: 'undeclared',
    },
  ];
  assert.deepEqual(buildSpecStampTimes(events).get('814'), [
    { ts: 400, value: 'undeclared' },
    { ts: 900, value: 'fable-5/xhigh' },
  ]);
});

const STAMPS = {
  specReviewBy: 'fable-5/high',
  folder: 'archive',
  priority: 'medium',
  path: 'x/810-App-x.md',
};

test('rollupPlan counts only POST-spec moves into the bounce folders', () => {
  const timeline = [
    { ts: 50, folder: 'pending-approval' },
    { ts: 90, folder: 'waiting-grill' }, // BEFORE the spec stamp — not this spec-pass's bounce
    { ts: 150, folder: 'waiting-operator' }, // after — counts
    { ts: 200, folder: 'archive' },
  ];
  const row = rollupPlan({ id: '810', stamps: STAMPS, timeline, specTs: 100, telemetry: [] });
  assert.equal(row.bounces, 1);
  assert.deepEqual(row.bounceFolders, ['waiting-operator']);
  assert.equal(row.postSpecTransitions, 2);
});

test('rollupPlan excludes the external-dependency waiting lanes from the bounce count', () => {
  // waiting-blocked / waiting-date / waiting-trip encode a dependency on another plan, a date or a
  // threshold. No amount of spec-pass effort removes those, so scoring them would measure the
  // board's dependency graph rather than spec quality.
  for (const folder of ['waiting-blocked', 'waiting-date', 'waiting-trip']) {
    assert.equal(BOUNCE_FOLDERS.includes(folder), false, `${folder} must not be a bounce folder`);
    const row = rollupPlan({
      id: '810',
      stamps: STAMPS,
      timeline: [{ ts: 150, folder }],
      specTs: 100,
      telemetry: [],
    });
    assert.equal(row.bounces, 0);
  }
});

test('rollupPlan reports an unknown spec time as unknown, never as zero bounces', () => {
  // The shallow-clone / out-of-window case. A plan whose stamp commit is outside the available
  // history must not contribute a confident 0 to its arm's bounce rate — that is the exact shape
  // of a clean-looking false result.
  const row = rollupPlan({
    id: '810',
    stamps: STAMPS,
    timeline: [{ ts: 150, folder: 'waiting-grill' }],
    specTs: null,
    telemetry: [],
  });
  assert.equal(row.bouncesKnown, false);
  assert.equal(row.bounces, 0);
  const [cell] = aggregate([row]);
  assert.equal(cell.bounceKnownPlans, 0);
  assert.equal(cell.bounceRate, null); // not 0.00
});

test('rollupPlan takes the WORST review verdict and sums findings across sessions', () => {
  const row = rollupPlan({
    id: '810',
    stamps: STAMPS,
    timeline: [],
    specTs: 100,
    telemetry: [
      { reviewVerdict: 'PASS', findingsTotal: 1 },
      { reviewVerdict: 'BUGS-FOUND', findingsTotal: 4 },
      { reviewVerdict: 'NITS', findingsTotal: null },
    ],
  });
  assert.equal(row.reviewVerdict, 'BUGS-FOUND');
  assert.equal(row.findingsTotal, 5);
});

test('rollupPlan measures time-to-land from the spec stamp, and only for landed plans', () => {
  const landed = rollupPlan({
    id: '810',
    stamps: STAMPS,
    timeline: [{ ts: 100 + 7200, folder: 'archive' }],
    specTs: 100,
    telemetry: [],
  });
  assert.equal(landed.timeToLandHours, 2);
  const open = rollupPlan({
    id: '810',
    stamps: { ...STAMPS, folder: 'ready' },
    timeline: [],
    specTs: 100,
    telemetry: [],
  });
  assert.equal(open.landed, false);
  assert.equal(open.timeToLandHours, null);
});

test('subjectPrefix reads the plan-name subject through an optional FABLE- infix', () => {
  assert.equal(
    subjectPrefix('docs/superpowers/plans/ready/3047-FABLE-Coord-spec-pass.md'),
    'Coord',
  );
  assert.equal(subjectPrefix('docs/superpowers/plans/ready/3061-App-empty-slots.md'), 'App');
  assert.equal(subjectPrefix(null), null);
});

test('isoWeekKey buckets to the UTC Monday', () => {
  // 2026-08-19 is a Wednesday; its week key is the Monday, 2026-08-17.
  assert.equal(isoWeekKey(Date.parse('2026-08-19T12:00:00Z') / 1000), '2026-08-17');
  assert.equal(isoWeekKey(Date.parse('2026-08-17T00:00:00Z') / 1000), '2026-08-17');
  // Sunday belongs to the week that STARTED on the previous Monday, not the next one.
  assert.equal(isoWeekKey(Date.parse('2026-08-23T23:00:00Z') / 1000), '2026-08-17');
});

test('the ruled arm set carries `medium` as a live arm (plan 3302 ruling R5)', () => {
  // R5 (2026-09-01) amended plan 3047 ruling 2, which had kept `medium` out of the experiment's
  // reach. Pinned as a test rather than left to the comment because the ONLY thing that makes an
  // arm first-class is its membership here: drop `medium` and it silently reverts to a
  // described-only curiosity — the zero-row row below stops being emitted for it, and an arm that
  // was never assigned becomes indistinguishable from one that produced nothing.
  assert.ok(RULED_EFFORT_TIERS.includes('medium'));
  // The rest of the ruled set is unchanged by R5 — `max` in particular is still here per ruling R3.
  assert.deepEqual(RULED_EFFORT_TIERS, ['medium', 'high', 'xhigh', 'max']);
});

// One plan, stamped `fable-5/high` — the fixture both the Assignment-bullet and the zero-rows tests
// below want, since each is about what the OTHER ruled tiers render as when only `high` is observed.
function singleHighPlanReport() {
  return buildReport({
    stampsById: { 810: STAMPS },
    telemetryByPlan: new Map(),
    git: {
      timelines: new Map(),
      specStampTs: new Map([['810', [{ ts: 100, value: 'fable-5/high' }]]]),
      historyOldestTs: 1,
      timelineCommitCount: 1,
      stampCommitCount: 1,
    },
    now: 0,
  });
}

test('the rendered Method section derives the arm set instead of hard-coding it (plan 3302 R5)', () => {
  // The Assignment bullet used to spell `high/xhigh/max` as a literal, so widening the ruled set
  // left the readout self-contradictory: the cells table would carry a `medium` row while the
  // Method section above it told the reader assignment never used `medium`, inviting an operator to
  // discard valid observations as out-of-protocol. Derived from RULED_EFFORT_TIERS now, and pinned
  // here so the next amendment to the arm set cannot reintroduce the drift.
  const assignment = renderMarkdown(singleHighPlanReport())
    .split('\n')
    .find((l) => l.startsWith('- **Assignment:**'));
  assert.ok(assignment, 'the Method section must carry an Assignment bullet');
  // Assert the rendered LIST verbatim, never mere presence of each tier. The bullet's own prose
  // names `medium` a second time (the R5 provenance parenthetical), so an inclusion check would
  // stay GREEN even if the interpolation regressed to a literal `high/xhigh/max` — the exact
  // failure this test exists to catch. Matching the joined array also makes it sync in BOTH
  // directions: a tier dropped from the set must disappear from the bullet too, rather than
  // leaving the readout advertising an arm that is no longer assignable.
  assert.ok(
    assignment.includes(`among ${RULED_EFFORT_TIERS.join('/')} (`),
    `Assignment bullet must render the ruled set verbatim; got: ${assignment}`,
  );
});

test('buildReport names ruled arms that produced zero rows', () => {
  const report = singleHighPlanReport();
  // Only `high` was observed, so the other ruled tiers must be reported as empty rather than being
  // silently absent from the table.
  assert.deepEqual(
    report.emptyRuledTiers,
    RULED_EFFORT_TIERS.filter((t) => t !== 'high'),
  );
  assert.match(renderMarkdown(report), /ZERO observations/);
});

test('buildReport skips plans with no specReviewBy stamp entirely', () => {
  const report = buildReport({
    stampsById: { 810: STAMPS, 811: { ...STAMPS, specReviewBy: null } },
    telemetryByPlan: new Map(),
    git: {
      timelines: new Map(),
      specStampTs: new Map(),
      historyOldestTs: 1,
      timelineCommitCount: 1,
      stampCommitCount: 0,
    },
    now: 0,
  });
  assert.equal(report.totals.stampedPlans, 1);
  assert.deepEqual(
    report.rows.map((r) => r.id),
    ['810'],
  );
});

// ── review fixes (gpt-review 2026-08-19) ──────────────────────────────────────

test('rollupPlan measures time-to-land to the LAST archival, not the first', () => {
  // gpt-review finding [5]: a plan archived, re-opened, and re-archived had its time-to-land
  // measured to the FIRST archive entry — i.e. to a landing that was subsequently undone. The
  // plan's real landing is the one it currently rests in.
  const row = rollupPlan({
    id: '810',
    stamps: STAMPS,
    timeline: [
      { ts: 100 + 3600, folder: 'archive' }, // landed…
      { ts: 100 + 5400, folder: 'in-progress' }, // …then re-opened
      { ts: 100 + 18000, folder: 'archive' }, // …and landed for real
    ],
    specTs: 100,
    telemetry: [],
  });
  assert.equal(row.timeToLandHours, 5);
});

test('specTsForArm picks the stamp event matching the plan CURRENT arm, not the earliest stamp', () => {
  // gpt-review findings [810]/[11]/[18]: a plan first stamped `undeclared` by a cloud sweep and
  // later re-specced to a real arm was timed from the UNDECLARED stamp. That hands the declared
  // arm a spec moment it never had, and (since bounces are counted from it) credits it with
  // transitions that happened under the earlier pass.
  const events = [
    { ts: 100, value: 'undeclared' },
    { ts: 500, value: 'claude-fable-5/xhigh' },
  ];
  assert.equal(specTsForArm(events, 'fable-5/xhigh'), 500);
  // Model-half spelling drift must not break the match — the arm comparison is normalized.
  assert.equal(specTsForArm(events, 'claude-fable-5/xhigh'), 500);
  // No event matches the current label → null. (The first fix fell back to the earliest stamp of
  // any arm; gpt-review round 2 [1]-[4] showed that silently fabricates a spec moment. The
  // dedicated test below pins the null contract.)
  assert.equal(specTsForArm(events, 'opus-5/max'), null);
  assert.equal(specTsForArm([], 'fable-5/high'), null);
});

test('parseSpecStampDiffLog captures the stamped VALUE, not just the timestamp', () => {
  const diffLog = [
    'C\t500\tx',
    '',
    'diff --git a/docs/superpowers/plans/ready/815-App-e.md b/docs/superpowers/plans/ready/815-App-e.md',
    '+++ b/docs/superpowers/plans/ready/815-App-e.md',
    '@@ -3,0 +4 @@',
    '+specReviewBy: claude-fable-5/xhigh',
  ].join('\n');
  assert.deepEqual(parseSpecStampDiffLog(diffLog), [
    {
      ts: 500,
      sha: 'x',
      path: 'docs/superpowers/plans/ready/815-App-e.md',
      value: 'claude-fable-5/xhigh',
    },
  ]);
});

test('parseArgs rejects an unknown flag and a missing value instead of ignoring them', () => {
  // gpt-review findings [13]/[17]: a typo'd flag was silently swallowed, so a mistyped run
  // produced a confident readout over the wrong window.
  assert.throws(() => parseArgs(['--jsonn']), /unknown flag/i);
  assert.throws(() => parseArgs(['--since']), /since/i);
  assert.deepEqual(parseArgs(['--json', '--since', '2026-08-01']), {
    json: true,
    since: '2026-08-01',
  });
  assert.deepEqual(parseArgs([]), { json: false, since: undefined });
});

test('parseArgs no longer advertises --root', () => {
  // gpt-review findings [7]/[8]/[9]/[12]: `--root` retargeted ONLY the plan-file walk, while the
  // git history and the telemetry miner stayed pinned to this repo — so pointing it at another
  // tree silently joined that tree's plans to THIS repo's outcomes. The miner is inherently
  // repo-rooted; the honest fix is to not offer the option.
  assert.throws(() => parseArgs(['--root', '/tmp/x']), /unknown flag/i);
});

// ── review round 2 ────────────────────────────────────────────────────────────

test('specTsForArm returns null when NO event matches the current arm — never a wrong-arm stamp', () => {
  // gpt-review round 2 [1]-[4]/[14]: the first fix fell back to the earliest stamp of any arm, so a
  // fabricated spec moment fed the bounce and time-to-land columns while `bouncesKnown` still read
  // true. Unknown must read as unknown. (Measured cost at the 2026-08-19 trip: zero — the fallback
  // never fired on any of the 214 stamped plans.)
  const events = [
    { ts: 100, value: 'undeclared' },
    { ts: 500, value: 'claude-fable-5/xhigh' },
  ];
  assert.equal(specTsForArm(events, 'opus-5/max'), null);
  assert.equal(specTsForArm(events, null), null);
});

test('specTsForArm picks the EARLIEST matching stamp when an arm was stamped twice', () => {
  // [11] argued for the latest. Earliest is right: the question is when THIS arm's spec-pass
  // happened, and bounces after that first application belong to it.
  const events = [
    { ts: 300, value: 'fable-5/high' },
    { ts: 700, value: 'fable-5/high' },
  ];
  assert.equal(specTsForArm(events, 'claude-fable-5/high'), 300);
});

test('parseSpecStampDiffLog normalizes the stamp value with the shared frontmatter reader', () => {
  // [5]-[8]: a hand-rolled split('#') disagreed with the reader every other stamp goes through, so
  // a quoted stamp would fail to match its own plan's frontmatter value and silently lose its
  // spec time.
  const mk = (v) =>
    [
      'C\t500\tx',
      '',
      'diff --git a/docs/superpowers/plans/ready/815-App-e.md b/docs/superpowers/plans/ready/815-App-e.md',
      '+++ b/docs/superpowers/plans/ready/815-App-e.md',
      '@@ -3,0 +4 @@',
      `+specReviewBy: ${v}`,
    ].join('\n');
  assert.equal(parseSpecStampDiffLog(mk('fable-5/high # board-pass 69'))[0].value, 'fable-5/high');
  assert.equal(
    parseSpecStampDiffLog(mk('"claude-fable-5/xhigh"'))[0].value,
    'claude-fable-5/xhigh',
  );
  // …and a quoted stamp still matches the same plan's unquoted frontmatter label.
  assert.equal(
    specTsForArm(
      parseSpecStampDiffLog(mk('"claude-fable-5/xhigh"')).map((e) => ({
        ts: e.ts,
        value: e.value,
      })),
      'fable-5/xhigh',
    ),
    500,
  );
});

test('parseArgs rejects a flag-shaped --since value', () => {
  // [9]: `--since --json` consumed `--json` as the date, so the window became the literal string
  // "--json" AND the --json flag was lost — a doubly wrong run that looked fine.
  assert.throws(() => parseArgs(['--since', '--json']), /YYYY-MM-DD/);
  assert.throws(() => parseArgs(['--since', 'last-week']), /YYYY-MM-DD/);
  assert.deepEqual(parseArgs(['--since', '2026-07-20']), { json: false, since: '2026-07-20' });
});

// ── review round 3 ────────────────────────────────────────────────────────────

test('parseArgs rejects an impossible calendar date, not just a wrong shape', () => {
  // Round-3 [1]-[5]: `2026-13-45` matched the shape regex and then failed SILENTLY inside the
  // telemetry miner's window filter.
  assert.throws(() => parseArgs(['--since', '2026-13-45']), /real YYYY-MM-DD/);
  assert.throws(() => parseArgs(['--since', '2026-02-30']), /real YYYY-MM-DD/);
  assert.deepEqual(parseArgs(['--since', '2026-02-28']), { json: false, since: '2026-02-28' });
});

test('specTsForArm takes the earliest match by TIMESTAMP, not by array position', () => {
  // Round-3 [7]: `.find()` made "earliest" true only because the usual caller happens to sort.
  const unsorted = [
    { ts: 900, value: 'fable-5/high' },
    { ts: 200, value: 'fable-5/high' },
    { ts: 500, value: 'fable-5/high' },
  ];
  assert.equal(specTsForArm(unsorted, 'fable-5/high'), 200);
});

// ───────────────── plan 3609 E3: spec-pass cost capture — the miner side ─────────────────

test('parseSpecStampDiffLog(text, "specCost") credits an added specCost line the same way it credits specReviewBy', () => {
  // The generalization (a defaulted `key` param) must not disturb the default-key behaviour any
  // of the tests above already pin — this proves the SAME scanner works for the second key too.
  const diffLog = [
    'C\t500\tx',
    '',
    'diff --git a/docs/superpowers/plans/ready/820-App-f.md b/docs/superpowers/plans/ready/820-App-f.md',
    '+++ b/docs/superpowers/plans/ready/820-App-f.md',
    '@@ -3,0 +4 @@',
    '+specCost: \'{"in":10,"out":20,"cacheRead":0,"cacheWrite":0,"model":"m","sessionId":"s1","cumulative":true,"usd":null}\'',
  ].join('\n');
  const events = parseSpecStampDiffLog(diffLog, 'specCost');
  assert.equal(events.length, 1);
  assert.equal(events[0].path, 'docs/superpowers/plans/ready/820-App-f.md');
  // The single-quote YAML wrapper is stripped by the shared frontmatter reader, same as any
  // other quoted scalar — the raw JSON text (double quotes intact) is what a consumer gets.
  assert.equal(
    events[0].value,
    '{"in":10,"out":20,"cacheRead":0,"cacheWrite":0,"model":"m","sessionId":"s1","cumulative":true,"usd":null}',
  );
});

test('parseSpecStampDiffLog(text, "specCost") reads the literal null unquoted', () => {
  const diffLog = [
    'C\t500\tx',
    '',
    'diff --git a/docs/superpowers/plans/ready/821-App-g.md b/docs/superpowers/plans/ready/821-App-g.md',
    '+++ b/docs/superpowers/plans/ready/821-App-g.md',
    '@@ -3,0 +4 @@',
    '+specCost: null',
  ].join('\n');
  assert.equal(parseSpecStampDiffLog(diffLog, 'specCost')[0].value, 'null');
});

test('parseSpecCostValue: parses the JSON usage object, and null-not-throws on every non-value shape', () => {
  const obj = { in: 1, out: 2, cacheRead: 3, cacheWrite: 4, model: 'm', sessionId: 's' };
  assert.deepEqual(parseSpecCostValue(JSON.stringify(obj)), obj);
  // The three shapes E1/E2 can hand this: the literal null, absent (empty string), and — since
  // this reads committed history, which can carry a hand-edited or pre-3609 line — malformed JSON.
  assert.equal(parseSpecCostValue('null'), null);
  assert.equal(parseSpecCostValue(''), null);
  assert.equal(parseSpecCostValue(undefined), null);
  assert.equal(parseSpecCostValue('{not json'), null);
  assert.equal(parseSpecCostValue('"just a string"'), null);
});

test('sumCostTokens: sums the four counters, null (not NaN-silently) when usage itself is null', () => {
  assert.equal(sumCostTokens({ in: 1, out: 2, cacheRead: 3, cacheWrite: 4 }), 10);
  assert.equal(sumCostTokens(null), null);
});

// Build one `specCost`-diff-log-shaped event, the unit buildCostDeltas consumes.
function costEvent(ts, planId, usageObj) {
  return {
    ts,
    path: `docs/superpowers/plans/ready/${planId}-App-x.md`,
    value: usageObj ? JSON.stringify(usageObj) : 'null',
  };
}
const u = (n) => ({ in: n, out: 0, cacheRead: 0, cacheWrite: 0, model: 'm', sessionId: 'sess-A' });

test('buildCostDeltas: the session-FIRST stamp uses the raw cumulative value and is flagged', () => {
  const byPlanTs = buildCostDeltas([costEvent(100, '900', u(50))]);
  const entry = byPlanTs.get('900').get(100);
  assert.deepEqual(entry, { costKnown: true, costTokens: 50, costFirstInSession: true });
});

test('buildCostDeltas: a LATER stamp for the SAME session, on a DIFFERENT plan, deltas against the previous cumulative value — global stamp-commit order, not per-plan', () => {
  // One session specs plan 900 then plan 901 in sequence — the "previous record" for 901's stamp
  // is 900's stamp, not an earlier stamp of 901 itself (901 has none).
  const events = [costEvent(100, '900', u(50)), costEvent(200, '901', u(90))];
  const byPlanTs = buildCostDeltas(events);
  assert.deepEqual(byPlanTs.get('900').get(100), {
    costKnown: true,
    costTokens: 50,
    costFirstInSession: true,
  });
  assert.deepEqual(byPlanTs.get('901').get(200), {
    costKnown: true,
    costTokens: 40, // 90 - 50
    costFirstInSession: false,
  });
});

test('buildCostDeltas: TWO different sessions each get their own first-stamp baseline', () => {
  const events = [
    { ...costEvent(100, '900', { ...u(50), sessionId: 'sess-A' }) },
    { ...costEvent(150, '901', { ...u(30), sessionId: 'sess-B' }) },
    { ...costEvent(200, '902', { ...u(70), sessionId: 'sess-A' }) },
  ];
  const byPlanTs = buildCostDeltas(events);
  assert.equal(byPlanTs.get('900').get(100).costFirstInSession, true);
  assert.equal(byPlanTs.get('901').get(150).costFirstInSession, true); // sess-B's own first
  assert.equal(byPlanTs.get('902').get(200).costFirstInSession, false);
  assert.equal(byPlanTs.get('902').get(200).costTokens, 20); // 70 - 50, against sess-A's own prior
});

test('buildCostDeltas orders by STAMP-COMMIT TIME, not by input array order', () => {
  // Fed newest-first (as a raw `-p` diff log would tend to, since git log is newest-first) —
  // the delta must still come out right once sorted internally.
  const events = [costEvent(200, '901', u(90)), costEvent(100, '900', u(50))];
  const byPlanTs = buildCostDeltas(events);
  assert.equal(byPlanTs.get('901').get(200).costTokens, 40);
});

test('buildCostDeltas: a null specCost record is unknown, never a zero, and cannot anchor a session ledger', () => {
  const events = [costEvent(100, '900', null)];
  const byPlanTs = buildCostDeltas(events);
  assert.deepEqual(byPlanTs.get('900').get(100), {
    costKnown: false,
    costTokens: null,
    costFirstInSession: false,
  });
});

test('buildCostDeltas: a null specCost between two real stamps of the SAME session is inert — it neither breaks nor poisons the ledger', () => {
  // A null record carries no sessionId (E2 never writes one alongside a failed resolution), so it
  // cannot anchor OR extend any session's chain. The stamp AFTER it must still diff cleanly
  // against the last real record, as if the null one were never there.
  const events = [
    costEvent(100, '900', u(50)), // sess-A's real first stamp
    costEvent(150, '999', null), // an unrelated null in between (different plan, different sha)
    costEvent(200, '901', u(90)), // sess-A again — must diff against ts=100, not the null
  ];
  const byPlanTs = buildCostDeltas(events);
  assert.deepEqual(byPlanTs.get('999').get(150), {
    costKnown: false,
    costTokens: null,
    costFirstInSession: false,
  });
  assert.deepEqual(byPlanTs.get('901').get(200), {
    costKnown: true,
    costTokens: 40, // 90 - 50, straight through the null in between
    costFirstInSession: false,
  });
});

test('rollupPlan: costKnown/costTokens/costFirstInSession come from costByTs at the specTs commit', () => {
  const costByTs = new Map([[100, { costKnown: true, costTokens: 42, costFirstInSession: true }]]);
  // specEvents carries the stamp event at the SAME commit the cost was written by — the shape
  // buildReport always passes, since --spec-review writes specReviewBy and specCost together (E2).
  const row = rollupPlan({
    id: '900',
    stamps: STAMPS,
    timeline: [],
    specTs: 100,
    costByTs,
    specEvents: [{ ts: 100, value: STAMPS.specReviewBy }],
  });
  assert.equal(row.costKnown, true);
  assert.equal(row.costTokens, 42);
  assert.equal(row.costFirstInSession, true);
});

test('rollupPlan: no costByTs entry at specTs (or no specTs at all) reports unknown, never zero', () => {
  const noEntry = rollupPlan({
    id: '900',
    stamps: STAMPS,
    timeline: [],
    specTs: 100,
    costByTs: new Map(), // this plan's own map exists but has no record for ts=100
  });
  assert.equal(noEntry.costKnown, false);
  assert.equal(noEntry.costTokens, null);

  const noSpecTs = rollupPlan({ id: '900', stamps: STAMPS, timeline: [], specTs: null });
  assert.equal(noSpecTs.costKnown, false);
  assert.equal(noSpecTs.costTokens, null);
});

test('aggregate: a cell with PARTIAL cost coverage reports plansWithCost alongside plans and never averages over the unknown row', () => {
  const known = rollupPlan({
    id: '900',
    stamps: STAMPS,
    timeline: [],
    specTs: 100,
    costByTs: new Map([[100, { costKnown: true, costTokens: 100, costFirstInSession: false }]]),
    specEvents: [{ ts: 100, value: STAMPS.specReviewBy }],
  });
  const unknown = rollupPlan({
    id: '901',
    stamps: STAMPS,
    timeline: [],
    specTs: null, // e.g. outside the available history
  });
  const [cell] = aggregate([known, unknown]);
  assert.equal(cell.plans, 2);
  assert.equal(cell.plansWithCost, 1);
  // Averaging over BOTH plans would read 50; the correct reading — over the one KNOWN plan — is
  // 100. A silent average-over-unknowns regression would flip this assertion.
  assert.equal(cell.avgCostTokensPerPlan, 100);
});

test('aggregate: a cell with ZERO known-cost plans reports plansWithCost: 0 and avgCostTokensPerPlan: null (never 0)', () => {
  const unknown = rollupPlan({ id: '900', stamps: STAMPS, timeline: [], specTs: null });
  const [cell] = aggregate([unknown]);
  assert.equal(cell.plansWithCost, 0);
  assert.equal(cell.avgCostTokensPerPlan, null);
});

test('buildReport: an older `git` fixture with no costByPlanTs field still builds (backward compatible)', () => {
  // Every buildReport fixture ABOVE this point in the file constructs `git` by hand without a
  // `costByPlanTs` key — buildReport must keep working against them, not throw on `.get`.
  const report = singleHighPlanReport();
  assert.equal(report.rows[0].costKnown, false);
  assert.equal(report.rows[0].costTokens, null);
});

test('renderMarkdown: Axis 1 carries the cost-coverage columns', () => {
  const md = renderMarkdown(singleHighPlanReport());
  assert.match(md, /Cost known n\/N/);
  assert.match(md, /Avg cost tokens\/plan/);
});

// --- review round 1 (sonnet-review high, 2026-09-02): confirmed findings [0] and [1] ---------

test('rollupPlan sums EVERY same-arm spec-pass cost, not just the one at the earliest stamp', () => {
  // Finding [0]. A plan spec-passed at fable-5/high (commit A), bounced, then re-spec-passed at the
  // SAME tier (commit B). specReviewBy is byte-identical at B, so B's commit carries no
  // specReviewBy diff hunk and specTsForArm can only ever name A — but B DID rewrite specCost, so
  // buildCostDeltas holds a real entry there. Querying cost at specTs alone silently drops it, and
  // understates exactly the bounced-and-re-specced population trip 3 correlates cost against.
  const costByTs = new Map([
    [100, { costKnown: true, costTokens: 40000, costFirstInSession: false }],
    [300, { costKnown: true, costTokens: 120000, costFirstInSession: false }],
  ]);
  const row = rollupPlan({
    id: '900',
    stamps: STAMPS,
    timeline: [],
    specTs: 100,
    telemetry: [],
    costByTs,
    specEvents: [{ ts: 100, value: 'fable-5/high' }],
  });
  assert.equal(row.costKnown, true);
  assert.equal(row.costTokens, 160000);
});

test('rollupPlan does NOT fold a later DIFFERENT-arm spec-pass cost into this arm', () => {
  // The bound on the fix above: summing must be scoped to the arm in effect at each cost stamp,
  // or an xhigh re-spec would inflate the high arm it replaced (and vice versa).
  const costByTs = new Map([
    [100, { costKnown: true, costTokens: 40000, costFirstInSession: false }],
    [300, { costKnown: true, costTokens: 120000, costFirstInSession: false }],
  ]);
  const row = rollupPlan({
    id: '900',
    stamps: { ...STAMPS, specReviewBy: 'fable-5/xhigh' },
    timeline: [],
    specTs: 300,
    telemetry: [],
    costByTs,
    specEvents: [
      { ts: 100, value: 'fable-5/high' },
      { ts: 300, value: 'fable-5/xhigh' },
    ],
  });
  assert.equal(row.costTokens, 120000);
});

test('rollupPlan reports a partially-unknown same-arm cost as UNKNOWN, never a partial sum', () => {
  // NEVER AVERAGE OVER UNKNOWNS, applied to the sum itself: one unresolved stamp in the arm makes
  // the TOTAL unknown. A partial sum presented as a total is the clean-looking lie this rule bans.
  const costByTs = new Map([
    [100, { costKnown: true, costTokens: 40000, costFirstInSession: false }],
    [300, { costKnown: false, costTokens: null, costFirstInSession: false }],
  ]);
  const row = rollupPlan({
    id: '900',
    stamps: STAMPS,
    timeline: [],
    specTs: 100,
    telemetry: [],
    costByTs,
    specEvents: [{ ts: 100, value: 'fable-5/high' }],
  });
  assert.equal(row.costKnown, false);
  assert.equal(row.costTokens, null);
});

test('parseSpecCostValue rejects a JSON object whose four counters are not all numbers', () => {
  // Finding [1]. A hand-edited or corrupted committed line can be VALID JSON carrying a STRING
  // counter. Accepting it makes sumCostTokens string-concatenate ("redacted" + 20 -> "redacted20"),
  // which coerces cell.costTokensSum to a string and renders the arm's average as NaN — silently
  // wrong output, not the costKnown:false degradation every comment around it promises.
  assert.equal(
    parseSpecCostValue('{"in":"redacted","out":20,"cacheRead":0,"cacheWrite":0,"sessionId":"s1"}'),
    null,
  );
  assert.equal(
    parseSpecCostValue('{"out":20,"cacheRead":0,"cacheWrite":0,"sessionId":"s1"}'),
    null,
  );
  assert.equal(parseSpecCostValue('{"in":null,"out":20,"cacheRead":0,"cacheWrite":0}'), null);
  assert.equal(parseSpecCostValue('[1,2,3]'), null);
  // The valid shape still parses unchanged.
  assert.deepEqual(parseSpecCostValue('{"in":1,"out":2,"cacheRead":3,"cacheWrite":4}'), {
    in: 1,
    out: 2,
    cacheRead: 3,
    cacheWrite: 4,
  });
});

// --- review round 2 (delta re-review of the round-1 fix): confirmed finding ------------------

test('rollupArmCost reports UNKNOWN for a cost entry that predates every recorded stamp, never guessing the current arm', () => {
  // Round 2 finding. The round-1 fix credited a cost entry to `currentSpecReviewBy` when no
  // specReviewBy event sat at or before it — a GUESS, and exactly the fabrication specTsForArm's
  // NO-FALLBACK contract exists to refuse. A queue-head rebase/squash can collapse the commit that
  // ADDED the original `fable-5/high` line out of the -G specReviewBy scan while the independent
  // -G specCost scan still carries that pass's cost, so the high-tier spend would be summed into
  // the xhigh arm with costKnown staying true — inflating one arm, draining the other, and
  // reporting the guess as known. An unplaceable entry makes the plan's arm cost UNKNOWN.
  const costByTs = new Map([
    [50, { costKnown: true, costTokens: 40000, costFirstInSession: false }],
    [300, { costKnown: true, costTokens: 120000, costFirstInSession: false }],
  ]);
  const res = rollupArmCost({
    costByTs,
    specEvents: [{ ts: 300, value: 'fable-5/xhigh' }],
    currentSpecReviewBy: 'fable-5/xhigh',
  });
  assert.equal(res.costKnown, false);
  assert.equal(res.costTokens, null);
});

test('rollupArmCost still reports the ordinary single-stamp plan, whose cost commit IS its stamp commit', () => {
  // The bound on the fix above: the no-fallback rule must not turn the common case unknown.
  // specReviewBy and specCost are written by the same --spec-review commit (E2), so the governing
  // event is always present at exactly the cost entry's own timestamp.
  const res = rollupArmCost({
    costByTs: new Map([[100, { costKnown: true, costTokens: 40000, costFirstInSession: true }]]),
    specEvents: [{ ts: 100, value: 'fable-5/high' }],
    currentSpecReviewBy: 'fable-5/high',
  });
  assert.deepEqual(res, { costKnown: true, costTokens: 40000, costFirstInSession: true });
});

// Plan 6486: a spec-pass helper's stamp ("cumulative":false, carries agentId) is one plan's
// whole cost — known, never first in session, and never a ledger entry another row diffs against.
test('buildCostDeltas: a "cumulative":false helper row is that plan\'s whole cost and leaves the session ledger alone', () => {
  const helper = (n, agentId) => ({ ...u(n), agentId, cumulative: false });
  const events = [
    costEvent(100, '900', helper(70, 'a1')), // first record of sess-A, but a helper row
    costEvent(150, '901', u(50)), // main-session cumulative row: still sess-A's first
    costEvent(200, '902', helper(30, 'a2')),
    costEvent(250, '903', u(80)), // must diff against 901's 50, not 902's 30
  ];
  const byPlanTs = buildCostDeltas(events);
  assert.deepEqual(byPlanTs.get('900').get(100), {
    costKnown: true,
    costTokens: 70,
    costFirstInSession: false,
  });
  assert.deepEqual(byPlanTs.get('901').get(150), {
    costKnown: true,
    costTokens: 50,
    costFirstInSession: true,
  });
  assert.deepEqual(byPlanTs.get('902').get(200), {
    costKnown: true,
    costTokens: 30,
    costFirstInSession: false,
  });
  assert.equal(byPlanTs.get('903').get(250).costTokens, 30);
});
