#!/usr/bin/env node
// scripts/coord/usage-broadcast.mjs — the usage broadcast (plan 1970, follow-up to 1958).
//
// Cloud routines cannot read the account's usage anywhere in the sandbox
// (plan 1958 closed every token route with live evidence: no .credentials.json,
// FD-passed session token, 8.0h expiry on a provisioned copy, setup-token 403 on
// the usage endpoint). But they CAN read the repo they cloned. So the machine
// that can read usage publishes the NUMBER, and each routine firing decides for
// itself:
//
//   publish  (local, scheduled every ~10 min)
//     For every local account (~/.claude* config dirs), read the WEEKLY window
//     seven_day {utilization, resets_at} — cache-first from <configDir>/.usage_cache.json
//     (fresh when a session ran orchestrator-usage-refresh recently; the endpoint itself
//     rate-limits, 429 observed live), else the oauth/usage endpoint. Push one
//     usage-state.json to the dedicated ref refs/usage-state on origin, from a
//     dedicated bare repo (NEVER the main checkout: no .husky pre-push every
//     10 min, no index.lock contention with parallel sessions).
//
//   check [--threshold N]  (run by routines as Step 0; also works locally)
//     Fetch the ref, look up this account (CLAUDE_CODE_ACCOUNT_UUID in the cloud
//     sandbox, .claude.json locally), and print USAGE-GUARD: STOP (exit 10) /
//     GO (exit 0).
//
// THE DECISION RULE (the monotonicity insight, operator 2026-07-17): within one
// usage window utilization only ever RISES; it resets at that window's resets_at.
// So a published reading >= threshold with a FUTURE resets_at is trustworthy
// regardless of publish age — resets_at IS the staleness horizon. There is no
// mtime/aging cutoff on purpose: a machine that sleeps at 96% keeps the drains
// skipped until the window actually resets, then fails open.
//
// THE WINDOW is the account's overall WEEKLY usage (seven_day) since plan 8074 (operator
// ruling 2026-12-17: no five-hour limit any more). New cloud runs skip at or above
// cloud-usage-guard.mjs DEFAULT_THRESHOLD (95% since plan 8452). five_hour is neither published nor read.
//
// THE PUBLISHER'S RECORD (plan 8074): what this machine last pushed lives in its own ref
// PUBLISHED_REF in the bare repo. When that record is missing or unreadable the publisher
// recovers it from the published ref on origin (a confirmed-absent remote is a first
// publish; a failed lookup skips the cycle, never guesses), and every push carries a lease
// on the remote value the record names, so an intervening publication is never overwritten.
// The record advances only after a successful push.
//
// FAIL-OPEN everywhere (same contract as cloud-usage-guard.mjs): missing ref,
// missing account, parse error, fetch error → GO. A broken broadcast must never
// dark the drains.

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteJsonSync, rmTempPath, TMP_SEP } from './atomic-write.mjs';
import { getUsage, parseThreshold, verdict, weeklyFromUsage } from './cloud-usage-guard.mjs';
import { loadCoordConfig, resolveConfigDir } from './coord-config.mjs';
import { githubUrlFromProxyOrigin } from './ensure-coord-reroute.mjs';
import { reapStaleExclusive, releaseOwned, tryCreateExclusive } from './excl-lock.mjs';
import { USAGE_CACHE_FRESH_MS } from './usage-parse.mjs';
import { tokenFromCredentials } from './orchestrator-usage-refresh.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { currentCheckoutRoot, gitRepoIsolatedEnv } from './child-env.mjs';

const BROADCAST_REF = process.env.USAGE_BROADCAST_REF || 'refs/usage-state';
const LOCAL_REF = 'refs/usage-broadcast-state'; // where `check` fetches the ref locally
// The publisher's own record of its last successful push, inside its bare repo (plan 8074).
// Deliberately NOT BROADCAST_REF: that local copy was found as 41 zero bytes on 2026-12-17,
// which made every update-ref fail and every cycle publish as if for the first time.
const PUBLISHED_REF = 'refs/usage-broadcast/published';
// The ref the recovery fetches the remote publication into, inside a THROWAWAY repo: a repo
// holding a zero-filled ref can neither fetch nor receive objects (measured 2026-12-17: "did
// not send all necessary objects", "missing necessary objects"), and git cannot delete such
// a ref, so the recovery never fetches into the publisher's own repo.
const RECOVERED_REF = 'refs/usage-broadcast/recovered';
const PAYLOAD_FILE = 'usage-state.json';
const STOP_EXIT = 10; // same contract as cloud-usage-guard.mjs (threshold default lives there too)
const GIT_TIMEOUT_MS = 30_000;
// Resolve lazily: importing the pure helpers must not read the host's config.
export function resolveStateDir({
  env = process.env,
  repoRoot = scriptRepoRoot(),
  home = homedir(),
} = {}) {
  return (
    env.USAGE_BROADCAST_STATE_DIR ||
    join(home, loadCoordConfig(repoRoot).usageBroadcastStateDir ?? '.coord-usage-broadcast')
  );
}

let stateDir;
function getStateDir() {
  return (stateDir ??= resolveStateDir());
}
// 429 backoff (plan 1980): the endpoint blocks per-ACCOUNT (Retry-After up to
// 3600 observed live 2026-07-16/17) and re-poking a blocked account every
// publish cycle keeps re-tripping the block. Keyed by account UUID — never the
// config-dir name: two dirs can share one account (gmail's ~/.claude +
// ~/.claude-home), and a name-keyed horizon would let the sibling dir keep
// hitting the same blocked account (review 1980 [0]). Persisted in the state directory
// so the horizon survives across cycles.
const BACKOFF_FILE_NAME = 'endpoint-backoff.json';
const BACKOFF_DEFAULT_S = 600; // 429 with no usable Retry-After (statusline uses the same)
const BACKOFF_CAP_S = 7200; // absurd/hostile header guard — never park an account for days
const LOG_MAX_BYTES = 1_000_000;
const LOCK_STALE_MS = 5 * 60 * 1000; // a publish takes seconds; older lock = crashed run

// --- pure helpers (unit-tested) ------------------------------------------------

// Shared timestamp parse: ms since epoch, or null when absent/unparseable
// (review-2 1970 [8] — one copy instead of the same Date.parse guard in every caller).
export function parseMs(v) {
  const t = Date.parse(v ?? '');
  return Number.isFinite(t) ? t : null;
}

// One broadcast entry for an account, from a parsed usage payload. null when the
// payload has no usable WEEKLY window (plan 8074; a five_hour object is ignored).
// `email` (plan 8304) says whose number it is: a config-dir name is no proof of an account.
export function entryFromUsage(usage, { configDir, sampledAt, email }) {
  const weekly = weeklyFromUsage(usage);
  if (!weekly) return null;
  return { configDir, ...(email ? { email } : {}), sampledAt, seven_day: weekly };
}

// Is an entry's weekly window still current? Only while its own resets_at horizon is
// still ahead — past that, the week it described is over.
export function entryStillValid(entry, nowMs) {
  const t = parseMs(entry?.seven_day?.resets_at);
  return t !== null && t > nowMs;
}

// Merge this cycle's fresh readings over the previously published accounts.
// An account with no fresh reading keeps its previous entry while still valid
// (machine can read some accounts and not others). A fresh reading wins ONLY
// when its sample is at least as new as the retained previous one — this
// cycle's reading can be a STALE-CACHE fallback, and letting it overwrite a
// fresher published entry would downgrade e.g. a live 90% to a pre-spike 70%
// and flip check() to a false GO (review 1970 [1]).
// Both sides must still be current: an expired previous entry is dropped, and so is an
// expired fresh one (a stale cache from last week must not be published as this week's).
export function mergeReadings({ fresh, previous, nowMs }) {
  const out = {};
  for (const [uuid, entry] of Object.entries(previous ?? {})) {
    if (entryStillValid(entry, nowMs)) out[uuid] = entry;
  }
  for (const [uuid, entry] of Object.entries(fresh)) {
    if (!entryStillValid(entry, nowMs)) continue;
    const prevT = parseMs(out[uuid]?.sampledAt);
    const freshT = parseMs(entry?.sampledAt);
    if (prevT !== null && (freshT === null || prevT > freshT)) continue;
    out[uuid] = entry;
  }
  return out;
}

// Did anything gate-relevant change? Compares the utilization/resets_at numbers
// only — NOT sampledAt — so an unchanged-but-resampled cycle skips the push.
export function accountsChanged(a, b) {
  // Sorted keys: JSON.stringify is insertion-order-sensitive, and merge order
  // shifts when a previous entry expires out and re-enters via fresh — identical
  // VALUES must never trigger a push (observed live: two byte-equal-value
  // payloads pushed back-to-back because one account re-entered after another).
  const gateView = (accounts) => {
    const v = {};
    for (const uuid of Object.keys(accounts ?? {}).sort()) {
      const e = accounts[uuid];
      v[uuid] = { seven_day: e.seven_day ?? null };
    }
    return v;
  };
  return JSON.stringify(gateView(a)) !== JSON.stringify(gateView(b));
}

// The Step-0 decision for one account's entry. Fail-open: only a usable
// utilization with a FUTURE resets_at can STOP. sampledAt is deliberately not
// consulted — resets_at is the staleness horizon (see header).
// Reads the entry's WEEKLY window (plan 8074); an old payload entry that also carries a
// five_hour object decides on its seven_day all the same.
export function decide({ entry, nowMs, threshold }) {
  if (!entry) return { decision: 'GO', reason: 'no-entry-for-account' };
  const util = entry.seven_day?.utilization;
  if (typeof util !== 'number' || !Number.isFinite(util) || util < 0) {
    return { decision: 'GO', reason: 'no-utilization' };
  }
  const resetsMs = parseMs(entry.seven_day?.resets_at);
  if (resetsMs === null) return { decision: 'GO', reason: 'bad-resets-at', util };
  if (resetsMs <= nowMs) return { decision: 'GO', reason: 'week-reset-since-publish', util };
  const v = verdict(util, threshold);
  return {
    decision: v,
    reason: v === 'STOP' ? 'over-threshold' : 'under-threshold',
    util,
    resetsAt: entry.seven_day.resets_at,
  };
}

// Reap orphaned atomic-write temps for the backoff file (`endpoint-backoff.json.tmp.<pid>`
// a hard-killed publish left behind). atomic-write.mjs's contract leaves orphan
// sweeping to callers (its header names test-queue as the pattern);
// TMP_SEP is the shared tmp-naming contract — never re-spell '.tmp.'. We run under
// the publish lock so no sibling is legitimately mid-write; the LOCK_STALE_MS age
// gate keeps the sweep conservative anyway. Best-effort — a failed reap never
// blocks the write (review 1980 [2]).
function reapOrphanBackoffTemps() {
  const prefix = `${BACKOFF_FILE_NAME}${TMP_SEP}`;
  let entries;
  try {
    entries = readdirSync(getStateDir());
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    try {
      const p = join(getStateDir(), name);
      if (Date.now() - statSync(p).mtimeMs > LOCK_STALE_MS) rmTempPath(p);
    } catch {
      /* raced another sweep, or still held — inert either way, retry on the next write */
    }
  }
}

// Is the account's live-endpoint backoff still in force? Keys are account UUIDs. (plan 1980)
export function backoffActive(map, name, nowMs) {
  const untilMs = map?.[name]?.untilMs;
  return typeof untilMs === 'number' && untilMs > nowMs;
}

// New map with `name` backed off for Retry-After seconds (default when the
// header was absent/unusable, capped against hostile values). Pure — caller
// persists. Expired siblings are pruned on the way so the file can't grow
// monotonically across account renames.
export function backoffUpdate(map, name, { retryAfterS, status, nowMs }) {
  const s = Math.min(
    typeof retryAfterS === 'number' && retryAfterS > 0 ? retryAfterS : BACKOFF_DEFAULT_S,
    BACKOFF_CAP_S,
  );
  const out = {};
  for (const [k, v] of Object.entries(map ?? {})) {
    if (backoffActive(map, k, nowMs)) out[k] = v;
  }
  out[name] = { untilMs: nowMs + s * 1000, status };
  return out;
}

// --- shared plumbing -----------------------------------------------------------

function git(args, { cwd, gitDir, input } = {}) {
  const full = gitDir ? [`--git-dir=${gitDir}`, ...args] : args;
  return execFileSync('git', full, {
    cwd,
    input,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: gitRepoIsolatedEnv({
      // Deterministic commit ident — never depend on this machine's git config.
      GIT_AUTHOR_NAME: 'usage-broadcast',
      GIT_AUTHOR_EMAIL: 'usage-broadcast@local',
      GIT_COMMITTER_NAME: 'usage-broadcast',
      GIT_COMMITTER_EMAIL: 'usage-broadcast@local',
    }),
  }).trim();
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

// The checkout this script file lives in (scripts/ under the repo root) — used
// only to derive the origin URL for the publisher's bare repo.
function scriptRepoRoot() {
  return repoRootFrom(dirname(fileURLToPath(import.meta.url)));
}

function ensureStateDir() {
  mkdirSync(getStateDir(), { recursive: true });
}

// One-line failure detail: first line of the message PLUS the first non-empty
// stderr line — execFileSync's message alone is just "Command failed: <cmd>",
// which hides the actual git reason (review 1970 [0]).
export function errDetail(e) {
  const msg = String(e?.message ?? e).split('\n')[0];
  let stderrLine = null;
  if (typeof e?.stderr === 'string') {
    // Prefer the fatal:/error: line — git often prints a target/progress line
    // first (`To https://…`), which is not the reason (review-2 1970 [3]).
    const lines = e.stderr
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    // `remote: error:` / `remote: fatal:` are GitHub-side rejections (review-3 1970 [2]).
    stderrLine = lines.find((l) => /^(remote: ?)?(fatal|error):/i.test(l)) ?? lines[0] ?? null;
  }
  return stderrLine ? `${msg} — ${stderrLine}` : msg;
}

function log(line) {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(stamped);
  try {
    ensureStateDir();
    const logPath = join(getStateDir(), 'publish.log');
    if (existsSync(logPath) && statSync(logPath).size > LOG_MAX_BYTES) {
      renameSync(logPath, `${logPath}.old`); // one-generation rotation
    }
    appendFileSync(logPath, `${stamped}\n`);
  } catch {
    /* logging must never fail the publish */
  }
}

// --- publish -------------------------------------------------------------------

// Every ~/.claude* config dir that names an account. Two dirs can point at the
// same account (gmail's ~/.claude + ~/.claude-home) — the caller dedupes by uuid.
function discoverConfigDirs() {
  const home = homedir();
  const out = [];
  for (const name of readdirSync(home)) {
    if (!/^\.claude/.test(name)) continue;
    const dir = join(home, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const account = readJson(join(dir, '.claude.json'))?.oauthAccount;
    if (account?.accountUuid)
      out.push({ dir, name, uuid: account.accountUuid, email: account.emailAddress });
  }
  return out;
}

// Best-effort reading for one config dir: a fresh usage cache first (the
// endpoint rate-limits — 429 observed live even on single calls), then a live
// endpoint call with the dir's own token (skipped when the token is already past
// its 8h expiresAt — a guaranteed 401, or while a 429 backoff horizon is in
// force — re-poking a Cloudflare-blocked account keeps re-tripping the block,
// plan 1980), then a STALE cache as last resort: by the monotonicity rule a
// stale reading is still gate-valid while its resets_at is future, and
// merge/decide judge exactly that — better than dropping the account.
// A 429 response additionally reports { rateLimited: { retryAfterS } } so the
// caller can persist the new backoff horizon (single write, under the lock).
// The backoff map is keyed by account UUID (see the constant block) — the skip
// must cover every dir that fronts the blocked account, not just the dir that
// drew the 429.
async function readAccountUsage({ dir, name, uuid, email }, backoffMap) {
  const cacheEntry = readCacheEntry(dir, name, email);
  if (cacheEntry && Date.now() - cacheEntry.mtimeMs < USAGE_CACHE_FRESH_MS) {
    return { entry: cacheEntry.entry, source: 'cache' };
  }
  const creds = readJson(join(dir, '.credentials.json'));
  const token = tokenFromCredentials(creds);
  const expiresAt = creds?.claudeAiOauth?.expiresAt;
  let miss = 'no-token';
  let rateLimited;
  if (token && backoffActive(backoffMap, uuid, Date.now())) {
    miss = 'backoff';
  } else if (token && !(typeof expiresAt === 'number' && expiresAt <= Date.now())) {
    const { status, body, retryAfterS } = await getUsage(token, { timeoutMs: 10_000 });
    if (status === 200) {
      let usage = null;
      try {
        usage = JSON.parse(body);
      } catch {
        /* bad JSON — fall through to stale cache */
      }
      const entry =
        usage &&
        entryFromUsage(usage, { configDir: name, sampledAt: new Date().toISOString(), email });
      if (entry) return { entry, source: 'endpoint' };
      miss = 'endpoint-unusable';
    } else {
      miss = `http-${status}`;
      if (status === 429) rateLimited = { retryAfterS };
    }
  } else if (token) {
    miss = 'token-expired';
  }
  if (cacheEntry) return { entry: cacheEntry.entry, source: `stale-cache(${miss})`, rateLimited };
  return { entry: null, source: miss, rateLimited };
}

function readCacheEntry(dir, name, email) {
  try {
    const cachePath = join(dir, '.usage_cache.json');
    const mtimeMs = statSync(cachePath).mtimeMs;
    const usage = readJson(cachePath);
    const entry =
      usage &&
      entryFromUsage(usage, {
        configDir: name,
        sampledAt: new Date(mtimeMs).toISOString(),
        email,
      });
    return entry ? { entry, mtimeMs } : null;
  } catch {
    return null;
  }
}

// The publisher's own bare repo — bootstrap on first run. Bare ⇒ no .husky
// hooks, no index, no worktree: nothing shared with the sessions' checkouts.
function ensureBareRepo() {
  const bare = join(getStateDir(), 'repo.git');
  if (!existsSync(join(bare, 'HEAD'))) {
    ensureStateDir();
    // git-init-env-ok: init --bare <dir> is immune to a leaked GIT_DIR (plan 4876 matrix)
    git(['init', '--bare', '--quiet', bare]);
  }
  return bare;
}

// Single-machine publish mutex on the repo's shared O_EXCL primitives
// (excl-lock.mjs — review-2 1970 [0]/[4]/[5]: EEXIST is the ONLY "held" signal,
// the reap is rename-then-unlink so two stealers can't both win, and release is
// ownership-checked so a long-stalled run never deletes its stealer's live
// lock). Two overlapping publishes could otherwise force-push an OLDER snapshot
// over a fresher one and flip check() to a false GO (review 1970 [2]).
// Returns { held: true } (skip the cycle), or { lockPath, token }. A
// non-contention I/O failure (EPERM/ENOSPC/AV) also SKIPS the cycle — but
// loudly (review-3 1970 [0]: publishing unlocked re-opens the very race the
// mutex closes, while a skipped cycle only costs ≤10 min of staleness and the
// check side fails open anyway; the loud log is what round 2's silent-death
// finding actually required).
function acquirePublishLock() {
  const lockPath = join(getStateDir(), 'publish.lock');
  const token = `${process.pid} ${new Date().toISOString()} ${Math.random().toString(36).slice(2, 10)}`;
  try {
    ensureStateDir();
    if (tryCreateExclusive(lockPath, token)) return { lockPath, token };
    let stale = false;
    try {
      stale = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
    } catch {
      /* vanished under us — the holder just released; take the fresh-create path */
      if (tryCreateExclusive(lockPath, token)) return { lockPath, token };
      return { held: true };
    }
    if (stale && reapStaleExclusive(lockPath, `${process.pid}`)) {
      if (tryCreateExclusive(lockPath, token)) return { lockPath, token };
    }
    return { held: true };
  } catch (e) {
    log(`publish: WARN lock unavailable (${errDetail(e)}) — skipped this cycle (fail-closed)`);
    return { held: true, warned: true };
  }
}

// Read PAYLOAD_FILE's JSON out of `ref` via ls-tree + cat-file — one shared
// blob-read for both the publisher's bare repo and check()'s checkout (review-3
// 1970 [5]); never the ref:path form (MSYS mangles colon-paths on Windows).
function readPayloadJson(ref, opts) {
  const treeLine = git(['ls-tree', ref, PAYLOAD_FILE], opts);
  const blob = treeLine.split(/\s+/)[2];
  if (!blob) throw new Error(`no ${PAYLOAD_FILE} in ${ref}`);
  return JSON.parse(git(['cat-file', 'blob', blob], opts));
}

// The publisher's record: the commit it last pushed, read from PUBLISHED_REF. null when the
// ref is missing, unreadable or does not hold a parseable payload.
function readRecord(bare) {
  try {
    const sha = git(['rev-parse', '--verify', '--quiet', `${PUBLISHED_REF}^{commit}`], {
      gitDir: bare,
    });
    if (!/^[0-9a-f]{40,64}$/.test(sha)) return null;
    const payload = readPayloadJson(sha, { gitDir: bare });
    if (!payload || typeof payload.accounts !== 'object' || payload.accounts === null) return null;
    return { sha, accounts: payload.accounts };
  } catch {
    return null;
  }
}

// Point PUBLISHED_REF at `commit`. Its failure never fails the cycle: without a record the
// next cycle recovers from the remote again (one ls-remote + fetch), which is still correct.
function writeRecord(bare, commit, log, why) {
  try {
    git(['update-ref', PUBLISHED_REF, commit], { gitDir: bare });
  } catch (e) {
    log(`publish: WARN publisher record update failed after ${why} (${errDetail(e)})`);
  }
}

// Ask the remote what `ref` holds: { ok: true, sha: '<sha>' } or { ok: true, sha: '' } when it
// CONFIRMS the ref is absent; { ok: false, reason } when the lookup itself fails. The one
// ls-remote parser, shared by resolvePrevious and the push-failure decision.
export function remoteRefSha(bare, originUrl, ref) {
  let listing;
  try {
    listing = git(['ls-remote', originUrl, ref], { gitDir: bare });
  } catch (e) {
    return { ok: false, reason: `remote lookup failed (${errDetail(e)})` };
  }
  const line = listing
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .find((parts) => parts[1] === ref);
  return { ok: true, sha: line ? line[0] : '' };
}

// What this publisher builds on this cycle (plan 8074):
//   { ok: true, accounts, expected, source }  expected = the remote value the push leases on
//                                             ('' = the remote ref must not exist yet)
//   { ok: false, reason }                     history is uncertain → skip the cycle
// Source order: the publisher's own record; else the verified remote publication, read
// through a throwaway repo; else, only when the remote CONFIRMS the ref is absent, a first
// publish. A recovery writes no record: the record only ever names a commit this publisher
// pushed itself, and the next successful push writes it.
// `ref` is the published ref (BROADCAST_REF unless a test names another: stock git refuses a
// one-level ref like refs/usage-state on a local origin, GitHub accepts it).
export function resolvePrevious({ bare, originUrl, log = () => {}, ref = BROADCAST_REF }) {
  const record = readRecord(bare);
  if (record)
    return { ok: true, accounts: record.accounts, expected: record.sha, source: 'record' };

  const remote = remoteRefSha(bare, originUrl, ref);
  if (!remote.ok) return { ok: false, reason: remote.reason };
  if (!remote.sha) return { ok: true, accounts: {}, expected: '', source: 'first-publish' };

  let sha;
  let payload;
  let scratch = null;
  try {
    scratch = mkdtempSync(join(tmpdir(), 'usage-broadcast-recovery-'));
    // git-init-env-ok: init --bare <dir> is immune to a leaked GIT_DIR (plan 4876 matrix)
    git(['init', '--bare', '--quiet', scratch]);
    git(['fetch', '--quiet', '--no-tags', originUrl, `+${ref}:${RECOVERED_REF}`], {
      gitDir: scratch,
    });
    sha = git(['rev-parse', '--verify', '--quiet', `${RECOVERED_REF}^{commit}`], {
      gitDir: scratch,
    });
    payload = readPayloadJson(sha, { gitDir: scratch });
  } catch (e) {
    return { ok: false, reason: `remote publication unreadable (${errDetail(e)})` };
  } finally {
    if (scratch) {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch {
        /* a leftover temp repo is inert */
      }
    }
  }
  if (!payload || typeof payload.accounts !== 'object' || payload.accounts === null) {
    return { ok: false, reason: 'remote publication has no accounts object' };
  }
  log(
    `publish: publisher record missing or unreadable — recovered ${sha.slice(0, 10)} from the remote`,
  );
  return { ok: true, accounts: payload.accounts, expected: sha, source: 'recovered' };
}

// Push `payload` with a lease on `expected`. Returns { pushed: true, commit } or
// { pushed: false, leaseRejected, detail }. Only a successful push moves the record.
export function pushPayload(payload, { originUrl, bare, expected, log, ref }) {
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  const blob = git(['hash-object', '-w', '--stdin'], { gitDir: bare, input: json });
  const tree = git(['mktree'], { gitDir: bare, input: `100644 blob ${blob}\t${PAYLOAD_FILE}\n` });
  const commit = git(['commit-tree', tree, '-m', `usage-state ${payload.publishedAt}`], {
    gitDir: bare,
  });
  try {
    // No '+' on the refspec: the lease alone grants the (non-fast-forward) update, and only
    // while the remote still holds `expected` (empty = must not exist).
    git(
      ['push', '--quiet', `--force-with-lease=${ref}:${expected}`, originUrl, `${commit}:${ref}`],
      { gitDir: bare },
    );
  } catch (e) {
    // Whether the lease refused is decided by what the remote holds now, never by the wording
    // of git's stderr (a transport may print no such line). A failed lookup is a plain failure:
    // the record stays and the next cycle retries.
    const remote = remoteRefSha(bare, originUrl, ref);
    return {
      pushed: false,
      leaseRejected: remote.ok && remote.sha !== expected,
      detail: errDetail(e),
    };
  }
  writeRecord(bare, commit, log, 'push');
  return { pushed: true, commit };
}

// One publish cycle after the readings are in, under the publish lock. Exported for the
// isolated-repository tests (plan 8074 A3/A4). Returns { action, ... } with action one of
// 'pushed' | 'unchanged' | 'skipped' | 'lease-rejected'; a plain push failure throws.
export function publishAccounts({
  bare,
  originUrl,
  fresh,
  nowMs,
  notes = [],
  log = () => {},
  ref = BROADCAST_REF,
}) {
  const prev = resolvePrevious({ bare, originUrl, log, ref });
  if (!prev.ok) {
    log(`publish: WARN history uncertain — ${prev.reason}; skipped this cycle (no overwrite)`);
    return { action: 'skipped', reason: prev.reason };
  }
  const accounts = mergeReadings({ fresh, previous: prev.accounts, nowMs });
  // A first publish with nothing current to say pushes nothing either.
  if (!accountsChanged(accounts, prev.accounts)) {
    log(
      `publish: unchanged (${Object.keys(accounts).length} account(s); ${prev.source}; ${notes.join(', ')}) — skipped push`,
    );
    return { action: 'unchanged', accounts };
  }
  const payload = { version: 1, publishedAt: new Date(nowMs).toISOString(), accounts };
  const res = pushPayload(payload, { originUrl, bare, expected: prev.expected, log, ref });
  if (!res.pushed) {
    if (res.leaseRejected) {
      // The remote moved since our record (another publisher, or a lost record's stale
      // view). Drop the record so the next cycle recovers the newer publication and merges.
      try {
        git(['update-ref', '-d', PUBLISHED_REF], { gitDir: bare });
      } catch {
        /* an unreadable record is ignored by readRecord anyway */
      }
      log(
        `publish: WARN remote changed since the publisher record (${res.detail}); record dropped, next cycle recovers`,
      );
      return { action: 'lease-rejected', detail: res.detail };
    }
    throw new Error(`push failed: ${res.detail}`);
  }
  const summary = Object.values(accounts)
    .map((e) => `${e.configDir}:${e.seven_day.utilization}%`)
    .join(' ');
  log(
    `publish: pushed ${res.commit.slice(0, 10)} → ${ref} (weekly ${summary}; ${prev.source}; ${notes.join(', ')})`,
  );
  return { action: 'pushed', commit: res.commit, accounts };
}

async function publish() {
  const lock = acquirePublishLock();
  if (lock.held) {
    if (!lock.warned) log('publish: another publish holds the lock — skipped this cycle');
    return 0;
  }
  try {
    return await publishLocked();
  } finally {
    releaseOwned(lock.lockPath, (text) => text === lock.token);
  }
}

async function publishLocked() {
  const nowMs = Date.now();

  // Per-account reads are independent — start them FIRST so the network-bound
  // fetches overlap the synchronous git subprocess reads below (review 1970 [7],
  // review-3 1970 [4]); cold-cache cycles would otherwise serialize N × 10s.
  // The 429-backoff map is read ONCE here and new horizons are written ONCE
  // after the reads settle — the publish lock serializes writers (plan 1980).
  const backoffPath = join(getStateDir(), BACKOFF_FILE_NAME);
  let backoffMap = readJson(backoffPath) ?? {};
  const readingsP = Promise.all(
    discoverConfigDirs().map(async (cfg) => ({
      cfg,
      ...(await readAccountUsage(cfg, backoffMap)),
    })),
  );
  const bare = ensureBareRepo();
  const readings = await readingsP;
  const fresh = {};
  const notes = [];
  let backoffDirty = false;
  for (const { cfg, entry, source, rateLimited } of readings) {
    notes.push(`${cfg.name}=${source}`);
    if (rateLimited) {
      backoffMap = backoffUpdate(backoffMap, cfg.uuid, {
        retryAfterS: rateLimited.retryAfterS,
        status: 429,
        nowMs,
      });
      backoffDirty = true;
      log(
        `publish: 429 from ${cfg.name} — account backoff until ${new Date(backoffMap[cfg.uuid].untilMs).toISOString()}`,
      );
    }
    if (!entry) continue;
    // Two dirs for one account: keep the newer sample.
    const seen = fresh[cfg.uuid];
    if (!seen || Date.parse(entry.sampledAt) > Date.parse(seen.sampledAt)) fresh[cfg.uuid] = entry;
  }
  if (backoffDirty) {
    try {
      ensureStateDir();
      reapOrphanBackoffTemps();
      atomicWriteJsonSync(backoffPath, backoffMap);
    } catch (e) {
      // A lost horizon only costs one extra probe next cycle — never fail the publish.
      log(`publish: WARN backoff state write failed (${errDetail(e)})`);
    }
  }

  const originUrl = git(['remote', 'get-url', 'origin'], { cwd: scriptRepoRoot() });
  publishAccounts({ bare, originUrl, fresh, nowMs, notes, log });
  return 0;
}

// --- check ---------------------------------------------------------------------

function ownAccountUuid() {
  if (process.env.CLAUDE_CODE_ACCOUNT_UUID) return process.env.CLAUDE_CODE_ACCOUNT_UUID;
  return readJson(join(resolveConfigDir(), '.claude.json'))?.oauthAccount?.accountUuid ?? null;
}

// The repo `check` operates on: the checkout the caller stands in (a routine
// runs at its clone root — currentCheckoutRoot, review-3 1970
// [6]), else the checkout this script lives in (review-2 1970 [7]).
function checkRepoRoot() {
  try {
    return currentCheckoutRoot();
  } catch {
    return scriptRepoRoot();
  }
}

// Read the payload blob without ref:path syntax (MSYS on Windows mangles the
// colon-path form — memory: git show ref:path is unusable under Git-for-Windows).
// Retry-once on a failed origin fetch (review-2 1970 [1] — transient blips must
// not degrade the gate to a false GO): against the github URL DERIVED from a
// proxy origin (ensure-coord-reroute.mjs's derivation, never hardcoded — the
// cloud sandbox pins origin to a git proxy only known to serve refs/heads/*,
// and the routine preamble's credential helper answers github.com), or against
// origin itself when it isn't the proxy (the local case). The one reader of the published numbers:
// the stall sweep (scripts/project/wake-stalls.mjs, plan 8304) reads them here too.
export function fetchPayload(cwd) {
  try {
    git(['fetch', '--quiet', 'origin', `+${BROADCAST_REF}:${LOCAL_REF}`], { cwd });
  } catch {
    const originUrl = git(['remote', 'get-url', 'origin'], { cwd });
    const retryUrl = githubUrlFromProxyOrigin(originUrl) ?? 'origin';
    git(['fetch', '--quiet', retryUrl, `+${BROADCAST_REF}:${LOCAL_REF}`], { cwd });
  }
  return readPayloadJson(LOCAL_REF, { cwd });
}

function check(args) {
  const threshold = parseThreshold(args);
  let payload;
  try {
    payload = fetchPayload(checkRepoRoot());
  } catch (e) {
    console.log(`USAGE-GUARD: GO (usage-unknown — broadcast unreadable: ${errDetail(e)})`);
    return 0;
  }
  const uuid = ownAccountUuid();
  if (!uuid) {
    console.log('USAGE-GUARD: GO (usage-unknown — no account uuid on this host)');
    return 0;
  }
  const entry = payload?.accounts?.[uuid] ?? null;
  const res = decide({ entry, nowMs: Date.now(), threshold });
  if (res.decision === 'STOP') {
    console.log(
      `USAGE-GUARD: STOP (${res.util}% weekly utilization ≥ ${threshold}%, week resets ${res.resetsAt})`,
    );
    return STOP_EXIT;
  }
  const detail =
    res.reason === 'under-threshold'
      ? `${res.util}% weekly utilization < ${threshold}%`
      : `${res.reason}${typeof res.util === 'number' ? ` at ${res.util}%` : ''}`;
  console.log(`USAGE-GUARD: GO (${detail})`);
  return 0;
}

// --- CLI -----------------------------------------------------------------------

async function run() {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'publish') return publish();
  if (mode === 'check') return check(rest);
  console.error('usage: node scripts/coord/usage-broadcast.mjs <publish|check> [--threshold N]');
  return 2;
}

// Exit contract (old CLI guard, kept inside the exported entry so the path-compat shim behaves
// identically): `check` must stay fail-open even on unexpected crashes; `publish` may fail loudly
// (exit 1 shows in Task Scheduler history) - distinguished by mode.
export async function main() {
  try {
    return await run();
  } catch (e) {
    if (process.argv[2] === 'check') {
      console.log(`USAGE-GUARD: GO (usage-unknown — check error: ${errDetail(e)})`);
      return 0;
    }
    log(`ERROR: ${errDetail(e)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => {
    process.exitCode = c;
  });
}
