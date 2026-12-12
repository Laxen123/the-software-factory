#!/usr/bin/env node
// Unknown safety facts mean report-only. Never kill a process or delete a branch.
// Removing a directory also removes its untracked and ignored files.
// POSIX open-file/cwd holders block removal; Windows also relies on cwd locks.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { parseWorktreePorcelain } from './worktree-porcelain.mjs';
import { planStatus } from './claim-plan.mjs';
import { readQueueDoc } from './landing-queue-ref.mjs';
import { listAllProcessRows, commandLineTargetsPath } from './coord-child-probe.mjs';
import { pwshExe, pwshCandidates } from './pwsh-exec.mjs';
import {
  recordDeferredRemoval,
  spawnDetachedReapRemoval,
  spawnDetachedReapSweep,
  reapSweepMarkerDir,
  clearReapInflight,
} from './sweep-deferred-worktrees.mjs';
import { removeWorktreeDirLadder } from './land/teardown.mjs';
import { currentPlanIo } from './plan-reader-io.mjs';
import { fetchRetryingRefClash } from './git-fetch-retry.mjs';
const canon = (p, platform) => {
  const s = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? s.toLowerCase() : s;
};

// Pure: parsed porcelain plus folder entries and independently gathered per-path facts.
export function classifyWorktrees(entries, facts) {
  const root = canon(facts.root, facts.platform) + '/';
  const registered = new Map(entries.map((e) => [canon(e.path, facts.platform), e]));
  const paths = new Map(
    entries.map((e) => [canon(e.path, facts.platform), { path: e.path, isDirectory: true }]),
  );
  for (const f of facts.folders) paths.set(canon(f.path, facts.platform), f);
  return [...paths.values()].map((folder) => {
    const key = canon(folder.path, facts.platform),
      entry = registered.get(key);
    const branch = entry?.branch || null;
    const slug = branch?.startsWith('worktree-')
      ? branch.slice(9)
      : folder.path.replace(/\\/g, '/').split('/').at(-1);
    const id = /^(\d{3,})-/.exec(slug)?.[1],
      f = facts.byPath[key] || {};
    const row = {
      dir: folder.path,
      slug,
      branch,
      untracked: f.untracked || [],
      ahead: f.ahead,
      dirty: f.status,
      age: f.age,
    };
    const reasons = [];
    if (facts.fetchFailed) reasons.push('fetch failed');
    if (facts.planReadFailed) reasons.push('plan authority unreadable');
    if (!key.startsWith(root) || key.slice(root.length).includes('/'))
      reasons.push('outside worktrees root');
    if (!folder.isDirectory) reasons.push('not a directory');
    if (folder.symlink) reasons.push('symlink or junction');
    if (slug.startsWith('agent-')) reasons.push('agent worktree');
    if (!id || !facts.archivedIds.has(id))
      reasons.push('plan not archived on current plan authority');
    const cwd = canon(facts.cwd, facts.platform);
    if (cwd === key || cwd.startsWith(key + '/')) reasons.push('current session cwd');
    if (f.held !== false) reasons.push('claim held or unreadable');
    if (
      !facts.queuedSlugs ||
      [...facts.queuedSlugs].some((q) => (entry ? q === slug : q.startsWith(slug)))
    )
      reasons.push('queued or queue unreadable');
    if (!Array.isArray(f.processes) || f.processes.length)
      reasons.push('live process or process list unreadable');
    if ('openFileHolders' in f && (!Array.isArray(f.openFileHolders) || f.openFileHolders.length))
      reasons.push('open-file/cwd holder or lsof unreadable');
    if (entry) {
      if (!branch?.startsWith('worktree-')) reasons.push('not a plan branch');
      if (f.handoffCovered !== true && f.patchEquivalent !== true)
        reasons.push('tip not covered by hand-off and unmatched branch patches');
      if (
        typeof f.status !== 'string' ||
        f.status.split('\n').some((s) => s && !s.startsWith('?? '))
      )
        reasons.push('tracked dirt or status unreadable');
    } else {
      if (f.hasGit !== false) reasons.push('.git present or unreadable');
      if (f.branchesCovered !== true)
        reasons.push('local or remote branch commits not on origin/master');
    }
    return { ...row, class: reasons.length ? 'report-only' : entry ? 'A' : 'B', reasons };
  });
}

// The reaper's one command runner (the parent and the detached child share it).
const defaultRun =
  (exec = execFileSync) =>
  (cmd, args, extra = {}) =>
    exec(cmd, args, {
      encoding: 'utf8',
      windowsHide: true,
      env: gitRepoIsolatedEnv({ GIT_OPTIONAL_LOCKS: '0' }),
      maxBuffer: 32 * 1024 * 1024,
      ...extra,
    }).trimEnd();

// plan 6924 S6: the fetch runs in the C locale with stderr piped, because the ref-clash
// classifiers match git's English text read from the thrown error (as fetch-origin.mjs does).
const FETCH_OPTS = {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: gitRepoIsolatedEnv({ GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', LANG: 'C' }),
};

const safe = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};
export function reapCloudLandedWorktrees(
  MAIN,
  { apply = false, deps = {}, maxRemovals = Infinity } = {},
) {
  const platform = deps.platform ?? process.platform;
  const run = deps.run || defaultRun(deps.exec);
  const git = deps.git || ((dir, args, extra) => run('git', ['-C', dir, ...args], extra));
  // plan 6924 Task 6: the removal child's own process row names the folder it was started to
  // remove (`--remove <folder>`); it is never "another session at work" there.
  const selfPid = deps.selfPid ?? process.pid;
  const exists = deps.exists || existsSync,
    psExe =
      deps.pwshExe ||
      (() => (deps.resolvePwsh || pwshExe)({ candidates: pwshCandidates(platform) }));
  const root = join(MAIN, '.claude', 'worktrees');
  const fetchFailed =
    safe(() => {
      fetchRetryingRefClash(() => git(MAIN, ['fetch', 'origin'], FETCH_OPTS), {
        sleep: deps.sleep,
      });
      return true;
    }) !== true;
  const entries = parseWorktreePorcelain(git(MAIN, ['worktree', 'list', '--porcelain']));
  const folders = (
    deps.folders ||
    ((dir) =>
      readdirSync(dir, { withFileTypes: true }).map((e) => ({
        path: join(dir, e.name),
        isDirectory: e.isDirectory(),
        symlink: e.isSymbolicLink(),
      })))
  )(root);
  const planIo = fetchFailed ? null : safe(() => (deps.planIo || currentPlanIo)(MAIN));
  const archivePaths =
    planIo && safe(() => planIo.list('docs/superpowers/plans/archive', { recursive: true }));
  const archivedIds = new Set(
    (archivePaths || [])
      .map((p) => p.split('/').at(-1))
      .map((name) => (/^\d{4}-\d{2}-\d{2}-/.test(name) ? null : /^(\d{3,})-/.exec(name)?.[1]))
      .filter(Boolean),
  );
  const subjects = (
    fetchFailed
      ? ''
      : git(MAIN, ['log', 'origin/master', '--format=%s', '--grep=cloud-land hand-off of'])
  ).split('\n');
  const refs = (
    fetchFailed
      ? ''
      : git(MAIN, [
          'for-each-ref',
          '--format=%(refname)',
          'refs/heads/worktree-*',
          'refs/remotes/origin/worktree-*',
        ])
  )
    .split('\n')
    .filter(Boolean);
  const readQueue = () => {
    return safe(() => {
      const q = (deps.queue || readQueueDoc)(MAIN);
      return q && !q.fault && q.fetched === true
        ? new Set(q.parsed.entries.map((e) => e.slug))
        : null;
    });
  };
  const readProcesses = () =>
    safe(() => (deps.listProcessRows || listAllProcessRows)({ platform }));
  const processRows = readProcesses();
  const readOpenFileHolders = (dir) => {
    if (deps.listOpenFileHolders) return deps.listOpenFileHolders(dir, { platform });
    let output;
    try {
      // +D walks the whole tree; a timed-out walk has no exit status, so it reads as unknown (skip).
      output = run('lsof', ['-t', '+D', dir], { timeout: 120_000 });
    } catch (e) {
      // lsof reports no matches with exit 1. Diagnostics or other failures are unknown.
      if (
        e.status === 1 &&
        e.stdout != null &&
        e.stderr != null &&
        String(e.stdout).trim() === '' &&
        String(e.stderr).trim() === ''
      )
        return [];
      throw e;
    }
    const pids = output.trim().split(/\s+/).filter(Boolean);
    if (pids.some((pid) => !/^\d+$/.test(pid))) throw new Error('unreadable lsof output');
    return pids;
  };
  const byPath = {},
    all = new Map(entries.map((e) => [canon(e.path, platform), e]));
  for (const f of folders)
    if (!all.has(canon(f.path, platform))) all.set(canon(f.path, platform), { path: f.path });
  const facts = {
    root,
    cwd: deps.cwd ?? process.cwd(),
    platform,
    folders,
    archivedIds,
    planReadFailed: !fetchFailed && !archivePaths,
    fetchFailed,
    subjects,
    queuedSlugs: readQueue(),
    byPath,
  };
  const gather = (e, processes = processRows, removal = false) => {
    const key = canon(e.path, platform),
      basename = e.path.replace(/\\/g, '/').split('/').at(-1);
    const slug = e.branch?.startsWith('worktree-') ? e.branch.slice(9) : basename;
    const id = /^(\d{3,})-/.exec(slug)?.[1],
      f = (byPath[key] = {});
    if (fetchFailed || !id || !archivedIds.has(id)) return;
    if (id && archivedIds.has(id)) {
      f.held = safe(() => (deps.claim || planStatus)(MAIN, id, { selfId: null }).held);
      f.processes = safe(() =>
        Array.isArray(processes)
          ? processes.filter(
              (row) =>
                Number(row.pid) !== selfPid &&
                (commandLineTargetsPath(row.commandLine, e.path, { platform }) ||
                  canon(row.commandLine, platform).includes(key)),
            )
          : null,
      );
      if (removal && platform !== 'win32')
        f.openFileHolders = safe(() => readOpenFileHolders(e.path));
    }
    if (e.head) {
      const tip = safe(() => git(e.path, ['rev-parse', '--verify', 'HEAD']));
      f.status = safe(() => git(e.path, ['status', '--porcelain', '--untracked-files=all']));
      f.untracked = f.status?.split('\n').filter((s) => s.startsWith('?? ')) || [];
      const prefix = `${id}: cloud-land hand-off of ${e.branch} @ `;
      // Unknown/ambiguous short SHAs cannot authorize removal. Git resolves locally.
      f.handoffCovered = subjects
        .filter((s) => s.startsWith(prefix))
        .some(
          (s) =>
            safe(() => {
              const sha = s.slice(prefix.length).trim();
              if (!tip || !/^[a-f0-9]{4,40}$/i.test(sha)) return false;
              const commit = git(MAIN, ['rev-parse', '--verify', `${sha}^{commit}`]);
              git(MAIN, ['merge-base', '--is-ancestor', tip, commit]);
              return true;
            }) === true,
        );
      f.patchEquivalent = f.handoffCovered
        ? false
        : safe(
            () =>
              !!tip &&
              !git(MAIN, ['cherry', 'origin/master', tip])
                .split('\n')
                .some((s) => s.startsWith('+')),
          );
      f.ahead =
        tip && safe(() => git(MAIN, ['rev-list', '--count', tip, '--not', 'origin/master']));
      f.age = tip && safe(() => git(MAIN, ['show', '-s', '--format=%cI', tip]));
    } else {
      f.hasGit = safe(() => exists(join(e.path, '.git')));
      // A truncated Windows directory can correspond to several full branch slugs.
      const currentRefs = removal
        ? safe(() =>
            git(MAIN, [
              'for-each-ref',
              '--format=%(refname)',
              'refs/heads/worktree-*',
              'refs/remotes/origin/worktree-*',
            ])
              .split('\n')
              .filter(Boolean),
          )
        : refs;
      const matching = currentRefs?.filter((ref) =>
        ref.replace(/^refs\/(heads|remotes\/origin)\/worktree-/, '').startsWith(basename),
      );
      f.branchesCovered = safe(() =>
        matching?.every(
          (ref) => git(MAIN, ['rev-list', ref, '--not', 'origin/master']).trim() === '',
        ),
      );
    }
  };
  for (const [key, e] of all) if (key.startsWith(canon(root, platform) + '/')) gather(e);
  // deps.onlyDir (plan 5921): the detached child re-runs the whole classification and recheck
  // for the one dir it was handed, and acts on nothing else.
  const only = deps.onlyDir ? canon(resolve(String(deps.onlyDir)), platform) : null;
  const rows = classifyWorktrees(entries, facts).filter(
    (r) =>
      canon(r.dir, platform).startsWith(canon(root, platform) + '/') &&
      (!only || canon(resolve(r.dir), platform) === only),
  );
  const result = {
    rows,
    removed: [],
    deferred: [],
    // Plan 5921: the wired path hands each removal to a detached child (deps.spawnRemoval).
    spawned: [],
    inflight: [],
    leftForLater: 0,
    fetchFailed,
    planReadFailed: facts.planReadFailed,
    planSource: planIo?.source ?? null,
    planSha: planIo?.sha ?? null,
    policySha: planIo?.policySha ?? null,
  };
  if (apply && !fetchFailed) {
    for (const row of rows.filter((r) => r.class !== 'report-only')) {
      // Each removal takes minutes on a node_modules tree; a wired call site removes a few and
      // leaves the rest to the next run so it never blocks /cloud-land or cut-worktree for long.
      if (result.removed.length + result.deferred.length + result.spawned.length >= maxRemovals) {
        result.leftForLater++;
        continue;
      }
      // Recheck safety facts immediately before deleting, including concurrent claim/queue changes.
      const freshProcesses = readProcesses();
      facts.queuedSlugs = readQueue();
      gather(all.get(canon(row.dir, platform)), freshProcesses, true);
      const fresh = classifyWorktrees(entries, facts).find((r) => r.dir === row.dir);
      Object.assign(row, fresh);
      if (fresh.class === 'report-only') {
        continue;
      }
      if (!canon(resolve(row.dir), platform).startsWith(canon(resolve(root), platform) + '/'))
        throw new Error('removal target escaped worktrees root');
      if (deps.spawnRemoval) {
        // Plan 5921: the safety rechecks above ran here, in the parent; the child adds its own
        // containment and registration checks and runs the same ladder.
        try {
          const s = deps.spawnRemoval(MAIN, { dir: row.dir, slug: row.slug, branch: row.branch });
          row.pid = s?.pid ?? null;
          if (s?.status === 'in-flight') result.inflight.push(row);
          else result.spawned.push(row);
        } catch {
          (deps.recordDeferred || recordDeferredRemoval)(MAIN, {
            dir: row.dir,
            slug: row.slug,
            branch: row.branch,
            reason: 'cloud-landed-reap',
          });
          result.deferred.push(row);
        }
        continue;
      }
      try {
        (deps.remove || removeWorktreeDirLadder)(MAIN, row.dir, {
          run,
          pwshExe: psExe,
          exists,
          platform,
        });
        result.removed.push(row);
      } catch {
        (deps.recordDeferred || recordDeferredRemoval)(MAIN, {
          dir: row.dir,
          slug: row.slug,
          branch: row.branch,
          reason: 'cloud-landed-reap',
        });
        result.deferred.push(row);
      }
    }
  }
  return result;
}
export function reapSummary(r) {
  const spawned = r.spawned?.length || 0,
    inflight = r.inflight?.length || 0;
  return `reap: removed ${r.removed.filter((e) => e.class === 'A').length} cloud-landed worktree(s), ${r.removed.filter((e) => e.class === 'B').length} husk(s); ${spawned ? `${spawned} removal(s) running detached; ` : ''}${inflight ? `${inflight} in-flight skipped; ` : ''}${r.deferred.length} deferred; ${r.rows.filter((e) => e.class === 'report-only').length} report-only${r.leftForLater ? `; ${r.leftForLater} left for a later run` : ''}${r.fetchFailed ? '; fetch failed' : ''}`;
}
export const WIRED_MAX_REMOVALS = 2;
// The wired call sites (cut-worktree, /cloud-land). Plan 6099: by default the whole reap runs in
// ONE detached child (`--sweep`), so the caller never waits on the per-worktree git reads
// (measured 2026-11-13: one cut took 13.5 min, all but a minute of it the inline reap). A live
// sweep makes a later call skip; a dry run (apply: false) reaps nothing and says how to list.
// `detach: false` is the inline reap, which the detached sweep child itself runs.
export function runReapAndReport(
  MAIN,
  {
    apply = true,
    deps,
    maxRemovals = WIRED_MAX_REMOVALS,
    detach = true,
    cwd = process.cwd(),
    spawnSweep = spawnDetachedReapSweep,
  } = {},
) {
  if (detach) {
    try {
      if (!apply) {
        process.stderr.write(
          'reap: not run on a dry run; list candidates with `node scripts/coord/reap-cloud-landed-worktrees.mjs --dry-run`\n',
        );
        return null;
      }
      const s = spawnSweep(MAIN, { cwd });
      if (s?.status === 'in-flight')
        process.stderr.write(
          `reap: a sweep is already running${s.pid ? ` (pid ${s.pid})` : ''}; not started again\n`,
        );
      return s;
    } catch (e) {
      process.stderr.write(`reap: skipped (${e.message})\n`);
      return null;
    }
  }
  try {
    // Plan 5921: the wired call sites (cut-worktree, /cloud-land) never delete inline; each
    // removal runs in a detached child. A caller may pass spawnRemoval: null for the inline path.
    const wired = { spawnRemoval: spawnDetachedReapRemoval, cwd, ...deps };
    const r = reapCloudLandedWorktrees(MAIN, { apply, deps: wired, maxRemovals });
    for (const row of r.removed)
      process.stderr.write(
        `reap: REMOVED ${row.dir}; untracked files: ${row.untracked.length}${row.untracked.length ? ` (${row.untracked.slice(0, 5).join(', ')}${row.untracked.length > 5 ? ', …' : ''})` : ''}; plus ignored files\n`,
      );
    process.stderr.write(reapSummary(r) + '\n');
    return r;
  } catch (e) {
    process.stderr.write(`reap: skipped (${e.message})\n`);
    return null;
  }
}

// Plan 5921: the detached child's one job. Checks that the dir sits directly under
// <MAIN>/.claude/worktrees/ and that `git worktree list` registers it to no branch other than
// the one the parent classified, then RE-RUNS the reaper's whole classification and removal
// recheck for that one dir (fetch, archive, claim, queue, processes, open-file holders, tip
// coverage) and removes it inline only if it still passes. Seconds or minutes may separate the
// parent's recheck from this moment, so the parent's verdict alone never authorizes a delete.
// A ladder throw records one `cloud-landed-reap` deferral (the reaper's own path; the sweep
// re-spawns it); a refusal records nothing. The in-flight marker this child owns (`token`) is
// cleared on every exit.
export function removeOneDetachedTarget(MAIN, dir, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const run = opts.run || defaultRun();
  const exists = opts.exists || existsSync;
  const branch = opts.branch || null;
  const root = join(MAIN, '.claude', 'worktrees');
  try {
    const key = canon(resolve(String(dir)), platform),
      rootKey = canon(resolve(root), platform) + '/';
    const rest = key.startsWith(rootKey) ? key.slice(rootKey.length) : '';
    if (!rest || rest.includes('/'))
      throw new Error(`refused: ${dir} is not a directory directly under ${root}`);
    const entries = parseWorktreePorcelain(
      run('git', ['-C', MAIN, 'worktree', 'list', '--porcelain']),
    );
    const other = entries.find(
      (e) => canon(resolve(e.path), platform) === key && (e.branch || null) !== branch,
    );
    if (other)
      throw new Error(
        `refused: ${dir} is registered to ${other.branch || 'a detached HEAD'}, not ${branch || 'no branch'}`,
      );
    const r = (opts.reap || reapCloudLandedWorktrees)(MAIN, {
      apply: true,
      maxRemovals: 1,
      deps: {
        ...opts.reapDeps,
        run,
        exists,
        platform,
        ...(opts.pwshExe ? { pwshExe: opts.pwshExe } : {}),
        onlyDir: dir,
        spawnRemoval: null,
      },
    });
    const mine = (list) => (list || []).find((x) => canon(resolve(x.dir), platform) === key);
    if (mine(r.removed)) return { status: 'removed', dir };
    if (mine(r.deferred)) return { status: 'deferred', dir, error: 'removal ladder failed' };
    const row = mine(r.rows);
    return {
      status: 'refused',
      dir,
      error: row
        ? `recheck refused: ${row.reasons.join('; ') || row.class}`
        : 'recheck refused: dir not found by the reaper',
    };
  } finally {
    clearReapInflight(MAIN, dir, opts.token ?? null);
  }
}

const flagValue = (argv, flag) => {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const common = () =>
      execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
        encoding: 'utf8',
        env: gitRepoIsolatedEnv(),
      }).trim();
    const removeDir = flagValue(process.argv, '--remove');
    if (removeDir !== undefined) {
      const slug = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : null;
      const stamp = () => new Date().toISOString();
      console.log(`${stamp()} reap-child: pid ${process.pid} removing ${removeDir}`);
      // --main: the parent's own MAIN spelling, so containment is judged on the same root.
      const r = removeOneDetachedTarget(
        flagValue(process.argv, '--main') || resolve(common(), '..'),
        removeDir,
        {
          branch: flagValue(process.argv, '--branch') || null,
          token: flagValue(process.argv, '--token') || null,
          slug,
        },
      );
      console.log(
        `${stamp()} reap-child: ${r.status} ${removeDir}${r.error ? ` (${r.error}${r.status === 'deferred' ? '; cloud-landed-reap deferral recorded' : ''})` : ''}`,
      );
      process.exit(0);
    }
    if (process.argv.includes('--sweep')) {
      // Plan 6099: the detached sweep child. It runs the wired inline reap (same cap, same
      // detached per-dir removals, same safety checks) and always clears the sweep marker it
      // was handed, so the next call can start a new sweep.
      const main = flagValue(process.argv, '--main') || resolve(common(), '..');
      const stamp = () => new Date().toISOString();
      const started = Date.now();
      console.log(`${stamp()} reap-sweep: pid ${process.pid} started`);
      try {
        runReapAndReport(main, {
          detach: false,
          cwd: flagValue(process.argv, '--cwd') || process.cwd(),
        });
      } finally {
        clearReapInflight(
          main,
          reapSweepMarkerDir(main),
          flagValue(process.argv, '--token') || null,
        );
      }
      console.log(
        `${stamp()} reap-sweep: finished in ${Math.round((Date.now() - started) / 1000)} s`,
      );
      process.exit(0);
    }
    const apply = !process.argv.includes('--dry-run');
    const r = reapCloudLandedWorktrees(resolve(common(), '..'), { apply });
    console.log(reapSummary(r));
    for (const e of r.rows)
      console.log(
        `${e.class}: ${e.slug} (${e.reasons.join('; ') || (apply ? 'attempted' : 'candidate')}); untracked: ${e.untracked.join(', ')}; tracked changes: ${typeof e.dirty === 'string' ? e.dirty.split('\n').filter((s) => s && !s.startsWith('?? ')).length : 'unknown'}; ahead: ${e.ahead ?? 'unknown'}; commit date: ${e.age ?? 'unknown'}`,
      );
  } catch (e) {
    console.error(`reap: ${e.message}`);
    process.exitCode = 2;
  }
}
