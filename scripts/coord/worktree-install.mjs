// scripts/coord/worktree-install.mjs — plan 4533: the worker-time deps heal named by
// cut-worktree, the land preflight and lane-merge. Lives in scripts/coord/ so cut-worktree can
// share pnpmInstallAttempt (scripts-layout Rule 3); scripts/worktree-install.mjs is the CLI shim.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolvePnpm } from './sh-exec.mjs';

// plan 4533 (review round 1): both installers share the offline preference and plain retry args.
export function pnpmInstallAttempt(
  cwd,
  { retry = false, run = execFileSync, platform = process.platform, stdio = 'inherit' } = {},
) {
  const pnpm = resolvePnpm(retry ? ['install'] : ['install', '--prefer-offline'], { platform });
  return run(pnpm.file, pnpm.args, {
    cwd,
    stdio,
    // plan 4533 (review round 1): keep the 10-min ceiling from cut-worktree so a wedged
    // install reaches the caller's failure path instead of hanging the cut or heal forever.
    timeout: 600_000,
    ...pnpm.options, // pnpm is pnpm.cmd on Windows (plan 5383: sh-exec.mjs owns the fork)
  });
}

export function worktreeInstall(
  wtPath,
  { run = execFileSync, platform = process.platform, log = (s) => process.stderr.write(s) } = {},
) {
  if (!wtPath) {
    log('Usage: node scripts/worktree-install.mjs <worktree-path>\n');
    return 2;
  }
  try {
    pnpmInstallAttempt(wtPath, { run, platform });
    return 0;
  } catch {
    // plan 4533: exactly one plain retry, matching cut-worktree's install seam.
    try {
      pnpmInstallAttempt(wtPath, { retry: true, run, platform });
      return 0;
    } catch (e) {
      log(`worktree-install: both install attempts failed in "${wtPath}": ${e?.message || e}\n`);
      return 1;
    }
  }
}

export function main(argv = process.argv.slice(2)) {
  return worktreeInstall(argv[0]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
