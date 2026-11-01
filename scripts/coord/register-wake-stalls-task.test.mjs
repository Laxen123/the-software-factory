// scripts/register-wake-stalls-task.test.mjs — pure-logic tests for the wake-stalls scheduled-task
// registration (plan 2562). Never shells out to the real `schtasks.exe` / Task Scheduler — only the
// command-building functions are exercised, matching how wake-stalls.test.mjs itself never touches
// the live `/v1/code/sessions` endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskCommand, schtasksCreateArgs, TASK_NAME } from './register-wake-stalls-task.mjs';

const WIN_MAIN = 'C:\\Users\\x\\Desktop\\Claude\\98 Hobby\\vetapp';
const WIN_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const WIN_LOCALAPPDATA = 'C:\\Users\\x\\AppData\\Local';

test('buildTaskCommand: points at the MAIN checkout, never a worktree path', () => {
  const { scriptPath } = buildTaskCommand({
    mainDir: WIN_MAIN,
    nodeExe: WIN_NODE,
    localAppData: WIN_LOCALAPPDATA,
  });
  assert.match(scriptPath, /vetapp[\\/]scripts[\\/]wake-stalls\.mjs$/);
  assert.doesNotMatch(
    scriptPath,
    /\.claude[\\/]worktrees/,
    'must never resolve into a worktree dir',
  );
});

test('buildTaskCommand: the log path is under %LOCALAPPDATA%\\claude-mgmt\\wake-stalls.log', () => {
  const { logPath } = buildTaskCommand({
    mainDir: WIN_MAIN,
    nodeExe: WIN_NODE,
    localAppData: WIN_LOCALAPPDATA,
  });
  assert.match(logPath, /claude-mgmt[\\/]wake-stalls\.log$/);
});

test('buildTaskCommand: the /TR command is REPORT-ONLY — never contains --send', () => {
  const { tr } = buildTaskCommand({
    mainDir: WIN_MAIN,
    nodeExe: WIN_NODE,
    localAppData: WIN_LOCALAPPDATA,
  });
  assert.doesNotMatch(tr, /--send/, 'plan 2562 ruling: this class ships report-only, no --send');
  assert.match(tr, /--idle-min 30/);
  assert.match(tr, /--log "/);
});

// --- plan 2589 task C: the boot-fatal trigger-envelope check rides this SAME 2h firing -----------

test('buildTaskCommand: carries --check-trigger-envelopes, so the scheduled firing also runs the read-only envelope check', () => {
  const { tr } = buildTaskCommand({
    mainDir: WIN_MAIN,
    nodeExe: WIN_NODE,
    localAppData: WIN_LOCALAPPDATA,
  });
  assert.match(tr, /--check-trigger-envelopes/);
});

test('buildTaskCommand: quotes the node exe and script path (both can contain spaces, e.g. "Program Files")', () => {
  const { tr } = buildTaskCommand({
    mainDir: WIN_MAIN,
    nodeExe: WIN_NODE,
    localAppData: WIN_LOCALAPPDATA,
  });
  assert.match(tr, /^"C:\\Program Files\\nodejs\\node\.exe" "/);
});

test('buildTaskCommand: throws loudly on any missing input rather than building a broken command', () => {
  assert.throws(
    () => buildTaskCommand({ nodeExe: WIN_NODE, localAppData: WIN_LOCALAPPDATA }),
    /mainDir/,
  );
  assert.throws(
    () => buildTaskCommand({ mainDir: WIN_MAIN, localAppData: WIN_LOCALAPPDATA }),
    /nodeExe/,
  );
  assert.throws(() => buildTaskCommand({ mainDir: WIN_MAIN, nodeExe: WIN_NODE }), /localAppData/);
});

test('schtasksCreateArgs: idempotent register/update — always carries /F, never asks interactively', () => {
  const args = schtasksCreateArgs('"node.exe" "wake-stalls.mjs"');
  assert.ok(args.includes('/F'), 'a re-run must overwrite cleanly, not prompt or fail on conflict');
  assert.deepEqual(args.slice(0, 3), ['/Create', '/TN', TASK_NAME]);
});

test('schtasksCreateArgs: schedules HOURLY every 2h by default, and RunLevel LIMITED (no admin needed)', () => {
  const args = schtasksCreateArgs('"node.exe" "wake-stalls.mjs"');
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(at('/SC'), 'HOURLY');
  assert.equal(at('/MO'), '2');
  assert.equal(at('/RL'), 'LIMITED');
});

test('schtasksCreateArgs: no /RU or /RP — the task must run in the interactive logon session', () => {
  // The sweep talks to the operator's already-logged-in CDP Chrome profiles; a SYSTEM/non-interactive
  // run (which /RU SYSTEM or an /RU+/RP service-account pair would produce) has no session to read.
  const args = schtasksCreateArgs('"node.exe" "wake-stalls.mjs"');
  assert.ok(!args.includes('/RU'));
  assert.ok(!args.includes('/RP'));
});

test('schtasksCreateArgs: the /TR value passes through unchanged (schtasks re-parses it, this script must not)', () => {
  const tr = '"C:\\Program Files\\nodejs\\node.exe" "C:\\path\\wake-stalls.mjs" --idle-min 30';
  const args = schtasksCreateArgs(tr);
  assert.equal(args[args.indexOf('/TR') + 1], tr);
});
