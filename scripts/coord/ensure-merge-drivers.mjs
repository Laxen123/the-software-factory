#!/usr/bin/env node
// scripts/coord/ensure-merge-drivers.mjs (plans 1528 A2, 5594 S5, 5604, 7197)
// Idempotently register the wiki-updated, render-store-meta, render-store-superseded,
// render-store-current (plan 6236), render-store-refusals, render-store-scope (plan 9106),
// render-store-remote-shot,
// manual-edit-causes and manual-edit-open-lines (plan 7197), page-attribution, pricelist-scope,
// ends-registry and non-adoption-state (plan 8466) merge drivers for THIS repo, plus the
// copy-refresh driver (plan 8138) named by `land.copyRefresh` in coord.config.json, only when set. Merge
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
import { dirname, join, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCoordConfig } from './coord-config.mjs';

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
  // Plan 9106: `scope:at` is no row field, so a driver from before that plan refuses it.
  [
    'render-store-scope',
    'node scripts/coord/render-store-keyed-union-merge-driver.mjs %O %A %B . scope:at',
  ],
  [
    'render-store-remote-shot',
    'node scripts/coord/render-store-remote-shot-merge-driver.mjs %O %A %B',
  ],
  ['manual-edit-causes', 'node scripts/coord/keyed-json-merge-driver.mjs %O %A %B causes'],
  ['manual-edit-open-lines', 'node scripts/coord/keyed-json-merge-driver.mjs %O %A %B . id'],
  [
    'page-attribution',
    'node scripts/coord/keyed-json-merge-driver.mjs %O %A %B hosts --later _meta.updatedAt',
  ],
  [
    'pricelist-scope',
    'node scripts/coord/keyed-json-merge-driver.mjs %O %A %B urls --later _meta.updatedAt',
  ],
  ['ends-registry', 'node scripts/coord/keyed-json-merge-driver.mjs %O %A %B rows id'],
  ['non-adoption-state', 'node scripts/coord/keyed-json-merge-driver.mjs %O %A %B .'],
];
// The row the git-config template mirrors (a parity test reads it); registered under the
// `land.copyRefresh.driver` name when that is configured, with this command.
const COPY_REFRESH_ROW = [
  'page-set-copy-refresh',
  'node scripts/coord/copy-refresh-merge-driver.mjs %O %A %B %P',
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
  const drivers = [...DRIVERS];
  // Plan 8138: the copy-refresh driver exists only when the project configures it. A config that
  // cannot load leaves the other drivers registering exactly as before.
  try {
    const spec = loadCoordConfig(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')).land
      .copyRefresh;
    if (spec) drivers.push([spec.driver, COPY_REFRESH_ROW[1]]);
    // A registration left from an earlier config (the spec since removed or renamed) would still
    // be selected by the tracked attributes and then fail with no spec; drop it. Only a key whose
    // value is exactly the copy-refresh command goes; every other driver is left alone.
    let registered = '';
    try {
      registered = git(['config', '--local', '--get-regexp', '^merge\\..*\\.driver$']);
    } catch {
      /* no merge drivers registered: nothing to drop */
    }
    const keep = spec ? `merge.${spec.driver}.driver` : null;
    const stale = new Set();
    for (const line of registered.split('\n')) {
      const sep = line.indexOf(' ');
      if (sep >= 0 && line.slice(sep + 1) === COPY_REFRESH_ROW[1] && line.slice(0, sep) !== keep) {
        stale.add(line.slice(0, sep));
      }
    }
    // One key per try: a key that cannot be unset (a held lock) never stops the keys after it.
    for (const key of stale) {
      try {
        git(['config', '--local', '--unset-all', key]);
      } catch (e) {
        failed.push(
          `${key} (stale copy-refresh key not removed; ${e.message?.split('\n')[0] ?? e})`,
        );
      }
    }
  } catch (e) {
    console.error(
      `ensure-merge-drivers: copy-refresh driver not registered (${e.message?.split('\n')[0] ?? e})`,
    );
  }
  for (const [name, command] of drivers) {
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
    'ensure-merge-drivers: wiki-updated, render-store-meta, render-store-superseded, render-store-current, render-store-refusals, render-store-scope, render-store-remote-shot, manual-edit-causes, manual-edit-open-lines, page-attribution, pricelist-scope, ends-registry and non-adoption-state merge drivers (plus the configured copy-refresh driver, plan 8138) registered (shared .git config, plans 1528/5594/5604/6236/7197/8466/9106)' +
      (failed.length ? `, except the ${failed.length} named above` : ''),
  );
} catch (e) {
  console.error(
    `ensure-merge-drivers: skipped (${e.message?.split('\n')[0] ?? e}) — merges keep default behavior`,
  );
}
process.exit(0);
