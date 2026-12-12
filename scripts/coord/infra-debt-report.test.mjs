// scripts/coord/infra-debt-report.test.mjs (plan 4199)
// Name-paired with scripts/coord/infra-debt-report.mjs — a genuinely new module, no existing test
// file to fold into (CLAUDE.md's "new *.test.mjs file needs a one-line justification").
//
// Every fixture is an in-memory ledger string handed to the pure `buildReport`, and every age
// figure takes an injected `now`, so nothing here reads the real ledger or the real clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildReport,
  parseLedger,
  normalizeSlug,
  findDuplicateClusters,
  formatCheck,
  main,
  parsePipelineStageNumbers,
  isStageTagOnContract,
  isStageNumberedContract,
  parseNoiseFamilies,
} from './infra-debt-report.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

const NOW = new Date('2026-09-25T12:00:00Z');

function ledger({ sweep = '2026-09-20', entries }) {
  return [
    '# Fixture debt list',
    '',
    `Every line carries a tag, one of \`[pipeline]\` \`[land]\` \`[coord]\`. Last sweep ${sweep}.`,
    '',
    '## Entries',
    '',
    ...entries,
    '',
  ].join('\n');
}

const CLEAN = [
  '- 2026-09-24 [pipeline] `alpha-thing-breaks` — body. (fix-now failed: (a).)',
  '- 2026-09-23 [land] `beta-gate-slow` — body',
  '  continuation line that is not an entry',
  '- 2026-09-23 [coord] `gamma-ref-leak` — body',
];

// pipeline-debt.md's real header shape (plan 4335 task 3): every declared tag is a stage number,
// `[6]` included for an entry that "spans several" sub-stages — a fixture, not the live file.
function stageLedger({ sweep = '2026-09-20', entries }) {
  return [
    '# Stage 6 data-pipeline rolling debt list',
    '',
    `The tag is the Stage 6 sub-stage the defect lives in, in \`docs/PIPELINE.md\` numbering (for ` +
      `example \`[6.3]\`, \`[6.5.5]\`, \`[6.7]\`), or \`[6]\` when it spans several. Last sweep ${sweep}.`,
    '',
    '## Entries',
    '',
    ...entries,
    '',
  ].join('\n');
}

// A small PIPELINE.md fixture in the real heading shapes `extractStageHeadings`
// (scripts/lint-pipeline-doc.mjs) actually parses — the top-level `### Stage 6 — …` form (id
// `6`), the bold sub-stage form (`**6.4 …**`, `**6.4.1 — …**`), and the lettered offshoot
// (`**6.6.7b …**`) — since plan 4335 review round 1 replaced this module's own private heading
// parser with that one, this fixture mirrors what the real doc gives it rather than a shape the
// real parser never produces.
const PIPELINE_FIXTURE = [
  '# The 10 stages',
  '',
  '### Stage 6 — Price (parallel track) [LIVE]',
  '**6.1 Price-page attribution inspector.** [LIVE] body',
  '**6.3 Render + live-of-record capture.** [LIVE] body',
  '**6.4 Extraction.** [LIVE] body',
  '**6.4.1 — the per-service catalog gate.** [LIVE] body',
  '**6.5 The assembly.** [LIVE] body',
  '**6.6.7b The twin question.** [LIVE] body',
  '**6.7 Apply.** [LIVE] body',
  '**7.1 Some other stage entirely.** [LIVE] body',
].join('\n');

test('a clean ledger reports no sweep due', () => {
  const r = buildReport(ledger({ entries: CLEAN }), { now: NOW });
  assert.equal(r.entries, 3, 'the indented continuation line is not an entry');
  assert.deepEqual(r.allowedTags, ['pipeline', 'land', 'coord']);
  assert.equal(r.lastSweep, '2026-09-20');
  assert.equal(r.lastSweepAgeDays, 5);
  assert.equal(r.oldestDate, '2026-09-23');
  assert.equal(r.sweepDue, false, r.reasons.join('; '));
  assert.match(formatCheck(r, 'fixture.md'), /^INFRA-DEBT: OK \(fixture\.md: 3 entries/);
});

test('flags all five shape defects: off-contract tag, untagged line, inversion, duplicate slug, stale sweep', () => {
  const text = ledger({
    sweep: '2026-08-01',
    entries: [
      '- 2026-09-24 [scripts] `off-contract-tag-line` — body',
      '- 2026-09-23 `no-tag-at-all` — body',
      '- 2026-09-25 [land] `newer-below-older` — body',
      '- 2026-09-20 [coord] `same-slug-twice` — first filing',
      '- 2026-09-19 [coord] `same-slug-twice` — second filing',
    ],
  });
  const r = buildReport(text, { now: NOW });
  assert.deepEqual(
    r.offContractTags.map((x) => x.tag),
    ['scripts'],
  );
  assert.deepEqual(
    r.untagged.map((x) => x.slug),
    ['no-tag-at-all'],
  );
  assert.deepEqual(
    r.inversions.map((x) => [x.date, x.after]),
    [['2026-09-25', '2026-09-23']],
  );
  assert.equal(r.duplicateClusters.length, 1);
  assert.equal(r.duplicateClusters[0].kind, 'exact');
  assert.deepEqual(
    r.duplicateClusters[0].entries.map((e) => e.slug),
    ['same-slug-twice', 'same-slug-twice'],
  );
  assert.equal(r.lastSweepAgeDays, 55);
  assert.equal(r.sweepDue, true);
  assert.equal(r.reasons.length, 5, r.reasons.join('; '));
  assert.ok(r.reasons.some((x) => /last sweep 2026-08-01 is 55d old/.test(x)));
});

test('with sweepDateOptional, a dateless header reads "never" and is not by itself a reason', () => {
  // gpt-review r1 (907a0d/aaa514): grammar-debt.md carries no sweep date by design, so a reason no
  // sweep could clear would make that ledger SWEEP DUE forever — board-pass passes the opt-out.
  const text = ledger({ entries: CLEAN }).replace(' Last sweep 2026-09-20.', '');
  const r = buildReport(text, { now: NOW, sweepDateOptional: true });
  assert.equal(r.lastSweep, null);
  assert.deepEqual(r.reasons, []);
  assert.match(formatCheck(r, 'x.md'), /last sweep never\)$/);
});

test('impossible calendar dates never count as dates (gpt-review r1 705803)', () => {
  const r = buildReport(
    ledger({
      sweep: '2026-99-99',
      entries: [...CLEAN, '- 2026-02-31 [land] `feb-31` — body'],
    }),
    { now: NOW },
  );
  assert.equal(r.lastSweep, null, 'an invalid sweep date is no sweep date, never a NaN age');
  assert.equal(r.entries, 3);
  assert.deepEqual(
    r.malformed.map((m) => m.line),
    [11],
  );
  assert.ok(Number.isFinite(r.oldestAgeDays));
});

test('the --check headline carries the oldest entry and its age (gpt-review r1 b8cdcc)', () => {
  const r = buildReport(ledger({ entries: CLEAN }), { now: NOW });
  assert.match(formatCheck(r, 'x.md'), /oldest 2026-09-23 \(2d\), last sweep 2026-09-20\)$/);
});

test("grammar-debt.md's bold date and bold slug shapes parse as dated entries (gpt-review r1 d60ff9)", () => {
  const { entries } = parseLedger(
    [
      '# g',
      '',
      '- **2026-08-12 · An extraction arm swept the NAV into a row.**',
      '- **tooth-count-tier-exactly-two** (2026-08-13, plan-3099 batch-2): body',
    ].join('\n'),
  );
  assert.deepEqual(
    entries.map((e) => [e.date, e.slug]),
    [
      ['2026-08-12', null], // a bold-date title is prose, not a slug (r2 1f1a72)
      ['2026-08-13', 'tooth-count-tier-exactly-two'],
    ],
  );
});

test('--ref reads the committed ledger through git show, not the working tree (gpt-review r1 da7ed0)', () => {
  const calls = [];
  const git = (cmd, args) => {
    calls.push([cmd, ...args]);
    return ledger({ entries: CLEAN });
  };
  const out = [];
  const code = main(['--check', '--ref', 'origin/master'], {
    write: (s) => out.push(s),
    now: NOW,
    git,
  });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].at(-1), 'origin/master:docs/handoff/infra-debt.md');
  assert.match(out.join(''), /^INFRA-DEBT: OK \(infra-debt\.md: 3 entries/);
  const failing = () => {
    throw new Error('bad ref');
  };
  assert.equal(main(['--check', '--ref', 'nope'], { write: () => {}, now: NOW, git: failing }), 2);
});

test('the max sweep age is a parameter', () => {
  const r = buildReport(ledger({ entries: CLEAN }), { now: NOW, maxSweepAgeDays: 3 });
  assert.equal(r.sweepDue, true);
  assert.match(r.reasons[0], /> 3d/);
});

test('a ledger whose header declares no tags skips the tag checks (grammar-debt.md shape)', () => {
  const text = [
    '# Grammar debt',
    '',
    'Same write contract as infra-debt.md. Last sweep 2026-09-20.',
    '',
    '- 2026-09-24 `untagged-is-fine-here` — body',
    '  continuation',
    '- 2026-09-22 `another` — body',
  ].join('\n');
  const r = buildReport(text, { now: NOW });
  assert.equal(r.allowedTags, null);
  assert.equal(r.entries, 2);
  assert.deepEqual(r.untagged, []);
  assert.deepEqual(r.offContractTags, []);
  assert.equal(r.sweepDue, false, r.reasons.join('; '));
});

test('terminal markers: only a STATUS-position marker counts, never a mid-sentence word', () => {
  const { entries } = parseLedger(
    ledger({
      entries: [
        '- 2026-09-24 [land] `a` — **RESOLVED by plan 4189 (landed, `2d908963b22`)**',
        '- 2026-09-24 [land] `b` — **FIXED 2026-08-25** (thing now does x)',
        '- 2026-09-24 [land] `RESOLVED-BY-4192: c` — plan 4192 fixes it',
        '- ~~2026-09-24 [land] `d`~~ — RETIRED by plan 3519',
        '- 2026-09-24 [land] `e` — the probe is NOT FIXED on a FIXED path; the RESOLVED id is stale',
        '- 2026-09-24 [land] `f` — SUPERSEDED IN PART by plan 9',
      ],
    }),
  );
  assert.deepEqual(
    entries.map((e) => [e.slug, e.terminal]),
    [
      ['a', true],
      ['b', true],
      ['RESOLVED-BY-4192: c', true],
      ['d', true],
      ['e', false],
      ['f', true],
    ],
  );
});

test('an undated top-level line is reported, not silently counted as an entry', () => {
  const r = buildReport(
    ledger({
      entries: [...CLEAN, '- ✅ **RESOLVED 2026-08-27 (plan 3469)** — a stray sub-bullet'],
    }),
    { now: NOW },
  );
  assert.equal(r.entries, 3);
  assert.equal(r.malformed.length, 1);
  assert.equal(r.sweepDue, true);
});

test('normalizeSlug strips a RESOLVED status prefix so the closure clusters with its origin', () => {
  assert.equal(normalizeSlug('RESOLVED-BY-4192: Cloud-Land-Rebuilds'), 'cloud-land-rebuilds');
  assert.equal(normalizeSlug('RESOLVED — apply-2206-persists'), 'apply-2206-persists');
  const clusters = findDuplicateClusters([
    { line: 1, date: '2026-09-02', slug: 'apply-2206-persists-the-roster-early' },
    { line: 2, date: '2026-09-01', slug: 'RESOLVED — apply-2206-persists-the-roster-early' },
  ]);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].kind, 'exact');
});

test('near-duplicate slugs cluster as candidates; short or unrelated slugs do not', () => {
  const clusters = findDuplicateClusters([
    {
      line: 1,
      date: '2026-09-03',
      slug: 'stamp-exec-model-move-fails-when-target-lane-dir-is-empty',
    },
    { line: 2, date: '2026-09-02', slug: 'stamp-exec-model-move-fails-into-empty-target-lane' },
    { line: 3, date: '2026-09-01', slug: 'gate-cache-closure-is-hand-enumerated' },
    { line: 4, date: '2026-09-01', slug: 'a-b-c' },
    { line: 5, date: '2026-09-01', slug: 'a-b-d' },
  ]);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].kind, 'near');
  assert.deepEqual(
    clusters[0].entries.map((e) => e.line),
    [1, 2],
  );
});

test('main: --check prints the verdict and exits 0 even when a sweep is due; --json round-trips', () => {
  const dir = mkdtempSync(join(tmpdir(), 'infra-debt-report-'));
  try {
    const path = join(dir, 'debt.md');
    writeFileSync(path, ledger({ sweep: '2026-01-01', entries: CLEAN }));
    const out = [];
    assert.equal(main(['--check', '--ledger', path], { write: (s) => out.push(s), now: NOW }), 0);
    assert.match(out.join(''), /^INFRA-DEBT: SWEEP DUE \(debt\.md: 3 entries/);
    const json = [];
    assert.equal(main(['--json', '--ledger', path], { write: (s) => json.push(s), now: NOW }), 0);
    const parsed = JSON.parse(json.join(''));
    assert.equal(parsed.ledger, 'debt.md');
    assert.equal(parsed.entries, 3);
    assert.equal(main(['--ledger', join(dir, 'missing.md')], { write: () => {}, now: NOW }), 2);
    assert.equal(main(['--bogus'], { write: () => {}, now: NOW }), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bold-shaped entries get the same terminal-marker detection (gpt-review r2 c7c55f/5ba14e/e7029b)', () => {
  const { entries } = parseLedger(
    [
      '# g',
      '',
      '- **RESOLVED-BY-4100: some-slug** (2026-08-13, plan 4100): fixed',
      '- ~~**2026-08-12 · A struck title.**~~',
      '- **2026-08-11 · FIXED — a title that leads with a status.**',
      '- **plain-slug** (2026-08-10): still open',
    ].join('\n'),
  );
  assert.deepEqual(
    entries.map((e) => [e.date, e.terminal]),
    [
      ['2026-08-13', true],
      ['2026-08-12', true], // struck-through bold date parses since r3 f557de
      ['2026-08-11', true],
      ['2026-08-10', false],
    ],
  );
});

test('a bold-date TITLE is not a slug, so it never feeds duplicate matching (gpt-review r2 1f1a72)', () => {
  const r = buildReport(
    [
      '# g',
      '',
      '- **2026-08-12 · The extraction arm swept the site navigation menu into rows.**',
      '- **2026-08-11 · The extraction arm swept the site navigation footer into rows.**',
    ].join('\n'),
    { now: NOW },
  );
  assert.equal(r.entries, 2);
  assert.deepEqual(r.duplicateClusters, []);
});

test('a missing sweep date IS a reason unless the caller says the ledger carries none (gpt-review r2 d7f6d7)', () => {
  const text = ledger({ entries: CLEAN }).replace(' Last sweep 2026-09-20.', '');
  assert.deepEqual(buildReport(text, { now: NOW }).reasons, ['header records no last-sweep date']);
  assert.deepEqual(buildReport(text, { now: NOW, sweepDateOptional: true }).reasons, []);
  const out = [];
  const git = () => text;
  main(['--check', '--ref', 'x', '--no-sweep-date-ok'], {
    write: (s) => out.push(s),
    now: NOW,
    git,
  });
  assert.match(out.join(''), /^INFRA-DEBT: OK/);
});

test('a fresh, entry-free ledger is never SWEEP DUE for lacking a last-sweep date (plan 4218 gap 2)', () => {
  // Mirrors coord-init's infraDebtSkeleton(): a header naming the tag contract, no "last sweep"
  // line, and nothing under `## Entries` yet — the shape a brand-new adopting project starts with.
  const text = [
    '# Rolling debt ledger',
    '',
    'Every line carries a category tag right after the date — one of `[land]` `[plans]` `[review]`',
    '`[hooks]` `[cloud]` `[wiki]` `[test]` `[misc]`.',
    '',
    '## Entries',
    '',
  ].join('\n');
  const r = buildReport(text, { now: NOW });
  assert.equal(r.entries, 0);
  assert.equal(r.lastSweep, null);
  assert.deepEqual(r.reasons, []);
  assert.equal(r.sweepDue, false);
  assert.match(formatCheck(r, 'infra-debt.md'), /^INFRA-DEBT: OK/);
});

test('the full report states the oldest entry once, in the headline (gpt-review r2 95b14f)', () => {
  const out = [];
  main(['--ref', 'x'], {
    write: (s) => out.push(s),
    now: NOW,
    git: () => ledger({ entries: CLEAN }),
  });
  assert.equal(out.join('').match(/2026-09-23/g).length, 1);
});

test('bold shapes: struck-through, body-status and slug-word cases (gpt-review r3 b5bd81/8e3509/f557de/1150d8)', () => {
  const { entries } = parseLedger(
    [
      '# g',
      '',
      '- ~~**2026-08-14 · A shipped item.**~~ — retired by plan 9',
      '- **some-slug** (2026-08-13, plan 4100): ✅ RESOLVED — shipped',
      '- **fixed-fee-rounding** (2026-08-12): still open',
      '- **retired-word-still-used** (2026-08-11, plan 1): open',
    ].join('\n'),
  );
  assert.deepEqual(
    entries.map((e) => [e.date, e.terminal]),
    [
      ['2026-08-14', true],
      ['2026-08-13', true],
      ['2026-08-12', false],
      ['2026-08-11', false],
    ],
  );
});

test('a relative --ledger resolves against the repo root, so --ref finds it from any cwd (gpt-review r3 d0a0f2)', () => {
  const seen = [];
  const git = (cmd, args) => {
    seen.push(args.at(-1));
    return ledger({ entries: CLEAN });
  };
  const code = main(
    ['--check', '--ref', 'origin/master', '--ledger', 'docs/handoff/grammar-debt.md'],
    {
      write: () => {},
      now: NOW,
      git,
    },
  );
  assert.equal(code, 0);
  assert.deepEqual(seen, ['origin/master:docs/handoff/grammar-debt.md']);
});

// --- plan 4335 task 3: a stage-numbered ledger's tag contract is PIPELINE.md, not the header's
// example-only literal list. ---

test('isStageNumberedContract: true only when every declared tag is a bare stage number', () => {
  assert.equal(isStageNumberedContract(['6.3', '6.5.5', '6.7', '6']), true);
  assert.equal(
    isStageNumberedContract(['pipeline', 'land', 'coord']),
    false,
    'infra-debt.md shape',
  );
  assert.equal(isStageNumberedContract(null), false, 'grammar-debt.md shape (no declared tags)');
  assert.equal(isStageNumberedContract([]), false);
});

test('parsePipelineStageNumbers reads every real heading id — top-level, bold sub-stage, AND a lettered offshoot (plan 4335 review round 1: now backed by extractStageHeadings)', () => {
  const numbers = parsePipelineStageNumbers(PIPELINE_FIXTURE);
  assert.ok(numbers.has('6'), 'the ### Stage 6 top-level heading');
  assert.ok(numbers.has('6.4'));
  assert.ok(numbers.has('6.4.1'));
  assert.ok(numbers.has('6.6.7b'), 'a real lettered sub-stage heading');
  assert.ok(numbers.has('7.1'));
  assert.ok(!numbers.has('6.99'));
  assert.ok(!numbers.has('6.6.7z'), 'a lettered id that is not a real heading stays off');
  assert.deepEqual(parsePipelineStageNumbers(null), new Set());
});

test('isStageTagOnContract: real sub-stage on, unknown sub-stage/undeclared-segment/non-numeric off, bare declared stage on ONLY when PIPELINE.md carries it, lettered offshoot on only when real (plan 4335 review round 1)', () => {
  const declared = new Set(['6']);
  const stages = parsePipelineStageNumbers(PIPELINE_FIXTURE);
  assert.equal(isStageTagOnContract('6.4', declared, stages), true);
  assert.equal(isStageTagOnContract('6.99', declared, stages), false, 'no such stage');
  assert.equal(isStageTagOnContract('7.1', declared, stages), false, 'first segment not declared');
  assert.equal(
    isStageTagOnContract('pipeline', declared, stages),
    false,
    'not a stage number at all',
  );
  assert.equal(
    isStageTagOnContract('6', declared, stages),
    true,
    'bare declared stage on-contract because PIPELINE.md carries ### Stage 6 as a real heading',
  );
  assert.equal(
    isStageTagOnContract('6.6.7b', declared, stages),
    true,
    'a real lettered sub-stage heading is on-contract',
  );
  assert.equal(
    isStageTagOnContract('6.6.7z', declared, stages),
    false,
    'a lettered offshoot that is not a real PIPELINE.md heading is off-contract',
  );
});

test('isStageTagOnContract: a bare declared stage is off-contract when PIPELINE.md does not carry it as a heading (finding 51df2c)', () => {
  const declared = new Set(['6']);
  // No `### Stage 6` line in this fixture — unlike PIPELINE_FIXTURE above.
  const stagesWithoutBareSix = parsePipelineStageNumbers(
    ['# The 10 stages', '', '**6.4 Extraction.** [LIVE] body'].join('\n'),
  );
  assert.equal(isStageTagOnContract('6', declared, stagesWithoutBareSix), false);
});

test('buildReport on a stage-numbered ledger (pipeline-debt.md shape): [6.4]/[6]/[6.6.7b] on-contract, [6.99]/[7.1]/[pipeline]/[6.6.7z] off', () => {
  const text = stageLedger({
    entries: [
      '- 2026-09-24 [6.4] `real-sub-stage` — body',
      '- 2026-09-23 [6.99] `no-such-sub-stage` — body',
      '- 2026-09-22 [7.1] `undeclared-first-segment` — body',
      '- 2026-09-21 [pipeline] `not-a-stage-number` — body',
      '- 2026-09-20 [6] `bare-declared-stage` — body',
      '- 2026-09-19 [6.6.7b] `real-lettered-sub-stage` — body',
      '- 2026-09-18 [6.6.7z] `fake-lettered-sub-stage` — body',
    ],
  });
  const r = buildReport(text, { now: NOW, pipelineText: PIPELINE_FIXTURE });
  assert.deepEqual(r.allowedTags, ['6.3', '6.5.5', '6.7', '6'], 'header examples, parsed as-is');
  assert.deepEqual(
    r.offContractTags.map((x) => x.tag),
    ['6.99', '7.1', 'pipeline', '6.6.7z'],
  );
  assert.deepEqual(r.untagged, []);
});

test('main: a stage-numbered ledger only reads PIPELINE.md when it is stage-numbered (infra-debt.md untouched)', () => {
  const calls = [];
  const git = (cmd, args) => {
    calls.push(args.at(-1));
    if (args.at(-1).endsWith('PIPELINE.md')) return PIPELINE_FIXTURE;
    return stageLedger({
      entries: ['- 2026-09-24 [6.4] `real-sub-stage` — body', '- 2026-09-23 [6] `spans` — body'],
    });
  };
  const out = [];
  const code = main(
    ['--check', '--ref', 'origin/master', '--ledger', 'docs/handoff/pipeline-debt.md'],
    { write: (s) => out.push(s), now: NOW, git },
  );
  assert.equal(code, 0);
  assert.equal(calls.length, 2, 'ledger, then PIPELINE.md');
  assert.equal(calls[0], 'origin/master:docs/handoff/pipeline-debt.md');
  assert.ok(calls[1].endsWith('origin/master:docs/PIPELINE.md'));
  assert.match(out.join(''), /^INFRA-DEBT: OK/);

  // infra-debt.md (word tags): the existing --ref test already pins `calls.length === 1` for it —
  // this just re-confirms a non-stage-numbered ledger never triggers the second read.
  const calls2 = [];
  const git2 = (cmd, args) => {
    calls2.push(args.at(-1));
    return ledger({ entries: CLEAN });
  };
  main(['--check', '--ref', 'origin/master'], { write: () => {}, now: NOW, git: git2 });
  assert.equal(calls2.length, 1);
});

test('main: a stage-numbered ledger whose PIPELINE.md cannot be read exits 2 with the real cause, never a false off-contract verdict (plan 4335 review round 1, finding 9abb79/3b715d)', () => {
  const git = (cmd, args) => {
    if (args.at(-1).endsWith('PIPELINE.md')) throw new Error('bad ref');
    return stageLedger({ entries: ['- 2026-09-24 [6.4] `real-sub-stage` — body'] });
  };
  const errs = [];
  const origStderrWrite = process.stderr.write;
  process.stderr.write = (s) => {
    errs.push(s);
    return true;
  };
  let code;
  try {
    code = main(
      ['--check', '--ref', 'origin/master', '--ledger', 'docs/handoff/pipeline-debt.md'],
      { write: () => {}, now: NOW, git },
    );
  } finally {
    process.stderr.write = origStderrWrite;
  }
  assert.equal(code, 2);
  assert.match(
    errs.join(''),
    /^infra-debt-report: no docs\/PIPELINE\.md at .*\(needed for the stage-numbered tag contract of pipeline-debt\.md\)/,
  );
});

// Plan 5989: pipeline-debt.md files its lines under priority sections (`### 1. …` under
// `## Entries`, then `## Tier 3, low priority`), each newest first on its own, so the dates restart
// at every heading. Newest-first is a per-section rule; an inversion inside a section still counts.
test('newest-first is checked per section: a heading restarts the date order', () => {
  const text = ledger({
    entries: [
      '### 1. First section',
      '',
      '- 2026-09-24 [pipeline] `one-newest` — body',
      '- 2026-09-20 [pipeline] `one-oldest` — body',
      '',
      '### 2. Second section',
      '',
      '- 2026-09-23 [land] `two-newest` — body',
      '- 2026-09-24 [land] `two-inverted` — body',
      '',
      '## Tier 3, low priority',
      '',
      '- 2026-09-24 [coord] `tier3-newest` — body',
    ],
  });
  const r = buildReport(text, { now: NOW });
  assert.deepEqual(
    r.inversions.map((x) => [x.date, x.after]),
    [['2026-09-24', '2026-09-23']],
  );
});

// Plan 5989 review (keys 805dfd, eb6f34): a heading-shaped line inside a fenced block is content, not
// a section break, so an inversion across it is still reported.
test('a fenced heading-shaped line does not restart the date order', () => {
  const text = ledger({
    entries: [
      '- 2026-09-20 [pipeline] `older-first` — body with an example:',
      '```',
      '## not a heading',
      '```',
      '- 2026-09-24 [land] `newer-below-older` — body',
    ],
  });
  const r = buildReport(text, { now: NOW });
  assert.deepEqual(
    r.inversions.map((x) => [x.date, x.after]),
    [['2026-09-24', '2026-09-20']],
  );
});

// Plan 5989 review round 2 (keys 8cdb15, db2014, bf66f2): only `##` and deeper open a section; a `# `
// line between entries is not a section heading, so an inversion across it is still reported.
test('a top-level `# ` line does not restart the date order', () => {
  const text = ledger({
    entries: [
      '- 2026-09-20 [pipeline] `older-first` — body',
      '# stray top-level line',
      '- 2026-09-24 [land] `newer-below-older` — body',
    ],
  });
  const r = buildReport(text, { now: NOW });
  assert.deepEqual(
    r.inversions.map((x) => [x.date, x.after]),
    [['2026-09-24', '2026-09-20']],
  );
});

// Plan 5989 review round 2 (keys 8a1eb4, 7fad8b): a dated line inside a ``` fence is example text,
// not an entry.
test('a dated line inside a fence is not an entry', () => {
  const text = ledger({
    entries: [
      '- 2026-09-24 [pipeline] `real-entry` — body, shape example:',
      '```',
      '- 2026-09-25 [pipeline] `real-entry` — example',
      '```',
    ],
  });
  const r = buildReport(text, { now: NOW });
  assert.equal(r.inversions.length, 0);
  assert.equal(r.duplicateClusters.length, 0);
});

// plan 6584: the review runner reads the `[review findings]` lines of docs/handoff/noise.md.
const NOISE_TEXT = [
  '# Noise: known findings we do not fix',
  '',
  'Header prose with an example: `- 2026-01-01 [review findings] `header-example` — not an entry`.',
  '',
  '## Entries',
  '',
  '- 2026-11-23 [review findings] `guard-with-no-real-case-in-committed-data` — A guard with no real case. It names no wrong output.',
  '- 2026-11-23 [review findings] `test-could-be-faster-or-folded` — A test could be faster or folded.',
  '- 2026-11-23 [review findings] `test-reaches-inside-a-module` — A test reaches inside a module.',
  '- 2026-11-23 [review findings] `number-in-code-names-no-source` — A bound names no source.',
  '- 2026-10-31 [6 price pipeline] `judge-split-drops-rabbit` — Some other area (item-1572): one line of another area.',
  '',
  '```',
  '- 2026-11-24 [review findings] `fenced-example` — inside a fence, never a family.',
  '```',
  '',
].join('\n');

test('parseNoiseFamilies: the four review-finding families, never a price line or a fenced example', () => {
  const families = parseNoiseFamilies(NOISE_TEXT);
  assert.deepEqual(
    families.map((f) => f.slug),
    [
      'guard-with-no-real-case-in-committed-data',
      'test-could-be-faster-or-folded',
      'test-reaches-inside-a-module',
      'number-in-code-names-no-source',
    ],
  );
  assert.equal(families[0].date, '2026-11-23');
  assert.equal(families[0].body, 'A guard with no real case. It names no wrong output.');
});

test('parseNoiseFamilies: empty, missing or non-string text gives no families', () => {
  assert.deepEqual(parseNoiseFamilies(''), []);
  assert.deepEqual(parseNoiseFamilies(null), []);
  assert.deepEqual(parseNoiseFamilies(undefined), []);
  assert.deepEqual(parseNoiseFamilies('# Noise\n\n## Entries\n'), []);
});
