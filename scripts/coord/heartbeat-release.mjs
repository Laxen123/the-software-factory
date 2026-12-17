// scripts/coord/heartbeat-release.mjs — the ONE answer to "has this heartbeat blocker ticked
// since this waiter began waiting?" (plan 8072). Shared by the stale-blocked lint, the
// /view-blocked tree, the land's waiting-blocked promoter, the hand-archive promoter in
// move-plan and the delivery correction, so a plan the viewer calls clear is a plan every
// promoter releases.
//
// A wait on a plan carrying `heartbeat: <days>` clears when that plan's newest landed tick (a
// `Merge worktree-<id>-…: done <id>-…` merge on origin/master, read as a UTC date) falls
// strictly after the waiter's `blockedSince: YYYY-MM-DD` (plan 5712). Each blocker is judged on
// its OWN latest tick, so a waiter whose heartbeat blockers tick on different days is released
// by whichever tick comes last (plan 8072 gap 2: the land used to count only its own tick).
//
// Never releases: a waiter with no valid `blockedSince`, a same-day or older tick, a blocker
// that is not a live heartbeat (no valid cadence, unreadable, or archived — an archive is judged
// by its delivery and completion stamps, never by a tick), and any failed git read.
//
// Evidence is cached per blocker (heartbeat or not, newest tick) for one attempt; the answer is
// computed per waiter, because two waiters can carry different wait dates.
//
// This module imports no land container and nothing from done-worktree-lib.mjs (which
// re-exports blocked-by-lib, so importing it here would make a cycle); readHeartbeatDays lives
// here and done-worktree-lib.mjs re-exports it.

import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { readBlockedSince } from './blocked-by-lib.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

const REPO_ROOT = repoRootFrom(dirname(fileURLToPath(import.meta.url)));

// plan 1329: a recurring calendar "heartbeat" plan declares `heartbeat: <days>` in frontmatter.
// Returns the positive integer day count, or null when the key is absent / non-positive /
// unparseable. Validates the WHOLE value is a bare positive integer — Number.parseInt would
// silently accept `7d` / `7,0` as 7. Pure.
export function readHeartbeatDays(content) {
  const raw = readFrontmatterScalar(content, 'heartbeat');
  if (!/^\d+$/.test(String(raw || '').trim())) return null;
  const n = Number.parseInt(raw, 10);
  return n > 0 ? n : null;
}

const utcDateOfEpoch = (epoch) =>
  epoch && Number.isFinite(Number(epoch))
    ? new Date(Number(epoch) * 1000).toISOString().slice(0, 10)
    : null;

// The subject the land spine writes on every merge: `Merge worktree-<slug>: done <slug>`.
const landMergeGrep = (id) => `^Merge worktree-${id}-.+: done ${id}-.+`;

/** The UTC date of plan `id`'s newest landed merge on origin/master, or null (never throws). */
export function gitLandedTick(id, repoRoot = REPO_ROOT) {
  if (!/^\d+$/.test(String(id))) return null;
  try {
    const epoch = execFileSync(
      'git',
      [
        '-C',
        repoRoot,
        'log',
        '-1',
        '--format=%ct',
        '--extended-regexp',
        `--grep=${landMergeGrep(id)}`,
        'origin/master',
      ],
      { encoding: 'utf8', env: gitRepoIsolatedEnv(), stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return utcDateOfEpoch(epoch);
  } catch {
    return null;
  }
}

/**
 * The UTC date of `sha` when it is itself plan `id`'s landed merge (two parents and the land
 * subject), else null. A resumed close-out uses it so a retry on a later day dates the tick by
 * the merge that happened, never by the day of the retry (plan 8072). Never throws.
 */
export function gitMergeTickDate(id, sha, repoRoot = REPO_ROOT) {
  if (!/^\d+$/.test(String(id)) || !/^[0-9a-f]{7,64}$/.test(String(sha || ''))) return null;
  try {
    const out = execFileSync(
      'git',
      ['-C', repoRoot, 'log', '-1', '--format=%ct%x00%P%x00%s', String(sha)],
      { encoding: 'utf8', env: gitRepoIsolatedEnv(), stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    const [epoch, parents, subject] = out.split('\0');
    if (
      String(parents || '')
        .trim()
        .split(/\s+/).length !== 2
    )
      return null;
    if (!new RegExp(landMergeGrep(id)).test(subject || '')) return null;
    return utcDateOfEpoch(epoch);
  } catch {
    return null;
  }
}

const laterDate = (a, b) => (a === null ? b : b === null ? a : a > b ? a : b);

/**
 * Build the release resolver: `releaseFor(waiterContent)(blockerId) → boolean`.
 *
 * - `readBlockerContent(id)` reads a blocker's body (null when absent); a throw counts as
 *   unreadable.
 * - `statusOf(id)`, when given, keeps an archived blocker out (it is judged by isShipped).
 * - `landedTick(id)` reads the blocker's newest landed tick (default: origin/master in
 *   `repoRoot`).
 * - `currentTick` ({ id, date }) is the verified tick of the land in hand, supplied before
 *   origin/master shows it; it counts for that id alone, whatever its body reads.
 * - `tickCache` holds the per-blocker evidence and may be shared across waiters of one attempt.
 */
export function heartbeatReleaseFor({
  readBlockerContent = () => null,
  statusOf = null,
  repoRoot = REPO_ROOT,
  landedTick = (id) => gitLandedTick(id, repoRoot),
  currentTick = null,
  tickCache = new Map(),
} = {}) {
  const evidence = (id) => {
    if (!tickCache.has(id)) {
      let tick = null;
      try {
        const archived = statusOf ? statusOf(id) === 'archive' : false;
        const blocker = archived ? null : readBlockerContent(id);
        if (blocker && readHeartbeatDays(blocker) !== null) tick = landedTick(id) ?? null;
      } catch {
        tick = null; // an unreadable blocker or a failed tick read stays blocked
      }
      tickCache.set(id, tick);
    }
    return tickCache.get(id);
  };
  const current =
    currentTick && currentTick.id && /^\d{4}-\d{2}-\d{2}$/.test(String(currentTick.date || ''))
      ? currentTick
      : null;
  return (content) => {
    const since = readBlockedSince(content);
    return (id) => {
      if (since === null) return false;
      let tick = evidence(id);
      if (current && id === current.id) tick = laterDate(tick, current.date);
      return tick !== null && since < tick;
    };
  };
}
