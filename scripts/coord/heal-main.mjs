#!/usr/bin/env node
// MAIN is a detached, fast-forward-only mirror. Dirt and local-only commits are never discarded.
import { existsSync, statSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  resolveMain,
  defaultGitProcessProbe,
  worktreeAdminRoot,
  git,
  clearStaleIndexLockDetailed,
  sweepWorktreeIndexLocks,
  settleMainMirror,
  sweepStaleMirrorTemps,
  STALE_LOCK_MS,
  WORKTREE_LOCK_STALE_MS,
  errSummary,
} from './coord-git.mjs';
import { checkIndexSanity } from './index-sanity.mjs';
import { resolveCommonDirPath } from './lock-path.mjs';
const commonDir = (mainDir) => resolveCommonDirPath({ anchor: mainDir });
const r = (step, status, detail, extra = {}) => ({ step, status, detail, ...extra });
export function healStaleLocks(
  mainDir,
  {
    dry = false,
    stat = statSync,
    probe = defaultGitProcessProbe(),
    _sweepWorktreeIndexLocks = sweepWorktreeIndexLocks,
    _clearStaleIndexLockDetailed = clearStaleIndexLockDetailed,
  } = {},
) {
  const out = [];
  const mainLock = join(commonDir(mainDir), 'index.lock');
  const lockPaths = [mainLock];
  try {
    const root = worktreeAdminRoot(mainDir);
    lockPaths.push(...readdirSync(root).map((name) => join(root, name, 'index.lock')));
  } catch {
    /* no linked worktrees */
  }
  let probed = false;
  let evidence;
  const onceProbe = () => {
    if (!probed) {
      probed = true;
      try {
        evidence = probe({ dir: mainDir, lockPaths });
      } catch {
        /* no evidence: retain idle rule */
      }
    }
    return evidence;
  };
  const heldMessage = (reason) =>
    reason === 'lock-non-empty'
      ? 'the lock file is non-empty (a write may be in flight, or a crash left it mid-write); spared — remove it by hand only after confirming no git process is running'
      : 'a live git process holds it, spared';
  if (existsSync(mainLock)) {
    let ageMs;
    let statError;
    try {
      ageMs = Date.now() - stat(mainLock).mtimeMs;
    } catch (e) {
      statError = e;
    }
    if (statError && statError.code !== 'ENOENT') {
      out.push(
        r(
          'stale-locks',
          'blocked',
          'main index.lock stat failed: ' + (statError.code || statError.message),
          { outcome: 'unreadable' },
        ),
      );
    } else if (ageMs === undefined) {
      out.push(r('stale-locks', 'clean', 'main index.lock vanished before stat (benign race)'));
    } else if (ageMs >= STALE_LOCK_MS) {
      const detail = _clearStaleIndexLockDetailed(mainDir, {
        staleMs: STALE_LOCK_MS,
        lockPath: mainLock,
        dry,
        probe: onceProbe,
      });
      if (detail.outcome === 'dry-stale') {
        out.push(
          r(
            'stale-locks',
            'would-fix',
            `main index.lock idle ${Math.round(ageMs / 1000)}s → remove`,
          ),
        );
      } else if (detail.outcome === 'removed') {
        out.push(
          r(
            'stale-locks',
            'fixed',
            `removed stale main index.lock (idle ${Math.round(ageMs / 1000)}s)`,
            { removedMainLock: true },
          ),
        );
      } else if (detail.outcome === 'held') {
        out.push(
          r(
            'stale-locks',
            'blocked',
            'main index.lock: ' + heldMessage(detail.reason) + ' (' + detail.reason + ')',
            { outcome: 'held', reason: detail.reason },
          ),
        );
      } else if (detail.outcome === 'delete-failed') {
        out.push(
          r(
            'stale-locks',
            'blocked',
            `main index.lock idle ${Math.round(ageMs / 1000)}s but the delete itself failed ` +
              `(${errSummary(detail.error)}) — a live handle is denying removal, not "fresh"`,
          ),
        );
      } else if (detail.outcome === 'absent') {
        out.push(
          r(
            'stale-locks',
            'clean',
            'main index.lock vanished before it could be cleared (benign race)',
          ),
        );
      }
      // 'fresh' cannot occur here — the branch above already gated on the SAME staleMs.
    } else {
      out.push(
        r(
          'stale-locks',
          'clean',
          `main index.lock present but fresh (${Math.round(ageMs / 1000)}s) — a live op may hold it, spared`,
        ),
      );
    }
  }
  for (const s of _sweepWorktreeIndexLocks(mainDir, {
    staleMs: WORKTREE_LOCK_STALE_MS,
    dry,
    probe: onceProbe,
  })) {
    if (s.outcome === 'removed') {
      out.push(r('stale-locks', 'fixed', `removed stale worktree index.lock: ${s.lockPath}`));
    } else if (s.outcome === 'dry-stale') {
      out.push(
        r(
          'stale-locks',
          'would-fix',
          `worktree index.lock idle ${Math.round(s.ageMs / 1000)}s → remove: ${s.lockPath}`,
        ),
      );
    } else if (s.outcome === 'held') {
      out.push(
        r(
          'stale-locks',
          'blocked',
          'worktree index.lock: ' + heldMessage(s.reason) + ' (' + s.reason + '): ' + s.lockPath,
          { outcome: 'held', reason: s.reason },
        ),
      );
    } else if (s.outcome === 'delete-failed') {
      out.push(
        r(
          'stale-locks',
          'blocked',
          `worktree index.lock idle ${Math.round(s.ageMs / 1000)}s but the delete itself failed ` +
            `(${errSummary(s.error)}) — a live handle is denying removal, not "fresh": ${s.lockPath}`,
        ),
      );
    } else if (s.outcome === 'absent') {
      out.push(
        r(
          'stale-locks',
          'clean',
          `worktree index.lock vanished before it could be cleared (benign race): ${s.lockPath}`,
        ),
      );
    } else {
      out.push(r('stale-locks', 'clean', `worktree index.lock fresh (spared): ${s.lockPath}`));
    }
  }
  if (!out.length) out.push(r('stale-locks', 'clean', 'no index.lock anywhere'));
  return out;
}

export function healMasterSync(
  mainDir,
  {
    dry = false,
    fetch = true,
    // `(branchName) => boolean`; default off. A matching branch that is clean and adds no
    // commit over origin/master is detached at origin/master instead of refused.
    detachBranch = null,
    indexSanityOptions,
    run = (args) => git(mainDir, args, { env: { GIT_OPTIONAL_LOCKS: '0' } }),
    settle = settleMainMirror,
  } = {},
) {
  const recovery =
    'git reset --mixed origin/master; git checkout -- <changed paths> (only the paths that differ)';
  const torn = () => [
    r('mirror', 'blocked', 'torn-index: MAIN index is truncated; recover by hand: ' + recovery, {
      outcome: 'torn-index',
      recovery,
    }),
  ];
  const out = (args) => String(run(args) ?? '').trim();
  const ancestor = (a, b) => {
    try {
      run(['merge-base', '--is-ancestor', a, b]);
      return true;
    } catch (e) {
      if (e.status === 1) return false;
      throw e;
    }
  };
  try {
    const index = join(commonDir(mainDir), 'index');
    if (existsSync(index) && statSync(index).size === 0) return torn();
    const sanity = checkIndexSanity(mainDir, indexSanityOptions);
    if (sanity.truncated) return torn();
    if (sanity.unknown)
      return [
        r('mirror', 'blocked', sanity.why + '; inspect `.git/index` by hand before any recovery'),
      ];
    run(['status', '--porcelain', '--untracked-files=normal']);
    if (fetch && !dry)
      run(['fetch', '--quiet', 'origin', '+refs/heads/master:refs/remotes/origin/master']);
    const target = out(['rev-parse', 'refs/remotes/origin/master^{commit}']);
    const head = out(['rev-parse', 'HEAD']);
    let branch = '';
    try {
      branch = out(['symbolic-ref', '-q', '--short', 'HEAD']);
    } catch (e) {
      if (e.status !== 1) throw e;
    }
    if (branch && branch !== 'master') {
      const refusal = (why = '') =>
        r(
          'mirror',
          'blocked',
          `MAIN is on ${branch}${why}; leave its work intact and inspect it before detaching`,
        );
      // Opt-in only (plan 5454): the cloud preflight passes a predicate for its harness
      // branches (claude/*); the local CLI never does, so a local MAIN keeps the refusal.
      if (!detachBranch || !detachBranch(branch)) return [refusal()];
      // Count against the FETCHED origin/master, never local master: a cloud boot can carry a
      // local master thousands of commits behind while the harness branch adds nothing.
      const ahead = Number(out(['rev-list', '--count', 'refs/remotes/origin/master..HEAD']));
      // --untracked-files=normal explicitly: an inherited status.showUntrackedFiles=no would
      // hide untracked files and let a tree carrying them read as clean.
      const dirty = out(['status', '--porcelain', '--untracked-files=normal']) !== '';
      if (ahead !== 0 || dirty)
        return [
          refusal(
            ` (${ahead} commit(s) absent from origin/master; tree ${dirty ? 'DIRTY' : 'clean'})`,
          ),
        ];
      // Check local master BEFORE switching: the mirror update below refuses a master with
      // commits absent from origin/master, and refusing after the switch would leave HEAD
      // detached instead of on the branch it started on.
      let localMaster = '';
      try {
        localMaster = out(['rev-parse', '--verify', '--quiet', 'refs/heads/master']);
      } catch (e) {
        if (e.status !== 1 && e.status !== 128) throw e;
      }
      if (localMaster && !ancestor(localMaster, target))
        return [refusal(' (local master has commits absent from origin/master)')];
      if (dry)
        return [
          r(
            'mirror',
            'would-fix',
            `detach clean harness branch ${branch} at origin/master (ref kept), then update the mirror`,
          ),
        ];
      // `switch --detach` keeps refs/heads/<branch>, so a later harness push still works.
      run(['switch', '--detach', target]);
      return [
        r(
          'mirror',
          'fixed',
          `detached clean harness branch ${branch} at origin/master ${target}; branch ref kept`,
        ),
        ...healMasterSync(mainDir, { fetch: false, run }),
      ];
    }
    if (!ancestor(head, target))
      return [
        r(
          'mirror',
          'blocked',
          `HEAD ${head} has commits absent from origin/master; retain them on a worktree branch before updating MAIN`,
        ),
      ];
    let master = '';
    try {
      master = out(['rev-parse', '--verify', 'refs/heads/master']);
    } catch (e) {
      if (e.status !== 1 && e.status !== 128) throw e;
    }
    if (master && !ancestor(master, target))
      return [
        r(
          'mirror',
          'blocked',
          `local master ${master} has commits absent from origin/master; it was retained`,
        ),
      ];
    if (dry)
      return [
        r(
          'mirror',
          head === target && !branch && !master ? 'clean' : 'would-fix',
          'detach MAIN, fast-forward to origin/master and remove only its retained local master ref',
        ),
      ];
    if (branch) run(['switch', '--detach', head]);
    if (head !== target) settle(mainDir, target);
    if (master) {
      const worktrees = out(['worktree', 'list', '--porcelain']);
      if (worktrees.split('\n').some((l) => l === 'branch refs/heads/master'))
        return [r('mirror', 'blocked', 'local master is checked out elsewhere; ref retained')];
      // Compare-and-delete: a concurrent update is never removed.
      run(['update-ref', '-d', 'refs/heads/master', master]);
    }
    return [
      r(
        'mirror',
        head === target && !branch && !master ? 'clean' : 'fixed',
        `detached MAIN at ${target}; no local master ref`,
      ),
    ];
  } catch (e) {
    if (String(e.stderr || e.message).includes('index file smaller than expected')) return torn();
    // plan 5519: a named settle outcome (lock-replaced, head-moved, index-size-mismatch) rides
    // the row; a replaced lock is a sibling's and is never removed here.
    const named = e.outcome ? { outcome: e.outcome } : {};
    const advice =
      e.outcome === 'lock-replaced'
        ? '; rerun node scripts/heal-main.mjs once no git process holds .git/index.lock'
        : '';
    return [
      r(
        'mirror',
        'blocked',
        `mirror update refused without discarding work: ${errSummary(e)}${advice}`,
        named,
      ),
    ];
  }
}
export function blockingSteps(report) {
  return report.filter((x) => x.status === 'blocked');
}
export function reportNeedsOperator(report) {
  return blockingSteps(report).length > 0;
}
// plan 5519: a killed mirror settle leaks its private index dir; sweep hour-old ones first.
export function healMirrorTemps({ dry = false, mirrorTempRoot } = {}) {
  const { removed, failed } = sweepStaleMirrorTemps({ dry, root: mirrorTempRoot });
  if (!removed.length && !failed.length) return [];
  const verb = dry ? 'would remove' : 'removed';
  const detail = [
    removed.length
      ? `${verb} ${removed.length} stale mirror-index temp dir(s): ${removed.join(', ')}`
      : '',
    failed.length ? `could not remove: ${failed.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('; ');
  return [r('mirror-temp', failed.length ? 'warn' : dry ? 'would-fix' : 'fixed', detail)];
}
export function runHeal(mainDir, options = {}) {
  const temps = healMirrorTemps(options);
  const locks = healStaleLocks(mainDir, options);
  return [...temps, ...locks, ...healMasterSync(mainDir, options)];
}
// `--main <dir>` points the run at a MAIN checkout from any other checkout (plan 5519: a stale
// MAIN's own heal-main cannot fast-forward onto the fix, so a fresh copy is run against it).
export function parseHealMainArgs(argv) {
  const options = { dry: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry') options.dry = true;
    else if (a === '--json') options.json = true;
    else if (a === '--main' && argv[i + 1] && !argv[i + 1].startsWith('--'))
      options.main = argv[++i];
    else
      return {
        error: `heal-main: unknown argument ${a}; usage: node scripts/heal-main.mjs [--dry] [--json] [--main <MAIN dir>]`,
      };
  }
  return options;
}
export function main(argv = process.argv.slice(2)) {
  const options = parseHealMainArgs(argv);
  if (options.error) {
    console.error(options.error);
    return 2;
  }
  const report = runHeal(
    options.main
      ? String(git(resolve(options.main), ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '')
      : resolveMain({ assertMaster: false }),
    options,
  );
  if (options.json) console.log(JSON.stringify({ dry: options.dry, report }, null, 2));
  else for (const x of report) console.log(`[${x.step}] ${x.status}: ${x.detail}`);
  return reportNeedsOperator(report) ? 1 : 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main();
