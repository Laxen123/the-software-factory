#!/usr/bin/env node
// MAIN is a detached, fast-forward-only mirror. Dirt and local-only commits are never discarded.
import { existsSync, statSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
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
  LONG_STALE_LOCK_MS,
  WORKTREE_LOCK_STALE_MS,
  errSummary,
} from './coord-git.mjs';
import { checkIndexSanity } from './index-sanity.mjs';
import { resolveCommonDirPath } from './lock-path.mjs';
const commonDir = (mainDir) => resolveCommonDirPath({ anchor: mainDir });
const r = (step, status, detail, extra = {}) => ({ step, status, detail, ...extra });

// plan 6577 E6: git's own lock files besides index.lock. A recursive walk of `<common>/refs`
// (git forbids a ref name ending in `.lock`, so every such file there is git's), these named
// files in the common dir, three named files in each `<common>/worktrees/<name>/`, and fetch
// pack locks in `<common>/objects/pack/` (plan 6964). Never a
// `*.lock` pattern at the top of the git dir: the coord tools keep their own locks there, each
// with its own owner and stale rule. fs only (lstat, regular files, no link is followed): this
// module is on the lock-free-git-polls list.
const COMMON_REF_LOCKS = [
  'packed-refs.lock',
  'HEAD.lock',
  'ORIG_HEAD.lock',
  'AUTO_MERGE.lock',
  'config.lock',
  'shallow.lock',
];
const WORKTREE_REF_LOCKS = ['HEAD.lock', 'ORIG_HEAD.lock', 'AUTO_MERGE.lock'];
const isRegularFile = (path) => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};
export function collectGitLocks(common, { hostname = os.hostname() } = {}) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name.endsWith('.lock')) found.push({ path, kind: 'ref' });
    }
  };
  walk(join(common, 'refs'));
  for (const name of COMMON_REF_LOCKS) {
    const path = join(common, name);
    if (isRegularFile(path)) found.push({ path, kind: 'ref' });
  }
  const maintenance = join(common, 'objects', 'maintenance.lock');
  if (isRegularFile(maintenance)) found.push({ path: maintenance, kind: 'maintenance' });
  const objects = join(common, 'objects');
  const packDir = join(objects, 'pack');
  let packNames = [];
  try {
    if (lstatSync(objects).isDirectory() && lstatSync(packDir).isDirectory()) {
      packNames = readdirSync(packDir);
    }
  } catch {
    /* no readable pack directory */
  }
  for (const name of packNames) {
    if (!/^pack-[0-9a-f]+\.keep$/.test(name)) continue;
    const path = join(packDir, name);
    if (!isRegularFile(path)) continue;
    let body;
    try {
      body = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    const kind = 'pack-keep';
    const lock = /^fetch-pack (\d+) on (\S+)(?:\r?\n)?$/.exec(body);
    if (!lock) {
      found.push({ path, kind, leave: 'not a fetch lock' });
    } else if (lock[2].toLowerCase() !== hostname.toLowerCase()) {
      found.push({ path, kind, leave: `names another computer (${lock[2]})` });
    } else {
      found.push({ path, kind, pid: lock[1], host: lock[2] });
    }
  }
  let names = [];
  try {
    names = readdirSync(join(common, 'worktrees'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    /* no linked worktrees */
  }
  for (const name of names) {
    for (const file of WORKTREE_REF_LOCKS) {
      const path = join(common, 'worktrees', name, file);
      if (isRegularFile(path)) found.push({ path, kind: 'ref' });
    }
  }
  return found;
}
export function healStaleLocks(
  mainDir,
  {
    dry = false,
    stat = statSync,
    probe = defaultGitProcessProbe(),
    hostname,
    _sweepWorktreeIndexLocks = sweepWorktreeIndexLocks,
    _clearStaleIndexLockDetailed = clearStaleIndexLockDetailed,
  } = {},
) {
  const out = [];
  const common = commonDir(mainDir);
  const mainLock = join(common, 'index.lock');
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
      ? 'the lock file is non-empty (a write may be in flight, or a crash left it mid-write); spared until it is 20 minutes idle and no git process old enough to own it is running'
      : reason === 'probe-unavailable'
        ? 'the git process probe failed, so no owner can be ruled out; spared'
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
  // plan 6577: git's other locks, through the same gate and the same one probe (E6, E7).
  for (const { path, kind, pid, host, leave } of collectGitLocks(common, { hostname })) {
    const isPackKeep = kind === 'pack-keep';
    if (leave) {
      out.push(r('stale-locks', 'clean', `pack-keep spared (${leave}): ${path}`));
      continue;
    }
    const label = isPackKeep ? `pack-keep (fetch-pack ${pid} on ${host})` : 'git lock';
    let ageMs;
    try {
      ageMs = Date.now() - stat(path).mtimeMs;
    } catch {
      continue; // vanished between the walk and the stat
    }
    if (ageMs < LONG_STALE_LOCK_MS) {
      out.push(
        r(
          'stale-locks',
          'clean',
          `${label} idle ${Math.round(ageMs / 1000)}s, under 20 minutes (spared): ${path}`,
        ),
      );
      continue;
    }
    const d = _clearStaleIndexLockDetailed(mainDir, {
      staleMs: LONG_STALE_LOCK_MS,
      lockPath: path,
      kind,
      dry,
      probe: onceProbe,
    });
    if (d.outcome === 'removed') {
      out.push(
        r(
          'stale-locks',
          'fixed',
          `removed stale ${label} (idle ${Math.round(ageMs / 1000)}s): ${path}`,
        ),
      );
    } else if (d.outcome === 'dry-stale') {
      out.push(
        r(
          'stale-locks',
          'would-fix',
          `${label} idle ${Math.round(ageMs / 1000)}s → remove: ${path}`,
        ),
      );
    } else if (d.outcome === 'held') {
      out.push(
        r(
          'stale-locks',
          isPackKeep ? 'clean' : 'blocked',
          `${label}: ${heldMessage(d.reason)} (${d.reason}): ${path}`,
          { outcome: 'held', reason: d.reason },
        ),
      );
    } else if (d.outcome === 'delete-failed') {
      out.push(
        r(
          'stale-locks',
          isPackKeep ? 'warn' : 'blocked',
          `${label} idle ${Math.round(ageMs / 1000)}s but the delete itself failed ` +
            `(${errSummary(d.error)}) — a live handle is denying removal: ${path}`,
        ),
      );
    } else {
      out.push(r('stale-locks', 'clean', `${label} vanished before it could be cleared: ${path}`));
    }
  }
  if (!out.length) out.push(r('stale-locks', 'clean', 'no stale git lock found'));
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
  // plan 6870: `read-tree HEAD` rebuilds the index from HEAD and never writes a working file, so
  // an unpublished edit survives it; heal-main then settles as usual.
  const recovery = 'git read-tree HEAD && node scripts/heal-main.mjs';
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
    // plan 6939: an already-current checkout settles too when its index differs from HEAD, so a
    // staged or unmerged entry is named (or refused) here; a clean index makes no settle call.
    let indexDiffers = false;
    if (head === target) {
      try {
        run(['diff-index', '--cached', '--quiet', 'HEAD']);
      } catch (e) {
        if (e.status !== 1) throw e;
        indexDiffers = true;
      }
    }
    const settled = head !== target || indexDiffers ? settle(mainDir, target) : null;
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
        head === target && !branch && !master && !settled?.absorbed?.length ? 'clean' : 'fixed',
        `detached MAIN at ${target}; no local master ref${mirrorSettleNotes(settled, mainDir)}`,
        settled?.absorbed?.length ? { absorbed: settled.absorbed } : {},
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
    const kept = e.kept?.length
      ? { kept: e.kept, keptReasons: keptRecoveries(e.keptReasons, mainDir) }
      : {};
    return [
      r(
        'mirror',
        'blocked',
        `mirror update refused without discarding work: ${errSummary(e)}${advice}${mirrorSettleNotes(e, mainDir)}`,
        { ...named, ...kept },
      ),
    ];
  }
}
// plan 5781: name, per path, what the settle did with a changed path that was dirty in MAIN:
// absorbed as already published (rewritten to origin's bytes when needed) or kept as
// unpublished work, so a remaining aged-dirt warning names real work only.
export function mirrorSettleNotes(res, mainDir) {
  if (!res) return '';
  const notes = [];
  if (res.absorbed?.length) {
    const rewritten = new Set(res.rewritten || []);
    notes.push(
      `absorbed as published: ${res.absorbed
        .map((p) => (rewritten.has(p) ? `${p} (rewritten to origin's bytes)` : p))
        .join(', ')}`,
    );
  }
  // plan 6939: a kept path with a per-path line below is not listed a second time here.
  const reasoned = new Set((res.keptReasons || []).map((k) => k.path));
  const unreasoned = (res.kept || []).filter((p) => !reasoned.has(p));
  if (unreasoned.length) notes.push(`kept as unpublished work: ${unreasoned.join(', ')}`);
  if (res.leftStaged?.length)
    notes.push(
      `staged entries this settle did not take (staged work, a file that differs from HEAD, or a conflict): ${res.leftStaged.join(', ')}`,
    );
  for (const k of keptRecoveries(res.keptReasons, mainDir))
    notes.push(`${k.path}: ${k.why}: ${k.recovery}`);
  return notes.length ? `; ${notes.join('; ')}` : '';
}

// plan 6870: per kept path, which side failed and a next step that cannot lose work. The disk
// and mode sides get only a read-only diff: those bytes are a session's unpublished edit. The
// staged side gets one line that saves the entry staged at run time and only then unstages that
// one path (`&&` stops at the first failure; a conflicted or absent entry fails the read).
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const KEPT_WHY = {
  disk: "working bytes were never published (a session's unpublished edit: publish it or hand it to its owner)",
  mode: 'the exec bit differs from every published version',
  staged: 'staged entry is in no published commit; save it, then unstage that path',
};
function keptRecoveries(reasons, mainDir) {
  return (reasons || []).map(({ path, side, staged }) => {
    const diff = `git -C ${shq(mainDir)} diff HEAD -- ${shq(path)}`;
    // No stage-0 entry (an absent or unmerged index entry): nothing to save, so read-only.
    if (side === 'staged' && !staged)
      return {
        path,
        side,
        why: 'no stage-0 entry is staged (an absent or unmerged entry) and it is in no published commit',
        // The diff shows a staged deletion; `ls-files -s` lists every stage of an unmerged path.
        recovery:
          `git -C ${shq(mainDir)} diff --cached HEAD -- ${shq(path)}` +
          ` && git -C ${shq(mainDir)} ls-files -s -- ${shq(path)}`,
      };
    if (side !== 'staged')
      return { path, side, why: KEPT_WHY[side] || KEPT_WHY.disk, recovery: diff };
    const dir = join(mainDir, '.scratch', 'mirror-staged');
    const save = join(dir, (staged || 'entry').slice(0, 12));
    return {
      path,
      side,
      why: KEPT_WHY.staged,
      recovery:
        `mkdir -p ${shq(dir)} && git -C ${shq(mainDir)} cat-file -p ${shq(`:${path}`)} > ${shq(save)}` +
        ` && git -C ${shq(mainDir)} restore --staged -- ${shq(path)}`,
    };
  });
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
