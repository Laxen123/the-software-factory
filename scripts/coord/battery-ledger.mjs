// scripts/coord/battery-ledger.mjs — the reader half of the node:test battery ledger (plan 3223).
//
// WHAT IS LEFT, AND WHY. Plan 5282 deleted the push and land test machinery this module used to
// serve: the content-keyed pass caches, the per-file green set a retry subtracted, the chunk
// rounds and their non-convergence bound, the carry-forward, and the pytest half. A push now runs
// its name-paired tests once and never consults a record of an earlier run. What remains here has
// a live reader:
//
//   • the REPORTER pair — REPORTER_SPECIFIER (the `--test-reporter` value for
//     scripts/battery-ledger-reporter.mjs) and defaultNonTtyReporter (the reporter node itself
//     would have picked) — read by scripts/project/battery-definitions.mjs and the nightly suite;
//   • the PARSERS for that reporter's JSONL — parseTruncationSafeJsonLines, parseLedgerEvents,
//     toPosixRelative — read by the same two callers;
//   • the ledger-dir READERS — resolveLedgerDir, listLedgerKeys, entryIso, resolveMainCheckoutRoot,
//     readDurations, DEFAULT_TTL_MIN — read by scripts/coord/heavy-test-files.mjs. Nothing writes
//     ledger entries any more, so these find only what an older checkout left behind and degrade
//     to "no evidence" once it expires.
//
// TRUNCATION SAFETY: the reporter writes ONE JSON line per file, each terminated by its own '\n',
// through node's own `--test-reporter-destination` file stream, so a SIGKILL mid-run leaves
// whatever was already flushed and nothing more. parseTruncationSafeJsonLines drops the LAST split
// segment unconditionally: on a well-formed file that is the trailing empty string after the final
// '\n'; on a file truncated mid-write it is the truncated fragment itself. A truncated line is
// never read as evidence, not even as a failure.
//
// FAIL DIRECTION: every doubt (a missing or corrupt entry, an expired one, a malformed key, an fs
// or git error) reads as "no evidence", never as a recorded value.

import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { relative, sep, join, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { scriptsFileFrom, repoRootFrom } from './scripts-anchor.mjs';

// The `--test-reporter` value for the ledger reporter, spelled ONCE for every caller.
//
// A `file://` URL, not a path: `--test-reporter` is imported as an ESM module SPECIFIER. A POSIX
// absolute path happens to be a valid one; a Windows absolute path is not (`ERR_UNSUPPORTED_ESM_URL_SCHEME
// … Received protocol 'c:'`).
// platform-assert-ok: the URL form is correct on both platforms — this removes a platform-specific
// branch rather than pinning one.
// The reporter lives on the flat scripts/ layer (the daily full-suite routine passes it by the
// repo-relative path `./scripts/battery-ledger-reporter.mjs`), so it is resolved by ANCHORING on
// the scripts/ directory name rather than by this module's own depth.
export const REPORTER_SPECIFIER = pathToFileURL(
  scriptsFileFrom('battery-ledger-reporter.mjs', dirname(fileURLToPath(import.meta.url))),
).href;

// Which reporter node:test IMPLICITLY selects for a piped (non-TTY) stdout on the node actually
// running — the value a caller must re-attach explicitly when it adds the ledger reporter above,
// because attaching ANY explicit `--test-reporter` suppresses node's implicit default.
//
// A FUNCTION, because the answer is node-version dependent: up to node 22 the non-TTY default was
// `tap` (`spec` only on a real TTY); node 23 made `spec` the default for every stdout shape.
// `version` is a parameter so the mapping is testable without a second node install.
export function defaultNonTtyReporter(version = process.version) {
  const major = Number.parseInt(String(version).replace(/^v/, '').split('.')[0], 10);
  // Unparseable version → 'spec': the forward-compatible answer, and every node from 23 on.
  return Number.isFinite(major) && major < 23 ? 'tap' : 'spec';
}

// --- the ledger directory and its entries (read-only) -------------------------------------------

// How long an entry stays trustworthy, in minutes. The value the deleted writer stamped entries
// against; readers keep it so an old entry expires on the same clock it was written under.
export const DEFAULT_TTL_MIN = 240;

// `.scratch/gate-ledgers/` under `root` (the repo or worktree root; defaults to process.cwd()).
export function resolveLedgerDir(root = process.cwd()) {
  return join(root, '.scratch', 'gate-ledgers');
}

const LEDGER_KEY_RE = /^([0-9a-f]{32})\.json$/;

// Every ledger key directly under `ledgerDir`. Absent/unreadable dir ⇒ no keys ⇒ no evidence.
export function listLedgerKeys(ledgerDir) {
  let names;
  try {
    names = readdirSync(ledgerDir);
  } catch {
    return [];
  }
  const keys = [];
  for (const name of names) {
    const m = LEDGER_KEY_RE.exec(name);
    if (m) keys.push(m[1]);
  }
  return keys;
}

// One key's entry, or null on any doubt: a malformed key, a missing/unreadable file, corrupt JSON,
// or an entry without a string `iso`.
function readLedgerEntry(ledgerDir, key) {
  if (typeof key !== 'string' || !/^[0-9a-f]{32}$/.test(key)) return null;
  try {
    const o = JSON.parse(readFileSync(join(ledgerDir, `${key}.json`), 'utf8'));
    return o && typeof o === 'object' && typeof o.iso === 'string' ? o : null;
  } catch {
    return null;
  }
}

// An entry is live when its `iso` parses, is not in the future, and is no older than `ttlMin`.
function isLive(entry, nowMs, ttlMin = DEFAULT_TTL_MIN) {
  if (!entry) return false;
  const t = Date.parse(entry.iso);
  if (Number.isNaN(t) || t > nowMs) return false;
  return (nowMs - t) / 60000 <= ttlMin;
}

// One key's `iso` timestamp, read directly — used ONLY to decide which of several LIVE keys
// recorded a file's more RECENT duration. '' (sorts before any real ISO string) on any doubt.
export function entryIso(ledgerDir, key) {
  try {
    const raw = JSON.parse(readFileSync(join(ledgerDir, `${key}.json`), 'utf8'));
    return typeof raw?.iso === 'string' ? raw.iso : '';
  } catch {
    return '';
  }
}

// The repo root this module's OWN `scripts/` ancestor sits under (scripts-anchor.mjs's
// `repoRootFrom`, keyed on the `scripts` directory NAME). `resolveMainCheckoutRoot` falls back to
// this when it cannot ask git, so it degrades to "read THIS checkout's own .scratch/".
const LEDGER_MODULE_REPO_ROOT = repoRootFrom(dirname(fileURLToPath(import.meta.url)));

// The MAIN checkout root for a worktree session — see heavy-test-files.mjs's own "WHY THE MAIN
// CHECKOUT ROOT" header. `_exec` is an injectable seam so a test never spawns a real git process;
// every doubt falls back to this module's own repo root — never a throw. `_exec` is the
// `execFileSync` interface every other `_exec` seam in scripts/coord uses (returns stdout as a
// string, throws on a non-zero exit), so `fake-git-exec.mjs` `fakeExec` plugs it (plan 5383).
export function resolveMainCheckoutRoot(
  cwd = LEDGER_MODULE_REPO_ROOT,
  { _exec = execFileSync } = {},
) {
  let stdout;
  try {
    stdout = _exec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return LEDGER_MODULE_REPO_ROOT;
  }
  if (typeof stdout !== 'string') return LEDGER_MODULE_REPO_ROOT;
  const gitCommonDir = stdout.trim();
  return gitCommonDir ? dirname(gitCommonDir) : LEDGER_MODULE_REPO_ROOT;
}

// plan 4236 T5 — the per-file LAST wall time (ms) recorded under `key`, or `{}` on any doubt.
export function readDurations(ledgerDir, key, nowMs, ttlMin = DEFAULT_TTL_MIN) {
  const entry = readLedgerEntry(ledgerDir, key);
  if (!isLive(entry, nowMs, ttlMin)) return {};
  const raw = entry.durations;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [f, ms] of Object.entries(raw)) {
    if (typeof f === 'string' && f && Number.isFinite(ms) && ms >= 0) out[f] = ms;
  }
  return out;
}

// --- the reporter's JSONL ----------------------------------------------------------------------

// This repo's ONE incremental-JSONL convention (see TRUNCATION SAFETY above). Splits on '\n' and
// unconditionally drops the LAST segment, then yields every remaining non-empty line that parses as
// JSON. A single corrupt line is dropped, never fatal to its siblings. Callers apply their own
// per-event SHAPE validation on top.
export function parseTruncationSafeJsonLines(text) {
  const lines = String(text ?? '').split('\n');
  lines.pop(); // never trustworthy on its own — see the header above.
  const objects = [];
  for (const line of lines) {
    if (!line) continue;
    try {
      objects.push(JSON.parse(line));
    } catch {
      continue; // one corrupt line must never poison its siblings.
    }
  }
  return objects;
}

// Parse a battery-ledger-reporter.mjs destination file's content into the files it reported PASSED
// and FAILED (both keyed by the ABSOLUTE path node:test itself resolved; relativize with
// `toPosixRelative`). `durations` maps each reported file to its `durationMs` when the event carried
// a finite, non-negative one. `started` is every file the reporter's `{"file","started":true}` line
// says BEGAN executing — never a verdict, so it never reaches passed/failed.
export function parseLedgerEvents(text) {
  const passed = new Set();
  const failed = new Set();
  const started = new Set();
  const durations = new Map();
  for (const obj of parseTruncationSafeJsonLines(text)) {
    if (!obj || typeof obj.file !== 'string') continue;
    if (obj.started === true && obj.passed === undefined) {
      started.add(obj.file);
      continue;
    }
    if (typeof obj.passed !== 'boolean') continue;
    (obj.passed ? passed : failed).add(obj.file);
    if (Number.isFinite(obj.durationMs) && obj.durationMs >= 0)
      durations.set(obj.file, obj.durationMs);
  }
  return { passed, failed, started, durations };
}

// The reporter's events are keyed by node:test's resolved ABSOLUTE path; selections are
// repo-relative forward-slash paths. Normalize to POSIX separators explicitly — a Windows
// `path.relative` result uses `\`.
export function toPosixRelative(root, absPath) {
  return relative(root, absPath).split(sep).join('/');
}
