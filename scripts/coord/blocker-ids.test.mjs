// scripts/coord/blocker-ids.test.mjs — unit tests for the one Blocked-by id reader (plan 6923).
// New-test-file justification: the name-pair of the genuinely new module blocker-ids.mjs.
// node:test, no fs/git. Input contract: one line with its ~~struck~~ spans already removed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockerIdsOfLine } from './blocker-ids.mjs';

const CASES = [
  [
    'plan 6782 (UK cloud save batches) lands — 35 of the 115 roster items have no judgment yet',
    ['6782'],
  ],
  // the known gap, pinned: a line that opens with a count still reads it
  ['125 of the 154 items are not re-read; plan 6691 lands', ['125', '6691']],
  ['plan 4313 after 100/250 rows are done', ['4313']],
  ['2026-12-01: 125 items re-read', []],
  ['`plan 123` is context only', []],
  ['#4313', ['4313']],
  ['plan 4313, see city-stats.ts:350', ['4313']],
  ['plan 4320 — unblock: plan 4500 lands', ['4320']],
  ['3691 + 3692 (IE-2 foundation, IE-3 registry reply)', ['3691', '3692']],
  ['plans 6144, 6145, 6146 and 6147 land', ['6144', '6145', '6146', '6147']],
  ['plans 6823 (the hospital mark) and 6817 (the reader fix) land', ['6823', '6817']],
  ['plan-4313', ['4313']],
  ['4313-Coord-x', ['4313']],
  ['plan 4320 — adopt branch worktree-4288-x-4281-y', ['4320']],
  ['plan 2041 Q2 rerun', ['2041']],
  ['plan 4313, then the plan 2027-Q1 rerun', ['4313']],
];

for (const [line, ids] of CASES) {
  test(`blockerIdsOfLine: ${JSON.stringify(line)} -> ${JSON.stringify(ids)}`, () => {
    assert.deepEqual(blockerIdsOfLine(line), ids);
  });
}

test('blockerIdsOfLine: an uncued number that is not first on the line is text', () => {
  assert.deepEqual(blockerIdsOfLine('waits for the 1055 import and 1541 rerun'), []);
});

test('blockerIdsOfLine: a leading list marker before the first number still counts it', () => {
  assert.deepEqual(blockerIdsOfLine('* 4313 lands first'), ['4313']);
});

test('blockerIdsOfLine: a cue right before a parenthesis reaches the id inside it', () => {
  assert.deepEqual(blockerIdsOfLine('plan (2199) lands'), ['2199']);
  assert.deepEqual(blockerIdsOfLine('lands (plan-2299 precedent, record 291/427)'), ['2299']);
});

test('blockerIdsOfLine: a number inside parentheses is text without a cue, even when first', () => {
  assert.deepEqual(blockerIdsOfLine('(4313) is the import'), []);
});

test('blockerIdsOfLine: output is deduplicated in first-seen order', () => {
  assert.deepEqual(blockerIdsOfLine('plan 6145 and plan 6144, again plan 6145'), ['6145', '6144']);
});

test('blockerIdsOfLine: a list chain ends at a word that is not a separator', () => {
  assert.deepEqual(blockerIdsOfLine('plans 6144, 6145 then 6146 follows'), ['6144', '6145']);
});

test('blockerIdsOfLine: a list chained with "or" and a comma-and reads every id', () => {
  assert.deepEqual(blockerIdsOfLine('plan 6144 or 6145, and 6146'), ['6144', '6145', '6146']);
});

test('blockerIdsOfLine: a quantity or a date stamp never counts', () => {
  assert.deepEqual(blockerIdsOfLine('plan 4313 once n>=600 and ~$300 are met, by Oct 2026'), [
    '4313',
  ]);
});
