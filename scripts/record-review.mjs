#!/usr/bin/env node
// scripts/record-review.mjs — path-compat shim: the real module moved to
// scripts/coord/record-review.mjs (move-to-coord.mjs, plan 5072 E7). It also injects the optional
// project land seams, which the coord module may not import itself (Rule 3).
import { main } from './coord/record-review.mjs';
import { importOptional } from './coord/optional-import.mjs';

try {
  const seams = await importOptional(
    new URL('./project/land-seams.mjs', import.meta.url),
    () => import('./project/land-seams.mjs'),
  );
  // ASSIGN ONLY A NUMBER: a `main` may set process.exitCode itself and return undefined, and a
  // bare `process.exitCode = await main(...)` would reset that to 0 (plan 3962 Phase 2).
  const code = await main(process.argv.slice(2), { seams });
  if (typeof code === 'number') process.exitCode = code;
} catch (e) {
  console.error('record-review:', e?.message ?? e);
  process.exitCode = 1;
}
