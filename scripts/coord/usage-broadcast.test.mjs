// scripts/usage-broadcast.test.mjs — unit battery for the usage broadcast (plan 1970).
// Runs under the pre-push scripts battery: node --test scripts/*.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { windowFromUsage } from './cloud-usage-guard.mjs';
import {
  accountsChanged,
  backoffActive,
  backoffUpdate,
  decide,
  entryFromUsage,
  entryStillValid,
  errDetail,
  mergeReadings,
  resolveStateDir,
} from './usage-broadcast.mjs';

const mkdtempSync = trackedMkdtempSync();

test('state directory: no config uses the neutral home-directory default', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'usage-state-'));
  const home = join(stateRoot, 'home');
  assert.equal(
    resolveStateDir({ repoRoot: stateRoot, home, env: {} }),
    join(home, '.coord-usage-broadcast'),
  );
  writeFileSync(join(stateRoot, 'coord.config.json'), '{}');
  assert.equal(
    resolveStateDir({ repoRoot: stateRoot, home, env: {} }),
    join(home, '.coord-usage-broadcast'),
  );
});

test('state directory: host config keeps all publisher state in its configured directory', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'usage-state-'));
  const home = join(stateRoot, 'home');
  writeFileSync(
    join(stateRoot, 'coord.config.json'),
    JSON.stringify({ usageBroadcastStateDir: '.example-usage-broadcast' }),
  );
  assert.equal(
    resolveStateDir({ repoRoot: stateRoot, home, env: {} }),
    join(home, '.example-usage-broadcast'),
  );
});

test('state directory: env override wins without reading host config', () => {
  const stateRoot = mkdtempSync(join(tmpdir(), 'usage-state-'));
  const home = join(stateRoot, 'home');
  const override = join(stateRoot, 'override');
  const env = { USAGE_BROADCAST_STATE_DIR: override };
  writeFileSync(
    join(stateRoot, 'coord.config.json'),
    JSON.stringify({ usageBroadcastStateDir: '.example-usage-broadcast' }),
  );
  assert.equal(resolveStateDir({ repoRoot: stateRoot, home, env }), override);
  writeFileSync(join(stateRoot, 'coord.config.json'), 'invalid JSON');
  assert.equal(resolveStateDir({ repoRoot: stateRoot, home, env }), override);
});

const NOW = Date.parse('2026-07-17T10:00:00Z');
const FUTURE = '2026-07-17T12:00:00Z';
const PAST = '2026-07-17T08:00:00Z';

const entry = (util, resetsAt, extra = {}) => ({
  configDir: '.claude-home',
  sampledAt: '2026-07-17T09:00:00Z',
  five_hour: { utilization: util, resets_at: resetsAt },
  seven_day: null,
  ...extra,
});

// --- windowFromUsage / entryFromUsage -------------------------------------------

test('windowFromUsage extracts utilization + resets_at', () => {
  const usage = { five_hour: { utilization: 37, resets_at: FUTURE, limit_dollars: null } };
  assert.deepEqual(windowFromUsage(usage, 'five_hour'), { utilization: 37, resets_at: FUTURE });
});

test('windowFromUsage is null on missing window or non-numeric utilization', () => {
  assert.equal(windowFromUsage({}, 'five_hour'), null);
  assert.equal(windowFromUsage({ five_hour: { utilization: 'high' } }, 'five_hour'), null);
  assert.equal(windowFromUsage(null, 'five_hour'), null);
});

test('entryFromUsage carries five_hour + seven_day and metadata', () => {
  const usage = {
    five_hour: { utilization: 5, resets_at: FUTURE },
    seven_day: { utilization: 48, resets_at: '2026-07-18T09:59:59Z' },
  };
  const e = entryFromUsage(usage, { configDir: '.claude-vet', sampledAt: '2026-07-17T09:59:00Z' });
  assert.equal(e.configDir, '.claude-vet');
  assert.equal(e.five_hour.utilization, 5);
  assert.equal(e.seven_day.utilization, 48);
});

test('entryFromUsage is null without a usable five_hour (seven_day alone gates nothing)', () => {
  assert.equal(
    entryFromUsage({ seven_day: { utilization: 48 } }, { configDir: 'x', sampledAt: 'y' }),
    null,
  );
});

// --- decide: the Step-0 rule -----------------------------------------------------

test('decide STOPs at/above threshold with a future resets_at', () => {
  assert.equal(decide({ entry: entry(87, FUTURE), nowMs: NOW, threshold: 80 }).decision, 'STOP');
  // boundary: exactly at threshold STOPs (>= contract, same as cloud-usage-guard)
  assert.equal(decide({ entry: entry(80, FUTURE), nowMs: NOW, threshold: 80 }).decision, 'STOP');
});

test('decide GOes below threshold', () => {
  const r = decide({ entry: entry(37, FUTURE), nowMs: NOW, threshold: 80 });
  assert.equal(r.decision, 'GO');
  assert.equal(r.reason, 'under-threshold');
});

test('MONOTONICITY: a stale >=threshold reading STOPs while resets_at is future — sampledAt is ignored', () => {
  const stale = entry(85, FUTURE, { sampledAt: '2026-07-16T00:00:00Z' }); // 34h-old sample
  assert.equal(decide({ entry: stale, nowMs: NOW, threshold: 80 }).decision, 'STOP');
});

test('decide GOes once resets_at has passed, even at high utilization (window reset)', () => {
  const r = decide({ entry: entry(95, PAST), nowMs: NOW, threshold: 80 });
  assert.equal(r.decision, 'GO');
  assert.equal(r.reason, 'window-reset-since-publish');
});

test('decide fails open on missing entry / utilization / unparseable resets_at', () => {
  assert.equal(decide({ entry: null, nowMs: NOW, threshold: 80 }).decision, 'GO');
  assert.equal(
    decide({ entry: { five_hour: { resets_at: FUTURE } }, nowMs: NOW, threshold: 80 }).decision,
    'GO',
  );
  const bad = entry(95, 'not-a-date');
  const r = decide({ entry: bad, nowMs: NOW, threshold: 80 });
  assert.equal(r.decision, 'GO');
  assert.equal(r.reason, 'bad-resets-at');
});

// --- retention / merge -------------------------------------------------------------

test('entryStillValid tracks the resets_at horizon', () => {
  assert.equal(entryStillValid(entry(50, FUTURE), NOW), true);
  assert.equal(entryStillValid(entry(50, PAST), NOW), false);
  assert.equal(entryStillValid(null, NOW), false);
});

test('mergeReadings: fresh wins; valid previous retained; expired previous dropped', () => {
  const previous = {
    a: entry(85, FUTURE), // no fresh reading this cycle — retained (still valid)
    b: entry(60, PAST), // expired — dropped
    c: entry(10, FUTURE, { sampledAt: '2026-07-17T08:00:00Z' }), // superseded by fresh below
  };
  const fresh = { c: entry(42, FUTURE, { sampledAt: '2026-07-17T09:30:00Z' }) };
  const merged = mergeReadings({ fresh, previous, nowMs: NOW });
  assert.deepEqual(Object.keys(merged).sort(), ['a', 'c']);
  assert.equal(merged.a.five_hour.utilization, 85);
  assert.equal(merged.c.five_hour.utilization, 42);
});

test('mergeReadings: a stale-cache fallback must NOT downgrade a fresher published entry (review [1])', () => {
  // Cycle N published a live 90% at 09:00; cycle N+1's endpoint fails and falls
  // back to a pre-spike 70% cache from 07:00 — the 90% must survive the merge.
  const previous = { a: entry(90, FUTURE, { sampledAt: '2026-07-17T09:00:00Z' }) };
  const fresh = { a: entry(70, FUTURE, { sampledAt: '2026-07-17T07:00:00Z' }) };
  const merged = mergeReadings({ fresh, previous, nowMs: NOW });
  assert.equal(merged.a.five_hour.utilization, 90);
  // ...and a fresh entry with an unparseable sampledAt never beats a dated previous one.
  const badFresh = { a: entry(70, FUTURE, { sampledAt: 'not-a-date' }) };
  assert.equal(
    mergeReadings({ fresh: badFresh, previous, nowMs: NOW }).a.five_hour.utilization,
    90,
  );
});

test('errDetail appends the first non-empty stderr line to the message head (review [0])', () => {
  const e = Object.assign(new Error('Command failed: git fetch --quiet origin +ref:ref\nnoise'), {
    stderr: "\nfatal: couldn't find remote ref refs/usage-state\n",
  });
  assert.equal(
    errDetail(e),
    "Command failed: git fetch --quiet origin +ref:ref — fatal: couldn't find remote ref refs/usage-state",
  );
  assert.equal(errDetail(new Error('plain')), 'plain');
  assert.equal(errDetail('string-error'), 'string-error');
});

test('errDetail prefers the fatal:/error: stderr line over a leading target line (review-2 [3])', () => {
  const e = Object.assign(new Error('Command failed: git push --quiet url +sha:refs/usage-state'), {
    stderr:
      'To https://github.com/operator/project.git\n ! [rejected] sha -> refs/usage-state\nerror: failed to push some refs\nhint: Updates were rejected\n',
  });
  assert.equal(
    errDetail(e),
    'Command failed: git push --quiet url +sha:refs/usage-state — error: failed to push some refs',
  );
  // GitHub-side rejections arrive as `remote: error:` lines (review-3 [2]).
  const remote = Object.assign(new Error('Command failed: git push'), {
    stderr: 'To https://github.com/x/y.git\nremote: error: GH006: Protected branch update failed\n',
  });
  assert.equal(
    errDetail(remote),
    'Command failed: git push — remote: error: GH006: Protected branch update failed',
  );
});

// --- accountsChanged (skip-if-unchanged push gate) ---------------------------------

test('accountsChanged ignores sampledAt-only differences', () => {
  const a = { u1: entry(37, FUTURE, { sampledAt: '2026-07-17T09:00:00Z' }) };
  const b = { u1: entry(37, FUTURE, { sampledAt: '2026-07-17T09:10:00Z' }) };
  assert.equal(accountsChanged(a, b), false);
});

test('accountsChanged is key-order-insensitive (identical values in different order = unchanged)', () => {
  const e1 = entry(37, FUTURE);
  const e2 = entry(5, FUTURE);
  assert.equal(accountsChanged({ u1: e1, u2: e2 }, { u2: e2, u1: e1 }), false);
});

test('accountsChanged detects utilization change, account add and remove', () => {
  const base = { u1: entry(37, FUTURE) };
  assert.equal(accountsChanged(base, { u1: entry(38, FUTURE) }), true);
  assert.equal(accountsChanged(base, { u1: entry(37, FUTURE), u2: entry(5, FUTURE) }), true);
  assert.equal(accountsChanged(base, {}), true);
});

// --- 429 endpoint backoff (plan 1980) -------------------------------------------
// Map keys are account UUIDs (never config-dir names — two dirs can share one
// account); the helpers are key-agnostic, the wiring passes cfg.uuid.

test('backoffActive: only a future untilMs is in force', () => {
  assert.equal(backoffActive({ 'uuid-home': { untilMs: NOW + 1000 } }, 'uuid-home', NOW), true);
  assert.equal(backoffActive({ 'uuid-home': { untilMs: NOW - 1 } }, 'uuid-home', NOW), false);
  assert.equal(backoffActive({ 'uuid-home': { untilMs: NOW + 1 } }, 'uuid-vet', NOW), false);
  assert.equal(backoffActive({}, 'uuid-home', NOW), false);
  assert.equal(backoffActive(null, 'uuid-home', NOW), false);
  assert.equal(backoffActive({ 'uuid-home': { untilMs: 'soon' } }, 'uuid-home', NOW), false);
});

test('backoffUpdate honors Retry-After seconds', () => {
  const map = backoffUpdate({}, 'uuid-home', { retryAfterS: 3600, status: 429, nowMs: NOW });
  assert.deepEqual(map['uuid-home'], { untilMs: NOW + 3600 * 1000, status: 429 });
});

test('backoffUpdate defaults when Retry-After is absent/unusable and caps hostile values', () => {
  const noHeader = backoffUpdate({}, 'uuid-home', {
    retryAfterS: null,
    status: 429,
    nowMs: NOW,
  });
  assert.equal(noHeader['uuid-home'].untilMs, NOW + 600 * 1000);
  const negative = backoffUpdate({}, 'uuid-home', { retryAfterS: -5, status: 429, nowMs: NOW });
  assert.equal(negative['uuid-home'].untilMs, NOW + 600 * 1000);
  const hostile = backoffUpdate({}, 'uuid-home', {
    retryAfterS: 999999,
    status: 429,
    nowMs: NOW,
  });
  assert.equal(hostile['uuid-home'].untilMs, NOW + 7200 * 1000);
});

test('backoffUpdate prunes expired siblings, keeps active ones, is pure', () => {
  const before = {
    'uuid-vet': { untilMs: NOW + 5000, status: 429 },
    'uuid-work': { untilMs: NOW - 5000, status: 429 },
  };
  const after = backoffUpdate(before, 'uuid-home', { retryAfterS: 60, status: 429, nowMs: NOW });
  assert.deepEqual(Object.keys(after).sort(), ['uuid-home', 'uuid-vet']);
  assert.deepEqual(Object.keys(before).sort(), ['uuid-vet', 'uuid-work']); // input untouched
});
