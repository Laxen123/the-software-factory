#!/usr/bin/env node
// scripts/worktree-install.mjs — path-compat shim: the real module is
// scripts/coord/worktree-install.mjs (plan 4533). This is the path the land preflight, lane-merge,
// cut-worktree and the .claude/settings.json allow row name, so it must keep working by name.
import { main } from './coord/worktree-install.mjs';

try {
  // ASSIGN ONLY A NUMBER (see scripts/cut-worktree.mjs): main() returns its exit code.
  const code = main(process.argv.slice(2));
  if (typeof code === 'number') process.exitCode = code;
} catch (e) {
  console.error('worktree-install:', e?.message ?? e);
  process.exitCode = 1;
}
