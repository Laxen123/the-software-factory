#!/usr/bin/env node
// Complete master history on a cloud box, with old file contents downloaded on demand (plan 9066).
//
// A cloud box starts on a short (shallow) clone. This module gives it every commit and tree of
// master as a `blob:none` partial clone, proves the result, and fills the few trees that are read
// whole. It never switches a branch, touches the index or the working tree, or publishes anything:
// what happens to the checkout is each caller's own policy.
//
// Callers: cloud-checkout-preflight.mjs (drains), fetch-origin.mjs --cloud-history (hand-written
// routines and the SessionStart worker). It imports only repo-local modules that need no installed
// package, and runs on the image's older Node too.
//
// Command line (both work anywhere and change no ref):
//   ready [--wait-seconds <n>]  waits for a running preparation, then proves the history offline.
//                               Prints one JSON line. Exit 0 ready, 1 not ready (with the reason).
//   fill <commit|range>         downloads, in batches, every file content missing from the tree of
//                               the commit, or of both ends of the range. For readers that need
//                               each file's size or text and would download them one by one.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { PLANS_REF } from './coord-refs.mjs';
import {
  readExclusive,
  reapStaleExclusive,
  releaseOwned,
  tryCreateExclusive,
} from './excl-lock.mjs';
// plan 6545: one retry of a fetch that lost a ref-lock clash with another fetch in the box.
import { fetchRetryingRefClash, isFetchClash } from './git-fetch-retry.mjs';
import { isPidAlive, processStartTime } from './kill-tree.mjs';
import { sleepSync } from './sync-sleep.mjs';

// The clash classifiers match English git text, so every fetch they judge runs under the C locale.
export const C_LOCALE = { LC_ALL: 'C', LANG: 'C' };
const CLASH_CAUSE = 'a fetch lost a ref-lock clash with another fetch in this box';
// A read that must not download. GIT_NO_LAZY_FETCH is in Ubuntu's Git 2.43 as an environment
// variable only (`--no-lazy-fetch` is refused there, plan 9066); an empty protocol list refuses
// every transport on any version, so an older git fails instead of downloading.
export const OFFLINE = Object.freeze({ GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' });

// Present in every cloud sandbox env (usage-broadcast.mjs already keys each firing off it), absent
// in a plain local shell and in a Codex box.
export const CLOUD_SIGNAL_ENV = 'CLAUDE_CODE_ACCOUNT_UUID';

// The operator's own machines: a backstop on top of the default-deny signal above. Plan 4071 D4:
// the list is coord.config.json's `localHostDenylist[]`. Read DIRECTLY, never via coord-config.mjs:
// this must work before `pnpm install`. A missing file, unreadable JSON or a non-array field reads
// as `[]` (the signal alone still applies). Entries are trimmed and uppercased, blanks dropped,
// because hostnames are case-insensitive; a non-string entry is a config-authoring bug and throws,
// since dropping it would switch the refusal off silently (plan 4071 review rounds 1 to 3).
export function readLocalHostDenylist(dir) {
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

// Why this machine is not a cloud box: 'no-signal', 'local-host', or null when it is one.
export function notCloudReason({ env = process.env, host = hostname(), localHostDenylist }) {
  if (!String(env[CLOUD_SIGNAL_ENV] || '').trim()) return 'no-signal';
  if (localHostDenylist.includes(String(host).toUpperCase())) return 'local-host';
  return null;
}

// The first repair step (plan 8375): one fresh download of master's whole history. A client that
// says it is shallow makes GitHub list every object by hand: 139 s and over 150 s for
// --deepen=16000 on 2026-12-22, past the round limit below, so six drain runs ended with nothing
// claimed. A client that asks for everything is served from ready-made packs: 46 s and 59 s the
// same day, 219 MiB, 184k commits. The deepen rounds below stay as the fallback.
// The limit: 56.2 s measured on a full-egress cloud container on 2026-12-22 (plan 8375 § Cloud
// measurement). 300 s is about five times that and leaves 240 s of the total budget to the rounds.
export const FULL_FETCH_TIMEOUT_MS = 300_000;
// Shallow-clone repair bounds (plan 4189, cumulative-deepen; plan 3274 original).
//   - DEEPEN_ROUND_TIMEOUT_MS bounds EACH round's fetch, so a wedged network fails that one round.
//   - DEEPEN_TOTAL_BUDGET_MS bounds the WHOLE preparation, the wait for another preparation and
//     the proof included. A stop after real progress is PARTIAL, not a dead end: the progress is
//     kept in `.git/shallow` and a rerun in the same container picks up from there.
//   - DEEPEN_START is the first round's depth (commits); it DOUBLES after every round that moves
//     the boundary, capped at DEEPEN_MAX. A round that TIMES OUT halves its depth instead (floor
//     DEEPEN_FLOOR); a timeout AT the floor aborts as wedged.
// Each fetch names master ONLY, never the configured `remote.origin.fetch`, whose wildcard pulled
// every origin head into every round, and is filtered (plan 4221). Measured 2026-09-26: master's
// full history is ~1.8 GiB unfiltered but ~78 MiB with blob:none. Never `tree:0`: path-limited
// `git log` then timed out at 300 s.
export const DEEPEN_ROUND_TIMEOUT_MS = 150_000;
export const DEEPEN_TOTAL_BUDGET_MS = 540_000;
export const DEEPEN_START = 16_000;
export const DEEPEN_MAX = 64_000;
export const DEEPEN_FLOOR = 250;
// Overrides the total budget (tests, a slow environment). The name predates the rounds (plan 3274).
export const UNSHALLOW_TIMEOUT_ENV = 'CLOUD_CHECKOUT_UNSHALLOW_TIMEOUT_MS';
const MASTER_TRACKING = 'refs/remotes/origin/master';
export const ORIGIN_MASTER_REFSPEC = `+refs/heads/master:${MASTER_TRACKING}`;
// Commits and trees only, contents on demand: enough for merge-base and path-limited `git log`.
export const REPAIR_FILTER = 'blob:none';
const PLANS_TRACKING = PLANS_REF.replace(/^refs\/heads\//, 'refs/remotes/origin/');
const HYDRATE_TIMEOUT_ENV = 'CLOUD_CHECKOUT_HYDRATE_TIMEOUT_MS';
const HYDRATE_TOTAL_BUDGET_MS = 120_000;
const HYDRATE_CHUNK_TIMEOUT_MS = 30_000;
const HYDRATE_CHUNK_SIZE = 2_000;
// The capability question is one small round trip: 0.44 s on a cloud box, 2026-12-27 (plan 9066).
const FILTER_PROBE_TIMEOUT_MS = 20_000;
// How long to wait for another git process to let go of `.git/shallow.lock`: twice the 29.4 s a
// whole history fetch, the longest work done under it, took on a cloud box on 2026-12-27 (plan 9066).
const SHALLOW_LOCK_WAIT_MS = 60_000;
const POLL_MS = 500;

const positive = (raw, fallback) => {
  const n = Number(raw);
  return raw != null && String(raw).trim() !== '' && Number.isFinite(n) && n > 0 ? n : fallback;
};
const secs = (ms) => (ms / 1000).toFixed(1);

// One runner for every git call here. The child env is process.env-based: a caller's injectable
// `env` is a guard-signal input and may be a narrow object, which must never strip PATH or
// credentials. plan 4135: gitRepoIsolatedEnv drops only the ambient repo selectors, never the
// transport or credential variables a real fetch needs.
export const gitRunner =
  (dir) =>
  (extraEnv, extraOpts) =>
  (...a) =>
    execFileSync('git', ['-C', dir, ...a], {
      encoding: 'utf8',
      env: gitRepoIsolatedEnv(extraEnv || {}),
      ...(extraOpts || {}),
    });

// Linux-only liveness reader: true when any /proc/<pid>/comm is exactly `git`. Anything unreadable,
// or another platform, answers TRUE ("a git may be alive"), so a lock is left alone.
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

// Clear a provably stale `<gitdir>/shallow.lock` (left by a killed git in a cached container; it
// aborts the next fetch that changes the depth, session cse_01Ar9jCj3TnPFopj7Msra4Hi 2026-10-08).
// Stale = the lock exists AND no `git` process is alive. A live git keeps its lock. Callers invoke
// this only after their own cloud guards. Returns true when a lock was removed.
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

const commonDir = (git) => git('rev-parse', '--path-format=absolute', '--git-common-dir').trim();
const configValue = (git, key) => {
  try {
    return git('config', '--get', key).trim();
  } catch (e) {
    if (e.status !== 1) throw e;
    return '';
  }
};
const isPromisor = (git) => configValue(git, 'remote.origin.promisor') === 'true';
const refSha = (git, ref) => {
  try {
    return git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).trim();
  } catch (e) {
    if (e.status !== 1) throw e;
    return '';
  }
};
const readBoundaries = (path) => {
  try {
    return readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
};

// THE proof that a commit's history is whole: walk it to the root, reading past every shallow
// boundary (`--shallow-file ''`, git's own internal switch for "read this clone as not shallow"),
// with downloads switched off. A missing parent fails the walk. Returns the walked ids; throws on
// a missing parent and on every other failure, so a failed probe is never read as whole.
function walkOffline(run, tip) {
  const out = run(OFFLINE, { maxBuffer: Infinity, stdio: ['ignore', 'pipe', 'pipe'] })(
    '--shallow-file',
    '',
    'rev-list',
    tip,
  );
  return new Set(out.split('\n').filter(Boolean));
}

// Is `ref`'s history here, and does git see all of it? Downloads nothing.
//   state 'complete'  every parent is on disk and no boundary cuts it
//         'cut'       every parent is on disk, but `cutting` boundaries still hide some of it
//         'short'     a parent is missing (`reason`)
//         'no-ref'    this checkout has no such ref
// `elsewhere` counts the boundaries that belong to other refs.
export function historyState(dir, ref = MASTER_TRACKING) {
  const run = gitRunner(dir);
  const git = run();
  const tip = refSha(git, ref);
  const none = { tip, commits: 0, cutting: 0, elsewhere: 0 };
  if (!tip) return { state: 'no-ref', ...none };
  let seen;
  try {
    seen = walkOffline(run, tip);
  } catch (e) {
    const reason = String(e.stderr || e.message)
      .trim()
      .split('\n')
      .at(-1);
    return { state: 'short', ...none, reason };
  }
  const bounds = readBoundaries(join(commonDir(git), 'shallow'));
  const cutting = bounds.filter((b) => seen.has(b)).length;
  return {
    state: cutting ? 'cut' : 'complete',
    tip,
    commits: seen.size,
    cutting,
    elsewhere: bounds.length - cutting,
  };
}

// Does origin honour `--filter`? 'yes', 'no', or 'unknown' when the answer could not be read. Asked
// before the big download, because git only warns when a server ignores the filter and then
// downloads every file content of the whole history. Read from the server's own capability line in
// git's packet trace, which carries refs and capabilities and no credentials.
export function filterSupport(dir, { timeoutMs = FILTER_PROBE_TIMEOUT_MS } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'cloud-history-'));
  const trace = join(tmp, 'packets');
  try {
    gitRunner(dir)(
      { ...C_LOCALE, GIT_TRACE_PACKET: trace },
      { timeout: timeoutMs, killSignal: 'SIGTERM', stdio: ['ignore', 'pipe', 'pipe'] },
    )('ls-remote', 'origin', 'refs/heads/master');
    const text = readFileSync(trace, 'utf8');
    const line = /< fetch=(.*)$/m.exec(text)?.[1] ?? /< .*(\bmulti_ack\b.*)$/m.exec(text)?.[1];
    if (line === undefined) return 'unknown';
    return /(?:^|\s)filter(?:\s|$)/.test(line) ? 'yes' : 'no';
  } catch {
    return 'unknown';
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ── one preparation at a time ──────────────────────────────────────────────────────────
const parseOwner = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
// Is the holder of the preparation lock gone? Another host name means the lock came along in a
// saved container image; a pid whose start time differs was recycled. An unreadable file belongs to
// a holder that is still writing it, until it has stood for a minute.
function ownerGone(path, text) {
  const owner = parseOwner(text);
  if (!owner) {
    try {
      return Date.now() - statSync(path).mtimeMs > 60_000;
    } catch {
      return false;
    }
  }
  if (owner.host !== hostname()) return true;
  return isPidAlive({ pid: owner.pid, startTime: owner.startTime }) === false;
}
const lockPathOf = (git) => join(commonDir(git), 'cloud-history.lock');

// Take the lock, waiting for a live holder until `deadline`. Returns { path, token, ref }, or null
// when the wait ran out. A dead holder's lock and private ref are cleaned up; a live one's never.
function takeLock({ git, now, sleep, deadline, log }) {
  const path = lockPathOf(git);
  const token = randomUUID();
  // A private ref, so the history fetch never races the box's other fetches for origin/master.
  const ref = `refs/cloud-preflight/full-history-${token}`;
  const body = JSON.stringify({
    pid: process.pid,
    startTime: processStartTime(process.pid),
    host: hostname(),
    token,
    ref,
    startedAt: new Date().toISOString(),
  });
  let said = false;
  for (;;) {
    if (tryCreateExclusive(path, body)) return { path, token, ref };
    const text = readExclusive(path);
    if (text === undefined) continue;
    if (ownerGone(path, text)) {
      // Re-read right before the reap: only the text just judged is reaped.
      if (readExclusive(path) === text && reapStaleExclusive(path, token)) {
        const left = parseOwner(text)?.ref;
        if (/^refs\/cloud-preflight\/full-history-[\w-]+$/.test(left || '')) {
          try {
            git('update-ref', '-d', left);
          } catch {
            /* a leftover private ref only keeps objects alive; it is never read again */
          }
        }
        log('an earlier history preparation ended without finishing; taking over');
      }
      continue;
    }
    if (now() >= deadline) return null;
    if (!said) {
      const pid = parseOwner(text)?.pid ?? 'unknown';
      log(`another history preparation is running (pid ${pid}); waiting for it`);
      said = true;
    }
    sleep(POLL_MS);
  }
}
const releaseLock = (held) =>
  releaseOwned(held.path, (text) => parseOwner(text)?.token === held.token);

/**
 * Bring the complete history of origin's master into this checkout and prove it. Downloads only
 * when the proof fails first. Never touches HEAD, the index or the working tree; only the deepen
 * fallback moves origin/master, as any fetch does.
 *
 * Returns { ok, outcome, remaining } where outcome is
 *   'whole'     nothing to download (`remaining` boundaries belong to other refs)
 *   'repaired'  downloaded and proved
 *   'no-ref'    a clone that is not shallow and has no origin/master yet: the caller's tip fetch
 *               brings it, and the caller proves it after
 *   'partial'   not ok: progress is kept, rerun
 *   'no-filter' not ok: origin would send every old file content
 *   'busy'      not ok: another preparation, or another git's shallow.lock, outlasted the wait
 *   'failed'    not ok: the reason was given to `err`
 *
 * Seams: `deepenFetch(depth | 'unshallow', { timeoutMs })` for the rounds, `fullFetch({ timeoutMs,
 * ref })` (it must leave master's tip at `ref`), `probeFilter`, `now`, `sleep` and `shallowLockSeams`. Shallow
 * state and progress are always read from the real repository, never through a seam.
 */
export function prepareMasterHistory({
  dir,
  env = process.env,
  log = () => {},
  err = () => {},
  deepenFetch,
  fullFetch,
  probeFilter = filterSupport,
  now = Date.now,
  sleep = sleepSync,
  shallowLockSeams = {},
}) {
  const run = gitRunner(dir);
  const git = run();
  const totalBudgetMs = positive(env[UNSHALLOW_TIMEOUT_ENV], DEEPEN_TOTAL_BUDGET_MS);
  const deadline = now() + totalBudgetMs;
  const fail = (outcome) => ({ ok: false, outcome });
  let shallow;
  let gitDir;
  try {
    shallow = git('rev-parse', '--is-shallow-repository').trim() === 'true';
    gitDir = commonDir(git);
  } catch (e) {
    err(`cannot determine shallow-clone state: ${e.message}`);
    return fail('failed');
  }
  const clearShallowLock = () => clearStaleShallowLock({ gitDir, ...shallowLockSeams, log });

  // The answer when no download is needed or possible, else null. A boundary of some other ref is
  // no reason to download master again.
  const judge = () => {
    const state = historyState(dir);
    if (state.state === 'complete')
      return { ok: true, outcome: 'whole', remaining: state.elsewhere };
    if (state.state === 'no-ref' && !shallow) return { ok: true, outcome: 'no-ref', remaining: 0 };
    if (state.state === 'short' && !shallow && !isPromisor(git)) {
      err(
        `ABORT — this full clone misses part of master's history (${state.reason}); it is not a ` +
          'short clone this repair can complete.',
      );
      return fail('failed');
    }
    return null;
  };

  let held = null;
  try {
    const first = judge();
    if (first) return first;
    held = takeLock({ git, now, sleep, deadline, log });
    if (!held) {
      err(
        `ABORT — another history preparation still runs after ${secs(totalBudgetMs)}s; its lock ` +
          'was left alone. Rerun the same command once it has ended.',
      );
      return fail('busy');
    }
    // The preparation we waited for may have done the work.
    return judge() ?? repair();
  } catch (e) {
    err(`ABORT — history preparation failed: ${e.message}`);
    return fail('failed');
  } finally {
    if (held) {
      try {
        git('update-ref', '-d', held.ref);
      } catch (e) {
        log(`${held.ref} not removed: ${e.message}`);
      }
      releaseLock(held);
    }
  }

  function repair() {
    const shallowFilePath = join(gitDir, 'shallow');
    const readShallowRaw = () => {
      try {
        return readFileSync(shallowFilePath);
      } catch {
        return null;
      }
    };

    // Drop each boundary inside `seen`, under git's own lock on that file; another ref's boundary
    // stays (plan 4221). A lock another git holds is waited for, never removed while a git lives.
    // Returns how many boundaries stay.
    const dropBoundaries = (seen) => {
      const lock = `${shallowFilePath}.lock`;
      const until = Math.min(deadline, now() + SHALLOW_LOCK_WAIT_MS);
      for (;;) {
        clearShallowLock();
        try {
          writeFileSync(lock, '', { flag: 'wx' });
          break;
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          if (now() >= until)
            throw Object.assign(new Error('another git process holds .git/shallow.lock'), {
              code: 'SHALLOW_LOCK_HELD',
            });
          sleep(POLL_MS);
        }
      }
      try {
        const kept = readBoundaries(shallowFilePath).filter((b) => !seen.has(b));
        if (kept.length > 0) {
          writeFileSync(lock, `${kept.join('\n')}\n`);
          renameSync(lock, shallowFilePath);
        } else {
          rmSync(shallowFilePath, { force: true });
          unlinkSync(lock);
        }
        return kept.length;
      } catch (e) {
        if (existsSync(lock)) unlinkSync(lock);
        throw e;
      }
    };
    const proveAndDrop = (ref) => {
      const t = now();
      const seen = walkOffline(run, ref);
      const remaining = dropBoundaries(seen);
      log(`proved ${seen.size} commits back to the root in ${secs(now() - t)}s.`);
      return remaining;
    };
    const lockHeld = (e) => {
      err(
        `ABORT — ${e.message} and did not let go in time; it was left alone. ` +
          'The history is downloaded: rerun the same command.',
      );
      return fail('busy');
    };

    clearShallowLock();
    // Everything is on disk but still hidden: an earlier run stopped between download and proof.
    if (historyState(dir).state === 'cut') {
      try {
        return repaired('nothing to download', proveAndDrop(MASTER_TRACKING));
      } catch (e) {
        if (e.code === 'SHALLOW_LOCK_HELD') return lockHeld(e);
        throw e;
      }
    }

    const refuseUnfiltered = () => {
      err(
        "ABORT — origin does not support filtered downloads (blob:none), so master's history " +
          'would come with every old file content. The repair stopped.',
      );
      return fail('no-filter');
    };
    if (probeFilter(dir, { timeoutMs: Math.min(FILTER_PROBE_TIMEOUT_MS, totalBudgetMs) }) === 'no')
      return refuseUnfiltered();

    // One filtered fetch. git only warns when a server ignores the filter, on stderr and also under
    // -q, so that warning is a failure here: the backstop for a capability line that went unread.
    const filteredFetch = (timeoutMs, before, after) => {
      const r = spawnSync(
        'git',
        ['-C', dir, ...before, 'fetch', `--filter=${REPAIR_FILTER}`, '-q', ...after],
        {
          encoding: 'utf8',
          env: gitRepoIsolatedEnv(C_LOCALE),
          timeout: timeoutMs,
          killSignal: 'SIGTERM',
        },
      );
      if (r.error) throw r.error;
      if (r.status !== 0)
        throw Object.assign(
          new Error(`git fetch exited ${r.status ?? r.signal}: ${r.stderr.trim()}`),
          { status: r.status, stderr: r.stderr },
        );
      if (/filtering not recognized by server/.test(r.stderr))
        throw Object.assign(new Error('origin ignored the filter'), { code: 'NO_FILTER' });
    };

    // `--refetch` downloads even when origin/master is already at the tip. `--refmap=` keeps the
    // tracking refs out of it. Without `--no-auto-maintenance` a refetch starts a repack of the
    // whole object store. `--shallow-file ''` is undocumented, one more reason the rounds stay.
    const runFullFetch =
      fullFetch ||
      (({ timeoutMs, ref }) =>
        filteredFetch(
          timeoutMs,
          ['--shallow-file', ''],
          [
            '--refetch',
            '--refmap=',
            '--no-tags',
            '--no-auto-maintenance',
            '--no-write-fetch-head',
            'origin',
            `+refs/heads/master:${ref}`,
          ],
        ));

    // The default round: a real `git fetch --deepen=<n>` (or, for the closer, `--unshallow`).
    const rawDeepenFetch =
      deepenFetch ||
      ((depthOrUnshallow, { timeoutMs }) =>
        filteredFetch(
          timeoutMs,
          [],
          [
            depthOrUnshallow === 'unshallow' ? '--unshallow' : `--deepen=${depthOrUnshallow}`,
            'origin',
            ORIGIN_MASTER_REFSPEC,
          ],
        ));

    // plan 6545: ONE retry when the fetch loses a ref-lock clash with another fetch in this box.
    // The timeout is computed per attempt from the budget left, so a retry can never run past the
    // total budget; with none left the clash error is rethrown. ETIMEDOUT is never retried here.
    const runDeepenFetch = (depthOrUnshallow, capMs, firstTimeoutMs) => {
      let attempts = 0;
      let clash;
      return fetchRetryingRefClash(
        () => {
          attempts++;
          let timeoutMs = firstTimeoutMs;
          if (attempts > 1) {
            const left = deadline - now();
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

    const abort = (...lines) => {
      for (const line of lines) err(line);
      err(
        'This checkout cannot be trusted for merge-base/rebase against origin/master — do not ' +
          'proceed to land. Fix the fetch path (network/credentials/proxy) and rerun.',
      );
      return fail('failed');
    };

    const fullFetchTimeoutMs = Math.max(1, Math.min(FULL_FETCH_TIMEOUT_MS, deadline - now()));
    log(
      `${shallow ? 'SHALLOW CLONE detected (.git/shallow)' : 'INCOMPLETE HISTORY detected'} — ` +
        `fetching the full history of master afresh (bounded to ${fullFetchTimeoutMs}ms).`,
    );
    const fetchStart = now();
    try {
      runFullFetch({ timeoutMs: fullFetchTimeoutMs, ref: held.ref });
      const downloadedMs = now() - fetchStart;
      return repaired(`one full fetch, ${secs(downloadedMs)}s`, proveAndDrop(held.ref));
    } catch (e) {
      if (e.code === 'NO_FILTER') return refuseUnfiltered();
      if (e.code === 'SHALLOW_LOCK_HELD') return lockHeld(e);
      log(
        e.code === 'ETIMEDOUT'
          ? `the full fetch TIMED OUT after ${fullFetchTimeoutMs}ms.`
          : `the full fetch failed: ${e.message}`,
      );
    }
    if (!shallow)
      return abort(
        'ABORT — the history download failed and there is no shallow boundary to deepen from.',
      );
    log(
      `falling back to bounded, cumulative \`git fetch --deepen\` rounds (start ` +
        `${DEEPEN_START}, max ${DEEPEN_MAX} commits/round, ${DEEPEN_ROUND_TIMEOUT_MS}ms/round, ` +
        `${totalBudgetMs}ms total budget, override via ${UNSHALLOW_TIMEOUT_ENV}).`,
    );

    let depth = DEEPEN_START;
    let rounds = 0;
    // Completed rounds that actually MOVED the boundary: the only progress a rerun keeps, and so
    // the one thing that turns a budget/closer stop into a PARTIAL.
    let progressRounds = 0;
    let fullyRepaired = false;
    let noProgressRound = false;
    // The distinct `PARTIAL —` line is what tells the drain prompt (CHECKOUT_PREFLIGHT_BLOCK) to
    // rerun instead of giving up; the exit code stays 1.
    const partial = (cause = `ran out of its ${totalBudgetMs}ms budget`) => {
      err(
        `PARTIAL — shallow-clone repair made progress (${progressRounds} rounds, boundary ` +
          `moved) but ${cause}; rerun the same command once, progress is kept.`,
      );
      return fail('partial');
    };

    while (!fullyRepaired) {
      const remainingMs = deadline - now();
      if (remainingMs <= 0) break; // total budget exhausted — handled below the loop
      const roundTimeoutMs = Math.min(DEEPEN_ROUND_TIMEOUT_MS, remainingMs);
      const before = readShallowRaw();
      log(`round ${rounds + 1}: git fetch --deepen=${depth} (bounded to ${roundTimeoutMs}ms).`);
      try {
        runDeepenFetch(depth, DEEPEN_ROUND_TIMEOUT_MS, roundTimeoutMs);
      } catch (e) {
        if (e?.code === 'NO_FILTER') return refuseUnfiltered();
        if (isFetchClash(e) && progressRounds > 0) return partial(CLASH_CAUSE);
        if (e?.code !== 'ETIMEDOUT')
          return abort(
            'ABORT — shallow-clone repair failed (cause: git fetch --deepen origin).',
            `${e.message}`,
          );
        // A timeout kill, never read as a refusal: "this round was too slow" gets its own cause
        // line. A killed round does not reliably keep its pack, so it is never progress.
        if (depth <= DEEPEN_FLOOR)
          return abort(
            `ABORT — shallow-clone repair TIMED OUT after ${roundTimeoutMs}ms at the ` +
              `floor depth (${DEEPEN_FLOOR} commits) — the network path is too slow or ` +
              'wedged even at the smallest round this repair will attempt.',
          );
        const halved = Math.max(DEEPEN_FLOOR, Math.floor(depth / 2));
        log(
          `round at depth ${depth} TIMED OUT after ${roundTimeoutMs}ms — halving to ` +
            `${halved} and retrying.`,
        );
        depth = halved;
        continue;
      }
      rounds++;
      const after = readShallowRaw();
      if (after === null) {
        fullyRepaired = true;
        break;
      }
      // A round that reports success but never moved the boundary goes to the closer below. An
      // unreadable pre-round snapshot proves nothing moved, so it is no progress either.
      if (before === null || before.equals(after)) {
        noProgressRound = true;
        break;
      }
      progressRounds++;
      depth = Math.min(DEEPEN_MAX, depth * 2);
    }

    if (!fullyRepaired) {
      const remainingMs = deadline - now();
      const spent = !noProgressRound || remainingMs <= 0;
      // Earlier rounds that moved the boundary are kept: a rerun finishes the job.
      if (spent && progressRounds > 0) return partial();
      if (spent)
        return abort(
          noProgressRound
            ? 'ABORT — shallow-clone repair is wedged: a completed round made no progress ' +
                '(.git/shallow unchanged) and no budget remains for the closing ' +
                '`git fetch --unshallow`.'
            : 'ABORT — shallow-clone repair is wedged: no round completed within its ' +
                `${totalBudgetMs}ms total budget.`,
        );
      // The boundary is presumably at or near the roots by now, so one plain `--unshallow`
      // bounded by whatever budget remains is cheap.
      log(
        'a completed round made no progress — running the closer: one plain ' +
          `\`git fetch --unshallow\`, bounded to the remaining ${remainingMs}ms.`,
      );
      try {
        runDeepenFetch('unshallow', remainingMs, remainingMs);
      } catch (e) {
        if (e?.code === 'NO_FILTER') return refuseUnfiltered();
        if (isFetchClash(e) && progressRounds > 0) return partial(CLASH_CAUSE);
        if (e?.code !== 'ETIMEDOUT')
          return abort(
            'ABORT — shallow-clone repair failed (cause: closing git fetch --unshallow origin).',
            `${e.message}`,
          );
        if (progressRounds > 0) return partial();
        return abort(
          `ABORT — shallow-clone repair TIMED OUT after ${remainingMs}ms (cause: the ` +
            'closing git fetch --unshallow origin exceeded the remaining budget, and no ' +
            'round ever moved the boundary — the network path is too slow or wedged).',
        );
      }
    }

    // A fetch that reports success is not itself proof.
    const state = historyState(dir);
    if (state.state === 'complete') return repaired(`${rounds} deepen round(s)`, state.elsewhere);
    err(
      'ABORT — shallow-clone repair is wedged: still shallow after the repair reported ' +
        `success (${state.reason || 'a boundary still cuts the history'}). Do not proceed to land.`,
    );
    return fail('failed');
  }

  function repaired(how, remaining) {
    log(
      remaining > 0
        ? `shallow-clone REPAIRED for origin/master (${how}; ${remaining} boundary ` +
            'line(s) remain on other refs, none reachable from origin/master).'
        : `shallow-clone REPAIRED (${how}) — full history fetched, .git/shallow cleared.`,
    );
    return { ok: true, outcome: 'repaired', remaining };
  }
}

// ── current tips and whole trees ───────────────────────────────────────────────────────

/**
 * Fetch master and the plans ref (the current tips, nothing else) into their tracking refs, once
 * more after a ref-lock clash. A partial clone stays filtered and a full clone stays full. Throws
 * git's own error.
 */
export function fetchCloudTips(dir, { timeoutMs, sleep, onRetry, runFetch } = {}) {
  const run = gitRunner(dir);
  const filter = isPromisor(run()) ? [`--filter=${REPAIR_FILTER}`] : [];
  const once =
    runFetch ||
    (() =>
      run(C_LOCALE, {
        timeout: timeoutMs,
        killSignal: 'SIGTERM',
        stdio: ['ignore', 'pipe', 'pipe'],
      })(
        'fetch',
        ...filter,
        '--no-tags',
        '--quiet',
        'origin',
        ORIGIN_MASTER_REFSPEC,
        `+${PLANS_REF}:${PLANS_TRACKING}`,
      ));
  return fetchRetryingRefClash(once, { sleep, onRetry });
}

const budgetLeft = (budgetMs, started, now) => {
  const ms = Math.floor(budgetMs - (now() - started));
  if (ms <= 0) throw new Error(`hydration budget exhausted (${budgetMs}ms)`);
  return ms;
};

/**
 * Download, in batches, every file content missing from the given trees. Without it a reader of a
 * whole tree in a partial clone fetches each missing file by itself. Returns { missing, left }.
 * Throws on a failed fetch or a spent budget; what already arrived stays.
 */
export function fillTrees(
  dir,
  trees,
  {
    budgetMs = HYDRATE_TOTAL_BUDGET_MS,
    chunkTimeoutMs = HYDRATE_CHUNK_TIMEOUT_MS,
    now = Date.now,
    started = now(),
    fetchObjects,
  } = {},
) {
  const run = gitRunner(dir);
  const timeoutNow = () => Math.min(chunkTimeoutMs, budgetLeft(budgetMs, started, now));
  const missing = () => [
    ...new Set(
      run(undefined, { timeout: timeoutNow(), killSignal: 'SIGTERM', maxBuffer: Infinity })(
        'rev-list',
        '--objects',
        '--missing=print',
        ...trees,
      )
        .split(/\r?\n/)
        .filter((line) => line.startsWith('?'))
        .map((line) => line.slice(1)),
    ),
  ];
  const ids = missing();
  if (ids.length === 0) return { missing: 0, left: 0 };
  const fetchChunk =
    fetchObjects ||
    ((oids, { timeoutMs }) => {
      run(undefined, {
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
  for (let i = 0; i < ids.length; i += HYDRATE_CHUNK_SIZE)
    fetchChunk(ids.slice(i, i + HYDRATE_CHUNK_SIZE), { timeoutMs: timeoutNow() });
  return { missing: ids.length, left: missing().length };
}

/**
 * Fill the current plans tree, the one tree every coordination tool reads whole. Fail-open: a
 * problem is a warning, and the tools then download what they read. `fetchRef(refspec,
 * { timeoutMs })` refreshes the plans ref first; `false` means the caller just did. `budgetCapMs` is
 * what is left of the caller's own call.
 */
export function hydratePlans({
  dir,
  env = process.env,
  log,
  err,
  now = Date.now,
  budgetCapMs = Infinity,
  fetchRef,
  fetchObjects,
}) {
  const started = now();
  try {
    const budgetMs = Math.min(
      budgetCapMs,
      positive(env[HYDRATE_TIMEOUT_ENV], HYDRATE_TOTAL_BUDGET_MS),
    );
    const run = gitRunner(dir);
    const remaining = () => budgetLeft(budgetMs, started, now);
    const boundedGit = (...args) =>
      run(undefined, {
        timeout: Math.min(HYDRATE_CHUNK_TIMEOUT_MS, remaining()),
        killSignal: 'SIGTERM',
      })(...args);
    if (fetchRef !== false) {
      // Single-branch cloud clones do not track plans, so the refspec is named.
      const refresh =
        fetchRef ||
        ((refspec, { timeoutMs }) => {
          // A filtered fetch would turn a full clone into a promisor partial clone.
          const filter = isPromisor(boundedGit) ? [`--filter=${REPAIR_FILTER}`] : [];
          run(C_LOCALE, { timeout: Math.min(timeoutMs, remaining()), killSignal: 'SIGTERM' })(
            'fetch',
            ...filter,
            '--no-tags',
            '--quiet',
            'origin',
            refspec,
          );
        });
      try {
        refresh(`+${PLANS_REF}:${PLANS_TRACKING}`, {
          timeoutMs: Math.min(HYDRATE_CHUNK_TIMEOUT_MS, remaining()),
        });
      } catch (e) {
        if (String(e.stderr || e.message).includes(`couldn't find remote ref ${PLANS_REF}`)) {
          log('hydrate: skipped (coord/plans absent on origin)');
          return;
        }
        throw e;
      }
    }
    const tip = boundedGit('for-each-ref', '--format=%(objectname)', PLANS_TRACKING).trim();
    if (!tip) {
      log('hydrate: skipped (coord/plans remote-tracking ref absent)');
      return;
    }
    const { missing, left } = fillTrees(dir, [`${tip}^{tree}`], {
      budgetMs,
      now,
      started,
      fetchObjects,
    });
    log(
      missing === 0
        ? 'hydrate: nothing to do'
        : `hydrate: fetched ${missing - left} coord/plans blobs in ${secs(now() - started)}s (${left} still missing)`,
    );
  } catch (e) {
    err(`hydrate: WARNING — ${e.message}; continuing with lazy fetching`);
  }
}

// ── command line ───────────────────────────────────────────────────────────────────────

// Wait for a running preparation (never longer than `waitMs`), then prove the history offline.
export function readiness(dir, { waitMs, now = Date.now, sleep = sleepSync } = {}) {
  const git = gitRunner(dir)();
  const lock = lockPathOf(git);
  const until = now() + waitMs;
  for (;;) {
    const text = readExclusive(lock);
    if (text === undefined || ownerGone(lock, text)) break;
    if (now() >= until)
      return { ready: false, reason: `a history preparation still runs after ${secs(waitMs)}s` };
    sleep(POLL_MS);
  }
  const s = historyState(dir);
  if (s.state === 'complete')
    return {
      ready: true,
      tip: s.tip,
      commits: s.commits,
      oldContents: isPromisor(git) ? 'on demand' : 'local',
    };
  const reason = {
    'no-ref': 'this checkout has no origin/master',
    cut: `${s.cutting} shallow boundary line(s) still hide part of master's history`,
    short: `master's history is not complete here (${s.reason})`,
  }[s.state];
  return { ready: false, reason, repair: 'node scripts/coord/fetch-origin.mjs --cloud-history' };
}

// Default wait of `ready`: the full fetch's own limit, since that is what it waits for.
const READY_WAIT_S = FULL_FETCH_TIMEOUT_MS / 1000;
// `fill` reads one range of a day or a week: the base tree of seven days lacked 36,232 file
// contents on 2026-12-27 (plan 9066). It gets the preparation's own bound, under a 600 s call.
const FILL_BUDGET_MS = DEEPEN_TOTAL_BUDGET_MS;

function cli(argv, dir) {
  const [verb, ...rest] = argv;
  const seconds = rest.length === 0 ? READY_WAIT_S : Number(rest[1]);
  if (
    verb === 'ready' &&
    (rest.length === 0 || (rest.length === 2 && rest[0] === '--wait-seconds')) &&
    seconds >= 0
  ) {
    const result = readiness(dir, { waitMs: seconds * 1000 });
    console.log(JSON.stringify(result));
    return result.ready ? 0 : 1;
  }
  if (verb === 'fill' && rest.length === 1 && rest[0] !== '' && !rest[0].startsWith('-')) {
    const started = Date.now();
    const ends = gitRunner(dir)(OFFLINE, { stdio: ['ignore', 'pipe', 'pipe'] })(
      'rev-parse',
      '--revs-only',
      rest[0],
    )
      .split('\n')
      .map((l) => l.trim().replace(/^\^/, ''))
      .filter(Boolean);
    if (ends.length === 0) throw new Error(`${rest[0]} names no commit in this checkout`);
    const { missing, left } = fillTrees(
      dir,
      ends.map((e) => `${e}^{tree}`),
      { budgetMs: FILL_BUDGET_MS, chunkTimeoutMs: DEEPEN_ROUND_TIMEOUT_MS },
    );
    console.log(
      `cloud-history: filled ${missing - left} of ${missing} missing file contents in ` +
        `${secs(Date.now() - started)}s`,
    );
    return left === 0 ? 0 : 1;
  }
  console.error('usage: cloud-history.mjs ready [--wait-seconds <n>] | fill <commit|range>');
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = cli(process.argv.slice(2), process.cwd());
  } catch (e) {
    console.error(`cloud-history: FAILED — ${String(e.stderr || e.message).trim()}`);
    process.exitCode = 1;
  }
}
