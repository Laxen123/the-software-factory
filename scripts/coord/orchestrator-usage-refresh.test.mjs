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
