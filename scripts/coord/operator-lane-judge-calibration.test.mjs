// Justification (writing-tests.md, new scripts/*.test.mjs): pins the calibration tool's
// row matching (plan 6048 review): a re-label or rows-from row names exactly ONE park even
// when two parks share plan id + date + lane, so the before/after comparison stays like-for-like.
import { test } from 'node:test';
import assert from 'node:assert/strict';
// front-door-ok: the module's only other door is its CLI, which walks the whole plan history in git;
// these exported matchers are the seam the CLI itself calls.
import {
  applyRelabel,
  caseRows,
  changedVerdicts,
  parseJudgedRows,
  parseRelabelTables,
  parseShard,
  scoreCases,
  selectRows,
  touchesFrom,
} from './operator-lane-judge-calibration.mjs';

const twin = (label) => ({ id: '4843', date: '2026-10-13', lane: 'waiting-grill', label });

test('applyRelabel: one re-label row changes exactly one of two same-key parks', () => {
  const entries = [twin('wrong'), twin('genuine')];
  const rows = [{ id: '4843', date: '2026-10-13', lane: 'waiting-grill', b: 'session' }];
  const { entries: out, stats } = applyRelabel(entries, rows);
  assert.deepEqual(
    out.map((e) => e.label),
    ['wrong', 'genuine'],
  );
  assert.equal(stats.applied, 1);
});

test('applyRelabel: two re-label rows for one key apply to the two parks in order', () => {
  const entries = [twin('genuine'), twin('genuine')];
  const rows = [
    { id: '4843', date: '2026-10-13', lane: 'waiting-grill', b: 'session' },
    { id: '4843', date: '2026-10-13', lane: 'waiting-grill', b: 'operator' },
  ];
  const { entries: out, stats } = applyRelabel(entries, rows);
  assert.deepEqual(
    out.map((e) => e.label),
    ['wrong', 'genuine'],
  );
  assert.equal(stats.applied, 2);
  assert.deepEqual(stats.unmatched, []);
});

test('selectRows: a judged twin listed after a not-judged twin picks the second park', () => {
  const md = [
    '## Entries',
    '',
    '| plan | entered | lane | label | judge | agrees |',
    '|---|---|---|---|---|---|',
    '| 4843 | 2026-10-13 | waiting-grill | wrong | not judged | — |',
    '| 4843 | 2026-10-13 | waiting-grill | genuine | operator 1/1 | yes |',
  ].join('\n');
  const entries = [twin('wrong'), twin('genuine')];
  const sel = selectRows(entries, parseJudgedRows(md));
  assert.equal(sel.picked.length, 1);
  assert.equal(sel.picked[0], entries[1]);
  assert.equal(sel.labels.get(entries[1]), 'genuine');
  assert.deepEqual(sel.unmatched, []);
});

test('applyRelabel: a row with an unknown B value still uses up its park', () => {
  const entries = [twin('genuine'), twin('genuine')];
  const rows = [
    { id: '4843', date: '2026-10-13', lane: 'waiting-grill', b: 'maybe' },
    { id: '4843', date: '2026-10-13', lane: 'waiting-grill', b: 'session' },
  ];
  const { entries: out, stats } = applyRelabel(entries, rows);
  assert.deepEqual(
    out.map((e) => e.label),
    ['genuine', 'wrong'],
  );
  assert.equal(stats.unknown.length, 1);
});

test('applyRelabel: the row script label picks the twin it names', () => {
  const entries = [twin('genuine'), twin('wrong')];
  const rows = [
    {
      id: '4843',
      date: '2026-10-13',
      lane: 'waiting-grill',
      script: 'wrong (hold)',
      b: 'operator',
    },
  ];
  const { entries: out } = applyRelabel(entries, rows);
  assert.equal(out[0].label, 'genuine');
  assert.equal(out[1].label, 'genuine');
  assert.notEqual(out[1], entries[1]);
});

test('parseRelabelTables reads the script label column', () => {
  const md = [
    "| plan | park date | lane | script label | judge | B: today's rules | B reason (one line) |",
    '|---|---|---|---|---|---|---|',
    '| 4843 | 2026-10-13 | waiting-grill | wrong (hold) | operator | session | why |',
  ].join('\n');
  const [r] = parseRelabelTables(md);
  assert.equal(r.script, 'wrong (hold)');
  assert.equal(r.b, 'session');
});

test('parseJudgedRows keeps a row whose plan id is not all digits', () => {
  const md = [
    '## Entries',
    '| plan | entered | lane | label | judge | agrees |',
    '|---|---|---|---|---|---|',
    '| key-x | 2026-10-13 | waiting-grill | wrong | operator 1/1 | no |',
  ].join('\n');
  assert.deepEqual(
    parseJudgedRows(md).map((r) => r.id),
    ['key-x'],
  );
});

// plan 8627: the fixed cases and the comparison with the stamps.
const judgedAs = (...verdicts) => ({
  status: 'judged',
  items: verdicts.map((verdict, i) => ({ n: i + 1, verdict, reason: 'r' })),
});

test('8627 caseRows: a stored park is read at its commit, a written case is built from the file', () => {
  const read = [];
  const rows = caseRows(
    [
      { group: 'A', plan: '9000', commit: 'abc', expect: { 1: 'session' } },
      {
        name: 'written',
        title: 'T',
        summary: 'S',
        lane: 'waiting-operator',
        question: '[axis: policy] May it?',
        expect: { 1: 'operator' },
      },
    ],
    (plan, commit) => {
      read.push([plan, commit]);
      return {
        basename: '9000-Coord-x.md',
        statusFolder: 'waiting-operator',
        text: '# X\n\n**Blocked-by:** [axis: product] Which?\n',
      };
    },
  );
  assert.deepEqual(read, [['9000', 'abc']]);
  assert.deepEqual(
    rows.map((r) => [r.lane, r.blockedBy, r.expect]),
    [
      ['waiting-operator', '[axis: product] Which?', [[1, 'session']]],
      ['waiting-operator', '[axis: policy] May it?', [[1, 'operator']]],
    ],
  );
  assert.throws(() => caseRows([{ name: 'x' }], () => null), /no expected answer/);
});

test('8627 scoreCases: every run must give the expected answer, and a failed call never agrees', () => {
  const row = {
    expect: [
      [1, 'operator'],
      [2, 'session'],
    ],
  };
  const agree = (...runs) => scoreCases([row], () => runs).map((s) => s.ok);
  assert.deepEqual(agree(judgedAs('operator', 'session'), judgedAs('operator', 'session')), [
    true,
    true,
  ]);
  assert.deepEqual(agree(judgedAs('operator', 'session'), judgedAs('operator', 'operator')), [
    true,
    false,
  ]);
  assert.deepEqual(agree(judgedAs('operator', 'session'), { status: 'unjudged', items: [] }), [
    false,
    false,
  ]);
});

test('8627 changedVerdicts: only a question whose verdict differs from its stamp', () => {
  const changed = changedVerdicts(
    judgedAs('operator', 'operator'),
    judgedAs('operator', 'session'),
  );
  assert.deepEqual(
    changed.map((c) => [c.n, c.was.verdict, c.now.verdict]),
    [[2, 'operator', 'session']],
  );
  assert.deepEqual(changedVerdicts(judgedAs('operator'), { status: 'unjudged', items: [] }), []);
});

test('8627 parseShard: i of n, and nothing else', () => {
  assert.equal(parseShard(null), null);
  assert.deepEqual(parseShard('2/6'), { i: 2, n: 6 });
  for (const bad of ['0/6', '7/6', '2', 'a/b', '']) assert.throws(() => parseShard(bad), /--shard/);
});

test('8627 touchesFrom: the window, and each record its last touch before it', () => {
  const touch = (key, date) => ({ key, date });
  const old = touch('1', '2026-12-01');
  const last = touch('1', '2026-12-03');
  const other = touch('2', '2026-12-02');
  const inside = touch('1', '2026-12-14');
  assert.deepEqual(touchesFrom([old, other, last, inside], '2026-12-14'), [other, last, inside]);
});
