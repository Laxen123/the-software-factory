#!/usr/bin/env node
// scripts/coord/store-tear-watch.mjs — the pnpm virtual-store tear CANARY (plan 2365 T1/T2).
//
// WHY THIS EXISTS. Plan 1869/2198's `install-main.mjs` heals a torn `node_modules/.pnpm/` entry
// (own package directory present, `package.json` missing) every time it is invoked, but the heal
// and the post-install verify both call `scanPnpmStore` at PROCESS EXIT — so a completed, verified-
// clean install proves nothing about the store 20 minutes later. Plan 2365's read-only evidence
// pass (see the plan's `Evidence gathered` section) found a STABLE victim set torn repeatedly
// between runs, unobserved, with the only surviving cross-checkout coupling being the machine-
// global content-addressable store under the operator's local app-data directory. This script
// converts "torn between runs" into an ATTRIBUTABLE event: it re-scans the whole virtual store on
// every tick and the instant an entry turns corrupt it timestamps the event AND names every
// pnpm/npm/yarn/node process alive on the machine at that moment (T2). T3 — reading the captured
// events and writing up the actual trigger — is explicitly OUT of scope here (extracted to plan
// 2401); this file only has to make the tear observable, not explain it.
//
// WHY A FULL-STORE SCAN, NOT A PINNED TARGET LIST (review round 1, findings [0]+[1]).
// The first cut of this file watched three hardcoded, VERSION-PINNED entries (`picocolors@1.1.1`,
// `@babel+parser@7.29.3`, `@csstools+css-tokenizer@4.0.0`) and derived each one's own package dir by
// STRING-DECODING the entry name (strip `@version`, `+` → `/`). Both halves of that were wrong, and
// wrong in the same silent-blindness direction:
//   * pnpm TRUNCATES a long entry name to a content hash (`@csstools+css-parser-algori_<hash>`,
//     whose real own dir is `@csstools/css-parser-algorithms`) — 3 of the plan's own 18 named
//     victims have exactly that shape. install-main.mjs's header says structural real-vs-symlink
//     detection is REQUIRED for precisely this reason. A decoded path for such an entry matches no
//     file on disk, so the target reads missing on tick one, the "don't report a pre-existing
//     condition" rule then suppresses it FOREVER, and the canary is permanently blind to it.
//   * every version pin rots on a routine dependency bump: `picocolors@1.1.1` becomes a nonexistent
//     directory, reads missing on tick one, and goes silently blind the same way.
// The fix is to stop naming paths at all: `scanPnpmStore` (imported from install-main.mjs — the SAME
// seam the healer and the post-install verify use, so a canary event and a heal-journal entry can
// never disagree about what "torn" means) already walks every entry, resolves each one's own package
// dir STRUCTURALLY via `findOwnPackageDirs`, and returns the corrupt set. That subsumes the pinned
// list, needs no version pins, covers all 18 known victims plus any future one, and is immune to
// truncated names. T1's scoped-vs-flat axis is preserved by recording the real entry name (and a
// derived `scoped` boolean) on every event — the axis is a property of the OBSERVED victim, which is
// strictly better evidence than pre-selecting three entries to represent it.
//
// COST OF THAT SCAN, MEASURED (not assumed). Over the real main-checkout store on the operator's
// machine on 2026-07-25: ~1190ms on the first (cold-cache) scan, ~127ms warm, 0 corrupt. Against the
// 5s default file-poll interval that is a ~2.5% steady-state duty cycle, so the default interval is
// UNCHANGED. The actual measured duration of the startup scan is printed once at startup, so if this
// ever regresses on a bigger store the operator sees the number rather than guessing. Note the
// tradeoff direction if it ever does: a tear PERSISTS until `install-main.mjs` heals it (it is not a
// transient blip), so detecting it one interval later costs almost nothing — a slower full scan is
// strictly better than fast-polling a rotting pin list.
//
// WHY POLL, NOT `fs.watch` (three independent reasons, not just one):
//   1. House style. The one other long-lived poll-and-exit watcher in this repo
//      (`landing-queue-watch.mjs`, plan 968) is a poll loop, not an fs-event listener — this
//      file matches that idiom rather than introducing a second watching style. (It gained a
//      per-slug pidfile in plan 2551, purely so the land spine can skip auto-spawning a
//      duplicate watcher; the POLLING shape this comment is about is unchanged, and nothing
//      here needs one — no second process asks whether a store-tear watch is already running.)
//   2. `healPnpmStore` (install-main.mjs) heals a corrupt entry by `rmSync`-ing its WHOLE top-level
//      store directory, recursively. Windows `fs.watch` recursing a directory tree that is itself
//      being recursively deleted mid-scan is documented-unreliable (missed/duplicated events,
//      occasional ENOENT crashes on the watcher handle itself) — exactly the moment this canary
//      most needs to not miss.
//   3. The corruption signature is a PREDICATE over the store, not a fixed path set — with the
//      full-store scan above, "which paths would I even subscribe to" has no stable answer, whereas
//      re-evaluating the predicate is one cheap readdir sweep (measured above).
//
// TWO CADENCES. File polling (default 5s, `--interval-ms`) is the store scan and runs every tick.
// Process sampling (default 30s, `--proc-interval-ms`) shells out to PowerShell — expensive enough
// that doing it on every 5s file tick would itself become load on the machine being investigated —
// so it runs on its own slower cadence, and each sample is pushed onto an in-memory ring buffer
// (default 10 samples ≈ 5 minutes, `--proc-history`). THIS is why the ring buffer matters at all: a
// tear can be detected up to one file-poll-interval AFTER it actually happened, so the single
// process snapshot taken AT detection (`procNow`) may already have missed the culprit — the
// buffer's whole point is to also hand the correlator (T3 / plan 2401) everything that was alive in
// the preceding several minutes, not just the instant the poll noticed. When a scheduled sample and
// an event land in the SAME tick, that one sample is REUSED for both (review finding [4]) — the
// design's whole justification for the slow cadence is shell-out cost, so double-sampling on
// exactly the expensive ticks would contradict it.
//
// EVENT RECORDS. One JSONL line per event, via coord-metrics' shared `appendJsonl` (`ts` stamped
// there, size-capped by install-main.mjs's own exported `HEAL_JOURNAL_MAX_BYTES` — imported, not
// re-declared, so the two journals can never drift apart in rotation behavior).
//
// SPLIT JOURNALS (plan 2401 — the broken-writer fix). The first cut wrote each event WITH its
// full `procNow` + 10-sample `procHistory` inline: one event serialized to ~950KB, which is over
// the 512KB rotation cap, so EVERY append rotated the journal and evicted every prior line — the
// journal could physically never hold the >=2 events plan 2401's trip condition asked for (the
// 2026-07-26 live capture wrote 41 events to stdout and retained exactly one in the file). Now:
//   * events (slim — no proc tables, ~300B/line) go to `store-tear-watch.jsonl`, each stamped
//     with the `batchId` of its tick;
//   * ONE `proc_attribution` record per event-batch goes to `store-tear-watch-procs.jsonl`:
//     processes DEDUPED across procNow + every history sample (keyed pid|creationDate) with
//     command lines truncated to CMDLINE_MAX_CHARS — the full table compresses ~950KB → <100KB,
//     so the cap now holds several batches instead of zero.
// The in-memory contract is unchanged: runTick still attaches full procNow/procHistory to every
// event; only the WRITE path slims. `event` is one of
// `pkg_json_missing` | `bin_count_drop` | `bin_missing` | `recovered`. EDGE-TRIGGERED, not level-
// triggered: an entry already in the corrupt set does not re-fire every tick (that would flood the
// journal with thousands of identical lines for one long-lived tear) — it re-arms when it leaves the
// set, emitting `recovered` so the heal itself is visible in the same journal without cross-
// referencing install-main's separate one. The startup scan seeds the baseline WITHOUT emitting
// events (a tear already in progress when the watcher launched is not attributable to anything this
// watcher saw) — but unlike the pinned-target design this can no longer go silently blind: the
// baseline's corrupt count is PRINTED at startup, and every other entry in the store stays armed.
//
// STRUCTURE. Every fs/exec touch point is injectable (see each function's own doc) so
// store-tear-watch.test.mjs never touches a real node_modules/, spawns PowerShell, or sleeps. The
// CLI `main()` is intentionally thin — argument parsing, the invariant path resolution, and the
// sleep loop, nothing else — with all real logic in the exported, independently-tested pieces.
//
// SAFETY. This script is STANDALONE — never imported by a gate, never wired into `.husky/**` or any
// package.json script (see item 6 of the plan-2365 dispatch: "never throws into a gate"). Every
// tick body is try/catch-wrapped so a bug here can only silence itself, never take down whatever
// launched it. No pidfile, matching this repo's other poll watcher: stop via the sentinel file
// printed at startup, or `--once`/`--max-ticks` for a bounded run (tests and manual smoke checks).
//
// Usage:
//   node scripts/coord/store-tear-watch.mjs [--root <path>] [--interval-ms <n>] [--proc-interval-ms <n>]
//        [--proc-history <n>] [--targets <a,b,c>] [--once] [--max-ticks <n>]
//
//   `--targets` is an optional NARROWING filter (entry names, exactly as they appear in
//   `node_modules/.pnpm/`) for a focused manual investigation — never a source of paths to
//   construct. Names not present in the store are warned about, and if NONE of them match the run
//   falls back to a full-store scan rather than silently watching nothing.

import { readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJsonl } from './coord-metrics.mjs';
import { scanPnpmStore, HEAL_JOURNAL_MAX_BYTES } from './install-main.mjs';
import { pwshCommand, pwshCandidates } from './pwsh-exec.mjs';
import { parseFlags } from './parse-flags.mjs';

export const ARG_SPEC = Object.freeze({
  label: 'store-tear-watch',
  value: Object.freeze([
    'root',
    'interval-ms',
    'proc-interval-ms',
    'proc-history',
    'targets',
    'max-ticks',
  ]),
  boolean: Object.freeze(['once']),
});

// --- defaults --------------------------------------------------------------------------------

export const DEFAULT_INTERVAL_MS = 5_000;
export const DEFAULT_PROC_INTERVAL_MS = 30_000;
export const DEFAULT_PROC_HISTORY = 10;
// Re-exported alias, NOT a second literal: install-main.mjs owns the rotate-once-to-.1-past-this-
// size contract for its heal journal and this journal must rotate identically (review finding [7]).
export const JOURNAL_MAX_BYTES = HEAL_JOURNAL_MAX_BYTES;

// --- invariant paths (resolved ONCE, review finding [8]) --------------------------------------

// `root` never changes for the lifetime of a run, so the two directories derived from it are
// resolved once by main() and handed to every tick rather than re-joined on each poll. (The per-tick
// work that REMAINS — the store scan itself — is not hoistable: re-evaluating the corruption
// predicate IS the measurement.)
export function resolvePaths(root) {
  return {
    root,
    pnpmDir: join(root, 'node_modules', '.pnpm'),
    binDir: join(root, 'node_modules', '.bin'),
  };
}

// --- scan scope (`--targets` as a narrowing filter) --------------------------------------------

// Returns the `_entries` value to hand `scanPnpmStore`: `null` = scan the WHOLE store (the default
// and the fallback), or the caller's entry-name list to scope the scan to just those. `scanPnpmStore`
// already accepts a pre-read entry listing via `_entries`, so narrowing needs no new machinery here
// and — critically — still resolves each entry's own package dir structurally.
//
// A `--targets` name that isn't present in the store is exactly the rot the pinned-target design
// died of, so it is WARNED about loudly; if NOTHING matches, the run falls back to a full scan
// instead of silently watching an empty set.
export function resolveScanEntries(
  pnpmDir,
  targets,
  { _readdir = readdirSync, log = () => {} } = {},
) {
  if (!targets || targets.length === 0) return null;
  let present = [];
  try {
    present = _readdir(pnpmDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (e) {
    log(
      `store-tear-watch: WARNING could not list ${pnpmDir} (${e?.message ?? e}) — cannot validate ` +
        `--targets; scanning the whole store instead.`,
    );
    return null;
  }
  const matched = targets.filter((t) => present.includes(t));
  const absent = targets.filter((t) => !present.includes(t));
  if (absent.length > 0) {
    log(
      `store-tear-watch: WARNING --targets named ${absent.length} entr${absent.length === 1 ? 'y' : 'ies'} ` +
        `not present in the store (a stale/rotted name can never fire): ${absent.join(', ')}`,
    );
  }
  if (matched.length === 0) {
    log(
      `store-tear-watch: WARNING --targets matched NOTHING in ${pnpmDir} — falling back to a ` +
        `FULL-store scan rather than watching nothing.`,
    );
    return null;
  }
  return matched;
}

// --- store scan ---------------------------------------------------------------------------------

// One tick's worth of the file-poll cadence: every entry in the store (or the narrowed set) whose
// own package dir is present but `package.json` is gone. `_scan` defaults to install-main.mjs's
// `scanPnpmStore` — the exact predicate + structural own-dir resolution the healer uses. Never
// throws: `scanPnpmStore` already swallows per-entry fs errors, and a total failure here collapses
// to `[]` (conservatively "nothing corrupt", matching install-main's under-reporting-is-safer stance
// — a spurious `recovered` line is easier for the correlator to discount than a fabricated tear).
export function scanCorrupt(
  pnpmDir,
  { entries = null, _scan = scanPnpmStore, log = () => {} } = {},
) {
  try {
    return _scan(pnpmDir, { log, _entries: entries }).map(({ entry, entryPath, pkgDir }) => ({
      entry,
      entryPath,
      pkgDir,
      path: join(entryPath, 'node_modules', pkgDir, 'package.json'),
    }));
  } catch (e) {
    log(`store-tear-watch: store scan failed (${e?.message ?? e}) — treating as no corruption.`);
    return [];
  }
}

// --- diffCorrupt (edge-triggered) ---------------------------------------------------------------

// `prevState` is `{ [entry]: { pkgDir, path } }`, or `null` for "no prior tick to diff against"
// (startup) — which always yields no events and merely seeds the baseline, for the same "don't
// report a pre-existing condition as a fresh tear" reason `diffBinState` starts unarmed. Unlike the
// old pinned-target design, an entry suppressed at baseline is not a blind spot that lasts forever:
// the baseline count is printed at startup, and every other entry in the store remains armed.
//
// `scoped` (derived from the entry name, the ONLY reliable place scoping is visible now that names
// can be hash-truncated) is what preserves T1's scoped-vs-flat axis in the journal.
export function diffCorrupt(prevState, corruptNow) {
  const state = {};
  for (const c of corruptNow) state[c.entry] = { pkgDir: c.pkgDir, path: c.path };
  if (!prevState) return { events: [], state };

  const events = [];
  for (const [entry, v] of Object.entries(state)) {
    if (!prevState[entry]) {
      events.push({
        event: 'pkg_json_missing',
        entry,
        pkgDir: v.pkgDir,
        path: v.path,
        scoped: entry.startsWith('@'),
      });
    }
  }
  for (const [entry, v] of Object.entries(prevState)) {
    if (!state[entry]) {
      events.push({
        event: 'recovered',
        entry,
        pkgDir: v.pkgDir,
        path: v.path,
        scoped: entry.startsWith('@'),
      });
    }
  }
  return { events, state };
}

// --- .bin existence/count ----------------------------------------------------------------------

// `existsSync` + a plain readdirSync length would double the fs calls for no benefit — one
// readdirSync tells us both existence (ENOENT throw) and count in one syscall. ANY read failure
// (ENOENT genuinely gone, or EPERM/EBUSY transiently locked) is reported as exists:false — unlike
// install-main's healer (where "not proven corrupt" must default to NOT deleting), this canary's
// worst case for a false exists:false is one spurious `bin_missing` event in the journal, which
// T3's correlation pass can simply discount; the alternative (silently treating a genuinely wiped
// `.bin` as healthy because the read raced) would be the actual missed-tear failure mode.
export function binState(binDir, { _readdir = readdirSync } = {}) {
  try {
    const entries = _readdir(binDir);
    return { exists: true, count: entries.length };
  } catch {
    return { exists: false, count: 0 };
  }
}

// diffBinState — `prev`/`next` are `binState()` shapes; `prev === null` means "no prior tick to
// diff against" (startup) and always yields no events, for the same "don't report a pre-existing
// condition as a fresh tear" reason `diffCorrupt` starts unarmed.
export function diffBinState(prev, next) {
  if (!prev) return [];
  if (prev.exists && !next.exists) {
    return [{ event: 'bin_missing', binCount: next.count, prevBinCount: prev.count }];
  }
  if (!prev.exists && next.exists) {
    return [{ event: 'recovered', binCount: next.count, prevBinCount: prev.count }];
  }
  if (prev.exists && next.exists && next.count < prev.count) {
    return [{ event: 'bin_count_drop', binCount: next.count, prevBinCount: prev.count }];
  }
  return [];
}

// --- process attribution (T2) -------------------------------------------------------------------

// Follows the existing shell-out idiom at done-worktree-lib.mjs:165 (`Get-CimInstance Win32_Process`
// via inline PowerShell) but deliberately WITHOUT that file's worktree-path `-like` filter — the
// pnpm store is machine-global (per the plan's evidence), so a suspect process legitimately
// belongs to any repo, or none, on this machine, and this canary's whole point is to name a
// non-vetapp suspect if that's what it is. Instead of a path filter, it filters CommandLine to the
// handful of tools that can plausibly touch a pnpm store. `ConvertTo-Json` on a SINGLE match
// returns a bare object, not a one-element array — sampleProcesses normalizes that so every caller
// always gets an array.
export function buildProcessSampleCommand() {
  return (
    "$ErrorActionPreference='SilentlyContinue'; " +
    'Get-CimInstance Win32_Process | ' +
    "Where-Object { $_.CommandLine -match '(?i)\\b(pnpm|npm|yarn|node)\\b' } | " +
    'Select-Object ProcessId, ParentProcessId, CreationDate, Name, CommandLine | ' +
    'ConvertTo-Json -Compress; exit 0'
  );
}

// Resolution + the `-NoProfile -Command <cmd>` wrapper both live in the shared
// scripts/coord/pwsh-exec.mjs seam (plan 2405) — this was the third hand-copied variant that
// filed that plan instead of adding a fourth.
// Candidate ORDER supplied by this caller, not imported by the resolver (plan 4061 T3) — hence a
// wrapper rather than a bare alias.
const defaultExec = (cmd, opts = {}) =>
  pwshCommand(cmd, { candidates: pwshCandidates(process.platform), ...opts });

// sampleProcesses — MUST NEVER THROW (spec item 5): a spawn failure (no PowerShell on PATH, this
// running on non-Windows, a transient CIM error) or a parse failure both collapse to `[]`, logged
// via the injectable `log`, never propagated. `_exec` is the injectable seam so tests never spawn a
// real shell — it receives the built command string and returns raw stdout.
export function sampleProcesses({ _exec = defaultExec, log = () => {} } = {}) {
  try {
    const out = _exec(buildProcessSampleCommand());
    const text = String(out ?? '').trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (e) {
    log(
      `store-tear-watch: process sample failed (${e?.message ?? e}) — returning [] (never fatal)`,
    );
    return [];
  }
}

// --- ring buffer ---------------------------------------------------------------------------------

// Review finding [2]: a bare `arr.slice(-size)` silently disables the cap at `size === 0`, because
// `slice(-0)` is `slice(0)` — the WHOLE array. On a watcher designed to run unattended for hours,
// `--proc-history 0` (a documented flag, meaning "keep no history") therefore grew the buffer
// without bound instead of keeping nothing. Any non-positive size is now an explicitly empty ring.
export function capRing(arr, size) {
  if (!(size > 0)) return [];
  return arr.slice(-size);
}

// --- journal writer (plan 2401) -----------------------------------------------------------------

// Command lines longer than this are truncated in the ATTRIBUTION JOURNAL only (in-memory events
// keep the full string). 500 chars names the invoker + its first few args on every real command
// line observed in the 2026-07-29 capture; the pathological ones (a `node --test` battery naming
// 150 test files, ~7KB) are exactly what blew the journal cap.
export const CMDLINE_MAX_CHARS = 500;

// One `proc_attribution` record per event batch: every process seen in `procNow` or any
// `procHistory` sample appears ONCE in `procs` (keyed `pid|creationDate` — a pid alone recycles),
// command line truncated; `nowProcs`/`samples` reference those keys. This is what turns a ~950KB
// per-event payload into a <100KB per-batch one without losing any process identity the
// correlator needs.
export function buildAttributionRecord(
  batchId,
  procNow,
  procHistory,
  { cmdMax = CMDLINE_MAX_CHARS } = {},
) {
  const procs = {};
  const put = (p) => {
    const k = `${p?.ProcessId ?? '?'}|${p?.CreationDate ?? ''}`;
    if (!procs[k]) {
      procs[k] = {
        pid: p?.ProcessId ?? null,
        ppid: p?.ParentProcessId ?? null,
        created: p?.CreationDate ?? null,
        name: p?.Name ?? null,
        cmd: String(p?.CommandLine ?? '').slice(0, cmdMax),
      };
    }
    return k;
  };
  return {
    event: 'proc_attribution',
    batchId,
    nowProcs: (procNow ?? []).map(put),
    samples: (procHistory ?? []).map((s) => ({ ts: s.ts, procs: (s.procs ?? []).map(put) })),
    procs,
  };
}

// The slim per-event journal line: the full event minus the two fat proc fields, plus the
// batchId linking it to its `proc_attribution` record and the counts so a reader can tell
// "sampled and empty" from "not sampled" without opening the sidecar.
export function slimEvent(ev, batchId) {
  const { procNow, procHistory, ...rest } = ev;
  return {
    ...rest,
    batchId,
    procNowCount: (procNow ?? []).length,
    procHistorySamples: (procHistory ?? []).length,
  };
}

// --- runTick — one full poll cycle, pure composition of the pieces above -----------------------

// `state` is `{ corrupt, bin, procHistory }`; `corrupt`/`bin` undefined on the very first call means
// "unarmed baseline" (no events, see diffCorrupt/diffBinState). `dueForProcSample` is decided by the
// CALLER (main()'s slower cadence timer) — runTick itself has no notion of wall-clock time beyond
// the `now` it's handed, keeping it synchronous and trivially testable. On any event this tick,
// EVERY event in the batch is stamped with the SAME process sample and the SAME `procHistory`
// ring-buffer snapshot (they are the same moment in time), and that sample is the one already taken
// for the ring buffer when both fell in this tick (finding [4]). Wrapped in its own top-level
// try/catch (spec item 6, "never throws into a gate") as a last line of defense on top of every
// individual piece already swallowing its own errors.
export function runTick(
  state,
  {
    paths,
    scanEntries = null,
    now = Date.now(),
    dueForProcSample = false,
    procHistorySize = DEFAULT_PROC_HISTORY,
    _scan = scanPnpmStore,
    _readdir = readdirSync,
    _exec = defaultExec,
    log = () => {},
  } = {},
) {
  const st = state || {};
  try {
    const corruptNow = scanCorrupt(paths.pnpmDir, { entries: scanEntries, _scan, log });
    const { events: corruptEvents, state: nextCorrupt } = diffCorrupt(
      st.corrupt ?? null,
      corruptNow,
    );
    const nextBin = binState(paths.binDir, { _readdir });
    const binEvents = diffBinState(st.bin ?? null, nextBin);

    let procHistory = st.procHistory ?? [];
    let sample = null;
    if (dueForProcSample) {
      sample = sampleProcesses({ _exec, log });
      procHistory = capRing([...procHistory, { ts: now, procs: sample }], procHistorySize);
    }

    const events = [...corruptEvents, ...binEvents];
    if (events.length > 0) {
      // Reuse this tick's scheduled sample when there was one — same instant, one shell-out.
      const procNow = sample ?? sampleProcesses({ _exec, log });
      const prevBinCount = st.bin ? st.bin.count : null;
      for (const ev of events) {
        ev.procNow = procNow;
        ev.procHistory = procHistory;
        if (ev.binCount === undefined) ev.binCount = nextBin.count;
        if (ev.prevBinCount === undefined) ev.prevBinCount = prevBinCount;
      }
    }

    return { state: { corrupt: nextCorrupt, bin: nextBin, procHistory }, events };
  } catch (e) {
    log(
      `store-tear-watch: tick threw unexpectedly (${e?.message ?? e}) — swallowed, state unchanged.`,
    );
    return { state: st, events: [] };
  }
}

// --- CLI ----------------------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function main() {
  const { flags } = parseFlags(process.argv.slice(2), ARG_SPEC);
  const root = resolve(flags.root || process.cwd());
  const intervalMs = flags['interval-ms'] ? Number(flags['interval-ms']) : DEFAULT_INTERVAL_MS;
  const procIntervalMs = flags['proc-interval-ms']
    ? Number(flags['proc-interval-ms'])
    : DEFAULT_PROC_INTERVAL_MS;
  const procHistorySize = flags['proc-history']
    ? Number(flags['proc-history'])
    : DEFAULT_PROC_HISTORY;
  const targets = flags.targets
    ? flags.targets
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const once = !!flags.once;
  const maxTicks = flags['max-ticks'] ? Number(flags['max-ticks']) : once ? 1 : Infinity;

  const paths = resolvePaths(root);
  const journalPath = join(root, '.scratch', 'store-tear-watch.jsonl');
  const procsJournalPath = join(root, '.scratch', 'store-tear-watch-procs.jsonl');
  const stopPath = join(root, '.scratch', 'store-tear-watch.stop');
  const scanEntries = resolveScanEntries(paths.pnpmDir, targets, { log: console.error });

  // Baseline scan, TIMED — the measured cost of one full store scan (see the header's cost note) is
  // reported rather than assumed, so a future regression on a bigger store is visible immediately.
  const t0 = process.hrtime.bigint();
  const baseline = scanCorrupt(paths.pnpmDir, { entries: scanEntries, log: console.error });
  const scanMs = Number(process.hrtime.bigint() - t0) / 1e6;

  console.log(
    `store-tear-watch: watching ${root}\n` +
      `  file-poll every ${intervalMs}ms, process-sample every ${procIntervalMs}ms (history ${procHistorySize})\n` +
      `  scope: ${scanEntries ? `${scanEntries.length} narrowed entr${scanEntries.length === 1 ? 'y' : 'ies'} (--targets)` : 'FULL store scan (every entry)'}\n` +
      `  startup scan: ${scanMs.toFixed(0)}ms, ${baseline.length} entr${baseline.length === 1 ? 'y' : 'ies'} ALREADY corrupt (baseline — not reported as tears)${baseline.length ? ': ' + baseline.map((c) => c.entry).join(', ') : ''}\n` +
      `  journal: ${journalPath} (slim events) + ${procsJournalPath} (per-batch process attribution)\n` +
      `  STOP with: create/touch ${stopPath} (or Ctrl+C — no pidfile, plain SIGINT/SIGTERM exit)`,
  );

  // Seed the armed baseline from the scan above so the first loop tick already diffs against it.
  let state = { corrupt: diffCorrupt(null, baseline).state };
  let lastProcSampleAt = 0;
  let ticks = 0;

  while (ticks < maxTicks) {
    if (existsSync(stopPath)) {
      console.log('store-tear-watch: stop sentinel found — exiting cleanly.');
      break;
    }
    const now = Date.now();
    const dueForProcSample = now - lastProcSampleAt >= procIntervalMs;

    const result = runTick(state, {
      paths,
      scanEntries,
      now,
      dueForProcSample,
      procHistorySize,
      log: console.error,
    });
    state = result.state;
    if (dueForProcSample) lastProcSampleAt = now;

    if (result.events.length > 0) {
      // Every event in a batch carries the SAME procNow/procHistory (runTick stamps the batch
      // with one moment in time) — write the attribution ONCE, then each event slim (plan 2401).
      // pid-prefixed so two watcher processes appending to the same journals can never mint the
      // same batchId (review round 1).
      const batchId = `${process.pid}-${now}-${ticks}`;
      const first = result.events[0];
      appendJsonl(
        procsJournalPath,
        buildAttributionRecord(batchId, first.procNow, first.procHistory),
        {
          maxBytes: JOURNAL_MAX_BYTES,
        },
      );
      for (const ev of result.events) {
        appendJsonl(journalPath, slimEvent(ev, batchId), { maxBytes: JOURNAL_MAX_BYTES });
        console.log(`store-tear-watch: EVENT ${ev.event}${ev.entry ? ' ' + ev.entry : ''}`);
      }
    }

    ticks++;
    if (once || ticks >= maxTicks) break;
    await sleep(intervalMs);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
