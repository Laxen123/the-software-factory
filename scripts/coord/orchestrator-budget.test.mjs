// scripts/orchestrator-budget.test.mjs — unit tests for the weekly-usage pacer (plan 8074).
// Pure paceDecision only (no fs/clock): mocked cache objects + a fixed `now`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { paceDecision, resolveCeilings, DEFAULTS } from './orchestrator-budget.mjs';

const NOW = Date.parse('2026-12-17T08:41:00Z');
const WEEKLY_RESET = '2026-12-21T17:00:00+00:00'; // a weekly reset read 2026-12-17

// The 2026-12-17 payload shape: no five-hour window, weekly only.
function weeklyOnly(seven, resetsAt = WEEKLY_RESET) {
  return {
    five_hour: null,
    seven_day: { utilization: seven, resets_at: resetsAt },
    limits: [{ kind: 'weekly_all', percent: seven }],
  };
}

// An older payload that still carries both windows.
function mixed({ five, seven, resetsAt = WEEKLY_RESET }) {
  return {
    five_hour: { utilization: five, resets_at: '2026-12-17T11:00:00Z' },
    seven_day: { utilization: seven, resets_at: resetsAt },
  };
}

test('dispatch at 38% weekly with no five-hour window (a 2026-12-17 reading)', () => {
  const r = paceDecision(weeklyOnly(38), { now: NOW });
  assert.equal(r.decision, 'dispatch');
  assert.equal(r.reason, 'within_budget');
  assert.equal(r.utilization, 38);
  assert.equal(r.sevenDay, 38);
});

test('0% weekly is a real reading and dispatches', () => {
  assert.equal(paceDecision(weeklyOnly(0), { now: NOW }).decision, 'dispatch');
});

test('boundary: just below 90 dispatches, exactly 90 holds', () => {
  assert.equal(paceDecision(weeklyOnly(89.9), { now: NOW }).decision, 'dispatch');
  const r = paceDecision(weeklyOnly(90), { now: NOW });
  assert.equal(r.decision, 'hold');
  assert.equal(r.reason, 'weekly_reserve');
});

test('hold just below 95, stop at 95 and above', () => {
  assert.equal(paceDecision(weeklyOnly(94.9), { now: NOW }).reason, 'weekly_reserve');
  for (const seven of [95, 98, 100]) {
    const r = paceDecision(weeklyOnly(seven), { now: NOW });
    assert.equal(r.decision, 'stop', `at ${seven}%`);
    assert.equal(r.reason, 'weekly_hardstop');
  }
});

test('mixed payload: a high five-hour reading never holds a low weekly reading', () => {
  assert.equal(paceDecision(mixed({ five: 99, seven: 38 }), { now: NOW }).decision, 'dispatch');
});

test('mixed payload: a low five-hour reading never dispatches a high weekly reading', () => {
  assert.equal(paceDecision(mixed({ five: 5, seven: 92 }), { now: NOW }).decision, 'hold');
  assert.equal(paceDecision(mixed({ five: 5, seven: 97 }), { now: NOW }).decision, 'stop');
});

test('missing / empty / unusable meter → HOLD meter_unavailable (missing)', () => {
  for (const c of [
    null,
    {},
    { seven_day: {} },
    { seven_day: { utilization: -1, resets_at: WEEKLY_RESET } },
    { seven_day: { utilization: Number.NaN, resets_at: WEEKLY_RESET } },
    { seven_day: { utilization: '38', resets_at: WEEKLY_RESET } },
    { five_hour: { utilization: 10, resets_at: WEEKLY_RESET } }, // five-hour alone is not enough
  ]) {
    const r = paceDecision(c, { now: NOW });
    assert.equal(r.decision, 'hold', JSON.stringify(c));
    assert.equal(r.reason, 'meter_unavailable');
    assert.equal(r.meter, 'missing');
    assert.equal(r.resumeInSec, null);
  }
});

test('a missing or unparseable weekly reset → HOLD, and never schedules a wake', () => {
  for (const seven_day of [
    { utilization: 40 },
    { utilization: 40, resets_at: null },
    { utilization: 40, resets_at: 'not-a-date' },
  ]) {
    const r = paceDecision({ seven_day }, { now: NOW });
    assert.equal(r.decision, 'hold');
    assert.equal(r.meter, 'invalid-reset');
    assert.equal(r.resumeInSec, null);
  }
});

test('an expired weekly reading (its reset already passed) → HOLD, no zero-delay wake', () => {
  for (const seven of [10, 97]) {
    const r = paceDecision(weeklyOnly(seven, '2026-12-17T08:00:00Z'), { now: NOW });
    assert.equal(r.decision, 'hold', `at ${seven}%`);
    assert.equal(r.reason, 'meter_unavailable');
    assert.equal(r.meter, 'expired');
    assert.equal(r.resumeInSec, null);
  }
  // A reset exactly at now counts as passed.
  assert.equal(paceDecision(weeklyOnly(10, '2026-12-17T08:41:00Z'), { now: NOW }).meter, 'expired');
});

test('resumeInSec counts down to the WEEKLY reset only, never the five-hour one', () => {
  const r = paceDecision(mixed({ five: 99, seven: 96 }), { now: NOW });
  assert.equal(r.decision, 'stop');
  assert.equal(r.resetsAt, WEEKLY_RESET);
  assert.equal(r.resumeInSec, (Date.parse(WEEKLY_RESET) - NOW) / 1000);
});

test('resumeInSec null when `now` is omitted (defensive guard, not NaN)', () => {
  const r = paceDecision(weeklyOnly(96), {});
  assert.equal(r.decision, 'stop');
  assert.equal(r.resumeInSec, null);
});

test('custom thresholds via opts', () => {
  assert.equal(paceDecision(weeklyOnly(70), { now: NOW, dispatchCeiling: 60 }).decision, 'hold');
  assert.equal(paceDecision(weeklyOnly(70), { now: NOW, hardStop: 70 }).decision, 'stop');
});

test('--seven-day-ceiling is an alias for --dispatch-ceiling; the lower explicit value wins', () => {
  assert.deepEqual(resolveCeilings({}), { dispatchCeiling: 90, hardStop: 95 });
  assert.equal(resolveCeilings({ sevenDayCeiling: 80 }).dispatchCeiling, 80);
  assert.equal(resolveCeilings({ dispatchCeiling: 85, sevenDayCeiling: 80 }).dispatchCeiling, 80);
  assert.equal(resolveCeilings({ dispatchCeiling: 70, sevenDayCeiling: 80 }).dispatchCeiling, 70);
  assert.equal(resolveCeilings({ dispatchCeiling: Number.NaN }).dispatchCeiling, 90);
  assert.equal(paceDecision(weeklyOnly(82), { now: NOW, sevenDayCeiling: 80 }).decision, 'hold');
});

test('DEFAULTS carry the 2026-12-17 operator ruling (plan 8074)', () => {
  assert.deepEqual(DEFAULTS, { dispatchCeiling: 90, hardStop: 95 });
});

// Review 8074 round 2 (key 8p6qjj): a cached reading is only a lower bound once it is old.
test('a 38% reading sampled 20 minutes ago holds as stale, never dispatches', () => {
  const r = paceDecision(weeklyOnly(38), { now: NOW, sampledAtMs: NOW - 20 * 60 * 1000 });
  assert.equal(r.decision, 'hold');
  assert.equal(r.reason, 'meter_unavailable');
  assert.equal(r.meter, 'stale');
  assert.equal(r.resumeInSec, null);
});

test('the same reading sampled 1 minute ago dispatches; with no sampledAtMs it is unchanged', () => {
  assert.equal(
    paceDecision(weeklyOnly(38), { now: NOW, sampledAtMs: NOW - 60 * 1000 }).decision,
    'dispatch',
  );
  assert.equal(paceDecision(weeklyOnly(38), { now: NOW }).decision, 'dispatch');
});

test('maxAgeMs overrides the freshness bound, and missing / invalid-reset win over stale', () => {
  const old = NOW - 20 * 60 * 1000;
  assert.equal(
    paceDecision(weeklyOnly(38), { now: NOW, sampledAtMs: old, maxAgeMs: 60 * 60 * 1000 }).decision,
    'dispatch',
  );
  assert.equal(paceDecision(null, { now: NOW, sampledAtMs: old }).meter, 'missing');
  assert.equal(
    paceDecision(weeklyOnly(38, 'nonsense'), { now: NOW, sampledAtMs: old }).meter,
    'invalid-reset',
  );
});

// Review 8074 round 3 (key dysjim): a stale reading is a lower bound, so it can still prove a
// hold or a stop; staleness only ever blocks a new dispatch.
test('a stale 96% reading stops with a positive resume, not a stale hold', () => {
  const r = paceDecision(weeklyOnly(96), { now: NOW, sampledAtMs: NOW - 20 * 60 * 1000 });
  assert.equal(r.decision, 'stop');
  assert.equal(r.reason, 'weekly_hardstop');
  assert.ok(r.resumeInSec > 0);
});

test('a stale 92% reading holds as weekly_reserve', () => {
  const r = paceDecision(weeklyOnly(92), { now: NOW, sampledAtMs: NOW - 20 * 60 * 1000 });
  assert.equal(r.decision, 'hold');
  assert.equal(r.reason, 'weekly_reserve');
});

test('an expired 97% reading still holds as expired (a finished week proves nothing)', () => {
  const r = paceDecision(weeklyOnly(97, '2026-12-17T08:00:00Z'), {
    now: NOW,
    sampledAtMs: NOW - 20 * 60 * 1000,
  });
  assert.equal(r.decision, 'hold');
  assert.equal(r.meter, 'expired');
});

// Review 8074 round 2 (key 3rwy6i): the pacer against the REAL payload captured 2026-12-17
// (the usage endpoint's own shape, no five-hour window).
test('real 2026-12-17 payload: paceDecision follows its own weekly number before its reset', () => {
  const real = JSON.parse(
    readFileSync(
      new URL('./fixtures/usage-payload-weekly-only-2026-12-17.json', import.meta.url),
      'utf8',
    ),
  );
  const now = Date.parse(real.seven_day.resets_at) - 24 * 60 * 60 * 1000;
  const r = paceDecision(real, { now });
  const u = real.seven_day.utilization;
  assert.equal(r.utilization, u);
  assert.equal(r.decision, u >= 95 ? 'stop' : u >= 90 ? 'hold' : 'dispatch');
  assert.equal(r.resetsAt, real.seven_day.resets_at);
  assert.equal(r.resumeInSec, 24 * 60 * 60);
});
