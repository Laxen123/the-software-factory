#!/usr/bin/env node
// The SessionStart MAIN plan-view refresh, moved off the session's clock (plan 5944).
//
// A full `plan-store-ref.mjs refresh --main` costs tens of seconds on this store (one measured
// no-op run: 74.9 s, 2026-11-09, plan 5944 § Evidence), while the SessionStart hook that ran it
// has a 10 s limit (`.claude/settings.json`). From 2026-10-28 (plan 5448 added the call) the
// harness cut the hook off on 202 of 207 sampled starts, so the refresh almost never finished
// and the session waited ~11 s for nothing. Plan 5448's intent stands: every session start
// still STARTS a refresh. Only the waiting goes.
//
// Three modes, one file:
//
//   session-start mode (`--session-start --repo <dir>`, what recover-parked-stashes-on-start.sh
//   runs, plan 9531). The whole start step in this one process and one git call: hook mode below,
//   the parked MAIN changes and the note on a short cloud history, printed as the hook's JSON.
//
//   hook mode (`--repo <dir>`). Fast and never waits on the refresh:
//     1. report the previous background refresh if it failed and nobody has reported it yet
//        (stdout: the diagnostic; session-start mode wraps it in the failure notice);
//     2. single flight: skip when a background refresh (our in-flight marker) or any other
//        refresh (the `plan-view.lock` that `refreshPlanView` takes) is alive, decided BEFORE
//        spawning, never by spawning and failing on `view-busy`;
//     3. otherwise start the worker detached and exit.
//
//   worker mode (`--worker --repo <MAIN> --token <t>`). On a cloud box it first completes
//   master's history with old file contents on demand (plan 9066: `fetch-origin.mjs
//   --cloud-history`, which waits for a foreground preparation instead of downloading twice).
//   Then it runs the existing refresh CLI, the one view writer (`refreshPlanView`), unchanged,
//   whatever the history step said; writes the outcome to the status file; clears its own marker.
//
// State lives under the git common dir, next to `plan-view.json`:
//   plan-view-refresh.inflight.json  {pid, token, startedAt}  (pid = the detached shim on win32,
//                                     which lives exactly as long as the worker it holds)
//   plan-view-refresh.last.json      {token, startedAt, finishedAt, outcome, exitCode, ...}
//   plan-view-refresh.log            the last worker's stdout/stderr
//
// The win32 two-stage spawn (detached shim + windowsHide worker) is the repo's one shape for a
// background child that must survive its spawner without flashing windows; its rationale lives
// in scripts/coord/spawn-detached-worktree-child.mjs and is not restated here.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteTextSync } from '../coord/atomic-write.mjs';
import { gitRepoIsolatedEnv } from '../coord/child-env.mjs';
import { isPidAlive } from '../coord/kill-tree.mjs';
import { spawnDetachedWorktreeChild } from '../coord/spawn-detached-worktree-child.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
// Sibling of this file's own scripts/ dir, so a test tree that copies the hooks beside a fake
// plan-store-ref.mjs exercises this file unchanged.
const PLAN_STORE_CLI = join(HERE, '..', 'plan-store-ref.mjs');
const FETCH_ORIGIN_CLI = join(HERE, '..', 'coord', 'fetch-origin.mjs');

// The worker's own cap on one refresh. Source: the one timed no-op refresh took 74.9 s
// (2026-11-09, plan 5944 § Evidence); 15 min is ~12x that, so only a wedged refresh reaches it.
const WORKER_TIMEOUT_MS = 15 * 60 * 1000;
// The history step ends by itself within 590 s (CALL_BUDGET_MS in fetch-origin.mjs); this only
// catches one that does not.
const HISTORY_TIMEOUT_MS = 10 * 60 * 1000;
// A marker or view lock older than this is stale even when its pid answers: Windows recycles
// pids and processStartTime has no win32 source, so age is the only identity check there. Derived
// from the two step limits plus a 5 min margin for the shim and the status write (both took under
// 1 s in the plan 5944 test starts, 2026-11-10, plan 5944 § Execution notes), so a live worker
// is never judged stale. The same span bounds how long a refusing view lock stays quiet.
const MARKER_MAX_AGE_MS = HISTORY_TIMEOUT_MS + WORKER_TIMEOUT_MS + 5 * 60 * 1000;
// Bound on the diagnostic carried into session context (plan 5944: a notice, not a log dump).
const DIAGNOSTIC_MAX_CHARS = 4000;

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};
const readText = (path) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};
const tryUnlink = (path) => {
  try {
    rmSync(path, { force: true });
  } catch {
    /* best effort */
  }
};

export function statePaths(common) {
  return {
    inflight: join(common, 'plan-view-refresh.inflight.json'),
    last: join(common, 'plan-view-refresh.last.json'),
    log: join(common, 'plan-view-refresh.log'),
    // The log of the failed refresh a notice reports; the next worker truncates `log`.
    failedLog: join(common, 'plan-view-refresh.failed.log'),
    viewLock: join(common, 'plan-view.lock'),
  };
}

function gitCommonDir(repo) {
  const out = spawnSync(
    'git',
    ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: gitRepoIsolatedEnv(),
    },
  );
  if (out.status !== 0)
    throw new Error((out.stderr || 'git rev-parse --git-common-dir failed').trim());
  return resolve(out.stdout.trim());
}

const PARKED_REFS = 'refs/heads/coord/parked/';

// Everything the session start asks of git, in one call (plan 9531): the shared git folder, whether
// the history is short, then the commit ids of the parked changes and their names in the same order.
function askRepository(repo) {
  const git = (...args) =>
    spawnSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      env: gitRepoIsolatedEnv(),
    });
  const glob = `--glob=${PARKED_REFS}*`;
  // prettier-ignore
  const out = git('rev-parse', '--path-format=absolute', '--git-common-dir', '--is-shallow-repository', glob, '--symbolic-full-name', glob);
  if (out.status !== 0) throw new Error((out.stderr || 'git rev-parse failed').trim());
  const [common, shallow, ...rest] = out.stdout.trim().split(/\r?\n/);
  const half = rest.length / 2;
  let parked;
  if (Number.isInteger(half)) {
    parked = rest.slice(half).map((name, i) => `${name} ${rest[i]}`);
  } else {
    // A change was parked between the two lists: ask for both columns at once.
    const listed = git('for-each-ref', '--format=%(refname) %(objectname)', PARKED_REFS);
    parked = (listed.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  }
  return { common: resolve(common), shallow: shallow === 'true', parked };
}

// Young enough to trust. An unreadable time is never trusted (it would otherwise read as live
// forever, since every comparison with NaN is false).
// A time in the future (the clock moved back) still counts as young: distrusting it would drop a
// live worker's claim and start a second refresh, which is worse than a late stale verdict.
const youngEnough = (ms, now) => Number.isFinite(ms) && now - ms <= MARKER_MAX_AGE_MS;

const markerLive = (marker, now) =>
  marker != null &&
  youngEnough(Date.parse(marker.startedAt), now) &&
  isPidAlive({ pid: marker.pid }) === true;

// `refreshPlanView`'s own lock, read the way it reads it: an owner on this host whose pid is
// alive, and (our addition: the owner file carries no start time) written recently enough that
// the pid is not a recycled one. Anything else is left for the refresh itself to judge: it
// recovers a dead owner and refuses an unknown one, and a refusal that persists is reported
// (`workerMain`).
function viewLockHeldLive(paths, now) {
  const ownerPath = join(paths.viewLock, 'owner.json');
  const owner = readJson(ownerPath);
  if (owner?.hostname !== hostname() || isPidAlive({ pid: owner.pid }) !== true) return false;
  try {
    return youngEnough(statSync(ownerPath).mtimeMs, now);
  } catch {
    return false;
  }
}

// Exclusive create through a hard link, so a reader never sees a half-written marker; a
// filesystem without hard links falls back to one exclusive write.
function createExclusive(path, body) {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, body, { flag: 'wx' });
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if (e?.code === 'EEXIST') return false;
    try {
      writeFileSync(path, body, { flag: 'wx' });
      return true;
    } catch (e2) {
      if (e2?.code === 'EEXIST') return false;
      throw e2;
    }
  } finally {
    tryUnlink(tmp);
  }
}

// Remove the marker only while it still holds the text judged, so a late clear never erases a
// newer claim. (Read-compare-unlink; the window is one unlink, the same as the reap marker's.)
function removeMarkerIf(path, predicate) {
  const text = readText(path);
  if (text != null && predicate(text)) tryUnlink(path);
}

// { claimed: true, token } or { claimed: false, reason }.
export function claimInflight(paths, now = Date.now()) {
  const token = randomUUID();
  const body =
    JSON.stringify({ pid: process.pid, token, startedAt: new Date(now).toISOString() }) + '\n';
  if (createExclusive(paths.inflight, body)) return { claimed: true, token };
  const judged = readText(paths.inflight);
  let cur = null;
  try {
    cur = judged == null ? null : JSON.parse(judged);
  } catch {
    /* torn or foreign: stale */
  }
  if (markerLive(cur, now)) return { claimed: false, reason: 'in-flight' };
  if (judged != null) removeMarkerIf(paths.inflight, (text) => text === judged);
  if (createExclusive(paths.inflight, body)) return { claimed: true, token };
  return { claimed: false, reason: 'in-flight' };
}

const clearInflight = (paths, token) =>
  removeMarkerIf(paths.inflight, (text) => {
    try {
      return JSON.parse(text).token === token;
    } catch {
      return false;
    }
  });

const writeStatus = (paths, status) =>
  atomicWriteTextSync(paths.last, JSON.stringify(status, null, 2) + '\n');

// A marker whose worker is gone without writing its own result (killed, crashed, or the win32
// shim failed to start it: the shim's spawn error only reaches the log) becomes a failed result,
// so the next notice says so instead of the start silently retrying.
export function recordLostWorker(paths, now = Date.now()) {
  const judged = readText(paths.inflight);
  let cur = null;
  try {
    cur = judged == null ? null : JSON.parse(judged);
  } catch {
    return;
  }
  if (!cur?.token || markerLive(cur, now)) return;
  if (readJson(paths.last)?.token !== cur.token) {
    const log = readText(paths.log) || '';
    // Nobody has started a new worker yet (the marker is still here), so the log is the lost one's.
    let kept = null;
    try {
      atomicWriteTextSync(paths.failedLog, log);
      kept = paths.failedLog;
    } catch {
      /* the tail below still carries the evidence */
    }
    const tail = log.trim().slice(-DIAGNOSTIC_MAX_CHARS);
    writeStatus(paths, {
      token: cur.token,
      startedAt: cur.startedAt ?? null,
      finishedAt: new Date(now).toISOString(),
      outcome: 'failed',
      exitCode: null,
      diagnostic:
        'background refresh ended without recording a result' + (tail ? ':\n' + tail : ''),
      log: kept,
      reported: false,
    });
  }
  removeMarkerIf(paths.inflight, (text) => text === judged);
}

// 'history-failed': the plan view itself refreshed, only the history step before it failed.
const REPORTED_OUTCOMES = ['failed', 'history-failed'];
// A notice that starts with this text gets no plan-view line before it (`sessionStartContext`).
const HISTORY_LEAD =
  'Cloud history preparation failed at the last session start, so old commits and deleted files may not be readable. Run node scripts/coord/fetch-origin.mjs --cloud-history in the foreground before reading them.';

// The previous background refresh, if it failed and nobody has said so yet. Its output was kept
// in `failedLog` when it failed (the live log is truncated by the next worker). Marking it
// reported is a whole-file rewrite; two sessions starting together may both print it, harmless.
export function takeUnreportedFailure(paths) {
  const last = readJson(paths.last);
  if (!last || !REPORTED_OUTCOMES.includes(last.outcome) || last.reported) return null;
  writeStatus(paths, { ...last, reported: true });
  const when = last.finishedAt
    ? ` (background refresh finished ${last.finishedAt}`
    : ' (background refresh';
  const exit = last.exitCode == null ? '' : `, exit ${last.exitCode}`;
  const text = String(last.diagnostic || 'plan-store-ref refresh failed without diagnostic output');
  // Name the kept log only when this run's output is in it (`log` is set by the writer that kept it).
  const where = last.log ? `; log: ${last.log}` : '';
  const lead = last.outcome === 'history-failed' ? `${HISTORY_LEAD}\n` : '';
  return `${lead}${text.trim()}\n${when}${exit}${where})`;
}

function startWorker(mainDir, paths, token) {
  let fd = null;
  try {
    fd = openSync(paths.log, 'w');
    const child = spawnDetachedWorktreeChild({
      MAIN: mainDir,
      cli: SELF,
      // The helper makes this the child's first argv token; `--worker` doubles as the mode flag.
      slug: '--worker',
      wtPath: mainDir,
      childArgs: ['--repo', mainDir, '--token', token],
      shimLabel: 'plan-view background refresh',
      fd,
      env: gitRepoIsolatedEnv(),
    });
    // A failed spawn is an async 'error' event; unhandled it would crash session start.
    child?.on?.('error', () => {});
    if (!child?.pid) throw new Error('background refresh child did not start');
    child.unref?.();
    // The shim's pid now owns the claim (it lives exactly as long as the worker). Whole-file
    // rewrite, only while the marker is still ours.
    const cur = readJson(paths.inflight);
    if (cur?.token === token)
      atomicWriteTextSync(paths.inflight, JSON.stringify({ ...cur, pid: child.pid }) + '\n');
    return child.pid;
  } catch (e) {
    clearInflight(paths, token);
    throw e;
  } finally {
    if (fd != null)
      try {
        closeSync(fd);
      } catch {
        /* the child holds its own copy */
      }
  }
}

export function hookMain(repo, common = gitCommonDir(repo)) {
  const mainDir = dirname(common);
  const paths = statePaths(common);
  const now = Date.now();
  recordLostWorker(paths, now);
  const notice = takeUnreportedFailure(paths);
  if (!viewLockHeldLive(paths, now)) {
    const claim = claimInflight(paths, now);
    if (claim.claimed) startWorker(mainDir, paths, claim.token);
  }
  return notice;
}

const HISTORY_NOTE =
  "This cloud checkout started with a short history. The rest of master's history is being fetched in the background. Before you read an old commit or a deleted file, run node scripts/coord/cloud-history.mjs ready in the foreground: it waits for that fetch and proves the history is here.";
const REFRESH_LEAD =
  'MAIN plan view refresh failed; authoritative writes may already have succeeded. Preserve local/staged edits and retry plan-store-ref refresh --main.\n';

const isCloudBox = () => Boolean(String(process.env.CLAUDE_CODE_ACCOUNT_UUID || '').trim());

// What the session is told at its start, or '' for nothing. An error becomes the failure text: it
// never stops a start, and what git did answer is still told.
export function sessionStartContext(repo) {
  let asked = null;
  let failure;
  try {
    asked = askRepository(repo);
    failure = hookMain(repo, asked.common);
  } catch (e) {
    failure = `refresh-plan-view-in-background: ${e?.message || e}`;
  }
  const messages = [];
  if (asked?.shallow && isCloudBox()) messages.push(HISTORY_NOTE);
  if (failure) messages.push((failure.startsWith(HISTORY_LEAD) ? '' : REFRESH_LEAD) + failure);
  if (asked?.parked.length)
    messages.push(
      'Local MAIN dirt snapshots (inspect with git show <ref>):\n' + asked.parked.join('\n'),
    );
  return messages.join('\n\n');
}

// Complete master's history before the refresh's own first fetch (plan 9066). Cloud boxes only:
// anywhere else the signal is absent and nothing runs. Returns null when there is nothing to
// report, else the failure text. The step's own output goes to the worker's log.
function prepareCloudHistory(repo) {
  if (!isCloudBox()) return null;
  const run = spawnSync(process.execPath, [FETCH_ORIGIN_CLI, '--cloud-history'], {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
    timeout: HISTORY_TIMEOUT_MS,
    env: gitRepoIsolatedEnv(),
  });
  process.stdout.write(run.stdout || '');
  process.stderr.write(run.stderr || '');
  // 2 is its refusal of a machine that is not a cloud box (a listed operator machine): no failure.
  if (run.status === 0 || run.status === 2) return null;
  if (run.error)
    return `history preparation did not finish: ${run.error.code || run.error.message}`;
  return (run.stderr || run.stdout || `history preparation exited ${run.status}`).trim();
}

export function workerMain(repo, token) {
  const common = gitCommonDir(repo);
  const paths = statePaths(common);
  const startedAt = new Date();
  let busySince = null;
  let output = '';
  let status;
  try {
    const historyFailure = prepareCloudHistory(repo);
    const run = spawnSync(process.execPath, [PLAN_STORE_CLI, 'refresh', '--main', '--repo', repo], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
      timeout: WORKER_TIMEOUT_MS,
      // Node's default maxBuffer (1 MiB, https://nodejs.org/api/child_process.html#child_processspawnsynccommand-args-options):
      // the refresh prints one JSON object of a few hundred bytes (plan 5944 test starts).
      env: gitRepoIsolatedEnv(),
    });
    const stdout = run.stdout || '';
    const stderr = run.stderr || '';
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    output = [historyFailure, stdout + stderr].filter(Boolean).join('\n');
    let outcome = run.status === 0 ? 'ok' : 'failed';
    let diagnostic = null;
    if (outcome === 'failed') {
      diagnostic = run.error
        ? `plan-store-ref refresh did not finish: ${run.error.code || run.error.message}`
        : (stderr || stdout).trim() || null;
      // Another refresh (a plan write tool's post-publish refresh) took the view lock after the
      // hook's check: it is doing this refresh's job, so this is not a failure to report. A lock
      // that refuses every refresh for longer than any live refresh can hold it was left by a
      // killed refresh (an ownerless lock or a leftover recovery dir), and that IS reported.
      if (/"code":"view-busy"/.test(stderr)) {
        const last = readJson(paths.last);
        // Set only on view-busy results (quiet or reported), so the refusal keeps its first time.
        busySince = last?.busySince || startedAt.toISOString();
        if (youngEnough(Date.parse(busySince), Date.now())) outcome = 'busy';
        else
          diagnostic =
            `the MAIN view lock has refused every background refresh since ${busySince}; ` +
            `check .git/plan-view.lock and .git/plan-view.lock.recovery.\n${diagnostic}`;
      }
    }
    if (historyFailure) {
      if (outcome !== 'failed') outcome = 'history-failed';
      diagnostic = [diagnostic, historyFailure].filter(Boolean).join('\n');
    }
    status = {
      token,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
      outcome,
      exitCode: run.status,
      diagnostic: diagnostic && diagnostic.slice(0, DIAGNOSTIC_MAX_CHARS),
      busySince,
      reported: false,
    };
  } catch (e) {
    status = {
      token,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      outcome: 'failed',
      exitCode: null,
      diagnostic: `background refresh worker crashed: ${e?.message || e}`,
      reported: false,
    };
    output += `\n${status.diagnostic}\n`;
  }
  // Only a result that will be reported replaces the kept log, so a notice never points at the
  // output of a different run. Best effort: the status below still carries the diagnostic.
  if (REPORTED_OUTCOMES.includes(status.outcome))
    try {
      atomicWriteTextSync(paths.failedLog, output);
      status.log = paths.failedLog;
    } catch {
      /* the diagnostic in the status is the fallback; the notice then names no log */
    }
  // The marker is cleared only once the result is on disk: if the status write fails, the marker
  // stays, its owner dies, and the next start reports a lost worker instead of starting silently.
  writeStatus(paths, status);
  clearInflight(paths, token);
  return REPORTED_OUTCOMES.includes(status.outcome) ? 1 : 0;
}

function parseArgs(argv) {
  const out = { worker: false, sessionStart: false, repo: null, token: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--worker') out.worker = true;
    else if (a === '--session-start') out.sessionStart = true;
    else if (a === '--repo') out.repo = argv[++i];
    else if (a === '--token') out.token = argv[++i];
    else throw new Error(`refresh-plan-view-in-background: unknown argument ${a}`);
  }
  if (!out.repo) throw new Error('refresh-plan-view-in-background: --repo <dir> is required');
  if (out.worker && !out.token)
    throw new Error('refresh-plan-view-in-background: --worker needs --token');
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SELF)) {
  // One plain line on failure: the hook carries this text into session context as-is.
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.worker) process.exitCode = workerMain(resolve(args.repo), args.token);
    else if (args.sessionStart) {
      const additionalContext = sessionStartContext(resolve(args.repo));
      if (additionalContext)
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
          }),
        );
    } else {
      const notice = hookMain(resolve(args.repo));
      if (notice) process.stdout.write(notice);
    }
  } catch (e) {
    process.stderr.write(`refresh-plan-view-in-background: ${e?.message || e}\n`);
    process.exitCode = 1;
  }
}
