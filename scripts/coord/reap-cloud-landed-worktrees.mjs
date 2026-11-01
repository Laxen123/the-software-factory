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
import { recordDeferredRemoval } from './sweep-deferred-worktrees.mjs';
import { removeWorktreeDirLadder } from './land/teardown.mjs';
import { currentPlanIo } from './plan-reader-io.mjs';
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
  const run =
    deps.run ||
    ((cmd, args, extra = {}) =>
      (deps.exec || execFileSync)(cmd, args, {
        encoding: 'utf8',
        windowsHide: true,
        env: gitRepoIsolatedEnv({ GIT_OPTIONAL_LOCKS: '0' }),
        maxBuffer: 32 * 1024 * 1024,
        ...extra,
      }).trimEnd());
  const git = deps.git || ((dir, args) => run('git', ['-C', dir, ...args]));
  const exists = deps.exists || existsSync,
    psExe =
      deps.pwshExe ||
      (() => (deps.resolvePwsh || pwshExe)({ candidates: pwshCandidates(platform) }));
  const root = join(MAIN, '.claude', 'worktrees');
  const fetchFailed =
    safe(() => {
      git(MAIN, ['fetch', 'origin']);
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
                commandLineTargetsPath(row.commandLine, e.path, { platform }) ||
                canon(row.commandLine, platform).includes(key),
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
  const rows = classifyWorktrees(entries, facts).filter((r) =>
    canon(r.dir, platform).startsWith(canon(root, platform) + '/'),
  );
  const result = {
    rows,
    removed: [],
    deferred: [],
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
      if (result.removed.length + result.deferred.length >= maxRemovals) {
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
  return `reap: removed ${r.removed.filter((e) => e.class === 'A').length} cloud-landed worktree(s), ${r.removed.filter((e) => e.class === 'B').length} husk(s); ${r.deferred.length} deferred; ${r.rows.filter((e) => e.class === 'report-only').length} report-only${r.leftForLater ? `; ${r.leftForLater} left for a later run` : ''}${r.fetchFailed ? '; fetch failed' : ''}`;
}
export const WIRED_MAX_REMOVALS = 2;
export function runReapAndReport(
  MAIN,
  { apply = true, deps, maxRemovals = WIRED_MAX_REMOVALS } = {},
) {
  try {
    const r = reapCloudLandedWorktrees(MAIN, { apply, deps, maxRemovals });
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
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const common = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', env: gitRepoIsolatedEnv() },
    ).trim();
    const apply = !process.argv.includes('--dry-run');
    const r = reapCloudLandedWorktrees(resolve(common, '..'), { apply });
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
