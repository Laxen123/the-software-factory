#!/usr/bin/env node
// Cloud boot checks retain the host/account opt-in, engine and shallow-history checks.
// Checkout repair uses the same lossless detached ff-only mirror updater as local MAIN.
// A local-only commit, named non-master branch or loose edit is reported and retained.
import { healMasterSync } from './heal-main.mjs';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkNodeEngines, readNodeEngines } from './assert-node-engines.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';
// plan 2058: THE canonical `git worktree list --porcelain` parser (also used by
// land-lib.mjs) — zero-dependency, safe to import before `pnpm install`.
import { parseWorktreePorcelain } from './worktree-porcelain.mjs';
import { PLANS_REF } from './coord-refs.mjs';
// plan 6578: how this box's setup script went, printed first by the command line only (never by main()).
import { main as printSetupStatus } from './cloud-setup-status.mjs';
// plan 6545: one retry of a fetch that lost a ref-lock clash with another fetch in the box.
import { fetchRetryingRefClash, isFetchClash } from './git-fetch-retry.mjs';
// The clash classifiers match English git text, so every fetch they judge runs under the C locale.
const C_LOCALE = { LC_ALL: 'C', LANG: 'C' };
const CLASH_CAUSE = 'a fetch lost a ref-lock clash with another fetch in this box';

export const OPT_IN_FLAG = '--yes-discard-local-master';
// Guard 2's positive signal: present in every cloud sandbox env (usage-broadcast.mjs
// already keys each firing off it), absent in a plain local shell.
export const CLOUD_SIGNAL_ENV = 'CLAUDE_CODE_ACCOUNT_UUID';

// Guard 3's operator-LOCAL-machine hostname list — a backstop on top of guard 2's
// default-deny. Plan 4071 D4: this used to be a hardcoded LOCAL_HOST_DENYLIST literal
// here; it now lives in coord.config.json's `localHostDenylist[]` (the same key
// landing-queue-board.mjs's originLabel reads for the identical local/cloud judgment).
// Read DIRECTLY here, never via coord-config.mjs's loadCoordConfig (this file may import
// repo-local scripts/coord/ modules that need no installed package, as heal-main.mjs and
// coord-git.mjs already load; it must keep working before `pnpm install`, ahead of any
// assumption the checkout is trustworthy — exactly the state this script exists to repair). A missing file, unreadable JSON, or a non-array field all
// degrade to `[]`: a config-read failure must narrow toward MORE refusal-safe (guard 2
// alone still applies), never crash the caller into "no guard at all".
// Entries are TRIMMED and UPPERCASED here (plan 4071 review round 1, extended round 2 key
// 94827c) — hostnames are case-insensitive, and the comparison below uppercases the HOST
// side (`String(host).toUpperCase()`), so a config entry typed in any other case must be
// normalized at THIS seam or it silently never matches and the local-machine refusal is
// skipped. Round 1 added the uppercase step but not a trim: a config entry with stray
// whitespace (`" BUILD-HOST-01"`, a paste artifact) still failed to match after
// uppercasing alone, since the host side never carries that whitespace — trimming closes
// that gap. An entry that is empty AFTER trimming is DROPPED rather than kept as `''`,
// which would otherwise not match any real host but is worth pruning outright so a
// malformed row (e.g. `["", "  "]`) can never silently expand to "matches nothing" in a
// way that looks like a working denylist. coord-config.mjs's own independent parse of this
// same key (for landing-queue-board.mjs / in-progress-board.mjs) normalizes it the same
// way — this file cannot share that code (see the no-coord-config-import rule above), so
// the normalization is duplicated deliberately, once per reader, not routed around.
// Review round 3 (4071, key 30957d): a NON-STRING entry (e.g. `[123]`) used to be silently
// filtered out rather than rejected, so a malformed config like that collapsed to `[]` --
// which, paired with guard 2's cloud signal plus the destructive opt-in, let the
// local-master discard guard skip guard 3's refusal entirely on the operator's own machine.
// A blank/whitespace-only entry stays a silent drop after trimming (that is paste noise,
// not a type error), but a non-string element is a config-authoring bug and must fail LOUD
// -- it throws a plain Error here rather than degrading to `[]` like the catch block below,
// which stays reserved for the "file itself is missing/unreadable/malformed" case.
function readLocalHostDenylist(dir) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(join(dir, 'coord.config.json'), 'utf8'));
  } catch {
    return [];
  }
  const list = raw && raw.localHostDenylist;
  if (!Array.isArray(list)) return [];
  for (const h of list) {
    if (typeof h !== 'string') {
      throw new Error(
        `coord.config.json: localHostDenylist has a non-string entry (${JSON.stringify(h)}) -- ` +
          `every entry must be a hostname string`,
      );
    }
  }
  return list.map((h) => h.trim().toUpperCase()).filter((h) => h !== '');
}
// The first repair step (plan 8375): one fresh download of master's whole history. A client that
// says it is shallow makes GitHub list every object by hand: 139 s and over 150 s for
// --deepen=16000 on 2026-12-22, past the round limit below, so six drain runs ended with nothing
// claimed. A client that asks for everything is served from ready-made packs: 46 s and 59 s the
// same day, 219 MiB, 184k commits. The deepen rounds below stay as the fallback.
// The limit: 56.2 s measured on a full-egress cloud container on 2026-12-22 (plan 8375 § Cloud
// measurement). 300 s is about five times that and leaves 240 s of the total budget to the rounds.
export const FULL_FETCH_TIMEOUT_MS = 300_000;
// A private ref, so this fetch never races the box's other fetches for origin/master (plan 6545).
const FULL_HISTORY_REF = 'refs/cloud-preflight/full-history';
// Shallow-clone repair bounds (plan 4189, cumulative-deepen; plan 3274 original).
// Measured 2026-08-28: this repo's full history is ~703k objects / ~520 MiB over ~84k
// commits, and at the ~1.5 MiB/s cloud-egress rate observed the same day that is ~350s of
// pure transfer plus server-side counting — too large for any single bounded
// `git fetch --unshallow` call, which is why the repair now runs as rounds instead of one
// all-or-nothing fetch:
//   - DEEPEN_ROUND_TIMEOUT_MS bounds EACH round's `git fetch --deepen=<n>` (or the
//     closer's `--unshallow`) call — a wedged network/proxy fails that one round loud
//     instead of hanging the whole firing.
//   - DEEPEN_TOTAL_BUDGET_MS bounds the WHOLE repair loop across all rounds; a healthy
//     ~350s transfer fits in one run, a slower path finishes across a rerun (S5: budget
//     exhaustion after real progress is reported PARTIAL, not a dead end — progress is
//     kept in `.git/shallow` and a rerun in the same container picks up from there).
//   - DEEPEN_START is the first round's `--deepen=<n>` depth (commits); it DOUBLES after
//     every round that completes and moves the boundary, capped at DEEPEN_MAX. A round
//     that TIMES OUT instead halves its depth (floor DEEPEN_FLOOR) and retries; a timeout
//     AT the floor aborts as wedged rather than retrying forever.
// Each round (and the closer) fetches master ONLY, via ORIGIN_MASTER_REFSPEC below — never
// the configured `remote.origin.fetch`, whose wildcard pulled every origin head into every
// round — and filtered by REPAIR_FILTER (plan 4221). Measured 2026-09-26 on a cloud-shaped
// clone of GitHub: master's full history is ~1.8 GiB unfiltered but ~78 MiB / ~108k commits
// with blob:none (49s), hence the larger START/MAX below. Never `tree:0`: path-limited
// `git log` then timed out at 300s.
// DEEPEN_TOTAL_BUDGET_MS is overridable per-run (tests use a sub-second value; a
// genuinely slow environment can raise it) via the env var below — read through the same
// injectable `env` param guard 2 already uses, never bare `process.env`. The env var's
// NAME is unchanged from the original single-call design (plan 3274) — only its MEANING
// changed, from "bound the one --unshallow call" to "bound the whole repair loop" — so no
// existing caller or documented override string breaks.
export const DEEPEN_ROUND_TIMEOUT_MS = 150_000; // 2.5 minutes per round
export const DEEPEN_TOTAL_BUDGET_MS = 540_000; // 9 minutes total, across all rounds
export const DEEPEN_START = 16_000; // first round's --deepen=<n> depth, in commits
export const DEEPEN_MAX = 64_000; // per-round depth cap after doubling
export const DEEPEN_FLOOR = 250; // per-round depth floor after halving on timeout
export const UNSHALLOW_TIMEOUT_ENV = 'CLOUD_CHECKOUT_UNSHALLOW_TIMEOUT_MS';
// The refspec every history-repair fetch names (plan 4221).
export const ORIGIN_MASTER_REFSPEC = '+refs/heads/master:refs/remotes/origin/master';
// The partial-clone filter every repair fetch passes (plan 4221): commits and trees only,
// blobs on demand — enough for merge-base and path-limited `git log`.
export const REPAIR_FILTER = 'blob:none';
const HYDRATE_TIMEOUT_ENV = 'CLOUD_CHECKOUT_HYDRATE_TIMEOUT_MS';
const HYDRATE_TOTAL_BUDGET_MS = 120_000;
const HYDRATE_CHUNK_TIMEOUT_MS = 30_000;
const HYDRATE_CHUNK_SIZE = 2_000;

const TAG = 'cloud-checkout-preflight';

// Linux-only liveness reader (this code only runs in cloud Linux containers): true when any
// /proc/<pid>/comm is exactly `git`. Anything unreadable, or a non-Linux platform, answers
// TRUE ("a git may be alive") so the lock is left alone — the conservative direction.
export function gitProcessAlive({ platform = process.platform, procDir = '/proc' } = {}) {
  if (platform !== 'linux') return true;
  try {
    for (const pid of readdirSync(procDir)) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        if (readFileSync(join(procDir, pid, 'comm'), 'utf8').trim() === 'git') return true;
      } catch {
        // process exited between readdir and read — not a git we can see
      }
    }
    return false;
  } catch {
    return true;
  }
}

// Clear a provably stale `<gitdir>/shallow.lock` (left by a killed git in a cached container;
// it aborts the next `git fetch --deepen`, session cse_01Ar9jCj3TnPFopj7Msra4Hi 2026-10-08).
// Stale = the lock exists AND no `git` process is alive. A live git keeps the lock and the
// fetch fails loud as before. Callers invoke this only AFTER the four disposability guards.
// Returns true when a lock was removed. All effects are injectable seams.
export function clearStaleShallowLock({
  gitDir,
  exists = existsSync,
  unlink = unlinkSync,
  gitAlive = gitProcessAlive,
  log = () => {},
}) {
  const lock = join(gitDir, 'shallow.lock');
  if (!exists(lock)) return false;
  if (gitAlive()) return false;
  try {
    unlink(lock);
  } catch {
    return false;
  }
  log('cleared stale .git/shallow.lock (no live git process)');
  return true;
}

export function main({
  argv = process.argv.slice(2),
  dir = process.cwd(),
  host = hostname(),
  nodeVersion = process.versions.node,
  enginesRange = readNodeEngines(dir),
  env = process.env,
  // plan 4071 D4: injectable so a test can supply a fixture list without a coord.config.json
  // on disk — defaults to a direct read of `dir`'s own coord.config.json (see
  // readLocalHostDenylist's header for why that read is inlined rather than routed through
  // coord-config.mjs).
  localHostDenylist,
  // plan 4189 S1: the ONE injectable seam for the shallow-clone repair loop below — a
  // function `(depthOrUnshallow, { timeoutMs }) => void` that either runs
  // `git fetch --deepen=<depthOrUnshallow>` (a number) or, for the closer,
  // `git fetch --unshallow` (the literal string `'unshallow'`), and throws the same
  // `ETIMEDOUT`-coded error `execFileSync`'s own `timeout` option throws on a kill. Left
  // undefined, the default below runs the real fetch through the same `runGit` closure
  // every other git call in this file uses. Shallow-state and progress reads (is this
  // still shallow; did `.git/shallow` change) are NEVER routed through this seam — they
  // stay on the real `git` closure / a direct read of `.git/shallow`, so a test injecting
  // a fake fetch still exercises the real detection logic.
  deepenFetch,
  // plan 8375: the full-history fetch that runs before the rounds, `({ timeoutMs }) => void`;
  // it must leave master's tip at FULL_HISTORY_REF.
  fullFetch,
  // Object-fetch seam: (oids, { timeoutMs }) => void; detection stays on real git.
  hydrateFetch,
  // Ref-fetch seam: (refspec, { timeoutMs }) => void; shares the hydration budget.
  hydrateRefFetch,
  // plan 4189: the injectable clock the repair loop's TOTAL-budget bookkeeping reads —
  // never a real timer a test would have to wait on (vetapp CLAUDE.md's ambient-load-state
  // rule). Defaults to the real wall clock.
  now = Date.now,
  // plan 6545: the wait before the one ref-clash retry; injectable so a test never really waits.
  sleep,
  // plan 4808: seams for the stale shallow.lock clear (fs exists/unlink + liveness reader).
  shallowLockSeams = {},
} = {}) {
  const engines = checkNodeEngines({ nodeVersion, enginesRange });
  console.log(engines.message);
  if (!engines.ok) return 1;
  localHostDenylist ??= readLocalHostDenylist(dir);
  const log = (m) => console.log(`${TAG}: ${m}`);
  const err = (m) => console.error(`${TAG}: ${m}`);
  // One shared runner so the two named helpers below (and the timed unshallow call
  // further down) cannot drift. The child env is process.env-based, NOT the injectable
  // `env` param — that param is a guard-signal input (CLOUD_SIGNAL_ENV) and may
  // legitimately be a narrow object (the test harness's is), which must never strip
  // PATH/credentials from a spawned git. `extraOpts` is a plain execFileSync-options
  // passthrough (e.g. `{ timeout, killSignal }`) — never `encoding`/`env`, which this
  // runner already owns. plan 4135: `gitRepoIsolatedEnv()` drops only the ambient
  // repo-selector vars (GIT_DIR/GIT_WORK_TREE/…) so the explicit `-C dir` above can't be
  // silently overridden — NOT `gitIsolatedEnv()`, whose blanket `GIT_*` strip would also
  // take down transport/credential vars a real network fetch needs.
  const runGit =
    (extraEnv, extraOpts) =>
    (...a) =>
      execFileSync('git', ['-C', dir, ...a], {
        encoding: 'utf8',
        env: gitRepoIsolatedEnv(extraEnv || {}),
        ...(extraOpts || {}),
      });
  const git = runGit();

  // ── guards — refuse loudly, mutate nothing ─────────────────────────────────────────
  if (!argv.includes(OPT_IN_FLAG)) {
    err(`REFUSED — missing ${OPT_IN_FLAG}; explicit cloud-preflight opt-in is required.`);
    return 2;
  }
  if (!String(env[CLOUD_SIGNAL_ENV] || '').trim()) {
    err(`REFUSED — no positive cloud-sandbox signal (${CLOUD_SIGNAL_ENV} unset/empty).`);
    err('This checkout is not provably a disposable cloud container. Default-deny: an');
    err('unrecognized machine refuses rather than trusting a hostname blocklist. On a');
    err('local machine use `node scripts/heal-main.mjs` instead.');
    return 2;
  }
  if (localHostDenylist.includes(String(host).toUpperCase())) {
    err(`REFUSED — host "${host}" is a known operator machine (localHostDenylist).`);
    err('On a local machine, local master commits may be real unpushed work: use');
    err('`node scripts/heal-main.mjs` (the sanctioned local recovery path) instead.');
    return 2;
  }
  let worktrees;
  try {
    worktrees = git('worktree', 'list', '--porcelain');
  } catch (e) {
    err(`cannot inspect worktrees: ${e.message}`);
    return 1;
  }
  // Porcelain output is one block per worktree, main checkout first; `prunable`-flagged
  // entries don't count as live (rationale: guard 4 in the header — the single
  // authoritative description).
  const liveLinked = parseWorktreePorcelain(worktrees)
    .slice(1)
    .filter((e) => !e.prunable);
  if (liveLinked.length > 0) {
    err(`REFUSED — ${liveLinked.length} live linked worktree(s) exist. A checkout with`);
    err('live worktrees is a shared working machine, not a disposable container.');
    return 2;
  }

  // plan 4808: clear a provably stale .git/shallow.lock BEFORE any fetch below (site 1 of 2:
  // ahead of the deepen rounds). Runs only here, after the four guards, so it inherits them.
  const clearShallowLock = () => {
    try {
      const abs = git('rev-parse', '--absolute-git-dir').trim();
      clearStaleShallowLock({ gitDir: abs, ...shallowLockSeams, log });
    } catch (e) {
      err(`shallow.lock check skipped: ${e.message}`);
    }
  };
  clearShallowLock();

  // ── shallow-clone detection + repair (a SEPARATE guard axis — see header) ──────────
  let shallow;
  try {
    shallow = git('rev-parse', '--is-shallow-repository').trim() === 'true';
  } catch (e) {
    err(`cannot determine shallow-clone state: ${e.message}`);
    return 1;
  }
  if (shallow) {
    // Read the TOTAL-budget bound through the injectable `env` param (same guard-2
    // seam), never bare process.env — falls back to the default on anything
    // unset/blank/non-positive. Same env var as the original single-call design (plan
    // 3274); only its meaning changed (see the constants' header above).
    const rawTimeout = env[UNSHALLOW_TIMEOUT_ENV];
    const parsedTimeout = Number(rawTimeout);
    const totalBudgetMs =
      rawTimeout !== undefined &&
      rawTimeout !== null &&
      String(rawTimeout).trim() !== '' &&
      Number.isFinite(parsedTimeout) &&
      parsedTimeout > 0
        ? parsedTimeout
        : DEEPEN_TOTAL_BUDGET_MS;

    // Progress reads are NEVER routed through the injectable `deepenFetch` seam (S1/S2) —
    // a direct read of the real `.git/shallow` file under `dir`. `null` means either
    // "never was shallow" (not reached here) or "fully unshallowed" (the file is removed
    // once no boundary remains); a non-null Buffer is compared byte-for-byte across
    // rounds to detect a moved boundary, never via string coercion (shallow-file content
    // is a list of 40-char shas, one per line — a byte compare is exact and cheap).
    const shallowFilePath = join(dir, '.git', 'shallow');
    const readShallowRaw = () => {
      try {
        return readFileSync(shallowFilePath);
      } catch {
        return null;
      }
    };

    const readBoundaries = () => {
      const raw = readShallowRaw();
      return (raw === null ? '' : raw.toString('utf8'))
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    };

    // `--shallow-file ''` is git's own internal switch for "read this clone as not shallow"; it is
    // undocumented, one more reason the rounds stay. `--refetch` downloads even when origin/master
    // is already at the tip. `--refmap=` keeps the tracking refs out of it. Without
    // `--no-auto-maintenance` a refetch starts a repack of the whole object store.
    const runFullFetch =
      fullFetch ||
      (({ timeoutMs }) => {
        runGit(C_LOCALE, { timeout: timeoutMs, killSignal: 'SIGTERM' })(
          '--shallow-file',
          '',
          'fetch',
          '--refetch',
          `--filter=${REPAIR_FILTER}`,
          '--refmap=',
          '--no-tags',
          '--no-auto-maintenance',
          '--no-write-fetch-head',
          '-q',
          'origin',
          `+refs/heads/master:${FULL_HISTORY_REF}`,
        );
      });

    // The fetch leaves `.git/shallow` as it was. Drop each boundary inside the downloaded history,
    // under git's own lock on that file; another ref's boundary stays (plan 4221). The rev-list
    // reads past every boundary and fails on a missing parent, so it also proves the history whole.
    // Returns how many boundaries stay.
    const dropCompletedBoundaries = () => {
      const complete = new Set(
        runGit({ GIT_NO_LAZY_FETCH: '1' }, { maxBuffer: Infinity })(
          '--shallow-file',
          '',
          'rev-list',
          FULL_HISTORY_REF,
        ).split('\n'),
      );
      const lock = `${shallowFilePath}.lock`;
      writeFileSync(lock, '', { flag: 'wx' });
      try {
        const kept = readBoundaries().filter((b) => !complete.has(b));
        if (kept.length > 0) {
          writeFileSync(lock, `${kept.join('\n')}\n`);
          renameSync(lock, shallowFilePath);
        } else {
          unlinkSync(shallowFilePath);
          unlinkSync(lock);
        }
        return kept.length;
      } catch (e) {
        if (existsSync(lock)) unlinkSync(lock);
        throw e;
      }
    };

    // The default seam (S1): a real `git fetch --deepen=<n>` (or, for the closer, the
    // literal string 'unshallow' → `git fetch --unshallow`), bounded by the caller's
    // `timeoutMs` and reusing the same `runGit`/ETIMEDOUT contract the rest of this file
    // relies on. A test overrides this by passing its own `deepenFetch` to `main()`.
    const rawDeepenFetch =
      deepenFetch ||
      ((depthOrUnshallow, { timeoutMs }) => {
        const arg =
          depthOrUnshallow === 'unshallow' ? '--unshallow' : `--deepen=${depthOrUnshallow}`;
        runGit(C_LOCALE, { timeout: timeoutMs, killSignal: 'SIGTERM' })(
          'fetch',
          arg,
          `--filter=${REPAIR_FILTER}`,
          '-q',
          'origin',
          ORIGIN_MASTER_REFSPEC,
        );
      });

    // plan 6545: ONE retry when the fetch loses a ref-lock clash with another fetch in this
    // box. The timeout is computed per attempt from the budget left at that moment, so a retry
    // can never run past the total budget; with none left the clash error is rethrown. A clash
    // that reaches the callers ends as PARTIAL when rounds already moved the boundary (a rerun
    // keeps that progress), else as the ABORT with git's message. ETIMEDOUT is never retried
    // here (it matches no classifier).
    const runDeepenFetch = (depthOrUnshallow, capMs, firstTimeoutMs) => {
      let attempts = 0;
      let clash;
      return fetchRetryingRefClash(
        () => {
          attempts++;
          let timeoutMs = firstTimeoutMs;
          if (attempts > 1) {
            const left = totalBudgetMs - (now() - startTime);
            if (left <= 0) throw clash;
            timeoutMs = Math.min(capMs, left);
          }
          try {
            return rawDeepenFetch(depthOrUnshallow, { timeoutMs });
          } catch (e) {
            clash = e;
            throw e;
          }
        },
        {
          sleep,
          onRetry: () =>
            log('fetch hit a ref-lock clash with another fetch in this box; retrying once'),
        },
      );
    };

    // Is origin/master's history whole? A filtered repair leaves a partial (promisor) clone
    // that is simply not shallow, so it counts as whole. True when git no longer reports
    // shallow, OR when no `.git/shallow` line is an ancestor of (or equal to) origin/master — the leftover
    // boundaries then belong to other refs' history only. `--is-ancestor` exits 1 for a
    // clean "no"; any other failure is an error and throws, never read as "not ancestor".
    // An unreadable or empty shallow file while git says shallow proves nothing: not whole.
    const originMasterHistoryWhole = () => {
      if (git('rev-parse', '--is-shallow-repository').trim() !== 'true') {
        return { whole: true, remaining: 0 };
      }
      const boundaries = readBoundaries();
      if (boundaries.length === 0) return { whole: false, remaining: 0 };
      for (const b of boundaries) {
        try {
          git('merge-base', '--is-ancestor', b, 'refs/remotes/origin/master');
          return { whole: false, remaining: boundaries.length };
        } catch (e) {
          if (e.status !== 1) throw e;
        }
      }
      return { whole: true, remaining: boundaries.length };
    };

    const startTime = now();
    const fullFetchTimeoutMs = Math.min(FULL_FETCH_TIMEOUT_MS, totalBudgetMs);
    log(
      'SHALLOW CLONE detected (.git/shallow) — fetching the full history of master afresh ' +
        `(bounded to ${fullFetchTimeoutMs}ms).`,
    );
    let repairedBy = '';
    let masterHistory = null;
    try {
      runFullFetch({ timeoutMs: fullFetchTimeoutMs });
      masterHistory = { whole: true, remaining: dropCompletedBoundaries() };
      repairedBy = `one full fetch, ${((now() - startTime) / 1000).toFixed(1)}s`;
    } catch (e) {
      log(
        e.code === 'ETIMEDOUT'
          ? `the full fetch TIMED OUT after ${fullFetchTimeoutMs}ms.`
          : `the full fetch failed: ${e.message}`,
      );
    }
    try {
      git('update-ref', '-d', FULL_HISTORY_REF);
    } catch (e) {
      log(`${FULL_HISTORY_REF} not removed: ${e.message}`);
    }
    if (!repairedBy) {
      log(
        `falling back to bounded, cumulative \`git fetch --deepen\` rounds (start ` +
          `${DEEPEN_START}, max ${DEEPEN_MAX} commits/round, ${DEEPEN_ROUND_TIMEOUT_MS}ms/round, ` +
          `${totalBudgetMs}ms total budget, override via ${UNSHALLOW_TIMEOUT_ENV}).`,
      );
    }

    let depth = DEEPEN_START;
    let rounds = 0;
    // Completed rounds that actually MOVED the boundary — the only progress a rerun keeps
    // (S2), and so the one thing that turns a budget/closer stop into a PARTIAL (S5).
    let progressRounds = 0;
    let fullyRepaired = repairedBy !== '';
    let noProgressRound = false;
    // S5: real progress was made and is kept in `.git/shallow` — a rerun, not a dead end.
    // Exit code stays 1 (the prompts' "on ANY non-zero exit do not proceed" contract is
    // untouched); the distinct `PARTIAL —` line is what tells the drain prompt (see
    // CHECKOUT_PREFLIGHT_BLOCK) to rerun instead of giving up.
    const partial = (cause = `ran out of its ${totalBudgetMs}ms budget`) => {
      err(
        `PARTIAL — shallow-clone repair made progress (${progressRounds} rounds, boundary ` +
          `moved) but ${cause}; rerun the same ` +
          'command once, progress is kept.',
      );
      return 1;
    };

    while (!fullyRepaired) {
      const elapsedMs = now() - startTime;
      const remainingMs = totalBudgetMs - elapsedMs;
      if (remainingMs <= 0) break; // total budget exhausted — handled below the loop
      const roundTimeoutMs = Math.min(DEEPEN_ROUND_TIMEOUT_MS, remainingMs);
      const before = readShallowRaw();
      log(`round ${rounds + 1}: git fetch --deepen=${depth} (bounded to ${roundTimeoutMs}ms).`);
      try {
        runDeepenFetch(depth, DEEPEN_ROUND_TIMEOUT_MS, roundTimeoutMs);
      } catch (e) {
        // plan 6545: a ref-lock clash the one retry did not clear keeps banked progress.
        if (isFetchClash(e) && progressRounds > 0) return partial(CLASH_CAUSE);
        // A real execFileSync timeout kill reports `code: 'ETIMEDOUT'` with `signal` set
        // to the killSignal and `status: null` — distinct from an ordinary non-zero exit
        // (status set, code undefined). Verified empirically (plan 3274) on this
        // platform. That distinction is the point: an operator or an unattended drain
        // reading this output must be able to tell "this one round was too slow" apart
        // from "the fetch was rejected" — so a timeout gets its own cause line, never the
        // generic one below. S2: a killed round does not reliably keep its pack (the
        // objects sit in a discarded temporary pack), so it is NEVER counted as progress
        // — only a round that RETURNS is read for a moved boundary.
        if (e && e.code === 'ETIMEDOUT') {
          if (depth <= DEEPEN_FLOOR) {
            err(
              `ABORT — shallow-clone repair TIMED OUT after ${roundTimeoutMs}ms at the ` +
                `floor depth (${DEEPEN_FLOOR} commits) — the network path is too slow or ` +
                'wedged even at the smallest round this repair will attempt.',
            );
            err(
              'This checkout cannot be trusted for merge-base/rebase against ' +
                'origin/master — do not proceed to land. Fix the fetch path ' +
                '(network/credentials/proxy) and rerun.',
            );
            return 1;
          }
          const halved = Math.max(DEEPEN_FLOOR, Math.floor(depth / 2));
          log(
            `round at depth ${depth} TIMED OUT after ${roundTimeoutMs}ms — halving to ` +
              `${halved} and retrying.`,
          );
          depth = halved;
          continue;
        }
        err('ABORT — shallow-clone repair failed (cause: git fetch --deepen origin).');
        err(`${e.message}`);
        err(
          'This checkout cannot be trusted for merge-base/rebase against origin/master — ' +
            'do not proceed to land. Fix the fetch path (network/credentials/proxy) and rerun.',
        );
        return 1;
      }
      rounds++;
      const after = readShallowRaw();
      if (after === null) {
        fullyRepaired = true;
        break;
      }
      if (before === null || before.equals(after)) {
        // A round that reports success but never moved the boundary — the closer below
        // owns this shape (S4), not another identical round. An unreadable pre-round
        // snapshot (`before === null` while git still reports shallow) proves nothing
        // moved, so it is never counted as progress either.
        noProgressRound = true;
        break;
      }
      progressRounds++;
      depth = Math.min(DEEPEN_MAX, depth * 2);
    }

    if (!fullyRepaired) {
      if (noProgressRound) {
        // S4: the closer. The boundary is presumably at or near the roots by now, so one
        // plain `git fetch --unshallow` bounded by whatever budget remains is cheap.
        const elapsedMs = now() - startTime;
        const remainingMs = totalBudgetMs - elapsedMs;
        if (remainingMs <= 0) {
          // Earlier rounds that moved the boundary are kept — a rerun finishes the job.
          if (progressRounds > 0) return partial();
          err(
            'ABORT — shallow-clone repair is wedged: a completed round made no progress ' +
              '(.git/shallow unchanged) and no budget remains for the closing ' +
              '`git fetch --unshallow`.',
          );
          err(
            'This checkout cannot be trusted for merge-base/rebase against origin/master ' +
              '— do not proceed to land. Fix the fetch path (network/credentials/proxy) ' +
              'and rerun.',
          );
          return 1;
        }
        log(
          'a completed round made no progress — running the closer: one plain ' +
            `\`git fetch --unshallow\`, bounded to the remaining ${remainingMs}ms.`,
        );
        try {
          runDeepenFetch('unshallow', remainingMs, remainingMs);
        } catch (e) {
          // Same timeout-vs-rejection split as the round catch above. A TIMED-OUT closer
          // after rounds that moved the boundary keeps that progress, so it is a rerun
          // (PARTIAL); a rejected closer is a broken fetch path whatever came before.
          if (isFetchClash(e) && progressRounds > 0) return partial(CLASH_CAUSE);
          if (e && e.code === 'ETIMEDOUT') {
            if (progressRounds > 0) return partial();
            err(
              `ABORT — shallow-clone repair TIMED OUT after ${remainingMs}ms (cause: the ` +
                'closing git fetch --unshallow origin exceeded the remaining budget, and no ' +
                'round ever moved the boundary — the network path is too slow or wedged).',
            );
          } else {
            err(
              'ABORT — shallow-clone repair failed (cause: closing git fetch --unshallow origin).',
            );
            err(`${e.message}`);
          }
          err(
            'This checkout cannot be trusted for merge-base/rebase against origin/master ' +
              '— do not proceed to land. Fix the fetch path (network/credentials/proxy) ' +
              'and rerun.',
          );
          return 1;
        }
        // Fall through to the stillShallow re-check below — the closer reporting success
        // is not itself proof: a wedged repair (S4/S2's "no progress" case) is caught
        // there, not here.
      } else {
        // The while loop exited because the TOTAL budget ran out mid-round-schedule, not
        // because a round completed with nothing to show for it.
        if (progressRounds > 0) return partial();
        err(
          'ABORT — shallow-clone repair is wedged: no round completed within its ' +
            `${totalBudgetMs}ms total budget.`,
        );
        err(
          'This checkout cannot be trusted for merge-base/rebase against origin/master — ' +
            'do not proceed to land. Fix the fetch path (network/credentials/proxy) and rerun.',
        );
        return 1;
      }
    }

    try {
      masterHistory ??= originMasterHistoryWhole();
    } catch (e) {
      err(`cannot re-verify shallow-clone state after repair: ${e.message}`);
      return 1;
    }
    if (!masterHistory.whole) {
      err(
        'ABORT — shallow-clone repair is wedged: still shallow after the repair reported ' +
          'success (no round ever moved the boundary). Do not proceed to land.',
      );
      return 1;
    }
    if (masterHistory.remaining > 0) {
      log(
        `shallow-clone REPAIRED for origin/master (${masterHistory.remaining} boundary ` +
          'line(s) remain on other refs, none reachable from origin/master).',
      );
    } else {
      log(
        `shallow-clone REPAIRED (${repairedBy || `${rounds} deepen round(s)`}) — full history fetched, ` +
          '.git/shallow cleared.',
      );
    }
  }

  // The same lossless mirror updater as local MAIN. Host/account and shallow-history checks above survive.
  // Cloud-only (plan 5454): every firing boots on a claude/* harness branch; a clean one that
  // adds nothing over origin/master is detached (ref kept). Anything else is still refused.
  const report = healMasterSync(dir, {
    run: (args) =>
      args[0] === 'fetch'
        ? fetchRetryingRefClash(() => runGit(C_LOCALE)(...args), {
            sleep,
            onRetry: () =>
              log('fetch hit a ref-lock clash with another fetch in this box; retrying once'),
          })
        : git(...args),
    detachBranch: (b) => /^claude\//.test(b),
  });
  for (const x of report) (x.status === 'blocked' ? err : log)(x.detail);
  if (report.some((x) => x.status === 'blocked')) return 1;

  // Only the plans tip tree is walked whole. Measure claims-tip lazy fetches before
  // deciding whether their blobs should join this batch in a later change.
  const started = now();
  try {
    const configuredBudget = Number(env[HYDRATE_TIMEOUT_ENV]);
    const budget =
      Number.isFinite(configuredBudget) && configuredBudget > 0
        ? configuredBudget
        : HYDRATE_TOTAL_BUDGET_MS;
    const remaining = () => {
      const ms = Math.floor(budget - (now() - started));
      if (ms <= 0) throw new Error(`hydration budget exhausted (${budget}ms)`);
      return ms;
    };
    const boundedGit = (...args) =>
      runGit(undefined, {
        timeout: Math.min(HYDRATE_CHUNK_TIMEOUT_MS, remaining()),
        killSignal: 'SIGTERM',
        maxBuffer: 16 * 1024 * 1024,
      })(...args);
    // Single-branch cloud clones do not track plans; use plan-store-ref.mjs's mapping.
    const ref = PLANS_REF.replace(/^refs\/heads\//, 'refs/remotes/origin/');
    const fetchRef =
      hydrateRefFetch ||
      ((refspec, { timeoutMs }) => {
        let promisor = false;
        try {
          promisor = boundedGit('config', '--get', 'remote.origin.promisor').trim() === 'true';
        } catch (e) {
          if (e.status !== 1) throw e;
        }
        // A filtered fetch would turn a full clone into a promisor partial clone.
        runGit(
          { LC_ALL: 'C', LANG: 'C' },
          { timeout: Math.min(timeoutMs, remaining()), killSignal: 'SIGTERM' },
        )(
          'fetch',
          ...(promisor ? [`--filter=${REPAIR_FILTER}`] : []),
          '--no-tags',
          '--quiet',
          'origin',
          refspec,
        );
      });
    try {
      fetchRef(`+${PLANS_REF}:${ref}`, {
        timeoutMs: Math.min(HYDRATE_CHUNK_TIMEOUT_MS, remaining()),
      });
    } catch (e) {
      if (String(e.stderr || e.message).includes(`couldn't find remote ref ${PLANS_REF}`)) {
        log('hydrate: skipped (coord/plans absent on origin)');
        return 0;
      }
      throw e;
    }
    const tip = boundedGit('for-each-ref', '--format=%(objectname)', ref).trim();
    if (!tip) {
      log('hydrate: skipped (coord/plans remote-tracking ref absent)');
      return 0;
    }
    const missing = () =>
      boundedGit('rev-list', '--objects', '--missing=print', `${tip}^{tree}`)
        .split(/\r?\n/)
        .filter((line) => line.startsWith('?'))
        .map((line) => line.slice(1));
    const ids = missing();
    if (ids.length === 0) {
      log('hydrate: nothing to do');
      return 0;
    }
    const fetchObjects =
      hydrateFetch ||
      ((oids, { timeoutMs }) => {
        runGit(undefined, {
          input: `${oids.join('\n')}\n`,
          timeout: timeoutMs,
          killSignal: 'SIGTERM',
        })(
          '-c',
          'fetch.negotiationAlgorithm=noop',
          'fetch',
          'origin',
          '--no-filter',
          '--no-tags',
          '--no-write-fetch-head',
          '--recurse-submodules=no',
          '--stdin',
        );
      });
    for (let i = 0; i < ids.length; i += HYDRATE_CHUNK_SIZE) {
      fetchObjects(ids.slice(i, i + HYDRATE_CHUNK_SIZE), {
        timeoutMs: Math.min(HYDRATE_CHUNK_TIMEOUT_MS, remaining()),
      });
    }
    const stillMissing = missing().length;
    log(
      `hydrate: fetched ${ids.length - stillMissing} coord/plans blobs in ${((now() - started) / 1000).toFixed(1)}s (${stillMissing} still missing)`,
    );
  } catch (e) {
    err(`hydrate: WARNING — ${e.message}; continuing with lazy fetching`);
  }
  return 0;
}

// CLI only (not when imported by tests).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // The setup report never changes the exit code: its return value is dropped.
  printSetupStatus();
  process.exit(main({}));
}
