#!/usr/bin/env node
// scripts/coord/cpu-class-run.mjs — run ONE command at this session's CPU class, no ticket (plan 4390 D2).
//
// WHY: a landing-queue head's siblings step their heavy children down to the idle class
// (`applyCpuClass`, session-priority.mjs), but a shell hook cannot call that helper, and routing a
// short step through the queued runner would add a test-queue ticket — a landing head takes both
// slots, so a few-second sibling step would wait behind the whole land. This is the generic node
// entry point: resolve the scheduling class ONCE, spawn the command, demote the fresh pid when the
// session yields, forward the exit code. NO ticket, NO admission, NO widening or clamping.
//
// Usage: node scripts/coord/cpu-class-run.mjs [--] <cmd> [args...]
// The wrapper writes nothing to stdout (callers capture the child's output); diagnostics go to
// stderr. A caller keeps its own cap OUTERMOST (`run_bounded 300 node .../cpu-class-run.mjs ...`),
// and the child is spawned with spawnWithTreeKill so a killed wrapper takes its child down too.
// Like every CPU-class consumer it only ever demotes; the head is never elevated.

import { pathToFileURL } from 'node:url';
import { spawnWithTreeKill, waitForExit } from './kill-tree.mjs';
import { resolveSchedulingClass, applyCpuClass } from './session-priority.mjs';

export function parseArgs(argv) {
  const rest = argv[0] === '--' ? argv.slice(1) : argv;
  if (rest.length === 0) return { cmd: null, args: [] };
  return { cmd: rest[0], args: rest.slice(1) };
}

// Every seam is injectable; the defaults are the real ones. Resolves the exit code to forward.
export async function runWithCpuClass(cmd, args = [], opts = {}) {
  const resolve = opts.resolve ?? resolveSchedulingClass;
  const spawn = opts.spawn ?? spawnWithTreeKill;
  const apply = opts.apply ?? applyCpuClass;
  const warn = opts.warn ?? ((m) => console.error(m));
  let tier = 'medium';
  let yieldToHead = false;
  try {
    ({ tier, yieldToHead } = resolve());
  } catch {
    // fail open: an unreadable queue means "run at the inherited class", never a wedge
  }
  const child = spawn(cmd, args, { stdio: 'inherit', ...opts.spawnOpts });
  // Synchronously on the pid just returned: the demotion is inherited by everything the child
  // forks afterwards. Never throws, never elevates.
  apply(child.pid, tier, { yieldToHead });
  const { code, error } = await waitForExit(child);
  if (error) {
    warn(`cpu-class-run: failed to spawn ${cmd} - ${error?.message ?? error}`);
    return 1;
  }
  return code ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { cmd, args } = parseArgs(process.argv.slice(2));
  if (!cmd) {
    console.error('usage: node scripts/coord/cpu-class-run.mjs [--] <cmd> [args...]');
    process.exit(2);
  }
  runWithCpuClass(cmd, args).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`cpu-class-run: unexpected error - ${e?.stack ?? e}`);
      process.exit(1);
    },
  );
}
