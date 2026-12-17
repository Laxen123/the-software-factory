// scripts/coord/usage-parse.mjs — pure parsers for the /api/oauth/usage payload shape (the same
// object orchestrator-usage-refresh.mjs caches to .usage_cache.json). A LEAF module with ZERO imports so
// the read-only pacer (orchestrator-budget.mjs) can reuse the parser without dragging in
// cloud-usage-guard's HTTP/fs/credentials dependency graph on every spawn (plan 1959 review
// finding [3]). cloud-usage-guard.mjs re-exports these for its existing consumers.
//
// Every usage decision reads the WEEKLY window (`seven_day`): operator ruling 2026-12-17,
// plan 8074 — the subscription has no five-hour limit any more, and the weekly rule
// replaces the five-hour rule even on a payload that still carries a five_hour object.
// `five_hour`, `session` and the per-model `weekly_scoped` limits are never a decision input.

// How old a cached usage reading may be before it stops being trusted. Source: the bound
// usage-broadcast.mjs already applies as its cache-reuse window (".usage_cache.json younger
// than this skips the API", plan 1970). The cache is written by orchestrator-usage-refresh.mjs;
// the status line stopped writing it on 2026-08-01 (it reads usage from what Claude Code hands it), so the brain refreshes whenever the pacer answers meter_unavailable (docs/coord/orchestrator-loop.md
// Step 1). An older reading is only a lower bound on today's usage.
export const USAGE_CACHE_FRESH_MS = 15 * 60 * 1000;

// A usable utilization: a finite, non-negative number (0 is a real reading, plan 8074).
function usableUtilization(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

// Pull one { utilization, resets_at } window out of a parsed usage payload. Single parser
// for the payload shape — a field rename fixes here and nowhere else. null when unusable.
export function windowFromUsage(usage, key) {
  const w = usage?.[key];
  if (!w || !usableUtilization(w.utilization)) return null;
  return { utilization: w.utilization, resets_at: w.resets_at ?? null };
}

// The weekly window every decision reads (plan 8074): { utilization, resets_at } or null.
export function weeklyFromUsage(usage) {
  return windowFromUsage(usage, 'seven_day');
}

// The weekly utilization (null if absent / unusable). The decision input of the local pacer,
// the cloud guard and the broadcast.
export function weeklyUtilizationFromUsage(usage) {
  return weeklyFromUsage(usage)?.utilization ?? null;
}

// The five-hour utilization, kept as an export for old importers and diagnostics only.
// No decision reads it since plan 8074.
export function utilizationFromUsage(usage) {
  return windowFromUsage(usage, 'five_hour')?.utilization ?? null;
}
