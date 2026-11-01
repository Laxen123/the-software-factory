// scripts/cloud-usage-guard.test.mjs — unit tests for the pure logic of
// cloud-usage-guard.mjs (plan 1958). The network GET + fs read are the thin CLI
// (not unit-tested — network/integration), same split as orchestrator-usage-refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  looksBearer,
  isSendableName,
  collectTokenCandidates,
  verdict,
  utilizationFromUsage,
  evaluate,
  getUsage,
  parseRetryAfterS,
} from './cloud-usage-guard.mjs';

// Fake getUsageFn factory: maps token -> a canned { status, body } (or error).
const fakeFetch = (byToken) => async (token) => byToken[token] ?? { status: 0, error: 'unmapped' };
const usageBody = (util) => JSON.stringify({ five_hour: { utilization: util } });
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
