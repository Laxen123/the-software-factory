#!/usr/bin/env node
// Cloud boot checks retain the host/account opt-in, engine and shallow-history checks.
// Checkout repair uses the same lossless detached ff-only mirror updater as local MAIN.
// A local-only commit, named non-master branch or loose edit is reported and retained.
// The history repair itself is cloud-history.mjs, shared with the other cloud startups (plan 9066).
import { healMasterSync } from './heal-main.mjs';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkNodeEngines, readNodeEngines } from './assert-node-engines.mjs';
import {
  C_LOCALE,
  CLOUD_SIGNAL_ENV,
  clearStaleShallowLock,
  gitRunner,
  hydratePlans,
  notCloudReason,
  prepareMasterHistory,
  readLocalHostDenylist,
} from './cloud-history.mjs';
// plan 2058: THE canonical `git worktree list --porcelain` parser (also used by
// land-lib.mjs) — zero-dependency, safe to import before `pnpm install`.
import { parseWorktreePorcelain } from './worktree-porcelain.mjs';
// plan 6578: how this box's setup script went, printed first by the command line only (never by main()).
import { main as printSetupStatus } from './cloud-setup-status.mjs';
// plan 6545: one retry of a fetch that lost a ref-lock clash with another fetch in the box.
import { fetchRetryingRefClash } from './git-fetch-retry.mjs';

export const OPT_IN_FLAG = '--yes-discard-local-master';
const TAG = 'cloud-checkout-preflight';

export function main({
  argv = process.argv.slice(2),
  dir = process.cwd(),
  host = hostname(),
  nodeVersion = process.versions.node,
  enginesRange = readNodeEngines(dir),
  env = process.env,
  // plan 4071 D4: injectable so a test can supply a fixture list without a coord.config.json
  // on disk — defaults to a direct read of `dir`'s own coord.config.json.
  localHostDenylist,
  // Seams of the history repair, documented at prepareMasterHistory in cloud-history.mjs.
  deepenFetch,
  fullFetch,
  // Object-fetch seam: (oids, { timeoutMs }) => void; detection stays on real git.
  hydrateFetch,
  // Ref-fetch seam: (refspec, { timeoutMs }) => void; shares the hydration budget.
  hydrateRefFetch,
  // plan 4189: the injectable clock the repair loop's TOTAL-budget bookkeeping reads —
  // never a real timer a test would have to wait on (vetapp CLAUDE.md's ambient-load-state
  // rule). Defaults to the real wall clock.
  now = Date.now,
  // plan 6545: the wait before the one ref-clash retry; injectable so a test never really waits.
  sleep,
  // plan 4808: seams for the stale shallow.lock clear (fs exists/unlink + liveness reader).
  shallowLockSeams = {},
} = {}) {
  const engines = checkNodeEngines({ nodeVersion, enginesRange });
  console.log(engines.message);
  if (!engines.ok) return 1;
  localHostDenylist ??= readLocalHostDenylist(dir);
  const log = (m) => console.log(`${TAG}: ${m}`);
  const err = (m) => console.error(`${TAG}: ${m}`);
  const runGit = gitRunner(dir);
  const git = runGit();

  // ── guards — refuse loudly, mutate nothing ─────────────────────────────────────────
  if (!argv.includes(OPT_IN_FLAG)) {
    err(`REFUSED — missing ${OPT_IN_FLAG}; explicit cloud-preflight opt-in is required.`);
    return 2;
  }
  const notCloud = notCloudReason({ env, host, localHostDenylist });
  if (notCloud === 'no-signal') {
    err(`REFUSED — no positive cloud-sandbox signal (${CLOUD_SIGNAL_ENV} unset/empty).`);
    err('This checkout is not provably a disposable cloud container. Default-deny: an');
    err('unrecognized machine refuses rather than trusting a hostname blocklist. On a');
    err('local machine use `node scripts/heal-main.mjs` instead.');
    return 2;
  }
  if (notCloud === 'local-host') {
    err(`REFUSED — host "${host}" is a known operator machine (localHostDenylist).`);
    err('On a local machine, local master commits may be real unpushed work: use');
    err('`node scripts/heal-main.mjs` (the sanctioned local recovery path) instead.');
    return 2;
  }
  let worktrees;
  try {
    worktrees = git('worktree', 'list', '--porcelain');
  } catch (e) {
    err(`cannot inspect worktrees: ${e.message}`);
    return 1;
  }
  // Porcelain output is one block per worktree, main checkout first; `prunable`-flagged
  // entries don't count as live (rationale: guard 4 in the header — the single
  // authoritative description).
  const liveLinked = parseWorktreePorcelain(worktrees)
    .slice(1)
    .filter((e) => !e.prunable);
  if (liveLinked.length > 0) {
    err(`REFUSED — ${liveLinked.length} live linked worktree(s) exist. A checkout with`);
    err('live worktrees is a shared working machine, not a disposable container.');
    return 2;
  }

  // plan 4808: clear a provably stale .git/shallow.lock before any fetch. Only here, after the four
  // guards, so it inherits them; the history repair looks again before it writes the shallow file.
  const clearShallowLock = () => {
    try {
      const abs = git('rev-parse', '--absolute-git-dir').trim();
      clearStaleShallowLock({ gitDir: abs, ...shallowLockSeams, log });
    } catch (e) {
      err(`shallow.lock check skipped: ${e.message}`);
    }
  };
  clearShallowLock();

  const history = prepareMasterHistory({
    dir,
    env,
    log,
    err,
    deepenFetch,
    fullFetch,
    now,
    sleep,
    shallowLockSeams,
  });
  if (!history.ok) return 1;

  // The same lossless mirror updater as local MAIN. Host/account and shallow-history checks above survive.
  // Cloud-only (plan 5454): every firing boots on a claude/* harness branch; a clean one that
  // adds nothing over origin/master is detached (ref kept). Anything else is still refused.
  const report = healMasterSync(dir, {
    run: (args) =>
      args[0] === 'fetch'
        ? fetchRetryingRefClash(() => runGit(C_LOCALE)(...args), {
            sleep,
            onRetry: () =>
              log('fetch hit a ref-lock clash with another fetch in this box; retrying once'),
          })
        : git(...args),
    detachBranch: (b) => /^claude\//.test(b),
  });
  for (const x of report) (x.status === 'blocked' ? err : log)(x.detail);
  if (report.some((x) => x.status === 'blocked')) return 1;

  // Only the plans tip tree is walked whole. Measure claims-tip lazy fetches before
  // deciding whether their blobs should join this batch in a later change.
  hydratePlans({
    dir,
    env,
    log,
    err,
    now,
    fetchRef: hydrateRefFetch,
    fetchObjects: hydrateFetch,
  });
  return 0;
}

// CLI only (not when imported by tests).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // The setup report never changes the exit code: its return value is dropped.
  printSetupStatus();
  process.exit(main({}));
}
