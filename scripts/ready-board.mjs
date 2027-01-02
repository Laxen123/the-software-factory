#!/usr/bin/env node
// scripts/ready-board.mjs — path-compat shim: the real module moved to
// scripts/coord/ready-board.mjs (plan 3962); everything that invokes this path keeps working.
// plan 9608: it also hands the generic board this project's read-only look at its live drains.
import { main as main } from './coord/ready-board.mjs';
import { importOptional } from './coord/optional-import.mjs';

const project = await importOptional(
  new URL('./project/drain-availability.mjs', import.meta.url),
  () => import('./project/drain-availability.mjs'),
);
const availability = project?.readDrainAvailability ?? null;

try {
  // ASSIGN ONLY A NUMBER: `main` may return its exit code or set `process.exitCode` itself, and a
  // bare assignment of `undefined` would reset the second kind to 0 (plan 3962 Phase 2).
  const code = await main({ availability });
  if (typeof code === 'number') process.exitCode = code;
} catch (e) {
  console.error('ready-board:', e?.message ?? e);
  process.exitCode = 1;
}
