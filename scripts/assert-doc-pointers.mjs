#!/usr/bin/env node
// Entry shim for the coord lint and its optional project section targets.
import { main } from './coord/assert-doc-pointers.mjs';
import { importOptional } from './coord/optional-import.mjs';

const sectionProject = await importOptional(
  new URL('./project/doc-section-targets.mjs', import.meta.url),
  () => import('./project/doc-section-targets.mjs'),
);

try {
  // ASSIGN ONLY A NUMBER. Two entry-point contracts are live in this tree: a `main` that
  // RETURNS its exit code, and one that sets `process.exitCode` itself and returns undefined.
  // A bare `process.exitCode = await main(...)` silently RESETS the second kind to 0 - which
  // turned compute-push-diff.mjs's `--drain-status-only` "no" into a "yes" and skipped the
  // pre-push gate battery on a push carrying real code (plan 3962 Phase 2).
  const code = main(process.argv.slice(2), { sectionProject });
  if (typeof code === 'number') process.exitCode = code;
} catch (e) {
  console.error('assert-doc-pointers:', e?.message ?? e);
  process.exitCode = 1;
}
