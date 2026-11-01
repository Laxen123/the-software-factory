#!/usr/bin/env node
// scripts/coord/push-rebase-rate.mjs (plan 2508, acceptance criterion 3)
//
// Read-only query of the RUNNING `push-rebase` rate in `.git/coord-op-journal.jsonl`, so
// plan 2393's trip condition #1 ("`push-rebase` ops rise above ~5% of coord ops → remote
// contention has overtaken mutex contention and the push belongs back under the lock") can be
// re-checked at any time without re-deriving plan 2508's correction: the journaling for
// push-rebase existed in the coord rebase-push helper (coord-git.mjs) from 2026-07-03 — it was
// just RARE (~0.12% base rate, 1-in-841 over 2393's 26h baseline), so zero occurrences in a
// short window was the expected outcome, not a missing instrument. Plan 5400 deleted that
// helper (coord writes publish objects and never rebase), so nothing journals `push-rebase` now
// and this query only reads older journal lines.
//
// The window caveat this script must be honest about: `journalCoordOp` size-rotates the
// journal (at >256KB it truncates to the last 200 lines), so a single snapshot holds at most
// a few hundred ops — enough to DETECT a breach of the ~5% trip threshold (at 5%, n=200
// expects ≥10 events), but never enough to pin the ~0.1% base rate precisely. The output
// therefore states both the measured rate AND whether the window is big enough to call the
// trip condition, instead of printing a bare percentage that under-sampled silence would
// make look like proof. Filtering (below) cannot restore lines the bench run already EVICTED
// via rotation — avoid `--journal` bench runs while hunting a live push-rebase incident.
//
// Usage: node scripts/coord/push-rebase-rate.mjs [--json]      (read-only; no locks, no writes)

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readCoordOpJournal } from './coord-git.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

// At the 5% trip threshold, n=200 starts expects ≥10 push-rebase events — comfortably
// distinguishable from the ~0.1% base rate's expected ~0.2. Below this, a zero-count window
// is compatible with BOTH rates and the verdict must stay "under-sampled".
const MIN_EVALUABLE_STARTS = 200;
const TRIP_THRESHOLD = 0.05;

// bench-coord-write-hold.mjs (plan 2508) journals its own lock-acquire/release ops under this
// tool label (its BENCH_TOOL const) when run with --journal — diagnostic noise, not real
// coord-write contention. Excluded from both the denominator and the window span below so a
// bench run cannot dilute (or, via journal rotation, evict) the real push-rebase signal.
const BENCH_TOOL = 'bench-coord-write-hold';

// Pure so the test can feed synthetic journals. Counts `start` phases only — one per op
// attempt, mirroring how 2393/2429's measurements counted ops (done/release/error lines
// would double-count the same op).
export function computePushRebaseRate(entries) {
  const starts = entries.filter((e) => e.phase === 'start' && e.tool !== BENCH_TOOL);
  const pushRebase = starts.filter((e) => e.tool === 'push-rebase');
  const n = starts.length;
  const ts = starts
    .map((e) => e.ts)
    .filter(Boolean)
    .sort();
  return {
    totalStarts: n,
    pushRebaseStarts: pushRebase.length,
    rate: n === 0 ? null : pushRebase.length / n,
    windowFrom: ts[0] ?? null,
    windowTo: ts[ts.length - 1] ?? null,
    evaluable: n >= MIN_EVALUABLE_STARTS,
    tripThreshold: TRIP_THRESHOLD,
    tripped: n >= MIN_EVALUABLE_STARTS && pushRebase.length / n > TRIP_THRESHOLD,
  };
}

export function main() {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const mainDir = repoRootFrom(scriptsDir);
  const result = computePushRebaseRate(readCoordOpJournal(mainDir));
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const pct = result.rate == null ? 'n/a (empty journal)' : `${(result.rate * 100).toFixed(2)}%`;
  console.log(
    `push-rebase rate: ${result.pushRebaseStarts}/${result.totalStarts} op starts = ${pct}` +
      ` (window ${result.windowFrom ?? '—'} → ${result.windowTo ?? '—'})`,
  );
  if (!result.evaluable) {
    console.log(
      `trip condition #1 (>${TRIP_THRESHOLD * 100}%): UNDER-SAMPLED — only ${result.totalStarts} op starts ` +
        `in the current (size-rotated) journal window, need ≥${MIN_EVALUABLE_STARTS} to call it. ` +
        `Re-run later; a zero count here is expected at the ~0.1% base rate, not evidence either way.`,
    );
  } else {
    console.log(
      `trip condition #1 (>${TRIP_THRESHOLD * 100}%): ${result.tripped ? 'TRIPPED — remote contention has overtaken mutex contention (see plan 2393)' : 'not tripped'}`,
    );
  }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) main();
