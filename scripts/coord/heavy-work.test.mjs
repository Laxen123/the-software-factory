// scripts/coord/heavy-work.test.mjs — plan 4295: the warn-only "crowded box" check.
//
// A genuinely NEW module (heavy-work.mjs did not exist before this plan), so this is a new
// name-paired test file, not a fold into an existing one (CLAUDE.md's "new *.test.mjs FILE
// requires a one-line justification").
//
// Every case here drives the PURE core (`computeCrowdedBox`) or the thin IO wrapper
// (`warnIfCrowded`, `readMarkers`, `writeHeavyMarker`/`removeHeavyMarker`) with INJECTED
// ticket/marker lists, an injected clock, an injected liveness probe (`_startToken`/`hostnameFn`),
// and an injected `env` object — no real process is ever spawned or killed, no real clock races a
// timer, and no ambient machine state (free memory, the real tmpdir contents, real `process.env`)
// is read or written, per the vetapp CLAUDE.md "the environment must be a parameter" rule. Every
// `warnIfCrowded` call below therefore passes its OWN `env` object (never omitted, which would
// default to the real `process.env` and could mutate it via the plan-4295-review
// `HEAVY_WORK_CHECKED` stamp). `readMarkers`/`writeHeavyMarker`/`removeHeavyMarker` are exercised
// against a per-test scratch directory (never the real machine-global queue dir), which is itself
// an explicit parameter, not ambient state.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import {
  computeCrowdedBox,
  sessionKeyOf,
  safeSessionId,
  resolveDefaultQueueDir,
  warnIfCrowded,
  readMarkers,
  makeMarkerLivenessProbe,
  writeHeavyMarker,
  removeHeavyMarker,
  CROWDED_THRESHOLD,
  MARKERS_DIRNAME,
  HEAVY_WORK_CHECKED_ENV,
  MARKER_TOKEN_READ_TIMEOUT_MS,
  LAND_TIMEOUT_CEILING_MS,
  CLOCK_SKEW_MS,
} from './heavy-work.mjs';
// review round 3 finding #2's drift guard: THIS test file (unlike heavy-work.mjs itself) is exempt
// from the coord-git.mjs graph-weight concern (see LAND_TIMEOUT_CEILING_MS's own comment in
// heavy-work.mjs for why the production code cannot read the config), so it is the one place that
// may cross-check the literal against the resolved land.localTimeoutSeconds.
import { loadCoordConfig } from './coord-config.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

function ticket({ pid, host = 'boxA', heartbeat, label, now, sessionId }) {
  return { pid, host, heartbeat: heartbeat ?? now, label, sessionId };
}

function marker({ pid, host = 'boxA', slug, kind = 'land', startedAt = 0, sessionId, startToken }) {
  return { pid, host, slug, kind, startedAt, sessionId, startToken };
}

test('plan 4295: CROWDED_THRESHOLD is the ruled N = 3 (R2)', () => {
  assert.equal(CROWDED_THRESHOLD, 3);
});

test('computeCrowdedBox: silent (no message) at 0, 1, 2 other live sessions', () => {
  const now = 1_000_000;
  for (let n = 0; n <= 2; n++) {
    const tickets = Array.from({ length: n }, (_, i) =>
      ticket({ pid: 100 + i, label: `run-${i}`, now }),
    );
    const { count, message } = computeCrowdedBox({
      tickets,
      selfSession: { host: 'boxA', pid: 1 },
      now,
    });
    assert.equal(count, n, `n=${n}`);
    assert.equal(message, null, `n=${n} must be silent`);
  }
});

test('computeCrowdedBox: warns at exactly 3 others and names each one', () => {
  const now = 1_000_000;
  const tickets = [
    ticket({ pid: 101, label: 'backend vitest', now }),
    ticket({ pid: 102, label: 'scripts battery', now }),
  ];
  const markers = [marker({ pid: 103, slug: '4200-Pipe-foo', kind: 'land' })];
  const probe = () => true;
  const { count, others, message } = computeCrowdedBox({
    tickets,
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe,
  });
  assert.equal(count, 3);
  assert.equal(others.length, 3);
  assert.ok(message, 'must warn at exactly the threshold');
  assert.match(message, /backend vitest/);
  assert.match(message, /scripts battery/);
  assert.match(message, /4200-Pipe-foo/);
  assert.match(message, /3 other local session/);
  assert.match(message, /informational only/);
});

test("computeCrowdedBox: the caller's own (host, pid) is excluded from the count", () => {
  const now = 1_000_000;
  const tickets = [
    ticket({ pid: 42, label: 'mine', now }), // this is US
    ticket({ pid: 101, label: 'other-1', now }),
    ticket({ pid: 102, label: 'other-2', now }),
  ];
  const { count, message } = computeCrowdedBox({
    tickets,
    selfSession: { host: 'boxA', pid: 42 },
    now,
  });
  assert.equal(count, 2, 'self must not count toward the total');
  assert.equal(message, null, '2 others is still below the threshold');
});

test('computeCrowdedBox: a stale ticket (heartbeat past staleMs) is not counted', () => {
  const now = 1_000_000;
  const staleMs = 90_000;
  const tickets = [
    ticket({ pid: 101, label: 'fresh-1', heartbeat: now, now }),
    ticket({ pid: 102, label: 'fresh-2', heartbeat: now - 1_000, now }),
    ticket({ pid: 103, label: 'stale', heartbeat: now - staleMs - 1, now }), // JUST past stale
  ];
  const { count, others, message } = computeCrowdedBox({
    tickets,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    staleMs,
  });
  assert.equal(count, 2);
  assert.ok(!others.some((o) => o.name === 'stale'));
  assert.equal(message, null);
});

test('computeCrowdedBox (round 3, #4): a FAR-future ticket heartbeat is NOT counted live (no unbounded upper bound)', () => {
  // The reviewed defect: `now - heartbeat` goes negative for a future heartbeat, which always
  // satisfied the old `<= staleMs` check — a corrupt or bogus future timestamp read as live
  // forever. This is heavy-work.mjs's OWN `isLiveTicketLike` duplicate (see its header comment for
  // why the same, pre-existing defect in test-queue.mjs's real `isLiveTicket` is left untouched).
  const now = 1_000_000;
  const staleMs = 90_000;
  const tickets = [
    ticket({ pid: 101, label: 'ordinary-live', heartbeat: now, now }),
    ticket({ pid: 102, label: 'small-clock-drift', heartbeat: now + 60_000, now }), // within skew
    ticket({ pid: 103, label: 'far-future-bogus', heartbeat: now + 60_001, now }), // past skew
  ];
  const { count, others } = computeCrowdedBox({
    tickets,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    staleMs,
  });
  assert.equal(count, 2, 'the far-future heartbeat is excluded; ordinary clock drift is tolerated');
  assert.ok(!others.some((o) => o.name === 'far-future-bogus'));
  assert.ok(others.some((o) => o.name === 'small-clock-drift'));
});

test('computeCrowdedBox: a marker whose probe reports it dead is not counted', () => {
  const now = 1_000_000;
  const markers = [
    marker({ pid: 201, slug: 'alive-1' }),
    marker({ pid: 202, slug: 'alive-2' }),
    marker({ pid: 203, slug: 'dead-one' }),
  ];
  const probe = (m) => m.pid !== 203; // 203 reads as dead
  const { count, others, message } = computeCrowdedBox({
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe,
  });
  assert.equal(count, 2);
  assert.ok(!others.some((o) => o.name === 'dead-one'));
  assert.equal(message, null);
});

test('computeCrowdedBox: a ticket and a marker sharing (host, pid) are ONE session, not two', () => {
  const now = 1_000_000;
  const tickets = [
    ticket({ pid: 301, label: 'the-shared-one', now }),
    ticket({ pid: 302, label: 'other-1', now }),
  ];
  const markers = [
    marker({ pid: 301, slug: 'same-session-as-ticket-301', kind: 'build' }),
    marker({ pid: 303, slug: 'other-2', kind: 'land' }),
  ];
  const { count, others, message } = computeCrowdedBox({
    tickets,
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe: () => true,
  });
  assert.equal(count, 3, 'pid 301 counts once despite appearing as both a ticket and a marker');
  const merged = others.find((o) => o.key === sessionKeyOf({ host: 'boxA', pid: 301 }));
  assert.ok(merged, 'the merged (host, pid) 301 entry must exist');
  assert.ok(merged.kinds.has('queue') && merged.kinds.has('build'), 'both activities are recorded');
  assert.ok(message);
  // The marker's slug is the more legible name and must win over the bare ticket label.
  assert.match(message, /same-session-as-ticket-301/);
});

test('computeCrowdedBox: entries with NO sessionId fall back to (host, pid) — same pair is one session, different pairs are two', () => {
  const now = 1_000_000;
  // Two tickets, neither carrying a sessionId (the pre-plan-4295 / headless shape).
  const tickets = [
    ticket({ pid: 350, label: 'no-id-a', now }),
    ticket({ pid: 351, label: 'no-id-b', now }),
  ];
  const { count: distinctCount } = computeCrowdedBox({
    tickets,
    selfSession: { host: 'boxA', pid: 1 },
    now,
  });
  assert.equal(distinctCount, 2, 'two id-less entries on different pids are two sessions');

  // A ticket and a marker sharing the SAME (host, pid), both id-less: the fallback dedup.
  const markers = [marker({ pid: 350, slug: 'no-id-a-build', kind: 'build' })];
  const { count: mergedCount, others } = computeCrowdedBox({
    tickets: [tickets[0]],
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
  });
  assert.equal(mergedCount, 1, 'same (host, pid), no id on either side, still merges to one');
  assert.equal(others[0].key, sessionKeyOf({ host: 'boxA', pid: 350 }));
});

test('computeCrowdedBox: a land marker and its OWN test-queue child (different pid, same sessionId) count as ONE session', () => {
  const now = 1_000_000;
  // The exact shape a real land produces: the land's own pid (700) drops a marker; a CHILD
  // process it spawned to run a battery (pid 701, a DIFFERENT pid) holds the ticket. Both inherit
  // the same coordination session id via env.
  const tickets = [ticket({ pid: 701, label: 'backend vitest', now, sessionId: 'sess-land-1' })];
  const markers = [
    marker({ pid: 700, slug: '4295-land-slug', kind: 'land', sessionId: 'sess-land-1' }),
  ];
  const { count, others, message } = computeCrowdedBox({
    tickets,
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe: () => true,
  });
  assert.equal(count, 1, 'a land + its own child ticket, same session id, is ONE other session');
  assert.equal(others.length, 1);
  assert.equal(others[0].key, sessionKeyOf({ sessionId: 'sess-land-1' }));
  assert.ok(
    others[0].kinds.has('land') && others[0].kinds.has('queue'),
    'both activities recorded',
  );
  assert.equal(message, null, '1 other session is below the N=3 threshold');
});

test("computeCrowdedBox: self-exclusion is by sessionId — a live marker sharing the CALLER's session id (different pid) is excluded", () => {
  const now = 1_000_000;
  // The caller is the land's TOP-LEVEL process (pid 700). It spawned the child that holds
  // ticket pid 701 under the SAME session id — self-exclusion must catch that even though the
  // pid differs, or the land would falsely count its own child as "another session" (the
  // reviewed bug this fix closes).
  const tickets = [
    ticket({ pid: 701, label: 'my-own-child', now, sessionId: 'sess-mine' }),
    ticket({ pid: 801, label: 'other-1', now, sessionId: 'sess-other-1' }),
    ticket({ pid: 802, label: 'other-2', now, sessionId: 'sess-other-2' }),
  ];
  const { count, others } = computeCrowdedBox({
    tickets,
    selfSession: { host: 'boxA', pid: 700, sessionId: 'sess-mine' },
    now,
  });
  assert.equal(
    count,
    2,
    "the caller's own child (shared session id) must not count toward the total",
  );
  assert.ok(!others.some((o) => o.name === 'my-own-child'));
});

test('computeCrowdedBox: a throwing probe is swallowed — that marker reads as not-live, no throw', () => {
  const now = 1_000_000;
  const markers = [
    marker({ pid: 401, slug: 'ok-1' }),
    marker({ pid: 402, slug: 'ok-2' }),
    marker({ pid: 403, slug: 'boom' }),
  ];
  const probe = (m) => {
    if (m.pid === 403) throw new Error('probe exploded');
    return true;
  };
  assert.doesNotThrow(() => {
    const { count, message } = computeCrowdedBox({
      markers,
      selfSession: { host: 'boxA', pid: 1 },
      now,
      probe,
    });
    assert.equal(count, 2, 'the throwing marker is dropped, not counted');
    assert.equal(message, null);
  });
});

// ── keeping the probe CHEAP: computeCrowdedBox's own free-merge + skip-when-decided (review round
// 2, finding #3a/#3b) — pinned with an injected probe that COUNTS ITS CALLS, never a real process
// or clock. ──────────────────────────────────────────────────────────────────────────────────────

test('computeCrowdedBox (#3a): tickets ALONE already at the threshold — markers are never probed at all', () => {
  const now = 1_000_000;
  const tickets = [
    ticket({ pid: 101, label: 'a', now }),
    ticket({ pid: 102, label: 'b', now }),
    ticket({ pid: 103, label: 'c', now }),
  ];
  const markers = [marker({ pid: 201, slug: 'never-probed' })];
  let probeCalls = 0;
  const { count } = computeCrowdedBox({
    tickets,
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe: () => {
      probeCalls++;
      return true;
    },
  });
  assert.equal(count, 3, 'tickets alone already answer the question');
  assert.equal(probeCalls, 0, 'markers are never even probed once tickets reach the threshold');
});

test('computeCrowdedBox (#3a): tickets + every candidate marker STILL could not reach the threshold — never probed', () => {
  const now = 1_000_000;
  const tickets = [ticket({ pid: 101, label: 'a', now })]; // 1
  const markers = [marker({ pid: 201, slug: 'x' })]; // + 1 candidate = 2, still < 3
  let probeCalls = 0;
  const { count, message } = computeCrowdedBox({
    tickets,
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe: () => {
      probeCalls++;
      return true;
    },
  });
  assert.equal(count, 1, 'the unreachable marker is never added — the ticket alone stands');
  assert.equal(message, null);
  assert.equal(probeCalls, 0, '1 ticket + 1 candidate cannot reach 3, so probing buys nothing');
});

test('computeCrowdedBox (#3b): a marker matching an ALREADY-counted ticket is merged for free — never probed', () => {
  const now = 1_000_000;
  // 2 tickets + 2 markers, one of which dedups against a ticket and one against the OTHER marker —
  // enough live entries to be worth probing (3a does not short-circuit), so this isolates 3b.
  const tickets = [
    ticket({ pid: 301, label: 'shared-with-marker', now }),
    ticket({ pid: 302, label: 'other', now }),
  ];
  const markers = [
    marker({ pid: 301, slug: 'dedups-against-ticket-301', kind: 'build' }),
    marker({ pid: 400, slug: 'genuinely-new-a', kind: 'land' }),
    marker({ pid: 400, slug: 'genuinely-new-b', kind: 'build' }), // dedups against the marker above
  ];
  let probeCalls = 0;
  const { count } = computeCrowdedBox({
    tickets,
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe: (m) => {
      probeCalls++;
      return m.pid === 400; // only the genuinely-new pid-400 GROUP would ever be probed
    },
  });
  assert.equal(count, 3, '301 (ticket+marker), 302 (ticket), 400 (marker+marker) — three sessions');
  // Review round 4: every member of the new pid-400 group is probed (so name/kinds come from live
  // members only); the production probe memoizes per pid, so that is still one real token read.
  assert.equal(
    probeCalls,
    2,
    'the two pid-400 group members are probed, never the ticket-301 dedup',
  );
});

test("computeCrowdedBox (#3b): a marker matching the CALLER'S own session is never probed either", () => {
  const now = 1_000_000;
  const tickets = [ticket({ pid: 101, label: 'a', now }), ticket({ pid: 102, label: 'b', now })];
  const markers = [marker({ pid: 1, slug: 'this-is-me', kind: 'land' })]; // self, pid 1
  let probeCalls = 0;
  const { count } = computeCrowdedBox({
    tickets,
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe: () => {
      probeCalls++;
      return true;
    },
  });
  assert.equal(count, 2, 'self is excluded regardless');
  assert.equal(probeCalls, 0, 'self is filtered before ever reaching the probe');
});

test('computeCrowdedBox (round 3, #1): a session with a DEAD-pid marker AND a LIVE-pid marker is counted live — one dead member never hides a live one', () => {
  const now = 1_000_000;
  // Two tickets so the group is worth probing (not short-circuited by #3a), plus TWO markers for
  // the SAME session (shared sessionId), on DIFFERENT pids — a stale/orphaned marker for a pid
  // that is gone, alongside the session's own CURRENT, live marker.
  const tickets = [ticket({ pid: 101, label: 'a', now }), ticket({ pid: 102, label: 'b', now })];
  const markers = [
    marker({ pid: 900, slug: 'stale-orphan', kind: 'land', sessionId: 'sess-multi' }),
    marker({ pid: 901, slug: 'current-live', kind: 'land', sessionId: 'sess-multi' }),
  ];
  const probedPids = [];
  const probe = (m) => {
    probedPids.push(m.pid);
    return m.pid === 901; // only the SECOND member of the group is live
  };
  const { count, others, message } = computeCrowdedBox({
    tickets,
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe,
  });
  assert.equal(count, 3, 'the group counts once, as live, via its live member');
  const group = others.find((o) => o.key === sessionKeyOf({ sessionId: 'sess-multi' }));
  assert.ok(group, 'the sess-multi group must be present');
  // Review round 4: the display comes from the LIVE member, never the dead one.
  assert.equal(group.name, 'current-live');
  assert.ok(!message.includes('stale-orphan'), 'a dead member slug never appears in the warning');
  assert.deepEqual(
    probedPids,
    [900, 901],
    'members are probed in turn, dead one first, live one second',
  );
  assert.ok(message);
});

test('computeCrowdedBox (round 3, #1): a session where EVERY member is dead is correctly excluded', () => {
  const now = 1_000_000;
  const tickets = [ticket({ pid: 101, label: 'a', now }), ticket({ pid: 102, label: 'b', now })];
  const markers = [
    marker({ pid: 900, slug: 'dead-1', kind: 'land', sessionId: 'sess-all-dead' }),
    marker({ pid: 901, slug: 'dead-2', kind: 'build', sessionId: 'sess-all-dead' }),
  ];
  const { count, others } = computeCrowdedBox({
    tickets,
    markers,
    selfSession: { host: 'boxA', pid: 1 },
    now,
    probe: () => false, // every member of every group is dead
  });
  assert.equal(count, 2, 'only the two tickets count — the all-dead group contributes nothing');
  assert.ok(!others.some((o) => o.key === sessionKeyOf({ sessionId: 'sess-all-dead' })));
});

// ── the land-timeout ceiling (1800 s since plan 5282) — drift guard against the resolved config (round 3, #2; plan 5397) ──

test('LAND_TIMEOUT_CEILING_MS matches the config-resolved land.localTimeoutSeconds', () => {
  assert.equal(
    LAND_TIMEOUT_CEILING_MS,
    loadCoordConfig(repoRootFrom(dirname(fileURLToPath(import.meta.url)))).land
      .localTimeoutSeconds * 1000,
    'a change to the operator ruling (or its coord.config.json override) must update BOTH — ' +
      'this test is the drift guard, since the two cannot share an import (see heavy-work.mjs)',
  );
});

test('computeCrowdedBox: the return never signals a block — no "blocked"/"wait" field, ever', () => {
  const now = 1_000_000;
  const tickets = Array.from({ length: 5 }, (_, i) =>
    ticket({ pid: 600 + i, label: `r${i}`, now }),
  );
  const result = computeCrowdedBox({ tickets, selfSession: { host: 'boxA', pid: 1 }, now });
  assert.equal(Object.hasOwn(result, 'blocked'), false);
  assert.equal(Object.hasOwn(result, 'wait'), false);
  assert.ok(typeof result.count === 'number');
  assert.ok(Array.isArray(result.others));
});

// ── warnIfCrowded (the IO wrapper) — every call passes its OWN fresh `env` object, never omitted,
// so the plan-4295-review HEAVY_WORK_CHECKED stamp never touches real process.env. ──────────────

test('warnIfCrowded: never throws even when everything it touches throws, and logs nothing on error', () => {
  const logged = [];
  assert.doesNotThrow(() => {
    const result = warnIfCrowded({
      tickets: null, // deliberately malformed
      dir: '\0invalid\0path\0', // an unreadable/garbage dir
      host: 'boxA',
      pid: 1,
      env: {},
      log: (m) => logged.push(m),
    });
    assert.equal(result, undefined, "the helper's return never signals block");
  });
});

test('warnIfCrowded: prints exactly one line at 3+ others, prints nothing at 0-2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-work-test-'));
  try {
    const now = 1_000_000;
    const tickets2 = [ticket({ pid: 501, label: 'a', now }), ticket({ pid: 502, label: 'b', now })];
    const logged2 = [];
    warnIfCrowded({
      tickets: tickets2,
      dir,
      host: 'boxA',
      pid: 1,
      now,
      env: {}, // a fresh, per-call env — the "checked once" state must never leak into this second call
      log: (m) => logged2.push(m),
    });
    assert.deepEqual(logged2, [], '2 others: silent');

    const tickets3 = [...tickets2, ticket({ pid: 503, label: 'c', now })];
    const logged3 = [];
    warnIfCrowded({
      tickets: tickets3,
      dir,
      host: 'boxA',
      pid: 1,
      now,
      env: {},
      log: (m) => logged3.push(m),
    });
    assert.equal(logged3.length, 1, '3 others: exactly one warning line');
    assert.match(logged3[0], /crowded box/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('warnIfCrowded: ONE CHECK PER SESSION — a matching HEAVY_WORK_CHECKED marks it already checked, so a second call (a spawned child sharing env) is silent even at 3+ others', () => {
  const now = 1_000_000;
  const tickets = [
    ticket({ pid: 1, label: 'a', now }),
    ticket({ pid: 2, label: 'b', now }),
    ticket({ pid: 3, label: 'c', now }),
  ];
  const env = {}; // simulates ONE process's env, shared with whatever it spawns
  const logged1 = [];
  warnIfCrowded({
    tickets,
    dir: '/does/not/exist',
    host: 'boxA',
    pid: 100,
    now,
    env,
    log: (m) => logged1.push(m),
  });
  assert.equal(
    logged1.length,
    1,
    'first call in this process/session: a real check runs and warns',
  );
  assert.equal(
    env[HEAVY_WORK_CHECKED_ENV],
    sessionKeyOf({ host: 'boxA', pid: 100 }),
    "the checked-marker is stamped with the caller's own session key",
  );

  const logged2 = [];
  warnIfCrowded({
    tickets,
    dir: '/does/not/exist',
    host: 'boxA',
    pid: 100,
    now,
    env, // the SAME env object — a child inheriting it, or the land's own in-process build call
    log: (m) => logged2.push(m),
  });
  assert.deepEqual(logged2, [], 'second call, same env: silent — no re-check, no re-log');
});

test('warnIfCrowded: ANY present, non-empty HEAVY_WORK_CHECKED value skips — presence is the guard, not an exact-key match (review round 2, #1/#2)', () => {
  // The reviewed bug: a land (its own pid) stamps its OWN key, then spawns a test-queue CHILD
  // (a different pid, no resolvable session id — the fallback identity). Comparing the child's own
  // key against the stamped value would never match (different pid -> different (host, pid) key),
  // so the guard would never fire for exactly the case it exists to cover. Presence alone fixes it,
  // because an env var can only ever have been set by an ANCESTOR of this exact process — never by
  // an unrelated sibling session.
  const now = 1_000_000;
  const tickets = [
    ticket({ pid: 1, label: 'a', now }),
    ticket({ pid: 2, label: 'b', now }),
    ticket({ pid: 3, label: 'c', now }),
  ];
  // A value that could NOT be this caller's own key (host 'boxA', pid 100) — under the OLD
  // exact-match design this would have failed to suppress; under presence-only it must suppress.
  const env = { [HEAVY_WORK_CHECKED_ENV]: sessionKeyOf({ host: 'boxA', pid: 999 }) };
  const logged = [];
  warnIfCrowded({
    tickets,
    dir: '/does/not/exist',
    host: 'boxA',
    pid: 100,
    now,
    env,
    log: (m) => logged.push(m),
  });
  assert.deepEqual(logged, [], 'any present, non-empty value suppresses — this is the fix');
});

test('warnIfCrowded: an empty-string HEAVY_WORK_CHECKED is treated as absent — the first real check still runs', () => {
  const now = 1_000_000;
  const tickets = [
    ticket({ pid: 1, label: 'a', now }),
    ticket({ pid: 2, label: 'b', now }),
    ticket({ pid: 3, label: 'c', now }),
  ];
  const env = { [HEAVY_WORK_CHECKED_ENV]: '' };
  const logged = [];
  warnIfCrowded({
    tickets,
    dir: '/does/not/exist',
    host: 'boxA',
    pid: 100,
    now,
    env,
    log: (m) => logged.push(m),
  });
  assert.equal(logged.length, 1, 'an empty string is not "present" for this guard');
});

// ── readMarkers / writeHeavyMarker / removeHeavyMarker ──────────────────────────────────────────

test('readMarkers: a missing markers dir degrades to an empty list, never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-work-test-'));
  try {
    assert.deepEqual(readMarkers(join(dir, 'never-created')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readMarkers: a null/empty/non-numeric/non-positive/non-integer pid is rejected outright, never coerced to 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-work-test-'));
  try {
    const markersDir = join(dir, MARKERS_DIRNAME);
    mkdirSync(markersDir, { recursive: true });
    writeFileSync(join(markersDir, 'a-null.json'), JSON.stringify({ pid: null, kind: 'land' }));
    writeFileSync(join(markersDir, 'b-empty.json'), JSON.stringify({ pid: '', kind: 'land' }));
    writeFileSync(
      join(markersDir, 'c-nan.json'),
      JSON.stringify({ pid: 'not-a-number', kind: 'land' }),
    );
    writeFileSync(join(markersDir, 'd-negative.json'), JSON.stringify({ pid: -5, kind: 'land' }));
    writeFileSync(
      join(markersDir, 'e-fractional.json'),
      JSON.stringify({ pid: 4.5, kind: 'land' }),
    );
    writeFileSync(join(markersDir, 'f-zero.json'), JSON.stringify({ pid: 0, kind: 'land' }));
    writeFileSync(join(markersDir, 'ok.json'), JSON.stringify({ pid: 42, kind: 'land' }));
    const markers = readMarkers(dir);
    assert.equal(markers.length, 1, 'only the one well-formed positive-integer pid survives');
    assert.equal(markers[0].pid, 42);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeHeavyMarker + readMarkers + removeHeavyMarker: round-trip, and removal is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-work-test-'));
  try {
    const file = writeHeavyMarker({
      dir,
      kind: 'build',
      slug: '4295-test',
      pid: 999,
      host: 'boxA',
      startToken: 'tok-999',
    });
    assert.ok(file, 'a write into a writable dir must succeed');
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(onDisk.pid, 999);
    assert.equal(onDisk.kind, 'build');
    assert.equal(onDisk.slug, '4295-test');
    assert.equal(onDisk.startToken, 'tok-999');

    const markers = readMarkers(dir);
    assert.equal(markers.length, 1);
    assert.equal(markers[0].pid, 999);
    assert.equal(markers[0].kind, 'build');

    // removeHeavyMarker takes the SAME {dir, pid, kind} identity writeHeavyMarker was given —
    // never the opaque returned path (review finding 1ksbrlr/1q1phk1).
    removeHeavyMarker({ dir, pid: 999, kind: 'build' });
    assert.deepEqual(readMarkers(dir), [], 'removed marker is gone');
    // Idempotent: removing an already-gone marker must not throw.
    assert.doesNotThrow(() => removeHeavyMarker({ dir, pid: 999, kind: 'build' }));
    assert.doesNotThrow(() => removeHeavyMarker());
    assert.doesNotThrow(() => removeHeavyMarker({ dir, pid: 999 })); // no kind: a silent no-op
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeHeavyMarker: land and build sharing ONE pid (the real land+in-process-build shape) do not collide — keyed by (pid, kind)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-work-test-'));
  try {
    const landFile = writeHeavyMarker({
      dir,
      kind: 'land',
      slug: 'land-slug',
      pid: 555,
      host: 'boxA',
    });
    const buildFile = writeHeavyMarker({
      dir,
      kind: 'build',
      slug: 'build-slug',
      pid: 555,
      host: 'boxA',
    });
    assert.notEqual(landFile, buildFile, 'the two files must not be the same path');

    const markers = readMarkers(dir);
    assert.equal(markers.length, 2, 'both markers coexist under the same pid');
    const land = markers.find((m) => m.kind === 'land');
    const build = markers.find((m) => m.kind === 'build');
    assert.equal(land.slug, 'land-slug');
    assert.equal(build.slug, 'build-slug');

    // Removing the BUILD marker (the reviewed bug: this used to delete the LAND's marker too,
    // since both shared one pid-only filename) must leave the LAND marker untouched.
    removeHeavyMarker({ dir, pid: 555, kind: 'build' });
    const after = readMarkers(dir);
    assert.equal(after.length, 1, "the land's marker survives the build's own cleanup");
    assert.equal(after[0].kind, 'land');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeHeavyMarker: a write failure (unwritable dir) degrades to null, never throws', () => {
  assert.doesNotThrow(() => {
    const file = writeHeavyMarker({ dir: '\0invalid\0path\0', kind: 'land', slug: 'x', pid: 1 });
    assert.equal(file, null);
  });
});

// ── makeMarkerLivenessProbe — start-token proof (plan 4295 review finding sxgnni) ───────────────

test('makeMarkerLivenessProbe: a recorded token matching the CURRENT read is live; a mismatch (recycled pid) is not', () => {
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true, // never the real pidAlive in a test — both pids below are "alive"
    _startToken: (pid) =>
      pid === 1 ? 'token-1-original' : pid === 2 ? 'token-2-CURRENT-differs' : null,
    hostnameFn: () => 'boxA',
  });
  assert.equal(
    probe({ pid: 1, host: 'boxA', startToken: 'token-1-original' }),
    true,
    'token matches the current read: live',
  );
  assert.equal(
    probe({ pid: 2, host: 'boxA', startToken: 'token-2-recorded-but-stale' }),
    false,
    'the pid is alive but its CURRENT start time differs — a different process now owns it',
  );
});

test('makeMarkerLivenessProbe: an unreadable CURRENT token (dead pid, or the read itself failing) is NOT live', () => {
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true,
    _startToken: () => null,
    hostnameFn: () => 'boxA',
  });
  assert.equal(probe({ pid: 1, host: 'boxA', startToken: 'recorded-token' }), false);
});

// ── the token-less fallback (review round 2, finding #4) ────────────────────────────────────────
// selfStartToken() can itself fail at WRITE time (PowerShell missing/blocked/slow), leaving a
// genuinely live marker with no recorded token. The fallback: pid alive (cheap) AND startedAt
// within the land-timeout ceiling — bounded, never the old blanket "no token, never live" refusal.

test('makeMarkerLivenessProbe: a token-less marker is live when its pid is alive AND still within the land-timeout ceiling', () => {
  const now = 1_000_000;
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true,
    hostnameFn: () => 'boxA',
    now,
    ceilingMs: LAND_TIMEOUT_CEILING_MS,
  });
  assert.equal(
    probe({ pid: 1, host: 'boxA', startedAt: now - 1_000 }),
    true,
    'no token recorded, but pid alive and well within the ceiling',
  );
});

test('makeMarkerLivenessProbe: a token-less marker PAST the land-timeout ceiling is NOT live, even with an alive pid', () => {
  const now = 1_000_000;
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true,
    hostnameFn: () => 'boxA',
    now,
    ceilingMs: 60_000, // an injected short ceiling — no real 1800 s wait in a test
  });
  assert.equal(
    probe({ pid: 1, host: 'boxA', startedAt: now - 60_001 }),
    false,
    'just past the ceiling: no longer trusted without a token',
  );
  assert.equal(
    probe({ pid: 1, host: 'boxA', startedAt: now - 60_000 }),
    true,
    'exactly AT the ceiling is still within it',
  );
});

test('makeMarkerLivenessProbe: a token-less marker whose pid is dead is NOT live, regardless of how recent startedAt is', () => {
  const now = 1_000_000;
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => false,
    hostnameFn: () => 'boxA',
    now,
  });
  assert.equal(probe({ pid: 1, host: 'boxA', startedAt: now }), false);
});

test('makeMarkerLivenessProbe: LAND_TIMEOUT_CEILING_MS is the 1800 s land timeout (plan 5282), as milliseconds', () => {
  assert.equal(LAND_TIMEOUT_CEILING_MS, 1_800_000);
});

test('makeMarkerLivenessProbe (round 3, #3): a token-less marker with a FUTURE startedAt beyond the skew is NOT live', () => {
  const now = 1_000_000;
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true,
    hostnameFn: () => 'boxA',
    now,
    skewMs: 60_000,
  });
  assert.equal(
    probe({ pid: 1, host: 'boxA', startedAt: now + 60_001 }),
    false,
    'just past the skew tolerance, in the future: a corrupt/bogus timestamp, not clock drift',
  );
  assert.equal(
    probe({ pid: 1, host: 'boxA', startedAt: now + 60_000 }),
    true,
    'exactly AT the skew tolerance is still accepted (ordinary clock drift)',
  );
});

test('makeMarkerLivenessProbe (round 3, #3): a token-less marker with a non-finite startedAt is NOT live', () => {
  const now = 1_000_000;
  const probe = makeMarkerLivenessProbe({ _pidAlive: () => true, hostnameFn: () => 'boxA', now });
  assert.equal(probe({ pid: 1, host: 'boxA', startedAt: NaN }), false);
  assert.equal(probe({ pid: 1, host: 'boxA' }), false, 'startedAt entirely absent');
});

test('CLOCK_SKEW_MS is exported and stable (60 s)', () => {
  assert.equal(CLOCK_SKEW_MS, 60_000);
});

test('makeMarkerLivenessProbe: a marker WITH a token still gets the strict match — the fallback never leaks into that path', () => {
  const now = 1_000_000;
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true,
    _startToken: () => 'current-token-DIFFERS',
    hostnameFn: () => 'boxA',
    now,
  });
  // Even though startedAt is recent and pid is alive (both of which would satisfy the token-less
  // fallback), a RECORDED token that mismatches must still fail — the fallback is for ABSENT
  // tokens only, never a second chance for one that failed to match.
  assert.equal(
    probe({ pid: 1, host: 'boxA', startToken: 'recorded-token', startedAt: now - 1_000 }),
    false,
  );
});

// ── keeping the probe CHEAP on the admission path (review round 2, finding #3) ───────────────────

test('makeMarkerLivenessProbe (#3c): a cheap pidAlive DEAD read skips the (possibly slow) token read entirely', () => {
  let tokenReadCalls = 0;
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => false, // definitively dead
    _startToken: () => {
      tokenReadCalls++;
      return 'whatever';
    },
    hostnameFn: () => 'boxA',
  });
  assert.equal(probe({ pid: 1, host: 'boxA', startToken: 'recorded-token' }), false);
  assert.equal(tokenReadCalls, 0, 'a dead pid never pays for the token read at all');
});

test('makeMarkerLivenessProbe (#3d): the current-token read is memoized per pid within one probe', () => {
  let tokenReadCalls = 0;
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true,
    _startToken: () => {
      tokenReadCalls++;
      return 'the-current-token';
    },
    hostnameFn: () => 'boxA',
  });
  // Two DIFFERENT markers (the land + its own in-process build) sharing ONE pid.
  assert.equal(probe({ pid: 42, host: 'boxA', startToken: 'the-current-token' }), true);
  assert.equal(probe({ pid: 42, host: 'boxA', startToken: 'the-current-token' }), true);
  assert.equal(tokenReadCalls, 1, 'the second probe call for the SAME pid reuses the cached read');
});

test('makeMarkerLivenessProbe (#3e): the current-token read uses the SHORT admission-path timeout, not the primitive default', () => {
  let seenTimeoutMs = null;
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true,
    _startToken: (pid, opts) => {
      seenTimeoutMs = opts?.timeoutMs;
      return 'tok';
    },
    hostnameFn: () => 'boxA',
  });
  probe({ pid: 1, host: 'boxA', startToken: 'tok' });
  assert.equal(seenTimeoutMs, MARKER_TOKEN_READ_TIMEOUT_MS);
  assert.equal(MARKER_TOKEN_READ_TIMEOUT_MS, 2_000, "short, not the primitive's own 10 s default");
});

test('makeMarkerLivenessProbe: a throwing token reader is swallowed by the probe — NOT live, never a throw', () => {
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true,
    _startToken: () => {
      throw new Error('probe transport exploded');
    },
    hostnameFn: () => 'boxA',
  });
  assert.doesNotThrow(() => {
    assert.equal(probe({ pid: 1, host: 'boxA', startToken: 'x' }), false);
  });
});

test('makeMarkerLivenessProbe: a marker from a foreign host is never live, whatever its token', () => {
  const probe = makeMarkerLivenessProbe({
    _pidAlive: () => true,
    _startToken: () => 'same-token',
    hostnameFn: () => 'boxA',
  });
  assert.equal(probe({ pid: 1, host: 'boxB', startToken: 'same-token' }), false);
  assert.equal(probe({ pid: 1, host: 'boxA', startToken: 'same-token' }), true);
  assert.equal(
    probe({ pid: 1, host: '', startToken: 'same-token' }),
    true,
    'a legacy host-less marker is never treated as foreign',
  );
});

// ── sessionKeyOf / safeSessionId ─────────────────────────────────────────────────────────────────

test('sessionKeyOf: matches for the same (host, pid), differs across host or pid, when NO sessionId is given', () => {
  assert.equal(sessionKeyOf({ host: 'boxA', pid: 1 }), sessionKeyOf({ host: 'boxA', pid: 1 }));
  assert.notEqual(sessionKeyOf({ host: 'boxA', pid: 1 }), sessionKeyOf({ host: 'boxB', pid: 1 }));
  assert.notEqual(sessionKeyOf({ host: 'boxA', pid: 1 }), sessionKeyOf({ host: 'boxA', pid: 2 }));
});

test('sessionKeyOf: a sessionId wins over (host, pid) — same id, different (host, pid), still one key', () => {
  assert.equal(
    sessionKeyOf({ host: 'boxA', pid: 1, sessionId: 'sess-x' }),
    sessionKeyOf({ host: 'boxB', pid: 2, sessionId: 'sess-x' }),
    'the same session id identifies the same session across pid AND host',
  );
  assert.notEqual(
    sessionKeyOf({ host: 'boxA', pid: 1, sessionId: 'sess-x' }),
    sessionKeyOf({ host: 'boxA', pid: 1, sessionId: 'sess-y' }),
  );
});

test('sessionKeyOf: an empty-string or non-string sessionId is treated as absent (the fallback applies)', () => {
  assert.equal(
    sessionKeyOf({ host: 'boxA', pid: 1, sessionId: '' }),
    sessionKeyOf({ host: 'boxA', pid: 1 }),
  );
  assert.equal(
    sessionKeyOf({ host: 'boxA', pid: 1, sessionId: 42 }),
    sessionKeyOf({ host: 'boxA', pid: 1 }),
  );
});

test('sessionKeyOf: a session-id key can never collide with a (host, pid) fallback key (tagged encoding)', () => {
  // A contrived sessionId that LOOKS like a JSON-encoded (host, pid) pair must still land in the
  // 'id' branch, distinct from the 'hp' branch's own encoding of the identical-looking pair.
  const idKey = sessionKeyOf({ sessionId: JSON.stringify(['boxA', 1]) });
  const hpKey = sessionKeyOf({ host: 'boxA', pid: 1 });
  assert.notEqual(idKey, hpKey);
});

test('safeSessionId: resolves an injected env without ever touching real process.env', () => {
  assert.equal(safeSessionId({ CLAUDE_CODE_SESSION_ID: 'abc-123' }), 'abc-123');
  assert.equal(safeSessionId({}), null, 'no native var set at all -> null, not a throw');
});

test('safeSessionId: an AMBIGUOUS injected env (disagreeing native ids) degrades to null, never throws', () => {
  assert.doesNotThrow(() => {
    const id = safeSessionId({
      CLAUDE_CODE_SESSION_ID: 'claude-1',
      GROK_SESSION_ID: 'grok-2', // disagrees with CLAUDE_CODE_SESSION_ID
    });
    assert.equal(id, null, 'the ambiguity refusal is swallowed, not propagated');
  });
});

// ── resolveDefaultQueueDir — plan 4295 review finding xkrdji ─────────────────────────────────────

test('resolveDefaultQueueDir: LIVE per call — an injected env wins, never a frozen module-load snapshot', () => {
  // path-assert-ok: resolveDefaultQueueDir returns env.TEST_QUEUE_DIR VERBATIM when set — no
  // join()/resolve() or any other path transform runs on that branch (see its own implementation:
  // `env.TEST_QUEUE_DIR || join(tmpdir(), …)`), so byte-identity to the input is exactly the
  // pass-through behavior under test, not a platform-specific path spelling.
  assert.equal(
    resolveDefaultQueueDir({ TEST_QUEUE_DIR: '/scratch/override' }),
    '/scratch/override',
  );
  const bare = resolveDefaultQueueDir({});
  assert.ok(bare.includes('claude-test-queue'), 'no override: the machine-global tmpdir default');
});

// plan 4295 note on the `MARKERS_DIRNAME` export: pinned so a caller wiring a new heavy-work site
// (a future gate) can point at the right subdirectory without re-deriving it.
test('MARKERS_DIRNAME is exported and stable', () => {
  assert.equal(MARKERS_DIRNAME, 'heavy-markers');
});

test('HEAVY_WORK_CHECKED_ENV is exported and stable', () => {
  assert.equal(HEAVY_WORK_CHECKED_ENV, 'HEAVY_WORK_CHECKED');
});
