#!/usr/bin/env node
// scripts/coord/register-wake-stalls-task.mjs — idempotent Windows Scheduled Task registration for the
// wake-stalls report-only sweep (plan 2562, operator ruling 2026-07-27 board-pass 44).
//
// WHY A SCHEDULED TASK: wake-stalls.mjs (plan 2023) was operator-invoked only — its own header used
// to say scheduling was "deliberately not taken here". The incident that motivated THIS plan (a
// claim-holding session whose background push finished cleanly but was never re-invoked) sat 25
// minutes before an operator happened to run /cloud-stalls by hand; the worst-case discovery latency
// under this task's 2h cadence is bounded regardless of when in that window the stall started.
//
// FAMILY: alongside the existing MoveAutomationChromeWindows / DismissClaudeWebNotifications tasks
// (claude-mgmt/setup/scripts/) — hidden, interactive-logon, RunLevel Limited, one committed
// re-runnable registration rather than a hand-typed one-off `schtasks` call. REPORT-ONLY: the task
// action never passes --send. Promoting any wake-stalls class to auto-send is a SEPARATE, later,
// explicit operator decision — not something this script, or the task it registers, can do.
//
// "A RUNNING TASK PROVES NOTHING" — the MoveAutomationChromeWindows lesson this plan explicitly
// carries forward. The health surface is the per-firing line wake-stalls.mjs's own --log flag
// appends to %LOCALAPPDATA%\claude-mgmt\wake-stalls.log, not Get-ScheduledTaskInfo's LastTaskResult.
//
// ALSO CARRIES `--check-trigger-envelopes` (plan 2589 task C, added to this same 2h firing rather
// than a second scheduled task): a READ-ONLY, GET-only re-run of sync-trigger-bodies.mjs's own
// boot-fatal envelope classification. Its own durable alert channel is a marker file at
// %LOCALAPPDATA%\claude-mgmt\trigger-envelope-alert.json plus a SessionStart hook that surfaces it
// (the project boot-fatal-trigger-envelope-on-start.sh hook) — see wake-stalls.mjs's own module header
// for the full path. Still report-only in the exact same sense as the rest of this task: it never
// POSTs a trigger body.
//
// WHY THIS TARGETS THE MAIN CHECKOUT, NEVER import.meta.url's OWN LOCATION: this script is usually
// run FROM a worktree during development, but the task it registers must keep working after that
// worktree is torn down at land time — so the /TR command is built from resolveMain()'s path (the
// same main-checkout resolution wake-stalls.mjs itself uses to read claims), never this file's own.
//
// IDEMPOTENT: `schtasks /Create ... /F` overwrites an existing task definition cleanly, so re-running
// this script (e.g. after the main checkout moves, or to change the idle bound) is always safe.
//
//   node scripts/coord/register-wake-stalls-task.mjs             # register/update (idempotent)
//   node scripts/coord/register-wake-stalls-task.mjs --dry-run    # print the exact schtasks command only
//   node scripts/coord/register-wake-stalls-task.mjs --unregister # remove the task
//
// On failure (most likely a permissions issue): this script reports the schtasks error and stops.
// It does NOT retry with elevation, alternate run levels, or any other destructive workaround — per
// plan 2562's own scope, that decision is the operator's, not this script's.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveMain } from './coord-git.mjs';

export const TASK_NAME = 'WakeStallsSweep';
const INTERVAL_HOURS = 2;
// Operator ruling (plan 2562, board-pass 44): generous, since the 2h cadence already bounds
// worst-case discovery latency — a tighter --idle-min buys nothing a scheduled firing didn't already
// give up by running every 2h instead of continuously. Shared across BOTH the goal-drop wake path
// and the NOTIFICATION-ORPHAN class (wake-stalls.mjs has no independent knob for the new class —
// see notificationOrphanVerdict's `idleMinMs` parameter in wake-stalls-lib.mjs).
const IDLE_MIN = 30;

/** Pure: the pieces of the scheduled task's action command, given where the main checkout and node
 *  executable live. Exported so register-wake-stalls-task.test.mjs can assert the exact command
 *  built without ever shelling out to the real Task Scheduler. REPORT-ONLY: no --send, ever — that
 *  is the whole point of this plan's operator ruling, not an accident of these particular flags.
 *
 *  `--check-trigger-envelopes` (plan 2589 task C) rides along on this SAME 2h firing — it is a
 *  READ-ONLY GET-only check (hardcoded dry-run at the call site in wake-stalls.mjs; see that file's
 *  module header), so it carries the identical report-only guarantee this task already has for the
 *  stall sweep itself. This is what closes plan 2589's "within one firing interval, unattended"
 *  acceptance criterion — without it, the envelope check would only ever run when a session happens
 *  to invoke `sync-trigger-bodies.mjs --dry-run` by hand. */
export function buildTaskCommand({ mainDir, nodeExe, localAppData }) {
  if (!mainDir) throw new Error('buildTaskCommand: mainDir is required (resolveMain() result).');
  if (!nodeExe) throw new Error('buildTaskCommand: nodeExe is required (process.execPath).');
  if (!localAppData)
    throw new Error('buildTaskCommand: localAppData is required (LOCALAPPDATA env var).');
  const scriptPath = path.join(mainDir, 'scripts', 'wake-stalls.mjs');
  const logPath = path.join(localAppData, 'claude-mgmt', 'wake-stalls.log');
  // schtasks re-parses /TR as its own command line, so the program and each quoted-content arg get
  // their own explicit double-quotes here — this is the standard, verified pattern for a `/TR` value
  // handed to schtasks.exe via execFileSync's argv array (no shell involved, so these quotes are
  // for schtasks' OWN parser, not for cmd.exe).
  const tr = `"${nodeExe}" "${scriptPath}" --idle-min ${IDLE_MIN} --log "${logPath}" --check-trigger-envelopes`;
  return { scriptPath, logPath, tr };
}

/** Pure: the argv `schtasks /Create` needs for one idempotent register/update. `/F` forces overwrite
 *  of an existing task definition — re-running this script is always safe. `/RL LIMITED` matches the
 *  sibling family's RunLevel (standard privileges; no admin elevation required to register). No
 *  `/RU`/`/RP`: omitting them keeps the task running in the CURRENT interactive user's logon session,
 *  which is required — the sweep talks to the operator's already-logged-in CDP Chrome profiles, so a
 *  SYSTEM or non-interactive run would have no session to read. */
export function schtasksCreateArgs(
  tr,
  { taskName = TASK_NAME, intervalHours = INTERVAL_HOURS } = {},
) {
  return [
    '/Create',
    '/TN',
    taskName,
    '/TR',
    tr,
    '/SC',
    'HOURLY',
    '/MO',
    String(intervalHours),
    '/RL',
    'LIMITED',
    '/F',
  ];
}

function quoteForDisplay(arg) {
  return /[ "]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

function isMain() {
  try {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
}

export function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const unregister = args.includes('--unregister');

  if (unregister) {
    const delArgs = ['/Delete', '/TN', TASK_NAME, '/F'];
    console.log(`Unregistering scheduled task "${TASK_NAME}":`);
    console.log(`  schtasks ${delArgs.map(quoteForDisplay).join(' ')}`);
    if (dryRun) {
      console.log('\n(dry run — nothing removed.)');
      return 0;
    }
    try {
      execFileSync('schtasks', delArgs, { stdio: 'inherit' });
    } catch (e) {
      console.error(`\nregister-wake-stalls-task: /Delete failed: ${e.message || e}`);
      return 1;
    }
    return 0;
  }

  const mainDir = resolveMain();
  const { scriptPath, logPath, tr } = buildTaskCommand({
    mainDir,
    nodeExe: process.execPath,
    localAppData: process.env.LOCALAPPDATA,
  });
  const createArgs = schtasksCreateArgs(tr);

  console.log(
    `Registering scheduled task "${TASK_NAME}" (every ${INTERVAL_HOURS}h, REPORT-ONLY — never --send, --idle-min ${IDLE_MIN}):`,
  );
  console.log(`  main checkout: ${mainDir}`);
  console.log(`  script:        ${scriptPath}`);
  console.log(`  log:           ${logPath}`);
  console.log(`  schtasks ${createArgs.map(quoteForDisplay).join(' ')}`);

  if (dryRun) {
    console.log(
      '\n(dry run — nothing registered. Re-run without --dry-run to create/update the task.)',
    );
    return 0;
  }

  try {
    execFileSync('schtasks', createArgs, { stdio: 'inherit' });
  } catch (e) {
    // Do NOT retry with elevation or any other workaround (plan 2562 scope): report and stop.
    console.error(`\nregister-wake-stalls-task: schtasks /Create failed: ${e.message || e}`);
    return 1;
  }

  console.log('\nVerifying registration...');
  try {
    execFileSync('schtasks', ['/Query', '/TN', TASK_NAME, '/V', '/FO', 'LIST'], {
      stdio: 'inherit',
    });
  } catch (e) {
    console.error(
      `register-wake-stalls-task: registered, but the verify /Query failed: ${e.message || e}`,
    );
    return 1;
  }
  console.log(
    `\nHealth surface going forward: ${logPath} — a Running task state proves nothing; watch this file.`,
  );
  return 0;
}

if (isMain()) {
  process.exitCode = main();
}
