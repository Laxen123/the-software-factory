#!/usr/bin/env node
// scripts/import-legacy-review-records.mjs: path-compat shim for scripts/coord/import-legacy-review-records.mjs
// (plan 5742 B1). Usage: node scripts/import-legacy-review-records.mjs [--repo <dir>] [--slug <slug>]... [--dry]
import { importOptional } from './coord/optional-import.mjs';
await importOptional(
  new URL('./project/land-seams.mjs', import.meta.url),
  () => import('./project/land-seams.mjs'),
);
import { main } from './coord/import-legacy-review-records.mjs';

try {
  const code = main(process.argv.slice(2));
  if (typeof code === 'number') process.exitCode = code;
} catch (e) {
  console.error('import-legacy-review-records:', e?.message ?? e);
  process.exitCode = 1;
}
