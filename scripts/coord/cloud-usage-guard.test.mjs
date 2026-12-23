// scripts/cloud-usage-guard.test.mjs — unit tests for the pure logic of
// cloud-usage-guard.mjs (plan 1958). The network GET + fs read are the thin CLI
// (not unit-tested — network/integration), same split as orchestrator-usage-refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  looksBearer,
  isSendableName,
  collectTokenCandidates,
  verdict,
  utilizationFromUsage,
  weeklyFromUsage,
  weeklyUtilizationFromUsage,
  parseThreshold,
  guardLine,
  evaluate,
  getUsage,
  parseRetryAfterS,
} from './cloud-usage-guard.mjs';

// Fake getUsageFn factory: maps token -> a canned { status, body } (or error).
const fakeFetch = (byToken) => async (token) => byToken[token] ?? { status: 0, error: 'unmapped' };
// The 2026-12-17 payload shape: weekly only, no five-hour window (plan 8074).
const WEEK_RESET = '2026-12-21T17:00:00+00:00';
const usageBody = (util) =>
  JSON.stringify({ five_hour: null, seven_day: { utilization: util, resets_at: WEEK_RESET } });
const mixedBody = (five, seven) =>
  JSON.stringify({
    five_hour: { utilization: five, resets_at: '2026-12-17T11:00:00Z' },
    seven_day: { utilization: seven, resets_at: WEEK_RESET },
  });
const fiveHourOnlyBody = (util) => JSON.stringify({ five_hour: { utilization: util } });
const cand = (source, token) => ({ source, token });

test('looksBearer accepts a long opaque token', () => {
  assert.equal(looksBearer('sk-ant-oat01-' + 'a'.repeat(40)), true);
});
test('looksBearer rejects short values', () => {
  assert.equal(looksBearer('short'), false);
});
test('looksBearer rejects URLs (e.g. a proxy var)', () => {
  assert.equal(looksBearer('https://127.0.0.1:8080/very/long/proxy/url/padding'), false);
});
test('looksBearer rejects values with whitespace', () => {
  assert.equal(looksBearer('token with spaces and enough length xxxxx'), false);
});
test('looksBearer rejects non-strings', () => {
  assert.equal(looksBearer(undefined), false);
  assert.equal(looksBearer(12345678901234567890), false);
});

const longTok = 'x'.repeat(40);

test('collectTokenCandidates includes an Anthropic/Claude/OAuth-named bearer', () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: longTok, PATH: '/usr/bin', HOME: '/home' };
  assert.deepEqual(collectTokenCandidates(env, null), [
    { source: 'env:CLAUDE_CODE_OAUTH_TOKEN', token: longTok },
  ]);
});
test('collectTokenCandidates skips an allowlisted name whose value is a proxy URL', () => {
  const env = { CLAUDE_OAUTH: 'http://127.0.0.1:8080', ANTHROPIC_API_KEY: longTok };
  assert.deepEqual(
    collectTokenCandidates(env, null).map((c) => c.source),
    ['env:ANTHROPIC_API_KEY'],
  );
});
test('collectTokenCandidates appends the credentials.json token last', () => {
  const env = { ANTHROPIC_OAUTH: longTok };
  assert.deepEqual(
    collectTokenCandidates(env, 'creds-' + longTok).map((c) => c.source),
    ['env:ANTHROPIC_OAUTH', 'credentials.json'],
  );
});
test('collectTokenCandidates returns empty when nothing matches and no creds token', () => {
  assert.deepEqual(collectTokenCandidates({ PATH: '/usr/bin' }, null), []);
});
test('isSendableName requires BOTH an Anthropic vendor name AND a credential word', () => {
  assert.equal(isSendableName('CLAUDE_CODE_OAUTH_TOKEN'), true);
  assert.equal(isSendableName('ANTHROPIC_API_KEY'), true);
  assert.equal(isSendableName('ANTHROPIC_OAUTH'), true);
  assert.equal(isSendableName('CLAUDE_PLUGIN_DATA'), false); // vendor but no cred word
  assert.equal(isSendableName('CLAUDE_CONFIG_DIR'), false); // vendor but no cred word
  assert.equal(isSendableName('NIMBLE_API_KEY'), false); // cred word but not Anthropic
  assert.equal(isSendableName('OTHER_GIT_PAT'), false); // neither
});

test('collectTokenCandidates never sends vendor keys — name not an Anthropic credential', () => {
  // All match the broad TOKEN_NAME_RE and are bearer-shaped, but none is an Anthropic
  // credential name, so none is forwarded to api.anthropic.com (the leak fix [1]).
  const env = {
    NIMBLE_API_KEY: longTok,
    APIFY_API_TOKEN: longTok,
    GEMINI_API_KEY: longTok,
    OTHER_GIT_PAT: 'ghp_' + 'A'.repeat(36),
    NPM_TOKEN: longTok,
  };
  assert.equal(looksBearer(longTok), true); // they ARE bearer-shaped …
  assert.deepEqual(collectTokenCandidates(env, null), []); // … but none is a candidate
});

test('collectTokenCandidates does not send a non-credential Anthropic config var', () => {
  // CLAUDE_PLUGIN_DATA is Anthropic-vendor and can be bearer-shaped, but it is config,
  // not a credential — it must not be POSTed to the usage endpoint (live-run finding).
  assert.deepEqual(collectTokenCandidates({ CLAUDE_PLUGIN_DATA: longTok }, null), []);
});

test('verdict STOPs at and above the threshold', () => {
  assert.equal(verdict(80, 80), 'STOP');
  assert.equal(verdict(95, 80), 'STOP');
});
test('verdict GOes below the threshold', () => {
  assert.equal(verdict(79.9, 80), 'GO');
  assert.equal(verdict(0, 80), 'GO');
});
test('verdict is null for a non-number utilization', () => {
  assert.equal(verdict(null, 80), null);
  assert.equal(verdict(undefined, 80), null);
  assert.equal(verdict(NaN, 80), null);
});

test('utilizationFromUsage pulls five_hour.utilization', () => {
  assert.equal(utilizationFromUsage({ five_hour: { utilization: 42 } }), 42);
});
test('utilizationFromUsage is null when the field is missing', () => {
  assert.equal(utilizationFromUsage({ seven_day: { utilization: 10 } }), null);
  assert.equal(utilizationFromUsage({}), null);
  assert.equal(utilizationFromUsage(null), null);
});
test('utilizationFromUsage is null when utilization is non-numeric', () => {
  assert.equal(utilizationFromUsage({ five_hour: { utilization: '42' } }), null);
});

test('evaluate: 200 above threshold -> STOP with source + remaining', async () => {
  const res = await evaluate({
    candidates: [cand('credentials.json', 'T')],
    getUsageFn: fakeFetch({ T: { status: 200, body: usageBody(90) } }),
    threshold: 80,
  });
  assert.equal(res.decision, 'STOP');
  assert.equal(res.utilization, 90);
  assert.equal(res.remaining, 10);
  assert.equal(res.source, 'credentials.json');
  assert.equal(res.failSafe, undefined);
});

test('evaluate: 200 below threshold -> GO', async () => {
  const res = await evaluate({
    candidates: [cand('credentials.json', 'T')],
    getUsageFn: fakeFetch({ T: { status: 200, body: usageBody(3) } }),
    threshold: 80,
  });
  assert.equal(res.decision, 'GO');
  assert.equal(res.utilization, 3);
  assert.equal(res.failSafe, undefined);
});

test('evaluate: threshold 0 forces STOP at any real utilization', async () => {
  const res = await evaluate({
    candidates: [cand('credentials.json', 'T')],
    getUsageFn: fakeFetch({ T: { status: 200, body: usageBody(3) } }),
    threshold: 0,
  });
  assert.equal(res.decision, 'STOP');
});

test('evaluate: 429 -> fail-safe GO (usage-unknown), never STOP', async () => {
  const res = await evaluate({
    candidates: [cand('credentials.json', 'T')],
    getUsageFn: fakeFetch({ T: { status: 429, body: '' } }),
    threshold: 0, // even the strictest threshold must not STOP without a usage number
  });
  assert.equal(res.decision, 'GO');
  assert.equal(res.failSafe, true);
  assert.equal(res.utilization, null);
  assert.equal(res.attempts[0].status, 429);
});

test('evaluate: falls through a 401 candidate to the next working one', async () => {
  const res = await evaluate({
    candidates: [cand('env:BOGUS', 'bad'), cand('credentials.json', 'good')],
    getUsageFn: fakeFetch({
      bad: { status: 401, body: '' },
      good: { status: 200, body: usageBody(90) },
    }),
    threshold: 80,
  });
  assert.equal(res.decision, 'STOP');
  assert.equal(res.source, 'credentials.json');
  assert.deepEqual(
    res.attempts.map((a) => [a.source, a.status]),
    [
      ['env:BOGUS', 401],
      ['credentials.json', 200],
    ],
  );
});

test('evaluate: a 200 with unparseable body falls through to fail-safe', async () => {
  const res = await evaluate({
    candidates: [cand('credentials.json', 'T')],
    getUsageFn: fakeFetch({ T: { status: 200, body: 'not json' } }),
    threshold: 80,
  });
  assert.equal(res.failSafe, true);
  assert.equal(res.decision, 'GO');
});

test('evaluate: no candidates -> fail-safe GO', async () => {
  const res = await evaluate({ candidates: [], getUsageFn: fakeFetch({}), threshold: 80 });
  assert.equal(res.failSafe, true);
  assert.equal(res.attempts.length, 0);
});

test('getUsage never rejects on a token with an invalid header byte (finding [0])', async () => {
  // A control byte passes looksBearer's \s-only filter but makes Node's header validator
  // throw ERR_INVALID_CHAR synchronously; getUsage must catch it and RESOLVE, not reject,
  // so evaluate()/main() still fail-safe to GO instead of crashing on an unhandled rejection.
  const res = await getUsage('x'.repeat(30) + String.fromCharCode(1));
  assert.equal(res.status, 0);
  assert.ok(res.error, 'resolves with an error field rather than throwing');
});

// --- parseRetryAfterS (plan 1980) ------------------------------------------------

test('parseRetryAfterS parses delta-seconds, rejects date form / garbage / absent', () => {
  assert.equal(parseRetryAfterS('3600'), 3600);
  assert.equal(parseRetryAfterS(' 142 '), 142);
  assert.equal(parseRetryAfterS('0'), 0);
  assert.equal(parseRetryAfterS('Wed, 21 Oct 2026 07:28:00 GMT'), null);
  assert.equal(parseRetryAfterS('-5'), null);
  assert.equal(parseRetryAfterS('12.5'), null);
  assert.equal(parseRetryAfterS(''), null);
  assert.equal(parseRetryAfterS(undefined), null);
  assert.equal(parseRetryAfterS(null), null);
});

// --- weekly decision (plan 8074, operator ruling 2026-12-17) ----------------------

test('weeklyFromUsage reads seven_day, accepts 0, rejects negative / non-finite / missing', () => {
  assert.deepEqual(weeklyFromUsage({ seven_day: { utilization: 0, resets_at: WEEK_RESET } }), {
    utilization: 0,
    resets_at: WEEK_RESET,
  });
  assert.equal(weeklyUtilizationFromUsage({ seven_day: { utilization: 38 } }), 38);
  for (const u of [-1, Number.NaN, Number.POSITIVE_INFINITY, '38', null]) {
    assert.equal(weeklyFromUsage({ seven_day: { utilization: u } }), null, String(u));
  }
  assert.equal(weeklyFromUsage({ five_hour: { utilization: 10 } }), null);
  assert.equal(weeklyFromUsage(null), null);
});

test('parseThreshold defaults to 95 (weekly, plan 8452) and keeps an explicit --threshold', () => {
  assert.equal(parseThreshold([]), 95);
  assert.equal(parseThreshold(['--threshold', '60']), 60);
  assert.equal(parseThreshold(['--threshold', 'x']), 95);
});

test('evaluate: weekly-only payload GOes below the default 95 and STOPs at 95 and at 98', async () => {
  const run = (util) =>
    evaluate({
      candidates: [cand('credentials.json', 'T')],
      getUsageFn: fakeFetch({ T: { status: 200, body: usageBody(util) } }),
      threshold: parseThreshold([]),
    });
  assert.equal((await run(0)).decision, 'GO');
  assert.equal((await run(83)).decision, 'GO');
  assert.equal((await run(94.9)).decision, 'GO');
  const at95 = await run(95);
  assert.equal(at95.decision, 'STOP');
  assert.equal(at95.resetsAt, WEEK_RESET);
  assert.equal((await run(98)).decision, 'STOP');
});

test('evaluate: mixed payload decides on the weekly reading both ways', async () => {
  const run = (five, seven) =>
    evaluate({
      candidates: [cand('credentials.json', 'T')],
      getUsageFn: fakeFetch({ T: { status: 200, body: mixedBody(five, seven) } }),
      threshold: 80,
    });
  const lowWeek = await run(99, 20);
  assert.equal(lowWeek.decision, 'GO');
  assert.equal(lowWeek.utilization, 20);
  const highWeek = await run(1, 85);
  assert.equal(highWeek.decision, 'STOP');
  assert.equal(highWeek.utilization, 85);
});

test('evaluate: a five-hour-only 200 is no weekly reading and falls through to the next candidate', async () => {
  const res = await evaluate({
    candidates: [cand('env:CLAUDE_OAUTH_TOKEN', 'A'), cand('credentials.json', 'B')],
    getUsageFn: fakeFetch({
      A: { status: 200, body: fiveHourOnlyBody(99) },
      B: { status: 200, body: usageBody(81) },
    }),
    threshold: 80,
  });
  assert.equal(res.decision, 'STOP');
  assert.equal(res.source, 'credentials.json');
  const alone = await evaluate({
    candidates: [cand('credentials.json', 'A')],
    getUsageFn: fakeFetch({ A: { status: 200, body: fiveHourOnlyBody(99) } }),
    threshold: 0,
  });
  assert.equal(alone.failSafe, true);
  assert.equal(alone.decision, 'GO');
});

test('guardLine names the weekly reset only when the payload gave one (review 266980)', () => {
  const base = { utilization: 85, remaining: 15, source: 'credentials.json' };
  assert.equal(
    guardLine({ ...base, decision: 'STOP', resetsAt: WEEK_RESET }, 80),
    `USAGE-GUARD: STOP (weekly utilization 85%, 15% remaining, threshold 80%, week resets ${WEEK_RESET}) via credentials.json`,
  );
  const noReset = guardLine({ ...base, decision: 'STOP', resetsAt: null }, 80);
  assert.equal(
    noReset,
    'USAGE-GUARD: STOP (weekly utilization 85%, 15% remaining, threshold 80%) via credentials.json',
  );
  assert.doesNotMatch(noReset, /null/);
  assert.equal(
    guardLine(
      { ...base, utilization: 40, remaining: 60, decision: 'GO', resetsAt: WEEK_RESET },
      80,
    ),
    'USAGE-GUARD: GO (weekly utilization 40%, 60% remaining) via credentials.json',
  );
});

// Review 8074 round 2 (key 3rwy6i): the parser is also tested against a REAL payload. The
// fixture is the usage endpoint's own answer captured 2026-12-17 (no five-hour window; only
// five_hour, seven_day, seven_day_opus, seven_day_sonnet and limits are kept, verbatim).
const REAL_PAYLOAD = JSON.parse(
  readFileSync(
    new URL('./fixtures/usage-payload-weekly-only-2026-12-17.json', import.meta.url),
    'utf8',
  ),
);

test('real 2026-12-17 payload: weeklyFromUsage reads a finite utilization and a parseable reset', () => {
  const w = weeklyFromUsage(REAL_PAYLOAD);
  assert.ok(w, 'the real payload carries a weekly window');
  assert.equal(Number.isFinite(w.utilization), true);
  assert.equal(w.utilization, REAL_PAYLOAD.seven_day.utilization);
  assert.equal(Number.isFinite(Date.parse(w.resets_at)), true);
  assert.equal(weeklyUtilizationFromUsage(REAL_PAYLOAD), REAL_PAYLOAD.seven_day.utilization);
  assert.equal(REAL_PAYLOAD.five_hour, null, 'the real payload has no five-hour window');
});

test('real 2026-12-17 payload: evaluate decides on its weekly number (GO below 80, STOP at threshold 0)', async () => {
  const body = JSON.stringify(REAL_PAYLOAD);
  const run = (threshold) =>
    evaluate({
      candidates: [cand('credentials.json', 'T')],
      getUsageFn: fakeFetch({ T: { status: 200, body } }),
      threshold,
    });
  assert.ok(REAL_PAYLOAD.seven_day.utilization < 80);
  const go = await run(80);
  assert.equal(go.decision, 'GO');
  assert.equal(go.utilization, REAL_PAYLOAD.seven_day.utilization);
  assert.equal((await run(0)).decision, 'STOP');
});
