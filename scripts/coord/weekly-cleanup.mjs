#!/usr/bin/env node
// Plan 6954 runs the existing cleanup tools in order and reports what remains.
// R2: Work around live sessions with the cleanup tools' existing safeguards.
// R3: A recurring local plan starts the weekly run.
// S3: Attempt all reaper candidates inline.
// S4: Retry teardown deferrals inline and start no removal children.
// S6: Report zero removals of candidates, failed shared reads and thrown steps.
// S7: Share the sweep marker and take each reaper folder's own removal marker.
// S8: Verify that a folder is gone before reporting it as deleted.
// S11: Detach through the shared worktree spawner and preserve the starter's cwd.
// S13: Return 0 for a written report or started child, and 2 on failure to do either.
//
// runWeeklyCleanup takes MAIN, a Date (now), caller cwd, dry flag, env and optional
// stateDir. deps overrides the named tool seams in defaults. It returns the exit code
// and report path. main accepts the same options plus out and err output callbacks.

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { listAllProcessRows } from './coord-child-probe.mjs';
import { checkFreeBytes, formatBytes } from './disk-headroom.mjs';
import { removeWorktreeDirLadder } from './land/teardown.mjs';
import { readQueueDoc } from './landing-queue-ref.mjs';
import { reapCloudLandedWorktrees } from './reap-cloud-landed-worktrees.mjs';
import { writeRunLog } from './run-log.mjs';
import { spawnDetachedWorktreeChild } from './spawn-detached-worktree-child.mjs';
import {
  claimReapInflight,
  clearReapInflight,
  reapSweepMarkerDir,
  sweepDeferredWorktrees,
} from './sweep-deferred-worktrees.mjs';

const routine = 'weekly-cleanup';
const defaults = {
  reap: reapCloudLandedWorktrees,
  sweep: sweepDeferredWorktrees,
  claimMarker: claimReapInflight,
  clearMarker: clearReapInflight,
  sweepMarkerDir: reapSweepMarkerDir,
  freeBytes: checkFreeBytes,
  formatBytes,
  writeRunLog,
  spawnDetached: spawnDetachedWorktreeChild,
  isolatedEnv: gitRepoIsolatedEnv,
  listProcessRows: listAllProcessRows,
  readQueue: readQueueDoc,
  remove: removeWorktreeDirLadder,
  exists: existsSync,
};

const message = (error) =>
  String(error?.message ?? error)
    .replace(/\s+/g, ' ')
    .trim();
const cleanupDir = (MAIN) => join(MAIN, '.scratch', routine);
const dateOf = (now) => now.toISOString().slice(0, 10);
const pathKey = (dir) => {
  const path = resolve(dir);
  return process.platform === 'win32' ? path.toLowerCase() : path;
};

function worktreeFolders(MAIN) {
  const root = join(MAIN, '.claude', 'worktrees');
  try {
    return new Map(
      readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
        .map(({ name }) => [pathKey(join(root, name)), name]),
    );
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
}

const explanations = {
  'fetch failed': 'Git could not refresh the shared repository.',
  'plan authority unreadable': 'The plan store could not be read.',
  'outside worktrees root': 'The folder is outside the worktree directory.',
  'not a directory': 'The path is not a directory.',
  'symlink or junction': 'The folder is a link or junction.',
  'agent worktree': 'The folder belongs to a helper.',
  'plan not archived on current plan authority':
    'The plan is not archived in the current plan store.',
  'current session cwd': 'The calling session is working in this folder.',
  'claim held or unreadable': 'The plan has a claim or its claim could not be read.',
  'queued or queue unreadable':
    'The plan is queued to land or the landing queue could not be read.',
  'live process or process list unreadable':
    'A live process uses the folder or the process list could not be read.',
  'open-file/cwd holder or lsof unreadable':
    'A process holds the folder open or open files could not be checked.',
  'not a plan branch': 'The branch does not belong to a plan.',
  'tip not covered by hand-off and unmatched branch patches':
    'The hand-off or master does not cover all the branch changes.',
  'tracked dirt or status unreadable': 'There are tracked changes or Git status could not be read.',
  '.git present or unreadable': 'Git metadata is present or could not be checked.',
  'local or remote branch commits not on origin/master':
    'The local or remote branch has commits outside origin/master.',
};

function writeReport(MAIN, file, report, subject, outcome, { deps, env, now, err }) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, report);
  } catch (error) {
    err(`Could not write the weekly cleanup report. ${message(error)}`);
    return { code: 2, file };
  }

  let logNote;
  try {
    const result = deps.writeRunLog({ routine, subject, file, outcome }, { cwd: MAIN, env, now });
    if (!result.ok) logNote = `Run log was not written. ${message(result.reason)}`;
  } catch (error) {
    logNote = `ALARM: Writing the run log threw. Run log was not written. ${message(error)}`;
  }
  if (logNote) {
    try {
      appendFileSync(file, `\n${logNote}\n`);
    } catch (error) {
      err(`${logNote} Could not add this line to the report. ${message(error)}`);
    }
  }
  return { code: 0, file };
}

export function runWeeklyCleanup(
  MAIN,
  {
    dry = false,
    cwd = process.cwd(),
    now = new Date(),
    env = process.env,
    stateDir = cleanupDir(MAIN),
    deps: overrides,
    err = console.error,
  } = {},
) {
  const deps = { ...defaults, ...overrides };
  const alarms = new Set();
  function step(label, action) {
    try {
      return action();
    } catch (error) {
      alarms.add(`${label} threw. ${message(error)}`);
    }
  }

  let markerDir;
  let marker;
  try {
    markerDir = deps.sweepMarkerDir(MAIN);
    marker = deps.claimMarker(MAIN, { dir: markerDir, slug: routine });
  } catch {
    // The reaper can still run with its own per-folder markers.
  }
  const freeSpace = (label) => step(label, () => deps.formatBytes(deps.freeBytes(MAIN)));
  const beforeBytes = freeSpace('Reading free space before cleanup');
  const before = step('Listing folders before cleanup', () => worktreeFolders(MAIN));

  const held = new Set();
  const attempted = new Set();
  function remove(mainDir, dir, options) {
    const key = pathKey(dir);
    const claim = step(`Taking the removal marker for ${dir}`, () =>
      deps.claimMarker(mainDir, { dir }),
    );
    if (!claim) throw new Error('Could not claim the removal marker');
    if (!claim.claimed) {
      held.add(key);
      const error = new Error('Being removed by another cleanup run');
      error.code = 'REAP_INFLIGHT';
      throw error;
    }
    try {
      attempted.add(key);
      return deps.remove(mainDir, dir, options);
    } finally {
      step(`Clearing the removal marker for ${dir}`, () =>
        deps.clearMarker(mainDir, dir, claim.token),
      );
    }
  }

  let reap;
  let sweep;
  try {
    reap = step('Running the cloud-landed worktree reaper', () =>
      deps.reap(MAIN, {
        apply: !dry,
        deps: {
          cwd,
          remove,
          listProcessRows: (options) => {
            const rows = step('Reading the process list', () => deps.listProcessRows(options));
            if (!Array.isArray(rows)) alarms.add('The process list could not be read.');
            return rows;
          },
          queue: (dir) => {
            const doc = step('Reading the landing queue', () => deps.readQueue(dir));
            if (doc?.fetched !== true || doc?.fault)
              alarms.add('The landing queue could not be read.');
            return doc;
          },
        },
      }),
    );
    if (marker?.claimed) {
      sweep = step('Running the deferred worktree sweep', () =>
        deps.sweep(MAIN, { dry, spawnReapRemoval: () => ({ status: 'left-for-inline-reap' }) }),
      );
    }
  } finally {
    if (marker?.claimed)
      step('Clearing the sweep marker', () => deps.clearMarker(MAIN, markerDir, marker.token));
  }

  const afterBytes = freeSpace('Reading free space after cleanup');
  const after = step('Listing folders after cleanup', () => worktreeFolders(MAIN));
  const byDir = (rows = []) => new Map(rows.map((row) => [pathKey(row.dir), row]));
  const candidates = byDir(reap?.rows);
  const reaped = byDir(reap?.removed);
  const swept = byDir(sweep?.swept);
  const deferred = byDir(sweep?.kept);
  const dropped = byDir(sweep?.dropped);
  const handedBack = byDir(reap?.deferred);
  const folders = new Map([...(before ?? []), ...(after ?? [])]);
  let deleted = 0;
  let gone = 0;
  let reaperDeleted = 0;
  let live = 0;
  let busy = 0;
  let later = 0;
  const lines = [];
  for (const [key, name] of [...folders].sort(([, a], [, b]) => a.localeCompare(b))) {
    const dir = join(MAIN, '.claude', 'worktrees', name);
    const attemptedRemoval = attempted.has(key);
    const reportedRemoved = reaped.has(key) || swept.has(key);
    if (
      (attemptedRemoval || reportedRemoved) &&
      step(`Checking whether ${dir} remains`, () => deps.exists(dir)) === false
    ) {
      deleted++;
      if (attemptedRemoval || reaped.has(key)) reaperDeleted++;
      lines.push(`- ${name} — deleted`);
      continue;
    }
    if (!attemptedRemoval && !reportedRemoved && before?.has(key) && after && !after.has(key)) {
      gone++;
      lines.push(`- ${name} — gone: removed by something else during the run`);
      continue;
    }

    const row = candidates.get(key);
    const reasons = row?.reasons || [];
    const kept = deferred.get(key);
    const drop = dropped.get(key);
    if (kept || handedBack.has(key)) later++;
    let why;
    if (held.has(key)) {
      busy++;
      why = 'Being removed by another cleanup run. [REAP_INFLIGHT]';
    } else if (reportedRemoved) {
      why =
        'The tool reported a removal, but the folder could not be confirmed gone. [reported removed]';
    } else if (reasons.length) {
      why = reasons
        .map((reason) => `${explanations[reason] ?? 'The reaper left the folder.'} [${reason}]`)
        .join(' ');
    } else if (dry && row) {
      why = 'The reaper would attempt removal in an apply run. [candidate]';
    } else if (handedBack.has(key) || kept) {
      why = `Removal was left for a later run. [${kept?.reason ?? 'cloud-landed-reap'}]`;
    } else if (drop) {
      why = `The deferred sweep set aside the removal request. [${drop.why}]`;
    } else {
      why = 'The cleanup tools did not report a removal or a reason. [no tool reason]';
    }
    lines.push(`- ${name} — left: ${why}`);
    if (
      reasons.includes('current session cwd') ||
      (reasons.includes('live process or process list unreadable') &&
        !alarms.has('The process list could not be read.'))
    )
      live++;
  }

  if (
    !dry &&
    !reaperDeleted &&
    (attempted.size ||
      held.size ||
      [...candidates.values()].some((row) => row.class !== 'report-only'))
  )
    alarms.add('The reaper found candidates but removed no folders.');
  if (reap?.fetchFailed) alarms.add('Git could not fetch origin.');
  if (reap?.planReadFailed) alarms.add('The plan store could not be read.');

  const report = [
    `# Weekly cleanup ${dateOf(now)}${dry ? ' (dry run)' : ''}`,
    '',
    ...lines,
    '',
    `- Folders before cleanup: ${before?.size ?? 'unknown'}`,
    `- Folders after cleanup: ${after?.size ?? 'unknown'}`,
    `- Deleted: ${deleted}`,
    `- Left: ${folders.size - deleted - gone}`,
    `- Gone: ${gone}`,
    `- Left because a session uses the folder: ${live}`,
    `- Left because another remover holds the folder: ${busy}`,
    `- Handed back for a later run: ${later}`,
    `- Free space before cleanup: ${beforeBytes ?? 'unknown'}`,
    `- Free space after cleanup: ${afterBytes ?? 'unknown'}`,
    marker?.claimed
      ? '- Sweep marker: was free and was claimed'
      : `- The deferred sweep was skipped: ${marker ? 'another cleanup sweep held the sweep marker' : 'the sweep marker could not be checked'}`,
    '',
    ...[...alarms].map((alarm) => `ALARM: ${alarm}`),
    '',
  ].join('\n');
  const outcome = alarms.size ? 'alarm' : dry ? 'dry-run' : 'clean';
  const subject = `${alarms.size ? 'ALARM: ' : ''}Weekly cleanup ${dateOf(now)} — ${outcome}`;
  return writeReport(MAIN, join(stateDir, `${dateOf(now)}.md`), report, subject, outcome, {
    deps,
    env,
    now,
    err,
  });
}

function detach(MAIN, stateDir, { dry, cwd, now, out, deps }) {
  mkdirSync(stateDir, { recursive: true });
  const log = join(stateDir, `${dateOf(now)}.log`);
  const fd = openSync(log, 'a');
  try {
    const child = deps.spawnDetached({
      MAIN,
      cli: fileURLToPath(import.meta.url),
      slug: routine,
      wtPath: MAIN,
      childArgs: ['--cwd', cwd, ...(dry ? ['--dry-run'] : [])],
      shimLabel: routine,
      fd,
      env: deps.isolatedEnv(),
    });
    child.on('error', () => {});
    if (!child.pid) throw new Error('The detached cleanup child did not start');
    child.unref();
    out(`Weekly cleanup started with pid ${child.pid}. Log: ${log}`);
  } finally {
    closeSync(fd);
  }
}

export function main(
  argv,
  {
    cwd = process.cwd(),
    now = new Date(),
    env = process.env,
    stateDir,
    deps: overrides,
    out = console.log,
    err = console.error,
  } = {},
) {
  const deps = { ...defaults, ...overrides };
  try {
    const commonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      {
        cwd,
        env: gitRepoIsolatedEnv(),
        encoding: 'utf8',
        windowsHide: true,
      },
    ).trim();
    const MAIN = resolve(cwd, commonDir, '..');
    const dry = argv.includes('--dry-run');
    const cwdFlag = argv.indexOf('--cwd');
    const caller = cwdFlag === -1 ? cwd : argv[cwdFlag + 1];
    if (!caller || caller.startsWith('--')) throw new Error('--cwd requires a folder path');
    const callerDir = resolve(cwd, caller);
    const dir = stateDir ?? cleanupDir(MAIN);

    if (argv.includes('--detach')) {
      detach(MAIN, dir, { dry, cwd: callerDir, now, out, deps });
      return 0;
    }
    const result = runWeeklyCleanup(MAIN, {
      dry,
      cwd: callerDir,
      now,
      env,
      stateDir: dir,
      deps,
      err,
    });
    if (result.code === 0) out(`Weekly cleanup report: ${result.file}`);
    return result.code;
  } catch (error) {
    err(`Weekly cleanup could not start. ${message(error)}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
