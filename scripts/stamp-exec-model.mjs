#!/usr/bin/env node
// scripts/stamp-exec-model.mjs — path-compat shim for scripts/coord/stamp-exec-model.mjs (vetapp plan 3962); keeps
// hooks, skills, runbooks and allow-lists that invoke this path by name working.
import { importOptional } from './coord/optional-import.mjs';
await importOptional(
  new URL('./project/land-seams.mjs', import.meta.url),
  () => import('./project/land-seams.mjs'),
);
import { main as main } from './coord/stamp-exec-model.mjs';

try {
  // ASSIGN ONLY A NUMBER. Two entry-point contracts are live in this tree: a `main` that
  // RETURNS its exit code, and one that sets `process.exitCode` itself and returns undefined.
  // A bare `process.exitCode = await main(...)` silently RESETS the second kind to 0 - which
  // turned compute-push-diff.mjs's `--drain-status-only` "no" into a "yes" and skipped the
  // pre-push gate battery on a push carrying real code (plan 3962 Phase 2).
  const code = await main(process.argv.slice(2));
  if (typeof code === 'number') process.exitCode = code;
} catch (e) {
  console.error('stamp-exec-model:', e?.message ?? e);
  process.exitCode = 1;
}
