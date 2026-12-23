#!/usr/bin/env node
// scripts/orchestrator-budget.mjs — read-only weekly-usage pacer for the
// LLM-orchestrator (procedure: docs/coord/orchestrator-loop.md).
//
// Answers ONE question for the orchestrator brain: given the OAuth usage meter,
// may I dispatch another plan now (`dispatch`), finish in-flight work without
// starting new (`hold`), or wind down and resume after the weekly reset (`stop`)?
// It reads $CLAUDE_CONFIG_DIR/.usage_cache.json (written by orchestrator-usage-refresh.mjs;
// the status line stopped writing it on 2026-08-01) and NEVER mutates anything.
//
// The pure paceDecision(cache, opts) takes the parsed cache object + a fixed
// `now`, touches no fs/clock, and carries the unit tests.

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveConfigDir } from './coord-config.mjs';
// Leaf parser module — NOT cloud-usage-guard — so this read-only pacer stays free of the
// HTTP/fs/credentials import graph on every spawn (plan 1959 review finding [3]).
import { USAGE_CACHE_FRESH_MS, weeklyFromUsage } from './usage-parse.mjs';

// --- pure --------------------------------------------------------------------

// Thresholds, percent of the account's overall WEEKLY usage (`seven_day`).
//
// Operator ruling 2026-12-17, plan 8074 (§ Operator rulings): the subscription has no
// five-hour limit any more. Local work starts below 90% of the weekly limit; from 90% to
// below 95% the brain finishes current tasks and starts none; at 95% or above it finishes
// what is underway and waits for the weekly reset. The weekly rule replaces the five-hour
// rule even on a payload that still carries a five_hour object. 90 keeps the reserve
// interactive work had; unattended cloud runs have their own, separate line
// (cloud-usage-guard.mjs DEFAULT_THRESHOLD, 95% since plan 8452).
//
// `dispatchCeiling` stays DELIBERATELY SEPARATE from the cloud guard's threshold, NOT a
// shared constant (plan 1959 finding [2], plan 2412, kept by plan 8074): this is a
// three-state PACER knob (dispatch / hold / stop) meaning "stop STARTING new work but finish
// in-flight", whereas the guard's threshold is a binary preflight CLIFF (GO / STOP — skip
// the whole drain). Coupling them would let a tuning of one silently move the other.
export const DEFAULTS = { dispatchCeiling: 90, hardStop: 95 };

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

// The effective ceilings. `sevenDayCeiling` (the old seven-day soft ceiling's flag) is a
// compatibility alias for `dispatchCeiling`: when both are given the LOWER one wins, so an
// old caller that tightened the weekly line keeps its tighter line (plan 8074).
export function resolveCeilings(opts = {}) {
  const explicit = [opts.dispatchCeiling, opts.sevenDayCeiling].filter(finiteNumber);
  return {
    dispatchCeiling: explicit.length ? Math.min(...explicit) : DEFAULTS.dispatchCeiling,
    hardStop: finiteNumber(opts.hardStop) ? opts.hardStop : DEFAULTS.hardStop,
  };
}

// cache: parsed .usage_cache.json (or null / {} when missing/unreadable).
// opts:  { now (epoch ms), sampledAtMs (epoch ms the reading was written; optional),
//          maxAgeMs (freshness bound, default USAGE_CACHE_FRESH_MS), dispatchCeiling,
//          sevenDayCeiling (alias), hardStop }
// returns { decision, reason, utilization, sevenDay, resetsAt, resumeInSec, meter? }
//   decision ∈ 'dispatch' | 'hold' | 'stop'
//   reason   ∈ 'within_budget' | 'weekly_reserve' | 'weekly_hardstop' | 'meter_unavailable'
//   meter    (only with meter_unavailable) ∈ 'missing' | 'invalid-reset' | 'stale' | 'expired'
//            (stale = the cached reading is older than maxAgeMs; only when sampledAtMs is given)
// utilization and sevenDay both carry the weekly percentage (sevenDay kept for old readers).
// Check order: missing, invalid-reset, expired, hard stop, reserve, stale, dispatch.
// resumeInSec counts down to the WEEKLY reset, and is only ever a positive number or null:
// a bad or past reset never schedules a wake, so a caller cannot spin in a zero-delay loop.
export function paceDecision(cache, opts = {}) {
  const { now, sampledAtMs } = opts;
  const maxAgeMs = finiteNumber(opts.maxAgeMs) ? opts.maxAgeMs : USAGE_CACHE_FRESH_MS;
  const { dispatchCeiling, hardStop } = resolveCeilings(opts);
  const weekly = weeklyFromUsage(cache);
  const utilization = weekly ? weekly.utilization : null;
  const resetsMs = weekly ? Date.parse(weekly.resets_at ?? '') : Number.NaN;
  const resetsAt = Number.isFinite(resetsMs) ? weekly.resets_at : null;
  const resumeInSec =
    resetsAt !== null && finiteNumber(now) && resetsMs > now
      ? Math.ceil((resetsMs - now) / 1000)
      : null;

  const base = { utilization, sevenDay: utilization, resetsAt, resumeInSec };
  const unavailable = (meter) => ({
    decision: 'hold',
    reason: 'meter_unavailable',
    meter,
    ...base,
    resumeInSec: null,
  });

  // Fail-safe: no usable weekly reading, or one whose window we cannot place in time, or
  // one whose window already reset (the number describes a week that is over) → HOLD
  // (finish in-flight, start nothing). The brain refreshes once and reports it if it stays.
  if (utilization === null) return unavailable('missing');
  if (resetsAt === null) return unavailable('invalid-reset');
  // An expired reading describes a week that is over, so it proves nothing.
  if (finiteNumber(now) && resetsMs <= now) return unavailable('expired');

  // Hard stop, then the reserve line. A stale reading is a LOWER bound on this week's usage
  // (it only climbs), so it can still prove a hold or a stop; staleness only blocks a new
  // dispatch, and only after those two checks.
  if (utilization >= hardStop) return { decision: 'stop', reason: 'weekly_hardstop', ...base };
  if (utilization >= dispatchCeiling)
    return { decision: 'hold', reason: 'weekly_reserve', ...base };
  if (finiteNumber(now) && finiteNumber(sampledAtMs) && now - sampledAtMs > maxAgeMs)
    return unavailable('stale');
  return { decision: 'dispatch', reason: 'within_budget', ...base };
}

// --- CLI ---------------------------------------------------------------------

function resolveCachePath() {
  return join(resolveConfigDir(), '.usage_cache.json');
}

function readCache(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null; // missing / unparseable → paceDecision fails safe to HOLD
  }
}

// When the cache file was written (its mtime); null when it cannot be statted (the read
// already failed safe in that case).
export function cacheMtimeMs(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function run(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      flags[k] = v;
    }
  }
  const opts = { now: Date.now() };
  if (flags['dispatch-ceiling']) opts.dispatchCeiling = Number(flags['dispatch-ceiling']);
  if (flags['hard-stop']) opts.hardStop = Number(flags['hard-stop']);
  if (flags['seven-day-ceiling']) opts.sevenDayCeiling = Number(flags['seven-day-ceiling']);

  const cachePath = typeof flags.cache === 'string' ? flags.cache : resolveCachePath();
  // mtime BEFORE contents: a refresh landing between the two calls can then only pair newer
  // contents with an older mtime, which errs toward stale (safe), never the reverse.
  const sampledAtMs = cacheMtimeMs(cachePath);
  const cache = readCache(cachePath);
  if (sampledAtMs !== null) opts.sampledAtMs = sampledAtMs;
  console.log(JSON.stringify(paceDecision(cache, opts), null, 2));
  return 0;
}

// The CLI entry. Owns the exit contract (an error exits 2) so a run through the root path-compat
// shim behaves exactly as a direct run.
export function main(argv = process.argv.slice(2)) {
  try {
    return run(argv);
  } catch (e) {
    console.error('orchestrator-budget:', e.message);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
