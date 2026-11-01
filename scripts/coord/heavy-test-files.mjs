#!/usr/bin/env node
// scripts/heavy-test-files.mjs — regenerates scripts/coord/heavy-test-files.json (plan 4241 Task 2).
//
// WHAT THIS FILE OWNS. The MEASURED list of `node --test` files whose LAST recorded run took
// ≥HEAVY_TEST_THRESHOLD_MS on this box — the data half of the "a known-heavy single-file test run
// takes a test-queue ticket" rule. scripts/hooks/hand-rolled-step-guard.mjs (the guard half) reads
// the JSON this module writes; neither module talks to the other beyond that file. See plan 4241 §
// Session decisions for the full design record (S1-S7); this header only restates what a reader of
// THIS file needs.
//
// WHY MEASURED, NEVER HAND-MAINTAINED (S1). A hand-typed heavy-file list is exactly the kind of
// rule the operator's standing "fewer rules" direction refuses — it would need a human to notice a
// file got slow (or fast) and edit a list nobody re-checks. This module is a pure FUNCTION of the
// per-file `durationMs` data scripts/coord/battery-ledger.mjs already records (plan 4236 T5), so the
// list self-corrects on the next `regenerate` call: a file that got faster silently drops off next
// time, no edit required.
//
// WHY THE LAST RECORDED VALUE, NOT AN AVERAGE OR A MINIMUM (S3). "Unloaded" duration is not
// observable from the ledger — every reading is whatever the box's load happened to be at that
// moment. Taking a file's LAST recorded value means a loaded reading can put a file on the list even
// though it usually runs fast; that errs toward TAKING a ticket, the safe direction (a spurious
// ticket costs a queue wait; a missing one costs an unticketed multi-minute run beside a battery).
// It self-corrects on the very next faster run, so nothing here tunes for "how loaded is too
// loaded" — that is deliberately not a question this module answers.
//
// WHERE THE DATA COMES FROM. Every `.scratch/gate-ledgers/<key>.json` entry directly under the
// ROOT ledger dir (never its `pytest/` subdirectory — a SEPARATE namespace for a different runner;
// see battery-ledger.mjs's own header) is a node:test battery-ledger entry, one per distinct content
// key this box has proven green under. `readDurations` (battery-ledger.mjs) already decides per-key
// TRUST (TTL, shape, corruption) — this module never re-derives that; it only decides, for a file
// more than one LIVE key recorded, which key's value is the more recent one (by the entry's own
// `iso` timestamp, read directly — ordering is not a trust question).
//
// WHY THE MAIN CHECKOUT ROOT, NOT process.cwd(). A worktree's own `.scratch/` dies with the
// worktree at teardown, so a worktree-run `regenerate` reading its OWN ledger would almost always
// see nothing. The guard fires on THIS Windows box (plan 4241 S6, cloudExec: false), so the
// measurement must read the shared checkout's ledger — the one every session's battery run actually
// writes to. `--ledger-dir` overrides this for a deliberate one-off; tests always pass a fixture
// dir straight into the exported functions and never reach this resolution at all.
//
// FAIL DIRECTION: every doubt here empties the list, never invents one. A missing/unreadable ledger
// dir, a corrupt entry, an unparseable `iso` — all read as "no evidence", which the CALLER (this
// file's own `regenerate` subcommand, and the guard reading its output) already treats as
// ALLOW-everything. Nothing here can cause a file to be LISTED that the ledger never actually
// measured at or above the threshold.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readDurations,
  resolveLedgerDir,
  resolveMainCheckoutRoot,
  listLedgerKeys,
  entryIso,
  DEFAULT_TTL_MIN,
} from './battery-ledger.mjs';
import { repoRootFrom, scriptsFileFrom } from './scripts-anchor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = repoRootFrom(HERE);
export const HEAVY_TEST_FILES_JSON = scriptsFileFrom('coord/heavy-test-files.json', HERE); // dangling-ok: scriptsFileFrom resolves it under scripts/

// S3, pinned as one constant — not a tunable, per S1's "the threshold is one constant in the
// regenerator, not a tunable rule family".
export const HEAVY_TEST_THRESHOLD_MS = 600_000;

// plan 4284 (review round): `listLedgerKeys`, `entryIso` and `resolveMainCheckoutRoot` USED to be
// defined here. `scripts/coord/assert-scripts-self-contained.test.mjs` enforces a one-way layering: a
// module under `scripts/coord/` may not import from the `scripts/` root — so when the
// former battery-cap module needed these three ledger-dir/key primitives, they had to move
// INTO `scripts/coord/battery-ledger.mjs` (the ledger dir/key layer they already belong beside) and
// get imported back HERE instead — re-exported below under the SAME names so every existing caller
// (this module's own `measureDurations`/`main()`, and heavy-test-files.test.mjs) keeps working
// unchanged. See battery-ledger.mjs's own comment beside its copies for the full rationale.
export { listLedgerKeys, entryIso, resolveMainCheckoutRoot };

// S2/S3: every file's LAST recorded durationMs across every LIVE key in `ledgerDir`, sorted
// descending (ties broken by file path, for a stable/testable order). `readDurations` decides
// per-key trust; this function only decides recency across keys that both cleared that bar.
export function measureDurations(ledgerDir, opts) {
  return measureLatest(ledgerDir, opts).map(({ file, durationMs }) => ({ file, durationMs }));
}

// Same read as `measureDurations`, but each row also carries the `iso` of the entry its value came
// from (plan 4391: the test-cost facts block prints the reading's date beside the seconds).
function measureLatest(ledgerDir, { nowMs = Date.now(), ttlMin = DEFAULT_TTL_MIN } = {}) {
  const latest = new Map(); // file -> { ms, iso }
  for (const key of listLedgerKeys(ledgerDir)) {
    const durations = readDurations(ledgerDir, key, nowMs, ttlMin);
    if (Object.keys(durations).length === 0) continue;
    const iso = entryIso(ledgerDir, key);
    for (const [file, ms] of Object.entries(durations)) {
      const prev = latest.get(file);
      if (!prev || iso > prev.iso) latest.set(file, { ms, iso });
    }
  }
  return [...latest.entries()]
    .map(([file, { ms, iso }]) => ({ file, durationMs: ms, iso }))
    .sort((a, b) => b.durationMs - a.durationMs || a.file.localeCompare(b.file));
}

// S3's threshold applied, file paths only (the shape both the JSON and the guard want).
export function heavyFilesAtOrAbove(ledgerDir, thresholdMs = HEAVY_TEST_THRESHOLD_MS, opts) {
  return measureDurations(ledgerDir, opts)
    .filter((r) => r.durationMs >= thresholdMs)
    .map((r) => r.file);
}

// Writes `path` with the measured list. `files` is de-duplicated and sorted for a stable diff;
// `thresholdMs` plus `source`/`generatedAt` are the "threshold and the ledger key/date it was
// generated from" metadata the plan asks for (Task 2) — global, not per-file, because one
// `regenerate` call is one atomic measurement over the whole ledger, not a per-file provenance
// record.
export function writeHeavyTestFilesJson(
  files,
  {
    thresholdMs = HEAVY_TEST_THRESHOLD_MS,
    source = null,
    path = HEAVY_TEST_FILES_JSON,
    now = new Date(),
  } = {},
) {
  const payload = {
    thresholdMs,
    generatedAt: now.toISOString(),
    source,
    files: [...new Set(files)].sort(),
  };
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

// plan 4391 D3 — the "Test runtime facts" block the test-cost review angle cites. ONE producer for
// both review lanes: /gpt-review calls this in-process, /sonnet-review runs the `facts` CLI below.
// READ-ONLY: it only reads the ledger dir and the committed heavy list, never writes either.
//
// `ttlMin: Infinity` is deliberate. DEFAULT_TTL_MIN decides whether a green result can be TRUSTED,
// which is not this question; a days-old duration is still a fair cost citation, so the reading
// prints with its date instead of being dropped.
function readHeavyList(path = HEAVY_TEST_FILES_JSON) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(raw?.files) ? raw.files.filter((f) => typeof f === 'string') : [];
  } catch {
    return [];
  }
}

export function renderTestRuntimeFacts({
  files = [],
  ledgerDir,
  heavyList,
  nowMs = Date.now(),
} = {}) {
  const heavy = heavyList ?? readHeavyList();
  const dir = ledgerDir ?? resolveLedgerDir(resolveMainCheckoutRoot());
  const haveLedger = existsSync(dir);
  const readings = new Map();
  // No files, no readings to look up: skip the ledger scan entirely (the output — header, the
  // cloud line when the ledger is absent, heavy-list line — is the same either way).
  if (haveLedger && files.length > 0) {
    for (const r of measureLatest(dir, { ttlMin: Infinity, nowMs })) readings.set(r.file, r);
  }
  const lines = [
    '### Test runtime facts (measured, last recorded run, under whatever load the box had)',
  ];
  if (!haveLedger) {
    lines.push('no battery ledger on this box (cloud sandbox?): heavy-list membership only');
  }
  for (const file of [...new Set(files)]) {
    const tag = heavy.includes(file) ? ', HEAVY LIST' : '';
    if (!/\.test\.mjs$/.test(file)) {
      lines.push(`- ${file}: not measured per file`);
      continue;
    }
    const r = readings.get(file);
    if (!r) {
      lines.push(`- ${file}: not measured${tag}`);
      continue;
    }
    const secs = Math.round(r.durationMs / 1000).toLocaleString('en-US');
    const date = r.iso ? ` (${r.iso.slice(0, 10)})` : '';
    lines.push(`- ${file}: ${secs} s${date}${tag}`);
  }
  lines.push(
    `Heavy list (>= ${HEAVY_TEST_THRESHOLD_MS / 1000} s, scripts/coord/heavy-test-files.json): ${heavy.join(', ')}`,
  );
  return lines.join('\n');
}

export function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'facts') {
    let filesArg = '';
    let dirArg = null;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--files') filesArg = args[++i] ?? '';
      else if (args[i] === '--ledger-dir') dirArg = args[++i];
    }
    const files = filesArg
      .split(',')
      .map((f) => f.trim())
      .filter(Boolean);
    const ledgerDir = dirArg ? resolve(dirArg) : undefined;
    process.stdout.write(`${renderTestRuntimeFacts({ files, ledgerDir })}\n`);
    return;
  }
  if (args[0] !== 'regenerate') {
    process.stderr.write(
      'usage: node scripts/heavy-test-files.mjs regenerate [--ledger-dir <dir>] [--out <path>]\n' +
        '       node scripts/heavy-test-files.mjs facts --files <path,...> [--ledger-dir <dir>]\n',
    );
    process.exitCode = 2;
    return;
  }
  let ledgerDirArg = null;
  let outArg = null;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--ledger-dir') ledgerDirArg = args[++i];
    else if (args[i] === '--out') outArg = args[++i];
  }
  const root = resolveMainCheckoutRoot();
  const ledgerDir = ledgerDirArg ? resolve(ledgerDirArg) : resolveLedgerDir(root);
  const outPath = outArg ? resolve(outArg) : HEAVY_TEST_FILES_JSON;
  const files = heavyFilesAtOrAbove(ledgerDir);
  const payload = writeHeavyTestFilesJson(files, { source: ledgerDir, path: outPath });
  process.stdout.write(
    `heavy-test-files: ${payload.files.length} file(s) at/above ${payload.thresholdMs}ms, from ${ledgerDir} -> ${outPath}\n`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
