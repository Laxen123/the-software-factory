// scripts/usage-broadcast.test.mjs — unit battery for the usage broadcast (plan 1970).
// Runs under the pre-push scripts battery: node --test scripts/*.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { cleanGitEnv } from '../test-helpers/clean-git-env.mjs';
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
  pushPayload,
  publishAccounts,
  remoteRefSha,
  resolvePrevious,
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

// Since plan 8074 an entry carries the WEEKLY window only.
const entry = (util, resetsAt, extra = {}) => ({
  configDir: '.claude-home',
  sampledAt: '2026-07-17T09:00:00Z',
  seven_day: { utilization: util, resets_at: resetsAt },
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

test('entryFromUsage carries the weekly window and metadata, never five_hour (plan 8074)', () => {
  const usage = {
    five_hour: { utilization: 5, resets_at: FUTURE },
    seven_day: { utilization: 48, resets_at: '2026-07-18T09:59:59Z' },
  };
  const e = entryFromUsage(usage, { configDir: '.claude-vet', sampledAt: '2026-07-17T09:59:00Z' });
  assert.deepEqual(e, {
    configDir: '.claude-vet',
    sampledAt: '2026-07-17T09:59:00Z',
    seven_day: { utilization: 48, resets_at: '2026-07-18T09:59:59Z' },
  });
});

test('entryFromUsage carries the account email when it is known, and no key when it is not (plan 8304)', () => {
  const usage = { seven_day: { utilization: 48, resets_at: FUTURE } };
  const meta = { configDir: '.claude-vet', sampledAt: '2026-07-17T09:59:00Z' };
  assert.equal(
    entryFromUsage(usage, { ...meta, email: 'vet@example.com' }).email,
    'vet@example.com',
  );
  assert.ok(!('email' in entryFromUsage(usage, meta)));
});

test('entryFromUsage accepts a weekly-only payload (0 included) and is null without a weekly window', () => {
  const weeklyOnly = { five_hour: null, seven_day: { utilization: 0, resets_at: FUTURE } };
  assert.equal(
    entryFromUsage(weeklyOnly, { configDir: 'x', sampledAt: 'y' }).seven_day.utilization,
    0,
  );
  assert.equal(
    entryFromUsage(
      { five_hour: { utilization: 48, resets_at: FUTURE } },
      { configDir: 'x', sampledAt: 'y' },
    ),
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
  assert.equal(r.reason, 'week-reset-since-publish');
});

test('decide fails open on missing entry / utilization / unparseable resets_at', () => {
  assert.equal(decide({ entry: null, nowMs: NOW, threshold: 80 }).decision, 'GO');
  assert.equal(
    decide({ entry: { seven_day: { resets_at: FUTURE } }, nowMs: NOW, threshold: 80 }).decision,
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
  assert.equal(merged.a.seven_day.utilization, 85);
  assert.equal(merged.c.seven_day.utilization, 42);
});

test('mergeReadings: a stale-cache fallback must NOT downgrade a fresher published entry (review [1])', () => {
  // Cycle N published a live 90% at 09:00; cycle N+1's endpoint fails and falls
  // back to a pre-spike 70% cache from 07:00 — the 90% must survive the merge.
  const previous = { a: entry(90, FUTURE, { sampledAt: '2026-07-17T09:00:00Z' }) };
  const fresh = { a: entry(70, FUTURE, { sampledAt: '2026-07-17T07:00:00Z' }) };
  const merged = mergeReadings({ fresh, previous, nowMs: NOW });
  assert.equal(merged.a.seven_day.utilization, 90);
  // ...and a fresh entry with an unparseable sampledAt never beats a dated previous one.
  const badFresh = { a: entry(70, FUTURE, { sampledAt: 'not-a-date' }) };
  assert.equal(
    mergeReadings({ fresh: badFresh, previous, nowMs: NOW }).a.seven_day.utilization,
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

test('accountsChanged ignores an entry that differs only in email (plan 8304)', () => {
  const a = { u1: entry(37, FUTURE) };
  const b = { u1: { ...entry(37, FUTURE), email: 'vet@example.com' } };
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

// --- weekly window (plan 8074, operator ruling 2026-12-17) ---------------------------

test('mergeReadings rejects a stale fresh reading whose week already reset', () => {
  const fresh = { a: entry(30, PAST, { sampledAt: '2026-07-17T09:50:00Z' }) };
  assert.deepEqual(mergeReadings({ fresh, previous: {}, nowMs: NOW }), {});
  // ...and it does not displace a current previous entry either.
  const previous = { a: entry(85, FUTURE) };
  assert.equal(mergeReadings({ fresh, previous, nowMs: NOW }).a.seven_day.utilization, 85);
});

test('decide reads seven_day on an old payload entry that still carries five_hour', () => {
  const old = {
    configDir: '.claude-vet',
    sampledAt: '2026-07-17T09:00:00Z',
    five_hour: { utilization: 99, resets_at: FUTURE },
    seven_day: { utilization: 40, resets_at: FUTURE },
  };
  assert.equal(decide({ entry: old, nowMs: NOW, threshold: 80 }).decision, 'GO');
  const fiveOnly = { five_hour: { utilization: 99, resets_at: FUTURE }, seven_day: null };
  assert.equal(decide({ entry: fiveOnly, nowMs: NOW, threshold: 80 }).reason, 'no-utilization');
});

test('decide STOPs at 80 and 98 weekly, GOes just below 80', () => {
  for (const [u, d] of [
    [79.9, 'GO'],
    [80, 'STOP'],
    [98, 'STOP'],
  ]) {
    assert.equal(
      decide({ entry: entry(u, FUTURE), nowMs: NOW, threshold: 80 }).decision,
      d,
      `${u}%`,
    );
  }
});

test('accountsChanged ignores a five_hour difference and a timestamp-only change', () => {
  const a = { u1: { ...entry(37, FUTURE), five_hour: { utilization: 1 } } };
  const b = {
    u1: {
      ...entry(37, FUTURE, { sampledAt: '2026-07-17T09:59:00Z' }),
      five_hour: { utilization: 99 },
    },
  };
  assert.equal(accountsChanged(a, b), false);
});

// --- publication against isolated repositories (plan 8074 A3/A4) ---------------------
// Disposable bare repositories stand in for origin and for the publisher's own repo;
// no test touches the real broadcast ref.

// Two levels under refs/: stock git refuses the real one-level refs/usage-state on a local origin.
const BROADCAST_REF = 'refs/usage/state-test';
const OLD_LOCAL_REF = 'refs/usage-state';
const RECORD_REF = 'refs/usage-broadcast/published';

function sh(args, gitDir, input) {
  return execFileSync('git', gitDir ? [`--git-dir=${gitDir}`, ...args] : args, {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...cleanGitEnv(),
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'usage-pub-'));
  const origin = join(root, 'origin.git');
  const bare = join(root, 'publisher.git');
  sh(['init', '--bare', '--quiet', origin]);
  sh(['init', '--bare', '--quiet', bare]);
  return { root, origin, bare };
}

function remoteAccounts(origin) {
  const sha = sh(['rev-parse', BROADCAST_REF], origin);
  const blob = sh(['ls-tree', sha, 'usage-state.json'], origin).split(/\s+/)[2];
  return JSON.parse(sh(['cat-file', 'blob', blob], origin)).accounts;
}

function refOrNull(ref, gitDir) {
  try {
    return sh(['rev-parse', '--verify', '--quiet', ref], gitDir) || null;
  } catch {
    return null;
  }
}

// A publication written straight into origin, as another publisher would leave it.
function seedRemote(origin, accounts) {
  const json = `${JSON.stringify({ version: 1, publishedAt: '2026-07-17T09:00:00Z', accounts })}\n`;
  const blob = sh(['hash-object', '-w', '--stdin'], origin, json);
  const tree = sh(['mktree'], origin, `100644 blob ${blob}\tusage-state.json\n`);
  const commit = sh(['commit-tree', tree, '-m', 'seed'], origin);
  sh(['update-ref', BROADCAST_REF, commit], origin);
  return commit;
}

// The 2026-12-17 fault: a 41-byte all-zero loose ref.
function corruptRef(gitDir, ref) {
  const path = join(gitDir, ...ref.split('/'));
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, Buffer.alloc(41));
}

const logs = () => {
  const lines = [];
  return { lines, log: (l) => lines.push(l) };
};

test('publish: first publish against a confirmed-absent remote pushes and records', () => {
  const { origin, bare } = fixture();
  const r = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(38, FUTURE) },
    nowMs: NOW,
  });
  assert.equal(r.action, 'pushed');
  assert.equal(remoteAccounts(origin).u1.seven_day.utilization, 38);
  assert.equal(refOrNull(RECORD_REF, bare), r.commit);
  assert.equal(refOrNull(BROADCAST_REF, origin), r.commit);
});

test('publish: an identical repeat and a timestamp-only change push nothing', () => {
  const { origin, bare } = fixture();
  publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(38, FUTURE) },
    nowMs: NOW,
  });
  const before = refOrNull(BROADCAST_REF, origin);
  const again = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(38, FUTURE, { sampledAt: '2026-07-17T09:30:00Z' }) },
    nowMs: NOW,
  });
  assert.equal(again.action, 'unchanged');
  assert.equal(refOrNull(BROADCAST_REF, origin), before);
});

test('publish: a corrupt (41 zero bytes) record recovers from the remote and keeps its higher reading', () => {
  const { origin, bare } = fixture();
  const remoteSha = seedRemote(origin, {
    u1: entry(90, FUTURE, { sampledAt: '2026-07-17T09:00:00Z' }),
    u2: entry(12, FUTURE),
  });
  corruptRef(bare, RECORD_REF);
  corruptRef(bare, OLD_LOCAL_REF); // the old local copy found broken on 2026-12-17
  const prev = resolvePrevious({ ref: BROADCAST_REF, bare, originUrl: origin });
  assert.equal(prev.ok, true);
  assert.equal(prev.source, 'recovered');
  assert.equal(prev.expected, remoteSha);
  // This cycle's u1 reading is an older stale-cache fallback (70% at 07:00).
  const fresh = {
    u1: entry(70, FUTURE, { sampledAt: '2026-07-17T07:00:00Z' }),
    u3: entry(5, FUTURE),
  };
  const r = publishAccounts({ ref: BROADCAST_REF, bare, originUrl: origin, fresh, nowMs: NOW });
  assert.equal(r.action, 'pushed');
  const acc = remoteAccounts(origin);
  assert.equal(acc.u1.seven_day.utilization, 90); // never downgraded
  assert.equal(acc.u2.seven_day.utilization, 12); // retained from the remote
  assert.equal(acc.u3.seven_day.utilization, 5); // new
});

test('publish: an uncertain remote lookup skips the cycle and overwrites nothing', () => {
  const { root, bare } = fixture();
  const out = logs();
  const r = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: join(root, 'no-such-origin.git'),
    fresh: { u1: entry(38, FUTURE) },
    nowMs: NOW,
    log: out.log,
  });
  assert.equal(r.action, 'skipped');
  assert.match(out.lines.join('\n'), /history uncertain/);
  assert.equal(refOrNull(RECORD_REF, bare), null);
});

test('publish: an intervening publication is never overwritten; the next cycle merges it', () => {
  const { root, origin, bare } = fixture();
  const other = join(root, 'other-publisher.git');
  sh(['init', '--bare', '--quiet', other]);
  const a1 = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(40, FUTURE) },
    nowMs: NOW,
  });
  assert.equal(a1.action, 'pushed');
  const b1 = publishAccounts({
    ref: BROADCAST_REF,
    bare: other,
    originUrl: origin,
    fresh: { u2: entry(88, FUTURE) },
    nowMs: NOW,
  });
  assert.equal(b1.action, 'pushed');
  assert.deepEqual(Object.keys(remoteAccounts(origin)).sort(), ['u1', 'u2']);
  // A still holds the record of its own push; the lease must refuse its next push.
  const a2 = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(41, FUTURE) },
    nowMs: NOW,
  });
  assert.equal(a2.action, 'lease-rejected');
  assert.equal(refOrNull(BROADCAST_REF, origin), b1.commit);
  assert.equal(refOrNull(RECORD_REF, bare), null);
  // The following cycle recovers B's publication and keeps u2.
  const a3 = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(41, FUTURE) },
    nowMs: NOW,
  });
  assert.equal(a3.action, 'pushed');
  const acc = remoteAccounts(origin);
  assert.equal(acc.u1.seven_day.utilization, 41);
  assert.equal(acc.u2.seven_day.utilization, 88);
});

test('publish: a failed push throws, leaves the record where it was, and a retry succeeds', () => {
  const { root, origin, bare } = fixture();
  const first = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(40, FUTURE) },
    nowMs: NOW,
  });
  // The record exists, so no lookup runs; the push itself goes to a path that is no repository.
  const broken = join(root, 'broken.git');
  mkdirSync(broken);
  writeFileSync(join(broken, 'HEAD'), 'not a repo');
  assert.throws(
    () =>
      publishAccounts({
        ref: BROADCAST_REF,
        bare,
        originUrl: broken,
        fresh: { u1: entry(55, FUTURE) },
        nowMs: NOW,
      }),
    /push failed/,
  );
  assert.equal(refOrNull(RECORD_REF, bare), first.commit);
  assert.equal(remoteAccounts(origin).u1.seven_day.utilization, 40);
  const retry = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(55, FUTURE) },
    nowMs: NOW,
  });
  assert.equal(retry.action, 'pushed');
  assert.equal(remoteAccounts(origin).u1.seven_day.utilization, 55);
  assert.equal(refOrNull(RECORD_REF, bare), retry.commit);
});

test('publish: an all-expired first cycle pushes nothing', () => {
  const { origin, bare } = fixture();
  const r = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(21, PAST) },
    nowMs: NOW,
  });
  assert.equal(r.action, 'unchanged');
  assert.equal(refOrNull(BROADCAST_REF, origin), null);
});

test('publish: a record git cannot rewrite still publishes safely, recovering every cycle', () => {
  const { root, origin, bare } = fixture();
  corruptRef(bare, RECORD_REF);
  const out = logs();
  const c1 = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(30, FUTURE) },
    nowMs: NOW,
    log: out.log,
  });
  assert.equal(c1.action, 'pushed');
  assert.match(out.lines.join('\n'), /publisher record update failed/);
  // Another publisher adds u2; our next cycle recovers it (no record) and leases on it.
  const other = join(root, 'other.git');
  sh(['init', '--bare', '--quiet', other]);
  publishAccounts({
    ref: BROADCAST_REF,
    bare: other,
    originUrl: origin,
    fresh: { u2: entry(70, FUTURE) },
    nowMs: NOW,
  });
  const c2 = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(31, FUTURE) },
    nowMs: NOW,
  });
  assert.equal(c2.action, 'pushed');
  const acc = remoteAccounts(origin);
  assert.equal(acc.u1.seven_day.utilization, 31);
  assert.equal(acc.u2.seven_day.utilization, 70);
  // Nothing new: unchanged, nothing pushed.
  const c3 = publishAccounts({
    ref: BROADCAST_REF,
    bare,
    originUrl: origin,
    fresh: { u1: entry(31, FUTURE) },
    nowMs: NOW,
  });
  assert.equal(c3.action, 'unchanged');
});

// Review 8074 round 2 (key 3rwy6i): the real payload captured 2026-12-17 (usage endpoint's own
// shape, no five-hour window) yields its seven_day window as the broadcast entry.
test('entryFromUsage reads the real 2026-12-17 payload', () => {
  const real = JSON.parse(
    readFileSync(
      new URL('./fixtures/usage-payload-weekly-only-2026-12-17.json', import.meta.url),
      'utf8',
    ),
  );
  const e = entryFromUsage(real, { configDir: 'x', sampledAt: 'y' });
  assert.deepEqual(e.seven_day, {
    utilization: real.seven_day.utilization,
    resets_at: real.seven_day.resets_at,
  });
});

// Review 8074 round 2 (key t32y7g): a lease refusal is decided by asking the remote what it
// holds, never by the wording of git's stderr.
test('remoteRefSha: absent ref is ok with an empty sha, a present ref gives its sha, a broken remote is not ok', () => {
  const { root, origin, bare } = fixture();
  assert.deepEqual(remoteRefSha(bare, origin, BROADCAST_REF), { ok: true, sha: '' });
  const commit = seedRemote(origin, { u1: entry(40, FUTURE) });
  assert.deepEqual(remoteRefSha(bare, origin, BROADCAST_REF), { ok: true, sha: commit });
  const broken = join(root, 'broken.git');
  mkdirSync(broken);
  writeFileSync(join(broken, 'HEAD'), 'not a repo');
  assert.equal(remoteRefSha(bare, broken, BROADCAST_REF).ok, false);
});

test('pushPayload: a moved remote is a lease refusal whatever git printed; an unmoved one is a plain failure', () => {
  const { root, origin, bare } = fixture();
  const payload = {
    version: 1,
    publishedAt: '2026-07-17T10:00:00Z',
    accounts: { u1: entry(40, FUTURE) },
  };
  const args = { bare, log: () => {}, ref: BROADCAST_REF };
  // Expected an absent ref, but another publisher created it meanwhile.
  const first = seedRemote(origin, { u2: entry(10, FUTURE) });
  const created = pushPayload(payload, { ...args, originUrl: origin, expected: '' });
  assert.equal(created.pushed, false);
  assert.equal(created.leaseRejected, true);
  // Expected a sha, but the remote now holds a different one.
  const moved = pushPayload(payload, { ...args, originUrl: origin, expected: 'a'.repeat(40) });
  assert.equal(moved.leaseRejected, true);
  // Expected a sha, but the ref is gone.
  sh(['update-ref', '-d', BROADCAST_REF], origin);
  const gone = pushPayload(payload, { ...args, originUrl: origin, expected: first });
  assert.equal(gone.leaseRejected, true);
  // The remote is unreachable: the lookup fails, so it is a plain failure and the record stays.
  const broken = join(root, 'broken.git');
  mkdirSync(broken);
  writeFileSync(join(broken, 'HEAD'), 'not a repo');
  const plain = pushPayload(payload, { ...args, originUrl: broken, expected: first });
  assert.equal(plain.pushed, false);
  assert.equal(plain.leaseRejected, false);
});
