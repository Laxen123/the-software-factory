// scripts/orchestrator-usage-refresh.test.mjs — unit tests for the live
// OAuth-usage refresh. Pure request-builder + token extractor only (no network).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageRequest, tokenFromCredentials } from './orchestrator-usage-refresh.mjs';

test('usageRequest builds the OAuth usage URL + bearer + beta header', () => {
  const { url, headers } = usageRequest('tok-123');
  assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
  assert.equal(headers.Authorization, 'Bearer tok-123');
  assert.equal(headers['anthropic-beta'], 'oauth-2025-04-20');
});

test('tokenFromCredentials extracts the nested accessToken', () => {
  assert.equal(tokenFromCredentials({ claudeAiOauth: { accessToken: 'abc' } }), 'abc');
});

test('tokenFromCredentials returns null when absent / malformed', () => {
  assert.equal(tokenFromCredentials({}), null);
  assert.equal(tokenFromCredentials(null), null);
  assert.equal(tokenFromCredentials({ claudeAiOauth: {} }), null);
});

test('refreshSummary reports the weekly reading, including 0, and ignores five_hour (plan 8074)', async () => {
  const { refreshSummary } = await import('./orchestrator-usage-refresh.mjs');
  const reset = '2026-12-21T17:00:00+00:00';
  assert.deepEqual(
    refreshSummary({ five_hour: null, seven_day: { utilization: 38, resets_at: reset } }),
    {
      refreshed: true,
      seven_day_utilization: 38,
      seven_day_resets_at: reset,
    },
  );
  assert.equal(
    refreshSummary({
      five_hour: { utilization: 99 },
      seven_day: { utilization: 0, resets_at: reset },
    }).seven_day_utilization,
    0,
  );
  assert.deepEqual(refreshSummary({ five_hour: { utilization: 50, resets_at: reset } }), {
    refreshed: true,
    seven_day_utilization: null,
    seven_day_resets_at: null,
  });
});
