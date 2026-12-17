#!/usr/bin/env node
// scripts/orchestrator-usage-refresh.mjs — force-refresh the OAuth usage meter
// (.usage_cache.json) that scripts/orchestrator-budget.mjs reads. It is the cache's only
// regular writer: the status line stopped writing it on 2026-08-01 (it reads usage from what Claude Code hands it). The brain runs it whenever the pacer answers meter_unavailable
// (docs/coord/orchestrator-loop.md Step 1) and before a seed-write land (plan 913 component 2);
// the pacer holds a reading older than 15 minutes as stale (plan 8074).
//
// Pure usageRequest / tokenFromCredentials carry the unit tests; the fetch + fs
// write are the thin CLI (not unit-tested — network/integration).
//
// The printed line reports the WEEKLY reading the pacer decides on (plan 8074: no five-hour
// limit any more). refreshSummary is pure and unit-tested.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveConfigDir } from './coord-config.mjs';
import { atomicWriteJsonSync } from './atomic-write.mjs';
import { httpsGetStatus } from './https-status.mjs';
import { weeklyFromUsage } from './usage-parse.mjs';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_BETA = 'oauth-2025-04-20';

// --- pure --------------------------------------------------------------------

// The HTTP request shape of the usage endpoint — bearer token + the OAuth beta header.
export function usageRequest(token) {
  return {
    url: USAGE_URL,
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': OAUTH_BETA },
  };
}

// Pull the access token out of a parsed .credentials.json (null if absent).
export function tokenFromCredentials(creds) {
  return creds?.claudeAiOauth?.accessToken ?? null;
}

// The one JSON line main prints after a refresh: the weekly reading the pacer decides on
// (null fields when the payload carries none — the pacer then holds on meter_unavailable).
export function refreshSummary(data) {
  const weekly = weeklyFromUsage(data);
  return {
    refreshed: true,
    seven_day_utilization: weekly?.utilization ?? null,
    seven_day_resets_at: weekly?.resets_at ?? null,
  };
}

// --- fs / network ------------------------------------------------------------

function cfgDir() {
  return resolveConfigDir();
}

// Pull the OAuth access token out of `<configDir>/.credentials.json` (null on any
// failure). Exported so cloud-usage-guard reuses it instead of re-implementing the same
// read verbatim (plan 1959 finding [5]).
export function readCredsToken(configDir = cfgDir()) {
  try {
    return tokenFromCredentials(
      JSON.parse(readFileSync(join(configDir, '.credentials.json'), 'utf8')),
    );
  } catch {
    return null;
  }
}

// Force-refresh helper over the shared agent:false HTTPS call (plan 1959 finding [3]).
// Rejects on missing token / non-2xx / timeout / bad JSON — the caller (brain) falls back
// to the on-disk cache. httpsGetStatus never rejects, so we translate its {status, error}
// into the throw shape this function's callers already expect.
async function fetchUsage(token, { timeoutMs = 8000 } = {}) {
  const { url, headers } = usageRequest(token);
  const { status, body, error } = await httpsGetStatus(url, headers, {
    timeoutMs,
    timeoutMessage: 'usage API timeout',
  });
  if (error) throw new Error(error);
  if (status < 200 || status >= 300) throw new Error(`usage API ${status}`);
  try {
    return JSON.parse(body);
  } catch (e) {
    throw new Error(`usage API bad JSON: ${e.message}`);
  }
}

// Fetch the live usage meter and overwrite .usage_cache.json. Returns the parsed
// usage object. Throws on missing token / non-2xx / timeout — the caller (brain)
// falls back to the on-disk cache, which is at worst ~2.5 min stale.
async function refresh(opts = {}) {
  const token = readCredsToken();
  if (!token) throw new Error('no OAuth token in .credentials.json');
  const data = await fetchUsage(token, opts);
  // Atomic write via the shared helper (plan 1761 — this was a third hand-rolled
  // tmp+rename copy, without the fsync / close-error / temp-cleanup hardening) so a
  // concurrent refresh by another session — which writes the SAME .usage_cache.json —
  // ~2.5 min — can never observe a torn file.
  atomicWriteJsonSync(join(cfgDir(), '.usage_cache.json'), data);
  return data;
}

export async function main() {
  try {
    const data = await refresh();
    console.log(JSON.stringify(refreshSummary(data)));
    return 0;
  } catch (e) {
    console.error('orchestrator-usage-refresh:', e.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Set exitCode and let the loop drain naturally (the agent:false socket is
  // already closed) rather than process.exit() — avoids the Windows libuv race.
  main().then((c) => {
    process.exitCode = c;
  });
}
