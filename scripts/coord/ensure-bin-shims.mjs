#!/usr/bin/env node
// scripts/ensure-bin-shims.mjs — reader-side `.bin` shim preflight (plan 1874, the plan-1869
// READER axis).
//
// WHY: every `pnpm install` — even a no-op — rewrites ALL of `node_modules/.bin`'s shims in
// place, so a gate that shells out to a shim mid-rewrite dies "not recognized" even when exactly
// one, perfectly legitimate install is running. This helper turns that raw death into a clear
// verdict: a reader that finds a shim missing (1) absorbs a short rewrite window with backoff
// re-probes; (2) only when the shim is STILL missing does it fail — deterministically, with the
// one-line heal (the fold of plan 1881 step 3: three sessions re-derived "run install-main.mjs"
// from the raw "not recognized" on 2026-07-15).
//
// No install-lock wait (plan 6109). It used to wait on the install lock keyed by the root it was
// given, but its one remaining caller (the print-only `eslint-frontend` push step) passes a
// worktree's `frontend/`, a root no install ever locks (worktree installs are lock-free by design),
// so the wait could never fire. The install lock now lives inside install-main.mjs.
//
// FAIL-OPEN CONTRACT (the test-queue.mjs FAIL-OPEN INVARIANT, restated for this seat): this
// machinery may never wedge a commit or push.
//   - exit 0  — shims present (possibly after a backoff re-probe).
//   - exit 2  — DELIBERATE block: shim(s) persistently missing, backoff exhausted. The heal line
//               has been printed. Strictly better than the raw "not recognized" death the gate
//               would die seconds later anyway.
//   - anything else (crash, bad flag) — callers treat as fail-open and proceed.
// Call sites therefore branch ONLY on exit 2.
//
// Usage: node scripts/ensure-bin-shims.mjs <shim...> [--root <path>]
// Test seam: ENSURE_BIN_BACKOFFS_MS ("250 750" default).

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sleepSync } from './coord-git.mjs';
// The ONE main-vs-worktree discriminator (git-based, absolute-git-dir vs git-common-dir) — review
// finding: this file briefly carried its own weaker `.git`-is-a-directory heuristic under the same
// name, which would silently drift from the canonical check. Canonical never throws (errs → true,
// i.e. toward the install-main advice) and is only reached on the rare heal-line path.
import { isMainCheckout } from './check-coordination-branch.mjs';

export const EXIT_TEAR = 2;
const DEFAULT_BACKOFFS_MS = [250, 750];

// pnpm on Windows writes `<name>`, `<name>.CMD`, `<name>.ps1` side by side; POSIX just `<name>`.
// A shim counts as PRESENT when any form exists — the observed failure signature (the in-place
// rewrite / the wipe) removes all forms together, so probing "any" never false-passes a real tear.
export function shimPresent(root, name) {
  const bin = join(root, 'node_modules', '.bin');
  return ['', '.cmd', '.CMD', '.ps1'].some((ext) => existsSync(join(bin, `${name}${ext}`)));
}

export function missingShims(root, names) {
  return names.filter((n) => !shimPresent(root, n));
}

export function healLine(root, missing, _isMainCheckout = isMainCheckout) {
  const list = missing.join(', ');
  return _isMainCheckout(root)
    ? `ensure-bin-shims: node_modules/.bin is missing [${list}] with NO install running — torn store. ` +
        `Heal: \`node scripts/install-main.mjs\` (>=600s timeout; NEVER a bare \`pnpm install\` on the ` +
        `main checkout, and never --no-verify). Full rule: docs/coord/worktrees.md § The install lock.`
    : `ensure-bin-shims: node_modules/.bin is missing [${list}] — this worktree has no (or a torn) ` +
        `node_modules. Heal: \`pnpm install\` in this worktree (lock-free; >=600s timeout).`;
}

// Core decision loop, dependency-injected for tests. Returns the process exit code.
export function ensureShims({
  root,
  names,
  backoffsMs = DEFAULT_BACKOFFS_MS,
  log = (m) => console.error(m),
  _sleep = sleepSync,
}) {
  let missing = missingShims(root, names);
  if (missing.length === 0) return 0;

  // Absorb a short rewrite window with backoff re-probes, then decide. Defensive finite
  // clamp (review finding): sleepSync rides Atomics.wait, where a NaN timeout coerces to
  // +Infinity — a single malformed backoff must degrade to a 0ms probe, never an eternal hang
  // (the FAIL-OPEN contract outranks surfacing a caller bug here; parseBackoffs already rejects
  // malformed CLI/env input loudly before this is ever reached from the CLI).
  for (const ms of backoffsMs) {
    _sleep(Number.isFinite(ms) && ms >= 0 ? ms : 0);
    missing = missingShims(root, names);
    if (missing.length === 0) return 0;
  }
  log(healLine(root, missing));
  return EXIT_TEAR;
}

// Parse ENSURE_BIN_BACKOFFS_MS ("250 750"-style). A malformed token (NaN / negative) is a caller
// bug that must surface loudly (exit 1 = fail-open for hook callers, which branch only on exit 2)
// — never reach sleepSync, whose Atomics.wait coerces a NaN timeout to +Infinity (review finding:
// the unvalidated parse turned a typo'd backoff into an unkillable hook hang).
export function parseBackoffs(env) {
  if (!env) return DEFAULT_BACKOFFS_MS;
  const parsed = env.split(/\s+/).filter(Boolean).map(Number);
  if (parsed.length === 0 || parsed.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new Error(`bad ENSURE_BIN_BACKOFFS_MS "${env}" — space-separated non-negative ms only`);
  }
  return parsed;
}

export function main(args = process.argv.slice(2)) {
  const names = [];
  let root = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--root') {
      // A flag value is never empty and never starts with '--': `--root --x eslint` or an empty
      // `--root "$DIR"` must fail loudly (exit 1, the fail-open path for callers), never probe the
      // wrong tree and exit 2.
      root = args[++i];
      if (!root?.trim() || root.startsWith('--')) throw new Error('--root needs a path');
    } else if (a.startsWith('--')) throw new Error(`unknown flag ${a}`);
    else names.push(a);
  }
  if (names.length === 0) throw new Error('no shim names given');
  const backoffsMs = parseBackoffs(process.env.ENSURE_BIN_BACKOFFS_MS);
  return ensureShims({ root: resolve(root ?? '.'), names, backoffsMs });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(main());
  } catch (e) {
    // A crash is the fail-open path for hook callers (they only block on EXIT_TEAR) — but say why.
    console.error('ensure-bin-shims:', e.message);
    process.exit(1);
  }
}
