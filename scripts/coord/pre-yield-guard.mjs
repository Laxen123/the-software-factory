#!/usr/bin/env node
// Report aged MAIN dirt. An explicit snapshot records a private-index tree in a create-only local coord ref.
// The working tree, shared index and HEAD are never changed or published.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git, resolveMain } from './coord-git.mjs';
import { coordRef } from './coord-refs.mjs';
import { isMainCheckout } from './check-coordination-branch.mjs';
import { frozenProjectionFilter } from './plan-store-paths.mjs';
import { ioFromDir } from './tree-io.mjs';
import { TMP_SEP } from './atomic-write.mjs';
export function isDirty(porcelain) {
  return String(porcelain)
    .split('\n')
    .some((line) => line.trim());
}
/**
 * The dirt records of `git status --porcelain=v1 -z --no-renames --untracked-files=all`.
 * -z avoids quoted paths, embedded newlines and rename-arrow ambiguity. No rename detection
 * means both paths are reported.
 *
 * Plan 6928: `--untracked-files=all` cannot use the index's untracked cache (it is kept for
 * the default `normal` mode), so on MAIN it walked the whole tree: 18.4 s median, 23.5 s max,
 * n=7, against 1.0 s for `normal` (2026-11-29, core.fsmonitor + feature.manyfiles). The two
 * modes differ in one way only: `normal` folds a directory holding untracked files into one
 * `dir/` record. So `normal` runs first, and the `all` listing runs only when a record ends
 * in `/`; otherwise the two listings are the same records in the same order.
 */
export function statusRecords(mainDir) {
  const read = (mode) =>
    String(
      git(
        mainDir,
        ['status', '--porcelain=v1', '-z', '--no-renames', `--untracked-files=${mode}`],
        { env: { GIT_OPTIONAL_LOCKS: '0' } },
      ) ?? '',
    )
      .split('\0')
      .filter(Boolean);
  const records = read('normal');
  return records.some((r) => r.endsWith('/')) ? read('all') : records;
}
export function guard(
  mainDir,
  {
    slug = 'session',
    snapshot = false,
    ageThresholdMs = 0,
    now = new Date(),
    log = console.log,
  } = {},
) {
  if (!isMainCheckout(mainDir)) return { protected: false, dirty: false, skipped: 'worktree' };
  const records = statusRecords(mainDir);
  const isProjection = frozenProjectionFilter(ioFromDir(mainDir));
  const paths = records
    .map((line) => line.slice(3))
    .filter((path) => {
      // A killed refresh can leave its atomic-write temporary beside the view.
      const at = path.lastIndexOf(TMP_SEP);
      const target =
        at >= 0 && /^\d+$/.test(path.slice(at + TMP_SEP.length)) ? path.slice(0, at) : path;
      return !isProjection?.(target);
    });
  if (!paths.length) return { protected: false, dirty: false };
  let newest = -Infinity;
  for (const p of paths) {
    try {
      newest = Math.max(newest, statSync(join(mainDir, p)).mtimeMs);
    } catch {}
  }
  const ageMs = now.getTime() - newest;
  if (Math.abs(ageMs) < ageThresholdMs)
    return { protected: false, dirty: true, skipped: 'too-fresh', ageMs };
  log(
    'pre-yield-guard: aged MAIN dirt left in place (publish named doc paths with scripts/push-master.mjs):',
  );
  for (const p of paths) log(`  ${JSON.stringify(p)}`);
  if (!snapshot) return { protected: false, dirty: true, mode: 'report', paths };
  const temp = mkdtempSync(join(tmpdir(), 'coord-snapshot-'));
  try {
    const env = { GIT_INDEX_FILE: join(temp, 'index'), GIT_OPTIONAL_LOCKS: '0' };
    const run = (args) => String(git(mainDir, args, { env }) ?? '').trim();
    const head = run(['rev-parse', 'HEAD']);
    run(['read-tree', head]);
    run(['add', '-A', '--', ...paths]);
    const tree = run(['write-tree']);
    const sha = run(['commit-tree', tree, '-p', head, '-m', `MAIN dirt snapshot ${slug}`]);
    const session = String(slug).replace(/[^a-zA-Z0-9_-]/g, '-') || 'session';
    const ref = coordRef(
      `parked/${session}/${now.toISOString().replace(/[^0-9]/g, '')}-${sha.slice(0, 12)}`,
    );
    // Empty old oid is Git's create-only CAS. A collision refuses; an existing snapshot is never replaced.
    run(['update-ref', ref, sha, '']);
    log(
      `pre-yield-guard: local snapshot ${ref} at ${sha}; inspect with git show ${ref}; MAIN left in place`,
    );
    return { protected: true, dirty: true, mode: 'snapshot', paths, ref, sha };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
export function main(argv = process.argv.slice(2)) {
  const value = (name, fallback) => {
    const i = argv.indexOf(name);
    return i < 0 ? fallback : argv[i + 1];
  };
  if (argv.includes('--commit') || argv.includes('--commit-safe')) {
    console.error(
      'pre-yield-guard: automatic publication is retired; use named paths with scripts/push-master.mjs',
    );
    return 2;
  }
  const res = guard(resolveMain({ assertMaster: false }), {
    slug: value('--slug', 'session'),
    snapshot: argv.includes('--snapshot'),
    ageThresholdMs: Number(value('--age-ms', 0)),
  });
  return argv.includes('--check') && res.dirty ? 3 : 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error('pre-yield-guard:', e.message);
    process.exitCode = 2;
  }
}
