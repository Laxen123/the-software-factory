#!/usr/bin/env node
// scripts/coord/cloud-usage-guard.mjs — preflight usage-limit guard (plan 1958).
//
// Prints `USAGE-GUARD: STOP` (exit 10) when the account's overall WEEKLY usage
// (`seven_day`) is >= threshold% utilized (default 80 ⇒ <20% of the week left), else
// `USAGE-GUARD: GO` (exit 0). A cloud drain routine runs this as step 0 and skips
// its work on STOP, so background drains don't burn the operator's limit near a cap.
//
// FAIL-SAFE: any failure to read a usage figure (no token, non-2xx, timeout, bad
// JSON) prints `USAGE-GUARD: GO (usage-unknown …)` and exits 0 — a broken guard
// must never silently disable real work.
//
// Reuses the API CONTRACT from orchestrator-usage-refresh.mjs — `usageRequest`
// (bearer + `oauth-2025-04-20` header) and `tokenFromCredentials` (.credentials.json
// shape). It does NOT reuse that module's private `fetchUsage`, which throws on
// non-2xx and so discards the status code the guard needs for --report + fail-safe;
// this module's `getUsage` captures the status instead.
//
// TOKEN DISCOVERY is deliberately broad. Locally the token lives in
// `<configDir>/.credentials.json` (the statusline / orchestrator path). The cloud
// sandbox has NO .credentials.json (plan 1928) — its only Anthropic auth is the
// "transparent" credential `claude -p` uses, whose shape is undocumented; if it
// surfaces as an env var at all it is under a non-obvious name, so we scan every
// token-shaped var rather than a fixed allowlist. Whether it is script-readable at
// all is exactly what `--report` on a cloud firing is meant to answer (plan 1958
// Phase 1). The same module doubles as the LOCAL guard's usage engine.

import { pathToFileURL } from 'node:url';
import { usageRequest, readCredsToken } from './orchestrator-usage-refresh.mjs';
import { httpsGetStatus } from './https-status.mjs';
import { weeklyFromUsage } from './usage-parse.mjs';

// Re-export the pure usage-payload parsers (they moved to the leaf usage-parse.mjs, plan
// 1959 finding [3]) so existing importers — usage-broadcast's windowFromUsage, this
// module's own evaluate() below — keep their import path.
export {
  windowFromUsage,
  utilizationFromUsage,
  weeklyFromUsage,
  weeklyUtilizationFromUsage,
} from './usage-parse.mjs';

// 80% of the WEEKLY limit — operator ruling 2026-12-17, plan 8074 (§ Operator rulings):
// the subscription has no five-hour limit any more, so new cloud runs are skipped at 80% or
// above of overall weekly usage. That keeps more room than the local pacer's 90% line
// (orchestrator-budget.mjs DEFAULTS; a separate knob on purpose). Before plan 8074 this was
// 75% of the rolling five-hour window (plan 2412). The routine bodies call
// `usage-broadcast.mjs check` with NO --threshold, so this constant IS the live cliff for all
// vetapp routine triggers — they inherit a change here on their next firing, no re-sync.
const DEFAULT_THRESHOLD = 80; // weekly utilization% at/above which we STOP
const STOP_EXIT = 10; // distinct from a fail-safe GO (0) and a crash (1)

// BROAD — DISCOVERY only. `--report` lists NAMES matching this (values are never
// transmitted on the strength of a broad match), so an oddly-named token stays visible
// for a deliberate follow-up.
const TOKEN_NAME_RE = /token|oauth|anthropic|claude|api[_-]?key|secret|cred/i;

// SEND only when the NAME is BOTH an Anthropic-vendor name AND names a credential — a
// two-part allowlist. This (a) never forwards ANOTHER vendor's key to api.anthropic.com
// (NIMBLE_API_KEY, APIFY_API_TOKEN, a coordination Git PAT, an NPM token, a legacy unprefixed
// GitHub PAT, …) — the credential leak the review caught — and (b) never POSTs an
// arbitrary Anthropic CONFIG var that merely contains "claude" (CLAUDE_PLUGIN_DATA,
// CLAUDE_CONFIG_DIR). The transparent-auth credential the sandbox gives `claude -p`, if
// it carries a cred word under a claude/anthropic name, is caught; if not, --report's
// broad name list still surfaces it for a single deliberate probe.
const SEND_VENDOR_RE = /anthropic|claude/i;
const SEND_CRED_RE = /token|oauth|api[_-]?key|secret|(^|_)key(_|$)|cred/i;

// Pure: may this env-var NAME's value be transmitted as an Anthropic credential?
export function isSendableName(name) {
  return SEND_VENDOR_RE.test(name) && SEND_CRED_RE.test(name);
}

// A subscription OAuth access token is a long, opaque, whitespace-free bearer.
// Reject obviously-non-token values so we don't waste a request on a proxy URL or
// a short flag.
export function looksBearer(v) {
  return typeof v === 'string' && v.length >= 20 && !/\s/.test(v) && !/^https?:\/\//i.test(v);
}

// Pure: ordered token candidates to actually TRY. Only env vars whose NAME passes the
// two-part isSendableName allowlist (see above) are included, then .credentials.json
// last (the local path). Each entry is { source, token } — `source` names the origin
// for --report, never the value.
export function collectTokenCandidates(env, credsToken) {
  const out = [];
  for (const [name, val] of Object.entries(env)) {
    if (isSendableName(name) && looksBearer(val)) {
      out.push({ source: `env:${name}`, token: val });
    }
  }
  if (credsToken) out.push({ source: 'credentials.json', token: credsToken });
  return out;
}

// Pure: STOP at/above threshold, GO below. null when utilization isn't a usable number.
export function verdict(utilization, threshold) {
  if (typeof utilization !== 'number' || Number.isNaN(utilization)) return null;
  return utilization >= threshold ? 'STOP' : 'GO';
}

// windowFromUsage / utilizationFromUsage (pure usage-payload parsers) are imported and
// re-exported from usage-parse.mjs at the top of this file — see the note there.

// readCredsToken (the `<configDir>/.credentials.json` read) is imported from
// orchestrator-usage-refresh.mjs — one shared reader (plan 1959 finding [5]).

// Retry-After response header → integer seconds, or null when absent / the
// HTTP-date form / garbage. Cloudflare's per-account 429 on this endpoint sends
// the delta-seconds form (3600 observed live 2026-07-16); the date form is rare
// enough that callers just fall back to their own default.
export function parseRetryAfterS(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) ? n : null;
}

// GET the usage endpoint, capturing the HTTP status. Never rejects — resolves
// { status, body, retryAfterS, error? } so the caller decides (fail-safe) rather
// than throwing. retryAfterS is the parsed Retry-After header (null when absent) —
// usage-broadcast's publisher uses it to back off a 429'd account instead of
// re-poking the block every cycle (plan 1980).
//
// Thin wrapper over the shared httpsGetStatus (plan 1959 finding [3]) — that helper owns
// the agent:false socket plumbing and the synchronous-throw guard (an ERR_INVALID_CHAR
// from a broad-scanned token's control byte still resolves, never rejects). Here we just
// pull the Retry-After header out of the response and keep this module's {retryAfterS}
// result shape.
export async function getUsage(token, { timeoutMs = 5000 } = {}) {
  const { url, headers } = usageRequest(token);
  const {
    status,
    body,
    headers: resHeaders,
    error,
  } = await httpsGetStatus(url, headers, {
    timeoutMs,
  });
  return {
    status,
    body,
    retryAfterS: parseRetryAfterS(resHeaders?.['retry-after']),
    ...(error ? { error } : {}),
  };
}

// Pure: the one USAGE-GUARD line for a non-fail-safe result. The reset is named only when the
// payload gave one (plan 8074 review 266980: never print "week resets null").
export function guardLine(res, threshold) {
  const reset = res.resetsAt ? `, week resets ${res.resetsAt}` : '';
  return res.decision === 'STOP'
    ? `USAGE-GUARD: STOP (weekly utilization ${res.utilization}%, ${res.remaining}% remaining, threshold ${threshold}%${reset}) via ${res.source}`
    : `USAGE-GUARD: GO (weekly utilization ${res.utilization}%, ${res.remaining}% remaining) via ${res.source}`;
}

// Exported so usage-broadcast.mjs `check` shares the exact same --threshold
// contract (default 80) instead of a drift-prone copy (review 1970 [4]).
export function parseThreshold(args) {
  const i = args.indexOf('--threshold');
  if (i < 0) return DEFAULT_THRESHOLD;
  const n = Number(args[i + 1]);
  return Number.isFinite(n) ? n : DEFAULT_THRESHOLD;
}

// The decision loop, injectable for testing (getUsageFn defaults to the live GET).
// Tries candidates in order; the FIRST that returns a 200 with a usable WEEKLY
// reading decides (plan 8074). If none do, fail-safe GO. Returns a structured result so
// main() only formats — never re-decides.
export async function evaluate({ candidates, getUsageFn, threshold }) {
  const attempts = [];
  for (const c of candidates) {
    const { status, body, error } = await getUsageFn(c.token);
    attempts.push({ source: c.source, status, error });
    if (status !== 200) continue;
    let weekly = null;
    try {
      weekly = weeklyFromUsage(JSON.parse(body));
    } catch {
      /* bad JSON — treat as no usage from this source */
    }
    if (weekly === null) continue;
    const util = weekly.utilization;
    return {
      decision: verdict(util, threshold),
      utilization: util,
      remaining: Math.max(0, 100 - util),
      resetsAt: weekly.resets_at,
      source: c.source,
      attempts,
    };
  }
  // Fail-safe: no candidate produced a usage number.
  return {
    decision: 'GO',
    utilization: null,
    remaining: null,
    source: null,
    attempts,
    failSafe: true,
  };
}

async function mainCore() {
  const args = process.argv.slice(2);
  const report = args.includes('--report');
  const threshold = parseThreshold(args);

  const credsToken = readCredsToken();
  const candidates = collectTokenCandidates(process.env, credsToken);
  const res = await evaluate({ candidates, getUsageFn: (t) => getUsage(t), threshold });

  if (report) {
    const names = Object.keys(process.env).filter((n) => TOKEN_NAME_RE.test(n));
    console.log(`[report] window=weekly (seven_day) threshold=${threshold}% (STOP at/above)`);
    console.log(`[report] token-shaped env names: ${names.length ? names.join(', ') : '(none)'}`);
    console.log(
      `[report] bearer-shaped candidates: ${candidates.map((c) => c.source).join(', ') || '(none)'}`,
    );
    console.log(`[report] .credentials.json present: ${credsToken ? 'yes' : 'no'}`);
    for (const a of res.attempts) {
      console.log(`[report] ${a.source} -> HTTP ${a.status}${a.error ? ` (${a.error})` : ''}`);
    }
  }

  if (res.failSafe) {
    console.log(
      `USAGE-GUARD: GO (usage-unknown — ${candidates.length} token candidate(s), none returned a weekly utilization)`,
    );
    return 0;
  }
  console.log(guardLine(res, threshold));
  return res.decision === 'STOP' ? STOP_EXIT : 0;
}

// The exported entry point carries the absolute fail-safe (it used to live in the inline guard), so
// the root path-compat shim reproduces it exactly: an unexpected error must never crash the routine
// into a non-zero exit a caller could misread — degrade to GO like every other path.
export async function main() {
  try {
    return await mainCore();
  } catch (e) {
    console.log(`USAGE-GUARD: GO (usage-unknown — guard error: ${e?.message ?? e})`);
    return 0;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Set exitCode and let the loop drain (agent:false sockets are closed) rather than
  // process.exit(), which can trip a Windows libuv assertion mid-socket-close.
  process.exitCode = await main();
}
