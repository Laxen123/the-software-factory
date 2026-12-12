#!/usr/bin/env node
// scripts/install-main.mjs — the ONE sanctioned entry point for a main-checkout `pnpm install`
// (plan 1869).
//
// WHY: the shared main checkout's `node_modules/` is one pnpm virtual store that ~5-7 parallel
// coord sessions all read from. Two sessions independently running a bare `pnpm install` at once
// can interleave their writes into the same `node_modules/.pnpm/<entry>/` directories and leave a
// torn entry behind — an entry directory whose own package is present but missing its
// `package.json` (see the healer below; the exact on-disk layout was verified against this
// worktree's real `node_modules/.pnpm/` before writing the predicate — see findOwnPackageDirs).
// This script is the single choke point that (1) serializes installs under its own install lock
// so that interleaving can no longer happen going forward, and (2) heals any already-torn entries
// a PAST unserialized collision left behind, before pnpm gets a chance to trip over them.
//
// THE LOCK (plan 6109) is a kernel-lifetime NAME, not a file: a `node:net` server listening on
// `\\.\pipe\coord-install-main-<hash12>` (Windows named pipe) or `\0coord-install-main-<hash12>`
// (Linux abstract socket), where <hash12> keys the install root. While one process listens, a
// second `listen` fails EADDRINUSE; the moment the holder dies (exit, crash, `taskkill /F`,
// `kill -9`) the OS frees the name — no file left behind, so no age-based reaper, no ownership
// token, no env redirect. Measured 2026-11-13 (plan 6109 task 1): a hard-killed holder's name was
// free again within ~70 ms on Windows (Node 24) and ~40 ms on Linux (Node 20 and 22, Docker).
// macOS has no abstract namespace; there the lock is unsupported and the run proceeds unserialized
// with the heal skipped (the fail-open path).
//
// SEQUENCE: derive the install root (the checkout this script belongs to) → take the lock
// (FAIL-OPEN: a waiter queues up to DEFAULT_TIMEOUT_SEC behind a LIVE holder, then proceeds
// unserialized; it never wedges) → heal the virtual store → run `pnpm install` → POST-INSTALL
// VERIFY + one heal-and-retry round if the store is torn again already (plan 2198; exit 3 if
// entries are STILL corrupt after the retry), journaling EVERY non-dry run (plan 6579: a verified
// clean run is a `kind: 'run'` record, an eventful one `kind: 'heal'`, a failed or unverified one
// `kind: 'unverified'`) to
// <root>/.scratch/install-main-heals.jsonl → close the lock in a `finally`. pnpm is spawned async
// via spawnWithTreeKill so a signal can be handled while it runs: on SIGINT/SIGTERM this script
// kills the pnpm tree and waits (bounded) for kill-tree's confirmTreeDead BEFORE it exits, and
// only the exit frees the lock — a rival cannot start while a killed pnpm is still writing (plan
// 1884's POSIX residual; on win32 `taskkill /T /F` already killed the tree, so the wait is a no-op).
//
// THE HEALER'S PREDICATE (verified against THIS worktree's real `node_modules/.pnpm/`, 637 entries,
// 2026-07-15 — do not re-derive from memory, re-check a live store if this file is ever revisited):
// naively decoding a pnpm store ENTRY DIRECTORY NAME back into a package name (undo the `@scope`→
// `@scope+`, split off `@version`) is NOT a reliable path shape — pnpm truncates long entry names to
// a content hash for path-length reasons, e.g. the real entry
// `@csstools+css-parser-algori_b9ad755ebdc6dc54abc499015fcb7df0` truncates the package name itself;
// its OWN package lives at `.../node_modules/@csstools/css-parser-algorithms/package.json`, which
// nothing in the truncated entry name spells out. What IS reliable, verified structurally on this
// store: every entry's `node_modules/` links every OTHER dependency in as a symlink/junction, and
// leaves exactly the entry's OWN extracted package as a REAL (non-symlink) directory — e.g.
// `.pnpm/@babel+helper-module-transforms@7.28.6_@babel+core@7.29.0/node_modules/@babel/` contains a
// REAL `helper-module-transforms/` beside SYMLINKED `core`/`helper-module-imports`/`traverse`/etc.
// So: find the real (non-symlink) directory inside an entry's `node_modules/` (one level deeper for
// a `@scope` namespace) — THAT is the entry's own package, and the corrupt signature is that
// directory PRESENT with its `package.json` MISSING. An entry with no real directory at all (fully
// symlinked, or genuinely empty) is NOT this signature and is left alone.
//
// Usage:
//   node scripts/install-main.mjs [--dry] [--json] [-- <extra pnpm install args>]
// The install root is the git checkout this script file lives in (`git rev-parse --show-toplevel`
// from the script's own directory), never the caller's cwd and never a flag: running MAIN's copy
// installs MAIN, running a worktree's copy installs that worktree under a lock keyed to it.
// `--dry` never takes the lock (nothing to serialize against — it only reports what heal would do,
// and prints the derived root) and never runs pnpm. Exit code forwards pnpm's own (or 0 for a
// clean `--dry` report).

import { existsSync, readdirSync, lstatSync, statSync, rmSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer, connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { appendJsonl, parseLandPrepMetrics } from './coord-metrics.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseFlags } from './parse-flags.mjs';
import {
  spawnWithTreeKill,
  waitForExit,
  snapshotDescendants,
  killProcessTree,
  confirmTreeDead,
} from './kill-tree.mjs';
import { resolvePnpm } from './sh-exec.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

export const ARG_SPEC = Object.freeze({
  label: 'install-main',
  boolean: Object.freeze(['dry', 'json']),
});

// --- the install lock (plan 6109): a kernel-lifetime name -----------------------------------

// How long a waiter queues behind a LIVE holder before proceeding unserialized. 900 s is the
// cold-install tail plan 1869 sized the old install-lock's queue wait from (its DEFAULT_TIMEOUT_SEC);
// the number is unchanged, only what it waits on changed — a dead holder no longer exists to wait on.
export const DEFAULT_TIMEOUT_SEC = 900;
// Poll interval while queued (plan 1869's install-lock DEFAULT_POLL_SEC, unchanged).
export const DEFAULT_POLL_SEC = 5;
// How long a waiter waits for the holder's one-line {pid, startedAt} reply before giving up on
// naming it. Purely cosmetic (it only feeds the "queued behind" message). Source: the holder answers
// from its own event loop; in plan 6109's proofs (2026-11-13, Windows Node 24 and Linux Node 20/22)
// the reply arrived together with the EADDRINUSE probe, and the install-main.test.mjs case "a second
// holder queues, names the first" — connect, reply, 300 ms queue wait — ran in 382 ms. 1 s is a
// generous margin over that.
const HOLDER_READ_TIMEOUT_MS = 1000;

// Normalize an install root for KEY purposes only (never for real fs operations — those use the
// real-cased path). Windows paths are case-insensitive and accept both slash styles, so two
// spellings of the same directory must key identically; POSIX paths stay case-sensitive.
export function normalizeInstallRoot(root, platform = process.platform) {
  const abs = resolve(root);
  return platform === 'win32' ? abs.replace(/\\/g, '/').toLowerCase() : abs;
}

// Short (12 hex) sha1 of the normalized root: unique per checkout, short enough for a pipe name.
export function hashInstallRoot(root, platform = process.platform) {
  return createHash('sha1').update(normalizeInstallRoot(root, platform)).digest('hex').slice(0, 12);
}

// The lock's kernel name for `root`, or null where this platform has no name that the OS frees on
// the holder's death (macOS: a socket FILE survives a crash — see the file header).
export function installLockName(root, platform = process.platform) {
  const base = `coord-install-main-${hashInstallRoot(root, platform)}`;
  if (platform === 'win32') return `\\\\.\\pipe\\${base}`;
  if (platform === 'linux') return `\0${base}`;
  return null;
}

// Try once to listen on `name`. Resolves { ok: true, server } (this process now holds the name) or
// { ok: false, code, error } (EADDRINUSE = someone else holds it). The server answers every
// connection with `reply` as one JSON line — how a waiter names the holder — and is unref'd so a
// held lock can never by itself keep this process alive.
export function listenOnce(name, reply) {
  return new Promise((done) => {
    const server = createServer((sock) => {
      sock.on('error', () => {});
      sock.end(`${JSON.stringify(reply)}\n`);
    });
    server.once('error', (error) => done({ ok: false, code: error.code, error }));
    server.listen(name, () => {
      server.unref();
      done({ ok: true, server });
    });
  });
}

// Ask the holder of `name` who it is. Resolves the parsed reply, or null on any failure (holder
// gone between the EADDRINUSE and this connect, a garbled reply, the timeout). Never rejects.
export function readHolder(name, { timeoutMs = HOLDER_READ_TIMEOUT_MS } = {}) {
  return new Promise((done) => {
    let buf = '';
    let settled = false;
    let sock = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock?.destroy();
      done(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock = connect(name);
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
    });
    sock.on('end', () => {
      try {
        finish(JSON.parse(buf.trim()));
      } catch {
        finish(null);
      }
    });
    sock.on('error', () => finish(null));
  });
}

function describeHolder(holder) {
  if (!holder || holder.pid == null) return 'another install (holder did not answer)';
  return `install-main pid ${holder.pid}${holder.startedAt ? ` (holding since ${holder.startedAt})` : ''}`;
}

// holdInstallLock — take the install lock for `root`, queueing behind a live holder for at most
// `timeoutMs`. Resolves:
//   { held: true, name, release }  — this process holds the lock; call release() in a finally
//                                    (exiting releases it too, however the process ends);
//   { held: false, reason }        — 'timeout' (a live holder outlasted the wait), 'error' (the
//                                    listen failed for another reason) or 'unsupported' (no
//                                    kernel-lifetime name on this platform). The caller proceeds
//                                    UNSERIALIZED and must not heal (fail-open: never wedge).
// Never rejects. Platform, clock, sleep and the two socket ops are injectable for tests.
export async function holdInstallLock({
  root,
  platform = process.platform,
  name = installLockName(root, platform),
  timeoutMs = DEFAULT_TIMEOUT_SEC * 1000,
  pollMs = DEFAULT_POLL_SEC * 1000,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
  _listen = listenOnce,
  _readHolder = readHolder,
} = {}) {
  if (!name) {
    log(
      `install-main: no kernel-lifetime install lock on ${platform} — proceeding UNSERIALIZED ` +
        '(the heal is skipped without the lock).',
    );
    return { held: false, reason: 'unsupported' };
  }
  const reply = { pid: process.pid, startedAt: new Date(now()).toISOString() };
  const deadline = now() + timeoutMs;
  let announced = false;
  for (;;) {
    const r = await _listen(name, reply);
    if (r.ok) {
      let open = true;
      const release = () => {
        if (!open) return;
        open = false;
        try {
          r.server.close();
        } catch {
          /* already closed — the name is free either way */
        }
      };
      return { held: true, name, release };
    }
    if (r.code !== 'EADDRINUSE') {
      log(
        `install-main: cannot take the install lock (${r.code ?? r.error?.message}) — proceeding ` +
          'UNSERIALIZED (fail-open: an install is never blocked by its lock).',
      );
      return { held: false, reason: 'error' };
    }
    if (now() >= deadline) {
      log(
        `install-main: TIMEOUT after ${Math.round(timeoutMs / 1000)}s queued behind ` +
          `${describeHolder(await _readHolder(name))} — proceeding UNSERIALIZED (fail-open: an ` +
          'install is never blocked forever by this lock).',
      );
      return { held: false, reason: 'timeout' };
    }
    if (!announced) {
      log(
        `install-main: queued behind ${describeHolder(await _readHolder(name))} — waiting up to ` +
          `${Math.round(timeoutMs / 1000)}s`,
      );
      announced = true;
    }
    await sleep(pollMs);
  }
}

// The install root: the git checkout this script file belongs to. Throws a one-line Error when the
// script is not inside a git checkout (the caller prints it and exits 1).
export function resolveInstallRoot({ scriptDir = SCRIPT_DIR, _exec = execFileSync } = {}) {
  let out = '';
  try {
    out = String(
      _exec('git', ['rev-parse', '--show-toplevel'], {
        cwd: scriptDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    ).trim();
  } catch (e) {
    throw new Error(
      `cannot find the git checkout ${scriptDir} belongs to (${e.message.split('\n')[0]})`,
    );
  }
  if (!out) throw new Error(`git rev-parse --show-toplevel printed nothing in ${scriptDir}`);
  return resolve(out);
}

// stopInstallTree — the signal path (plan 1884's residual, closed by plan 6109): kill the pnpm
// tree and wait, bounded, until kill-tree confirms every process in it is gone, so the lock (freed
// only when this process exits) can never admit a rival while a killed pnpm still writes. A tree
// not confirmed dead in the bound is SIGKILLed by pid (identity-checked survivors only) and checked
// once more; whatever remains is logged and the caller exits anyway (never wedge). On win32
// `taskkill /T /F` is already a forced whole-tree kill and confirmTreeDead returns at once — the
// "no placebo" kill rule (shared-git-safety.md § The install lock). Never throws.
export async function stopInstallTree(
  child,
  {
    platform = process.platform,
    log = () => {},
    _snapshot = snapshotDescendants,
    _kill = killProcessTree,
    _confirm = confirmTreeDead,
    _signalPid = (pid, sig) => process.kill(pid, sig),
  } = {},
) {
  if (!child || child.pid == null || child.exitCode != null || child.signalCode != null) {
    return { dead: true, survivors: [] };
  }
  try {
    const snapshot = platform === 'win32' ? [] : _snapshot(child.pid);
    _kill(child);
    let r = await _confirm(child.pid, snapshot, { platform });
    if (!r.dead && r.survivors.length > 0) {
      for (const s of r.survivors) {
        try {
          _signalPid(s.pid, 'SIGKILL');
        } catch {
          /* gone in the meantime — that is the goal */
        }
      }
      r = await _confirm(child.pid, snapshot, { platform });
    }
    if (!r.dead) {
      log(
        `install-main: the pnpm tree was not confirmed dead (${
          r.enumerationUnavailable
            ? 'processes could not be listed'
            : `still alive: ${r.survivors.map((s) => s.pid).join(', ')}`
        }) — exiting anyway; the next install-main run heals any torn residue.`,
      );
    }
    return r;
  } catch (e) {
    log(`install-main: stopping the pnpm tree failed (${e?.message ?? e}) — exiting anyway.`);
    return { dead: false, survivors: [] };
  }
}

// --- path containment (pure) -------------------------------------------------

// Is `targetPath` at or inside `parentDir`? A naive `startsWith` on the raw resolved strings would
// wrongly admit a sibling whose name happens to share the parent's as a prefix (e.g. parentDir
// `/x/.pnpm` and targetPath `/x/.pnpm-evil/entry`) — this guards the healer's ONE dangerous
// operation (a recursive delete) against ever reaching outside the resolved `.pnpm` store dir, even
// if a future caller passes a bad `pnpmDir`.
//
// Review finding [10]: the COMPARISON-only normalization (never for real fs ops — those use the
// caller's real-cased path) is this file's own `normalizeInstallRoot` (the lock key uses it too).
export function isPathContained(parentDir, targetPath) {
  const parent = normalizeInstallRoot(parentDir).replace(/\/+$/, '');
  const target = normalizeInstallRoot(targetPath);
  return target === parent || target.startsWith(`${parent}/`);
}

// --- the healer (pure-ish: fs-reading, no network, hermetic under a temp dir) -----------------

// quietFsOp — the ONE shared "ENOENT means absent, anything else is logged and treated as NOT
// corrupt" guard (review finding [5], round 3). Findings [1]/[2] (delta round) established the
// rule at listEntryDirs/findOwnPackageDirs's four call sites plus isPackageJsonMissing's, but each
// site hand-copied its own try/catch instead of sharing one — and the delta round then ADDED two
// MORE copies rather than extracting it, six near-identical blocks total. Runs a synchronous fs op
// (`readdirSync`/`lstatSync`/`statSync`, passed as a thunk so the caller's own injectable seam — see
// isPackageJsonMissing's `_statSync` — still works): `code: 'OK'` + the result on success; `code:
// 'ENOENT'` (silent — genuinely absent is not an error worth logging) or `code: 'OTHER'` (logged —
// EPERM/EBUSY/etc., a transient lock is NOT the same as gone) on failure. NEVER rethrows — every
// call site this replaces exists precisely so an unreadable/locked path can never crash the scan,
// only be treated as unproven-corruption. `op` ('read' | 'stat') only selects the log verb, so the
// message wording each site already had (and the tests that grep for "cannot read"/"cannot stat")
// stays intact.
//
// Review finding [3] (round 4): folding the six call sites into this one implementation also folded
// their DIFFERENT consequence wording into one generic "treating as not this corruption signature,
// never thrown" string — losing the distinction between "the ENTIRE heal scan for this store was
// skipped" (listEntryDirs's OWN store-dir readdirSync failing: every OTHER entry never even gets
// listed, so every corrupt entry among them survives unhealed) and "one nested package dir was
// skipped" (any of the other five sites: only THAT entry/item is unproven, every sibling entry is
// still scanned normally). An operator debugging a Windows EPERM heal failure needs to be able to
// tell "the whole store never got scanned" from "one package dir out of hundreds was skipped" —
// `consequence` is now supplied PER CALL SITE (see listEntryDirs / findOwnPackageDirs /
// isPackageJsonMissing below) while the shared try/catch/ENOENT-vs-OTHER decision stays exactly ONE
// implementation, here.
function quietFsOp(fn, { op, path, log = () => {}, consequence }) {
  try {
    return { code: 'OK', value: fn() };
  } catch (e) {
    if (e.code === 'ENOENT') return { code: 'ENOENT', value: undefined };
    log(`install-main: cannot ${op} ${path} (${e.code ?? e.message}) — ${consequence}`);
    return { code: 'OTHER', value: undefined };
  }
}

// quietReaddir / quietLstat — review finding [6] (round 4): thin wrappers over quietFsOp so the
// call sites that read a directory or lstat a path stop repeating the `{ op, path, log }` literal
// (5 of the 6 quietFsOp call sites fit this shape). The 6th (isPackageJsonMissing) calls quietFsOp
// directly instead: it needs an INJECTABLE stat function (`_statSync`, its own unit-test seam for
// provoking an EPERM/EBUSY deterministically without a real locked file) that a fixed-function
// wrapper like these two can't offer without reintroducing the very parameter these wrappers exist
// to stop repeating — left as-is rather than forced into a shape that doesn't fit.
function quietReaddir(path, { log = () => {}, consequence }) {
  return quietFsOp(() => readdirSync(path, { withFileTypes: true }), {
    op: 'read',
    path,
    log,
    consequence,
  });
}
function quietLstat(path, { log = () => {}, consequence }) {
  return quietFsOp(() => lstatSync(path), { op: 'stat', path, log, consequence });
}

// listEntryDirs — direct child DIRECTORY names of a pnpm store dir (skips files it also contains,
// e.g. `lock.yaml`). [] when the dir doesn't exist — the healer's own "no node_modules/.pnpm at
// all" no-op case reduces to this returning empty, no special-casing needed above it.
//
// Review finding [1]: a non-ENOENT readdirSync error (EPERM/EBUSY — THE Windows condition this
// whole script exists to survive) used to be RETHROWN uncaught, killing the run before `pnpm
// install` ever spawned — strictly worse than the bare `pnpm install` this script replaces. An
// unreadable dir is simply "not this corruption signature": log it and skip, never throw (via
// quietFsOp, finding [5]). (main() also wraps the whole heal step in a try/catch as a second line of
// defense — see its own comment.)
//
// Review finding [3] (round 4): THIS is the severe call site — a failure here means the ENTIRE heal
// scan for this store is skipped (every top-level entry, so every corrupt entry among them, is never
// even listed and so survives unhealed until a future run can read this directory). The consequence
// wording says exactly that, distinct from the per-entry wording below.
function listEntryDirs(pnpmDir, { log = () => {} } = {}) {
  const r = quietReaddir(pnpmDir, {
    log,
    consequence:
      'SKIPPING THE ENTIRE HEAL SCAN for this store — every corrupt entry it contains will survive ' +
      'unhealed until a future run can read this directory',
  });
  if (r.code !== 'OK') return [];
  return r.value.filter((d) => d.isDirectory()).map((d) => d.name);
}

// findOwnPackageDirs — see the file header for the verified layout this walks. Returns relative
// paths (POSIX-joined) of every REAL (non-symlink) package directory directly inside an entry's
// `node_modules/` — `"name"` for an unscoped package, `"@scope/name"` for a scoped one. In the
// healthy, common case this is a single-element array; [] when the entry's `node_modules/` is
// missing, empty, or entirely symlinks (not this corruption signature).
//
// Review finding [1]/[2]: every readdirSync/lstatSync here used to hand-copy its own ENOENT-vs-other
// try/catch (a non-ENOENT error on ONE entry used to kill the scan of every OTHER entry too, or a
// scope dir that's merely locked right now used to be misread as "gone"). All four sites now route
// through quietFsOp (finding [5], round 3) — same behavior, one implementation.
// Review finding [3] (round 4): every quietReaddir/quietLstat call in this function is a PER-ENTRY
// (or per-item-within-an-entry) skip, never a whole-store skip — the consequence wording below says
// so explicitly, distinct from listEntryDirs's whole-scan-skipped wording above.
export function findOwnPackageDirs(entryNodeModulesDir, { log = () => {} } = {}) {
  const topR = quietReaddir(entryNodeModulesDir, {
    log,
    consequence:
      'skipping this store entry — treating it as not this corruption signature (every OTHER entry is still scanned)',
  });
  if (topR.code !== 'OK') return [];

  const found = [];
  for (const t of topR.value) {
    const tPath = join(entryNodeModulesDir, t.name);
    const lstR = quietLstat(tPath, {
      log,
      consequence:
        "skipping this item within the entry — treating it as not the entry's own package",
    });
    if (lstR.code !== 'OK') continue; // vanished (ENOENT) or unreadable (OTHER, logged) — skip either way
    const lst = lstR.value;
    if (lst.isSymbolicLink() || !lst.isDirectory()) continue; // a linked dependency, not our own

    if (t.name.startsWith('@')) {
      // Scope namespace directory — the real package is one level deeper.
      const innerR = quietReaddir(tPath, {
        log,
        consequence:
          'skipping this scope namespace within the entry — treating it as not this corruption signature',
      });
      if (innerR.code !== 'OK') continue;
      for (const i of innerR.value) {
        const iPath = join(tPath, i.name);
        const ilstR = quietLstat(iPath, {
          log,
          consequence: "skipping this scoped item — treating it as not the entry's own package",
        });
        if (ilstR.code !== 'OK') continue;
        const ilst = ilstR.value;
        if (ilst.isSymbolicLink() || !ilst.isDirectory()) continue;
        found.push(`${t.name}/${i.name}`);
      }
    } else {
      found.push(t.name);
    }
  }
  return found;
}

// Is `pkgJsonPath` missing — the genuine corruption signature? Review finding [2]: the previous
// `existsSync(pkgJsonPath)` returns `false` on ANY stat error (ENOENT for a truly missing file, but
// ALSO EPERM/EBUSY for an AV/indexer-locked file mid-scan), and the caller read `false` as "corrupt"
// either way — misclassifying a merely-locked-right-now package.json as torn and deleting a GOOD
// tree. Only a true ENOENT counts as missing/corrupt; any other stat error is treated as NOT corrupt
// (conservative: under-healing is recoverable on the next run, deleting a good tree is not). Exported
// with an injectable `_statSync` seam so this safety-critical branch is unit-testable without
// needing to provoke a real EPERM/EBUSY (unreliable to force portably in a test). Routed through
// quietFsOp (finding [5], round 3) — same behavior, no more hand-copied try/catch.
export function isPackageJsonMissing(pkgJsonPath, { log = () => {}, _statSync = statSync } = {}) {
  const r = quietFsOp(() => _statSync(pkgJsonPath), {
    op: 'stat',
    path: pkgJsonPath,
    log,
    // Review finding [3] (round 4): the per-package consequence — distinct from the store-wide and
    // per-entry wording above. This is the ONE call site whose "not corrupt" verdict is the actual
    // healer decision (not just a scan-skip), so it spells out WHY that's the conservative choice.
    consequence:
      'treating this package as NOT corrupt (conservative — under-healing is recoverable on the ' +
      'next run, deleting a good tree is not)',
  });
  if (r.code === 'ENOENT') return true; // genuinely absent — the corruption signature
  return false; // present (OK) or unreadable (OTHER, logged) — both are conservatively "not corrupt"
}

// scanPnpmStore — every entry under `pnpmDir` whose own package directory is present but missing
// `package.json`. Returns `{ entry, entryPath, pkgDir }[]`. An entry with no own directory at all
// (findOwnPackageDirs → []) is not this signature and is skipped, not flagged.
//
// Review finding [5] (delta round): `_entries` lets healPnpmStore hand in a store listing it has
// ALREADY read (for its own `scanned` count) instead of this function re-reading the same directory
// a second time. Defaults to `null` so every existing direct caller (this file's own tests included)
// keeps working unchanged — the injection is purely an optional reuse seam, not a new contract.
export function scanPnpmStore(
  pnpmDir,
  { log = () => {}, _statSync = statSync, _entries = null } = {},
) {
  const corrupt = [];
  const entries = _entries ?? listEntryDirs(pnpmDir, { log });
  for (const entryName of entries) {
    const entryPath = join(pnpmDir, entryName);
    const nmDir = join(entryPath, 'node_modules');
    for (const pkgDir of findOwnPackageDirs(nmDir, { log })) {
      if (isPackageJsonMissing(join(nmDir, pkgDir, 'package.json'), { log, _statSync })) {
        corrupt.push({ entry: entryName, entryPath, pkgDir });
        break; // one condemned own-dir is enough to condemn the whole entry
      }
    }
  }
  return corrupt;
}

// The empty heal-result shape, shared by every call site that reports "nothing to heal" — the
// early no-pnpm-dir return here, healOrSkip's catch fallback, and main()'s ternary default used to
// each hand-copy the same object literal (review finding [6], delta round). A FUNCTION, not a
// shared object constant: `healed` must be a fresh array on every call, never one mutable array
// three call sites could accidentally alias and mutate into each other.
export function emptyHealResult() {
  return { scanned: 0, corrupt: 0, healed: [] };
}

// healPnpmStore — scan + (unless dryRun) delete each corrupt entry's WHOLE top-level store
// directory (pnpm re-materializes it on the next install; the torn own-package dir inside it can
// never be trusted piecemeal). Safe / a no-op when `pnpmDir` doesn't exist. Every delete is
// path-containment-checked against `pnpmDir` first — see isPathContained.
//
// Review finding [8]: the returned `scanned` field used to actually hold `corrupt.length` — a
// reader checking "did it scan anything" against `scanned` misread a perfectly healthy run (0
// corrupt entries out of hundreds scanned) as "scanned nothing". Renamed to the honest `corrupt`,
// and `scanned` now reports the real top-level entry count (cheap — one extra readdirSync, not a
// recursive walk). Nothing consumed the old shape yet (per the review), so this changes freely.
//
// Review finding [5] (delta round): that "one extra readdirSync" is now read exactly ONCE — listed
// here, then handed into scanPnpmStore via `_entries` instead of scanPnpmStore listing the same
// directory again internally.
export function healPnpmStore(pnpmDir, { dryRun = false, log = () => {} } = {}) {
  const pnpmDirAbs = resolve(pnpmDir);
  if (!existsSync(pnpmDirAbs)) return emptyHealResult();
  const entries = listEntryDirs(pnpmDirAbs, { log });
  const corrupt = scanPnpmStore(pnpmDirAbs, { log, _entries: entries });
  const healed = [];
  for (const c of corrupt) {
    if (!isPathContained(pnpmDirAbs, c.entryPath)) {
      log(`install-main: REFUSING to touch ${c.entryPath} — outside ${pnpmDirAbs}`);
      continue;
    }
    log(
      `install-main: ${dryRun ? '[dry] would heal' : 'healing'} corrupt store entry "${c.entry}" ` +
        `(missing ${c.pkgDir}/package.json)`,
    );
    if (!dryRun) {
      try {
        rmSync(c.entryPath, { recursive: true, force: true });
      } catch (e) {
        log(`install-main: failed to remove ${c.entryPath}: ${e.message}`);
        continue;
      }
    }
    healed.push(c.entry);
  }
  return { scanned: entries.length, corrupt: corrupt.length, healed };
}

// Review finding [0]: decide whether healing may run AT ALL, given holdInstallLock's result. Only a
// HELD lock gives exclusivity; a queue-wait timeout means a rival install is live right now (the
// lock only stays taken while its holder lives), so healing here could `rmSync` its in-flight store
// entry. Exported (rather than inlined in main()) so this safety-critical decision is unit-testable.
export function shouldHeal(lock, { log = () => {} } = {}) {
  if (lock?.held) return true;
  log(
    `install-main: SKIPPING the heal — the install lock was NOT held (${lock?.reason ?? 'unknown'}). ` +
      "Healing without exclusivity risks deleting a rival's in-flight store entry. Proceeding " +
      'UNSERIALIZED with pnpm install (fail-open — this must never wedge the install).',
  );
  return false;
}

// Review finding [1]: wraps healPnpmStore so a heal-internal failure (e.g. some unforeseen bug in
// a per-entry guard) can NEVER prevent `pnpm install` from running — that would be strictly worse
// than the bare `pnpm install` this script replaces. Exported with an injectable `_healPnpmStore`
// seam so this safety-net is unit-testable without forcing a real fs error.
export function healOrSkip(pnpmDir, { log = () => {}, _healPnpmStore = healPnpmStore } = {}) {
  try {
    return _healPnpmStore(pnpmDir, { dryRun: false, log });
  } catch (e) {
    log(
      `install-main: heal step failed unexpectedly (${e?.code ?? e?.message}) — skipping the heal ` +
        'and proceeding to pnpm install regardless.',
    );
    return emptyHealResult();
  }
}

// postInstallVerify — re-scan the store AFTER `pnpm install` reported success (plan 2198). The
// 2026-07-21 recurrence showed a completed heal+install is not proof the store is healthy at the
// moment this process exits: the same ~26 entries (plus the whole root `.bin`) were torn again
// within minutes, four times in one morning, and the gates that die on it ('lint-staged is not
// recognized') give no timestamped record of what the store looked like when. This verify closes
// the loop: scan once more, and also flag a missing/empty root `.bin` when the root manifest
// declares dependencies (the observed gate deaths were `.bin` wipes, which the entry-level
// signature cannot see — pnpm re-links `.bin` on any completed install, so post-install emptiness
// is suspect). `binEmpty` is a warn/retry signal only, never a hard failure: a manifest whose
// dependencies expose no bins legitimately has no `.bin` dir, and that must not fail a sibling
// project's install (only corrupt ENTRIES escalate the exit code — see main()).
export function postInstallVerify(root, { log = () => {}, _statSync = statSync } = {}) {
  const pnpmDir = join(root, 'node_modules', '.pnpm');
  // No existsSync guard (review finding [7]): scanPnpmStore's own listEntryDirs already treats a
  // missing pnpmDir as the empty scan via its ENOENT branch.
  const corrupt = scanPnpmStore(pnpmDir, { log, _statSync });
  let binEmpty = false;
  const pkgJson = join(root, 'package.json');
  const binDir = join(root, 'node_modules', '.bin');
  try {
    // A real checkout root after a completed install has a readable
    // package.json in every real case; any parse/read error just means "cannot judge
    // .bin" — the catch below skips the check.
    const manifest = JSON.parse(readFileSync(pkgJson, 'utf8'));
    const hasDeps =
      Object.keys(manifest.dependencies ?? {}).length > 0 ||
      Object.keys(manifest.devDependencies ?? {}).length > 0;
    if (hasDeps) {
      const r = quietReaddir(binDir, {
        log,
        consequence:
          'treating root .bin as SUSPECT (retry-worthy) — an unreadable .bin right after an ' +
          'install is closer to the torn signature than to health',
      });
      // Review finding [1]: an OTHER (EPERM/EBUSY) read is SUSPECT here, not clean — unlike the
      // healer's per-entry predicate (where "not proven corrupt" avoids deleting a good tree),
      // binEmpty only ever triggers a warn/one-retry, so the safe default inverts: anything
      // short of a successful non-empty read counts.
      binEmpty = r.code !== 'OK' || r.value.length === 0;
    }
  } catch {
    /* no manifest / unparsable — nothing to judge .bin against */
  }
  return { corrupt, binEmpty };
}

// appendHealJournal — one JSONL line per heal/verify event, at <root>/.scratch/
// install-main-heals.jsonl (plan 2198). The four-heal morning that motivated this had NO
// machine-readable trace: heal output went to the invoking session's stderr and died with it, so
// reconstructing "when did each tear happen, what exactly was torn" took transcript archaeology.
// Routed through coord-metrics' shared appendJsonl (review finding [3] — this was becoming the
// 4th hand-rolled mkdir+append+swallow copy), with a size cap (finding [11]): rotates once to
// `.1` past 512KB, so the journal can never grow unbounded on the long-lived main checkout.
// Best-effort — a journal failure must never affect the install (log + continue).
export const HEAL_JOURNAL_MAX_BYTES = 512 * 1024;
export function appendHealJournal(root, record, { log = () => {} } = {}) {
  const ok = appendJsonl(join(root, '.scratch', 'install-main-heals.jsonl'), record, {
    maxBytes: HEAL_JOURNAL_MAX_BYTES,
  });
  if (!ok) log('install-main: could not write heal journal — continuing.');
  return ok;
}

// readHealJournal — best-effort parse of the journal above (for the repeat-notice below), the
// rotated `.1` INCLUDED (review round 1: rotation would otherwise reset the recurrence count to
// zero at exactly the moment the journal proves the condition is long-lived). Line parsing is
// coord-metrics' tolerant JSONL parser — the same one appendJsonl's other consumers use — not a
// third hand-rolled copy. Unreadable file → skipped, never thrown: journaling must not affect
// the install.
export function readHealJournal(root, { _read = readFileSync } = {}) {
  const path = join(root, '.scratch', 'install-main-heals.jsonl');
  const readOne = (p) => {
    try {
      return parseLandPrepMetrics(_read(p, 'utf8'));
    } catch {
      return [];
    }
  };
  return [...readOne(`${path}.1`), ...readOne(path)];
}

// repeatHealNotice (plan 2401 task 5) — the journal silently recorded 80 byte-identical
// 18-entry heals over 11 days before anyone noticed the pattern; each session saw only its own
// "healed 18 entries" line and moved on. When the set just healed matches prior journal
// records, SAY SO, so the next reader gets the recurrence (and the root cause) without
// re-deriving the whole picture. Messaging only — heal/verify semantics untouched (the plan's
// explicit carve-out from 2365's non-goal). Returns the notice string, or null when the heal is
// genuinely new. Set equality is order-insensitive (sorted join), and a record's healed set is
// its pre-install heal UNION its retry-round heal (review round 1: a tear caught only by the
// post-install verify lands in `retryHealed`, and comparing `healed` alone would miss it on both
// sides of the comparison).
export function healedSetOf(record) {
  const a = Array.isArray(record?.healed) ? record.healed : [];
  const b = Array.isArray(record?.retryHealed) ? record.retryHealed : [];
  return [...a, ...b];
}
export function repeatHealNotice(records, healedNow) {
  if (!Array.isArray(healedNow) || healedNow.length === 0) return null;
  const key = (arr) => [...new Set(arr)].sort().join('\n');
  const nowKey = key(healedNow);
  const prior = (records ?? []).filter((r) => {
    const s = healedSetOf(r);
    return s.length > 0 && key(s) === nowKey;
  });
  if (prior.length === 0) return null;
  const firstTs = prior[0]?.ts ?? 'unknown';
  return (
    `install-main: heal #${prior.length + 1} of the IDENTICAL ${healedNow.length}-entry set since ${firstTs} — ` +
    `recurring condition, not a one-off. Root cause + fix: plan 2401 (done-worktree's finish-worktree ` +
    `node_modules junction was deleted THROUGH by \`git worktree remove --force\`; fixed by unlinking the ` +
    `junction before teardown). A recurrence AFTER that fix landed means a second trigger — investigate, ` +
    `don't just re-heal.`
  );
}

// installVerifyRetry — the plan-2198 install→verify→heal→retry→escalate orchestration, EXPORTED
// with injectable seams (review finding [9]: this file's own pattern — shouldHeal/healOrSkip are
// exported precisely so safety-critical decisions are unit-testable without spawning a real pnpm;
// the state machine that decides a loud exit 3 deserves the same). Contract:
//   - run the install; when it succeeds under held exclusivity, verify the store;
//   - a failed verify triggers ONE heal+reinstall round (the lock is held for as long as this
//     process lives, so a long retry can no longer be reaped mid-write — plan 6109 deleted the
//     old stale-window skip with the age reaper it guarded against);
//   - entries still corrupt after the retry → exit 3. `.bin` emptiness alone never escalates.
// Returns { code, error, retried, retryHealed, verify }; `retryHealed` is the retry round's healed
// list (review finding [0]: it was being discarded, which dropped exactly the diagnostic data the
// journal exists to capture).
export async function installVerifyRetry({
  root,
  pnpmDir,
  healAllowed,
  log = () => {},
  runInstall,
  _verify = postInstallVerify,
  _heal = healOrSkip,
}) {
  let { code, error } = await runInstall();
  let retried = false;
  let retryHealed = [];
  let verify = null;
  if (healAllowed && !error && code === 0) {
    verify = _verify(root, { log });
    if (verify.corrupt.length > 0 || verify.binEmpty) {
      log(
        `install-main: POST-INSTALL VERIFY FAILED (${verify.corrupt.length} corrupt entr` +
          `${verify.corrupt.length === 1 ? 'y' : 'ies'}${verify.binEmpty ? ', root .bin missing/empty/unreadable' : ''}) ` +
          `after a successful pnpm install — healing and retrying ONCE.`,
      );
      retryHealed = _heal(pnpmDir, { log }).healed;
      retried = true;
      ({ code, error } = await runInstall());
      if (!error && code === 0) {
        verify = _verify(root, { log });
        if (verify.corrupt.length > 0) {
          // Two heal+install rounds could not produce a healthy store: something is actively
          // re-tearing it (or the store source is bad). A silent exit-0 here is exactly the
          // false "healed" signal plan 2198 diagnosed — fail LOUDLY instead.
          log(
            `install-main: STORE STILL CORRUPT AFTER RETRY (${verify.corrupt
              .map((c) => c.entry)
              .join(', ')}) — failing loudly (exit 3). See .scratch/install-main-heals.jsonl.`,
          );
          code = 3;
        } else if (verify.binEmpty) {
          log(
            'install-main: root .bin still missing/empty after retry — gates that shell out to ' +
              'dev bins may fail; not escalating (a manifest with no bin-exposing deps is legitimate).',
          );
        }
      }
    }
  }
  return { code, error, retried, retryHealed, verify };
}

// --- CLI ---------------------------------------------------------------------

// The real pnpm spawn: resolvePnpm's file + args only — spawnWithTreeKill wraps the win32 .cmd
// shim itself and refuses `shell` (plan 5383). Never `--ignore-scripts`: this is a real, full
// install (husky and the merge drivers are wired by `prepare`).
function spawnPnpmInstall(extraInstallArgs, { cwd }) {
  const pnpm = resolvePnpm(['install', ...extraInstallArgs]);
  return spawnWithTreeKill(pnpm.file, pnpm.args, { cwd, stdio: 'inherit' });
}

// mainCore(argv, deps) — the whole run, every outside effect injectable (docs/runbooks/
// writing-tests.md § Environment as a parameter): `root` (default: `resolveRoot()`, i.e.
// resolveInstallRoot),
// `platform`, `lock` (extra holdInstallLock options: clock, poll, timeout, name), `spawnInstall`
// (returns a ChildProcess-like), `stopTree`, `signals` (the emitter SIGINT/SIGTERM arrive on) and
// `exit`. Returns the exit code; never sets process.exitCode itself.
async function mainCore(argv, deps) {
  const {
    log = (m) => console.error(m),
    out = (m) => console.log(m),
    platform = process.platform,
    lock: lockOpts = {},
    spawnInstall = spawnPnpmInstall,
    stopTree = stopInstallTree,
    signals = process,
    exit = (c) => process.exit(c),
    resolveRoot = resolveInstallRoot,
  } = deps;
  const sepIdx = argv.indexOf('--');
  const ownArgv = sepIdx === -1 ? argv : argv.slice(0, sepIdx);
  const extraInstallArgs = sepIdx === -1 ? [] : argv.slice(sepIdx + 1);

  // Review finding [1] (round 3): every INTENTIONAL / caller-config error (an unknown flag such as
  // the retired `--root`, a script that is not inside a git checkout) is decided in this ONE block,
  // before any real work starts, and prints ONE clean line. The outer catch in main() is then
  // reached only by genuinely UNEXPECTED exceptions and prints the full stack for those.
  let root, dry, json;
  try {
    const { flags } = parseFlags(ownArgv, ARG_SPEC);
    dry = flags.dry === true;
    json = flags.json === true;
    root = deps.root ?? resolveRoot();
  } catch (e) {
    log(e.message.startsWith('install-main:') ? e.message : `install-main: ${e.message}`);
    return 1;
  }
  const startedAt = new Date().toISOString(); // plan 6579: the journal record's start time
  const pnpmDir = join(root, 'node_modules', '.pnpm');

  if (dry) {
    log(`install-main: [dry] install root ${root}`);
    const result = healPnpmStore(pnpmDir, { dryRun: true, log });
    if (json) out(JSON.stringify({ root, dry: true, ...result }));
    return 0;
  }

  // The signal path: kill the pnpm tree and wait for its confirmed death BEFORE exiting, because
  // only this process's exit frees the lock (see stopInstallTree). Registered before the lock wait
  // so a Ctrl+C while queued still exits promptly (no child yet: nothing to stop).
  let child = null;
  let stopping = false;
  const onSignal = async (sig) => {
    if (stopping) return;
    stopping = true;
    await stopTree(child, { platform, log });
    exit(sig === 'SIGINT' ? 130 : 143);
  };
  signals.on('SIGINT', onSignal);
  signals.on('SIGTERM', onSignal);

  let lock = null;
  try {
    lock = await holdInstallLock({ root, platform, log, ...lockOpts });

    // See shouldHeal / healOrSkip above (findings [0] / [1]): heal only under a held lock, and a
    // heal-internal failure can never prevent the install itself.
    const healAllowed = shouldHeal(lock, { log });
    const healResult = healAllowed ? healOrSkip(pnpmDir, { log }) : emptyHealResult();
    if (healResult.healed.length > 0) {
      log(
        `install-main: healed ${healResult.healed.length} corrupt store entr${healResult.healed.length === 1 ? 'y' : 'ies'}.`,
      );
    }

    // Post-install verify + ONE retry (plan 2198) run only under held exclusivity (healAllowed):
    // without the lock a rival's in-flight import legitimately looks torn mid-flight, and deleting
    // its entries here would BE the corruption this script exists to stop.
    const { code, error, retried, retryHealed, verify } = await installVerifyRetry({
      root,
      pnpmDir,
      healAllowed,
      log,
      runInstall: async () => {
        child = spawnInstall(extraInstallArgs, { cwd: root });
        return waitForExit(child);
      },
    });

    let exitCode;
    if (error) {
      log(`install-main: pnpm install failed to start: ${error.message}`);
      exitCode = 1;
    } else {
      exitCode = code ?? 1;
    }
    // Journal EVERY finished non-dry run (plan 6579), so a quiet stretch on MAIN is evidence: the
    // record's `kind` is 'heal' when the run was eventful (a heal, a retry, or a verify finding),
    // 'run' when it was clean (the install exited 0 AND the post-install verify ran and found the
    // store whole), and 'unverified' otherwise (a failed install, or no held lock so no verify):
    // a quiet stretch counts only 'run' records (plan 6579 review round 1). A failed install is
    // 'unverified' even after a heal or a retry (plan 6940; the heal facts stay in the record's
    // `healed` fields). Old records have no `kind` and all read as heals.
    const eventful =
      healResult.healed.length > 0 || retried || (verify && verify.corrupt.length > 0);
    const journalKind =
      exitCode !== 0 ? 'unverified' : eventful ? 'heal' : verify ? 'run' : 'unverified';
    if (eventful) {
      // plan 2401: surface an identical-set re-heal as the recurring condition it is (read the
      // prior records BEFORE appending this run's own, so the count excludes it; this run's set
      // is the pre-install heal UNION the retry-round heal — see healedSetOf).
      const healedThisRun = healedSetOf({ healed: healResult.healed, retryHealed });
      if (healedThisRun.length > 0) {
        const notice = repeatHealNotice(readHealJournal(root), healedThisRun);
        if (notice) log(notice);
      }
    }
    // The return value stays unused: a journal failure never changes the exit code or the output.
    appendHealJournal(
      root,
      {
        kind: journalKind,
        startedAt,
        lock: lock.held ? 'held' : lock.reason,
        healedCount: healResult.healed.length,
        root,
        pid: process.pid,
        ppid: process.ppid,
        healed: healResult.healed,
        retried,
        retryHealed,
        verifyCorrupt: verify ? verify.corrupt.map((c) => c.entry) : null,
        verifyBinEmpty: verify ? verify.binEmpty : null,
        installExitCode: code ?? null,
      },
      { log },
    );
    if (json) {
      out(
        JSON.stringify({
          root,
          dry: false,
          ...healResult,
          installExitCode: code,
          retried,
          retryHealed,
          lock: lock.held ? 'held' : lock.reason,
        }),
      );
    }
    return exitCode;
  } finally {
    // A signal mid-run leaves the release to the exit itself (stopInstallTree first).
    if (!stopping) lock?.release?.();
    signals.removeListener('SIGINT', onSignal);
    signals.removeListener('SIGTERM', onSignal);
  }
}

// The exported entry point carries the unexpected-error contract (full stack, exit 1; see the
// inline-catch note inside mainCore), so the root path-compat shim reproduces it exactly. Returns
// the exit code (the shim assigns it to process.exitCode).
export async function main(argv = process.argv.slice(2), deps = {}) {
  try {
    return await mainCore(argv, deps);
  } catch (e) {
    // Review finding [1] (round 3): reached ONLY by genuinely UNEXPECTED exceptions (a bug deep in
    // the heal/lock/spawn path). Print the FULL stack: an unanticipated TypeError has only this one
    // diagnostic trace.
    (deps.log ?? ((m) => console.error(m)))(`install-main: unexpected error — ${e?.stack ?? e}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
