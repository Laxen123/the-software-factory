#!/usr/bin/env node
// scripts/coord/ensure-merge-drivers.mjs (plans 1528 A2, 5594 S5, 5604, 7197)
// Idempotently register the wiki-updated, render-store-meta, render-store-superseded,
// render-store-current (plan 6236), render-store-refusals, render-store-remote-shot,
// manual-edit-causes and manual-edit-open-lines (plan 7197) merge drivers for THIS repo. Merge
// drivers aren't versionable (git ignores a committed .gitattributes driver without a
// matching config entry, and config never travels with a clone), so registration rides
// the existing setup path: package.json `prepare` (husky) runs this on every
// `pnpm install`, in any checkout.
//
// Driver config lives in the shared .git/config for all worktrees. The wiki driver
// also keeps its historical .git/info/attributes line. Render metadata uses tracked
// .gitattributes; an unregistered clone falls back to Git's default text merge.
//
// Never fails the install: any error (not a git repo, git absent, read-only .git) prints
// a note and exits 0 — merges then simply behave as before plan 1528.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, isAbsolute, resolve } from 'node:path';

const DRIVERS = [
  ['wiki-updated', 'node scripts/coord/wiki-updated-merge-driver.mjs %O %A %B'],
  ['render-store-meta', 'node scripts/coord/render-store-meta-merge-driver.mjs %O %A %B'],
  [
    'render-store-superseded',
    'node scripts/coord/render-store-keyed-union-merge-driver.mjs %O %A %B rows demotedAt',
  ],
  [
    'render-store-current',
    // Quoted: git runs the driver through the shell, where a bare `|` is a pipe.
    "node scripts/coord/render-store-keyed-union-merge-driver.mjs %O %A %B rows 'meta.last_seen|meta.rendered_at|meta.first_seen'",
  ],
  [
    'render-store-refusals',
    'node scripts/coord/render-store-keyed-union-merge-driver.mjs %O %A %B . rendered_at,recorded_at',
  ],
  [
    'render-store-remote-shot',
    'node scripts/coord/render-store-remote-shot-merge-driver.mjs %O %A %B',
  ],
  ['manual-edit-causes', 'node scripts/coord/keyed-json-merge-driver.mjs %O %A %B causes'],
  ['manual-edit-open-lines', 'node scripts/coord/keyed-json-merge-driver.mjs %O %A %B . id'],
];
const ATTR_LINE = 'wiki/**/*.md merge=wiki-updated';

// coord-git-repo-selector-waiver: operates on the CURRENT checkout (git-common-dir of the invoking cwd); the ambient repo is the intended target
const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

try {
  // The COMMON dir (not --git-dir): a worktree's git-dir is .git/worktrees/<name>, but
  // config + info/attributes live in the shared common dir.
  let commonDir = git(['rev-parse', '--git-common-dir']);
  if (!isAbsolute(commonDir)) commonDir = resolve(process.cwd(), commonDir);

  // One driver whose key cannot be written (a held config lock, a key with several values)
  // never stops the drivers after it from being registered (plan 7197 review).
  const failed = [];
  for (const [name, command] of DRIVERS) {
    let current = null;
    try {
      // The same scope the write below goes to (the shared .git/config), so a driver set only
      // in global or system config is still written for this repo.
      current = git(['config', '--local', `merge.${name}.driver`]);
    } catch {
      /* unset */
    }
    try {
      if (current !== command) git(['config', `merge.${name}.driver`, command]);
    } catch (e) {
      const now = current === null ? 'unset' : `still "${current}"`;
      failed.push(`${name} (${now}; ${e.message?.split('\n')[0] ?? e})`);
    }
  }
  for (const entry of failed) console.error(`ensure-merge-drivers: could not register ${entry}`);

  const infoDir = join(commonDir, 'info');
  mkdirSync(infoDir, { recursive: true });
  const attrPath = join(infoDir, 'attributes');
  const existing = existsSync(attrPath) ? readFileSync(attrPath, 'utf8') : '';
  if (!existing.split(/\r?\n/).includes(ATTR_LINE)) {
    const sep = existing && !existing.endsWith('\n') ? '\n' : '';
    writeFileSync(attrPath, `${existing}${sep}${ATTR_LINE}\n`);
  }
  console.log(
    'ensure-merge-drivers: wiki-updated, render-store-meta, render-store-superseded, render-store-current, render-store-refusals, render-store-remote-shot, manual-edit-causes and manual-edit-open-lines merge drivers registered (shared .git config, plans 1528/5594/5604/6236/7197)' +
      (failed.length ? `, except the ${failed.length} named above` : ''),
  );
} catch (e) {
  console.error(
    `ensure-merge-drivers: skipped (${e.message?.split('\n')[0] ?? e}) — merges keep default behavior`,
  );
}
process.exit(0);
