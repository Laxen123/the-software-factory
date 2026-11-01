#!/usr/bin/env node
// scripts/coord/land/deadline-watchdog.mjs — the land deadline's backstop (plan 5397, layer 3 of
// deadline.mjs).
//
//   node deadline-watchdog.mjs --pid <land pid> --at <epoch ms> [--kill-grace <ms>]
//
// Spawned by armLandDeadline, not detached, stdio ignored. It polls the land once a second and
// exits the moment the land is gone, so a normal land never meets it. If the land is still alive
// at `--at` (the deadline plus WATCHDOG_GRACE_MS: the in-process seam and the sync-call timeouts
// had their chance), it kills the land's descendants deepest-first (SIGKILL), waits `--kill-grace`
// for the land to end on its own (a killed child usually unblocks it into the LAND_TIMEOUT seam),
// then kills the land itself. That is the GNU `timeout` kill the typed `timeout 1800` prefix used
// to provide. On win32 it is one `taskkill /T /F` of the land, which ends this watchdog too, last.
//
// Exit codes: 0 the land ended by itself; 3 the watchdog killed it; 2 usage.

import { fileURLToPath } from 'node:url';
import {
  collectDescendants,
  isPidAlive,
  killProcessTreeByPid,
  listPidPpidPairs,
  processState,
} from '../kill-tree.mjs';

export const POLL_MS = 1000;

// Alive and not a zombie: a killed land whose parent has not reaped it yet still answers kill(0).
export function landAlive(
  pid,
  { alive = (p) => isPidAlive({ pid: p }) !== false, state = processState } = {},
) {
  return alive(pid) && state(pid) !== 'Z';
}

export function parseWatchdogArgs(argv) {
  const out = { pid: null, atMs: null, killGraceMs: 5000 };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1];
    if (argv[i] === '--pid') out.pid = Number(v);
    else if (argv[i] === '--at') out.atMs = Number(v);
    else if (argv[i] === '--kill-grace') out.killGraceMs = Number(v);
    else continue;
    i++;
  }
  if (!Number.isInteger(out.pid) || out.pid <= 0)
    throw new Error('--pid <positive integer> is required');
  if (!Number.isFinite(out.atMs) || out.atMs <= 0) throw new Error('--at <epoch ms> is required');
  if (!Number.isFinite(out.killGraceMs) || out.killGraceMs < 0)
    throw new Error('--kill-grace must be >= 0');
  return out;
}

// Kill every descendant of `pid` (never this watchdog), deepest first. POSIX only.
export function killDescendants(
  pid,
  { listPairs = listPidPpidPairs, kill = (p, s) => process.kill(p, s), self = process.pid } = {},
) {
  const pairs = listPairs();
  if (!pairs) return [];
  const killed = [];
  const order = collectDescendants(pid, pairs);
  for (let i = order.length - 1; i >= 0; i--) {
    if (order[i] === self) continue;
    try {
      kill(order[i], 'SIGKILL');
      killed.push(order[i]);
    } catch {
      /* raced away */
    }
  }
  return killed;
}

// The watchdog loop with every effect injected. Resolves 'gone' (the land ended by itself) or
// 'killed'.
export async function runWatchdog({
  pid,
  atMs,
  killGraceMs,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  isAlive = (p) => landAlive(p),
  platform = process.platform,
  killChildren = (p) => killDescendants(p),
  killTree = (p) => killProcessTreeByPid(p, { platform: 'win32' }),
  killPid = (p) => process.kill(p, 'SIGKILL'),
}) {
  while (now() < atMs) {
    if (!isAlive(pid)) return 'gone';
    await sleep(Math.min(POLL_MS, Math.max(1, atMs - now())));
  }
  if (!isAlive(pid)) return 'gone';
  if (platform === 'win32') {
    killTree(pid);
    return 'killed';
  }
  killChildren(pid);
  const graceEnd = now() + killGraceMs;
  while (now() < graceEnd) {
    if (!isAlive(pid)) return 'killed';
    await sleep(Math.min(200, Math.max(1, graceEnd - now())));
  }
  if (isAlive(pid)) {
    try {
      killPid(pid);
    } catch {
      /* gone between the probe and the kill */
    }
  }
  return 'killed';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let args;
  try {
    args = parseWatchdogArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`deadline-watchdog: ${e.message}\n`);
    process.exit(2);
  }
  const verdict = await runWatchdog(args);
  process.exit(verdict === 'killed' ? 3 : 0);
}
