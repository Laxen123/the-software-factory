#!/usr/bin/env node
import { currentPlanIo } from './plan-reader-io.mjs';
// redgreen — one-command session-close check (plan 649).
//
//   node scripts/coord/redgreen.mjs            # human: 🟢/🔴 + one-line reason(s)
//   node scripts/coord/redgreen.mjs --json     # machine: {light, reasons, slug, ...}
//
// Exit code: 0 on 🟢 (safe to close), 1 on 🔴 (waiting / not done) — so
// `node scripts/coord/redgreen.mjs && echo closeable` works in a shell.
//
// Reads the FRESHEST coordination state: it resolves the main checkout and reads
// handoff-board.md from origin/master (after a best-effort fetch), NOT the
// worktree's possibly-stale tracked copy — the same freshness discipline
// landing-queue.mjs uses for its `status` command — and the landing queue from
// its coord ref (plan 3973) WITHOUT a second fetch of its own: this is the
// statusline poller, and a fetch per tick per ref would multiply origin round
// trips across every open session. The board's one fetch NAMES the queue refspec
// alongside master, so both views are refreshed by that single call — a plain
// `git fetch origin master` does NOT refresh `origin/coord/landing-queue`, and
// reading it unrefreshed is how a still-queued session gets a green close light
// (plan 3973 review, keys e02153 / fce602 / 8cf42b). When that one fetch fails
// there is no second attempt: the tick says the queue snapshot is UNVERIFIED and
// goes red rather than printing a green "not queued" off a cached ref (review
// round 2, keys 38da97 / c9673a / a4bb60).

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolveMain } from './coord-git.mjs';
import { loadCoordConfig } from './coord-config.mjs';
// plan 3973: the queue doc's ONE accessor, and the ONE combined master+queue-refspec fetch
// (`fetchQueueRef`) that feeds it. `fetch: false` — see the header.
import { readQueueDoc, fetchQueueRef } from './landing-queue-ref.mjs';
import {
  slugFromBranch,
  queueHasSlug,
  boardStateForSlug,
  computeVerdict,
  queueSnapshotUnverified,
} from './redgreen-lib.mjs';

// `--no-optional-locks` is prepended UNCONDITIONALLY here (plan 3974 T1) rather than at each call
// site, so every read this poller makes (status, rev-parse, show) is lock-free with one edit — this
// module has no write path, so there is no call for which the flag would be wrong. It is a GLOBAL
// git option and must precede the subcommand on the argv, hence the array literal position (the
// scripts/assert-lock-free-git-polls.mjs gate checks exactly this ordering).
function gitOut(args, cwd) {
  // coord-git-repo-selector-waiver: a read-only poll of the CURRENT checkout (or the caller's cwd); the ambient repo is the intended target
  return execFileSync('git', ['--no-optional-locks', ...args], { encoding: 'utf8', cwd }).trim();
}

// `git show origin/master:<file>` after a best-effort fetch. Falls back to the
// main checkout's on-disk copy when offline, then to '' if the file is absent.
// The fetch goes through `gitWithLockRetry` (matching landing-queue.mjs's
// readFresh) so it survives the shared-`.git` index.lock contention that
// 5–7 parallel sessions produce, rather than failing on the first collision.
// Returns { doc, queueFetched, masterFetched } — WHICH of the two coordination views this tick
// actually refreshed, not just the board's text. The queue read below cannot tell a fresh
// tracking ref from one this checkout last fetched days ago, so the fetch outcome is the only
// honest source for that; `queueSnapshotUnverified` turns it into the "may be stale" marking.
function freshCoordDoc(mainDir, rel) {
  const f = fetchQueueRef(mainDir);
  const io = currentPlanIo(mainDir);
  return {
    doc: io.read(rel) ?? '',
    boardFromHead: false,
    queueFetched: f.ok,
    masterFetched: f.masterFetched,
  };
}

export function gatherSignals() {
  const branch = gitOut(['rev-parse', '--abbrev-ref', 'HEAD']);
  const slug = slugFromBranch(branch);
  const dirty = gitOut(['status', '--porcelain']).length > 0;

  // Resolve main + read fresh coord docs. If anything fails (e.g. not in a
  // worktree-aware layout), degrade to "no queue / no board row".
  let queueView = '';
  let boardDoc = '';
  // Both verification flags start TRUE and are lowered only by a read that proved itself (plan
  // 3973 review round 3, keys fbc679 / db98fb / ff42f3 / 16f9d9). The catch below swallows a
  // malformed coord.config.json, an unresolvable main checkout and any git failure alike, and
  // leaving a flag at its "verified" default there is what turned an unread queue into a green
  // close light over a live landing slot.
  let queueUnverified = true;
  let boardUnverified = true;
  let landed = true; // main-checkout default; recomputed for worktree branches
  try {
    const mainDir = resolveMain();
    const { paths } = loadCoordConfig(mainDir);
    const fresh = freshCoordDoc(mainDir, paths.boardFile);
    boardDoc = fresh.doc;
    // After the board's fetch, which named the queue refspec explicitly — so when that fetch
    // SUCCEEDED the tracking ref this reads is as fresh as the board, and no second fetch of the
    // same ref is owed (`fetchIfAbsent: false`: the statusline polls, and one tick must cost at
    // most one round trip per ref — plan 3973 review round 2, key a4bb60).
    // When it FAILED this read cannot be trusted either way: a fault, an unrefreshed tracking
    // ref, and a tombstoned master beside a ref this checkout never fetched all read as "not
    // queued". A faulted read still degrades to '' — this is a close light, not a displacement
    // verb — but the verdict now SAYS the snapshot is unverified instead of printing a green
    // "not queued" over a live slot (keys 38da97 / c9673a).
    const q = readQueueDoc(mainDir, { fetch: false, fetchIfAbsent: false });
    // The accessor validated and parsed every doc it hands back, so the slug lookup below reuses
    // THAT parse rather than parsing the same text again on every statusline tick (key 603f09).
    queueView = q.fault ? '' : (q.parsed ?? q.doc);
    queueUnverified = queueSnapshotUnverified({
      queueFetched: fresh.queueFetched,
      masterFetched: fresh.masterFetched,
      source: q.source,
      fault: q.fault,
    });
    // A board read is verified only when it came from origin/master AND this tick actually
    // refreshed origin/master. With both fetches failed, `git show origin/master:<board>` still
    // succeeds off whatever this checkout last fetched — `fromHead` is false and the text can be
    // days old, which is exactly the stale "no in-flight row" that prints a green close light
    // over a sibling's live row (plan 3973 review round 4, keys a471ee / 30e5fd).
    boardUnverified = fresh.boardFromHead || !fresh.masterFetched;
  } catch {
    /* no resolvable main / non-master main — coord lookups stay empty AND unverified */
  }

  if (slug) {
    // landed = HEAD is an ancestor of origin/master (its commits already merged)
    try {
      // coord-git-repo-selector-waiver: asks about the CURRENT checkout's HEAD; the ambient repo is the intended target
      execFileSync('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/master']);
      landed = true;
    } catch {
      landed = false;
    }
  }

  const inQueue = queueHasSlug(queueView, slug);
  const boardState = boardStateForSlug(boardDoc, slug);
  return { branch, slug, dirty, landed, inQueue, queueUnverified, boardState, boardUnverified };
}

function render(signals, verdict, asJson) {
  if (asJson) {
    return JSON.stringify({ ...verdict, ...signals }, null, 2);
  }
  if (verdict.light === 'green') {
    const where = signals.slug ? `worktree ${signals.slug}` : `main checkout (${signals.branch})`;
    return `🟢 GREEN — safe to close. ${where}: landed/clean, not queued, no in-flight board row.`;
  }
  const lines = ['🔴 RED — do not close. Waiting / not done:'];
  for (const r of verdict.reasons) lines.push(`  • ${r}`);
  return lines.join('\n');
}

export function main(argv) {
  const asJson = argv.includes('--json');
  const signals = gatherSignals();
  const verdict = computeVerdict(signals);
  console.log(render(signals, verdict, asJson));
  return verdict.light === 'green' ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
