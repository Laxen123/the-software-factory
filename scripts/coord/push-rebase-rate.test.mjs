import test from 'node:test';
import assert from 'node:assert/strict';
import { computePushRebaseRate } from './push-rebase-rate.mjs';

const op = (tool, phase, ts) => ({ tool, phase, ts });

test('empty journal → null rate, not evaluable', () => {
  const r = computePushRebaseRate([]);
  assert.equal(r.rate, null);
  assert.equal(r.totalStarts, 0);
  assert.equal(r.evaluable, false);
  assert.equal(r.tripped, false);
});

test('counts start phases only — done/release/error lines never double-count an op', () => {
  const entries = [
    op('edit-plan', 'start', '2026-07-26T10:00:00Z'),
    op('edit-plan', 'release', '2026-07-26T10:00:07Z'),
    op('edit-plan', 'done', '2026-07-26T10:00:09Z'),
    op('push-rebase', 'start', '2026-07-26T10:01:00Z'),
    op('push-rebase', 'done', '2026-07-26T10:01:05Z'),
  ];
  const r = computePushRebaseRate(entries);
  assert.equal(r.totalStarts, 2);
  assert.equal(r.pushRebaseStarts, 1);
  assert.equal(r.rate, 0.5);
});

test('under MIN_EVALUABLE_STARTS a high rate still reports not-evaluable and not tripped', () => {
  const entries = [
    op('push-rebase', 'start', '2026-07-26T10:00:00Z'),
    op('coord', 'start', '2026-07-26T10:00:01Z'),
  ];
  const r = computePushRebaseRate(entries);
  assert.equal(r.evaluable, false);
  assert.equal(r.tripped, false);
});

test('≥200 starts with >5% push-rebase → evaluable and tripped; window spans the ts range', () => {
  const entries = [];
  for (let i = 0; i < 190; i++) {
    entries.push(op('coord', 'start', `2026-07-26T10:${String(i % 60).padStart(2, '0')}:00Z`));
  }
  for (let i = 0; i < 15; i++) {
    entries.push(op('push-rebase', 'start', '2026-07-26T11:00:00Z'));
  }
  const r = computePushRebaseRate(entries);
  assert.equal(r.totalStarts, 205);
  assert.equal(r.evaluable, true);
  assert.equal(r.tripped, true);
  assert.equal(r.windowTo, '2026-07-26T11:00:00Z');
});

test('≥200 starts at the base-rate shape → evaluable, not tripped', () => {
  const entries = [];
  for (let i = 0; i < 250; i++) entries.push(op('coord', 'start', '2026-07-26T10:00:00Z'));
  entries.push(op('push-rebase', 'start', '2026-07-26T10:30:00Z'));
  const r = computePushRebaseRate(entries);
  assert.equal(r.evaluable, true);
  assert.equal(r.tripped, false);
});

test('bench-coord-write-hold journal entries are excluded from denominator and window — a bench run cannot dilute or mask the real push-rebase signal', () => {
  const entries = [];
  for (let i = 0; i < 190; i++) {
    entries.push(op('coord', 'start', `2026-07-26T10:${String(i % 60).padStart(2, '0')}:00Z`));
  }
  for (let i = 0; i < 15; i++) {
    entries.push(op('push-rebase', 'start', '2026-07-26T11:00:00Z'));
  }
  // Bench noise: enough entries that, if counted, would dilute the rate well under the trip
  // threshold and drag the window span out to a much later, unrelated timestamp.
  for (let i = 0; i < 5000; i++) {
    entries.push(op('bench-coord-write-hold', 'start', '2026-07-27T00:00:00Z'));
  }
  const r = computePushRebaseRate(entries);
  assert.equal(r.totalStarts, 205);
  assert.equal(r.pushRebaseStarts, 15);
  assert.equal(r.evaluable, true);
  assert.equal(r.tripped, true);
  assert.equal(r.windowTo, '2026-07-26T11:00:00Z');
});
