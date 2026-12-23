// scripts/coord/shared-code-files.mjs (plan 8466)
//
// The one answer to "is this a code file two plans can really clash in?". Two readers ask it: the
// review's view of the other open plans (epics-view.mjs `--files --plan <id>`) and the list of code
// files another land changed beside a branch (landed-beside.mjs). The drain does not ask: a shared
// file never holds a plan back, only a written `**Blocked-by:**` line does.
//
// Every path rule comes from coord.config.json; this module names no project path:
//   - left out: `land.coordinationOnlyPathPrefixes[]` and `land.overlapIgnorePaths[]`;
//   - a record: a `.json` under `seedShardDir` matching `shardIdPattern`, or its `.sidecar`;
//   - other data: anything under `seedShardDir`, `derivedShardDirs[]`, `derivedGlobalFiles[]`,
//     `jobOutputPrefixes[]` or `land.overlapDataRoots[]`, or matching `land.copyRefresh`;
//   - the rest is code.
//
// `sharedChangedPaths` (which paths two lists have in common) stays in landing-queue-lib.mjs.

import { isCoordinationOnlyPath } from './landing-queue-lib.mjs';
import { matchCopyRefreshPath } from './copy-refresh-merge-driver.mjs';

/** The path prefixes never read as shared: `prefix/`, an exact file, or `**` + `/<basename>`. */
export function overlapIgnorePrefixes(land) {
  return [...(land?.coordinationOnlyPathPrefixes ?? []), ...(land?.overlapIgnorePaths ?? [])];
}

/** Turn the config into the rules `classifyOverlapPath` reads. An absent key adds no rule. */
export function overlapClassifyConfig(cfg) {
  const dir = cfg?.seedShardDir;
  const pattern = cfg?.shardIdPattern;
  const dataRoots = [
    dir,
    ...(cfg?.derivedShardDirs ?? []),
    ...(cfg?.derivedGlobalFiles ?? []),
    ...(cfg?.jobOutputPrefixes ?? []),
    ...(cfg?.land?.overlapDataRoots ?? []),
  ]
    .filter((r) => typeof r === 'string' && r.length > 0)
    .map((r) => r.replace(/\/+$/, ''));
  let recordRx = null;
  if (dir && pattern) {
    const escaped = String(dir)
      .replace(/\/+$/, '')
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      recordRx = new RegExp(`^${escaped}/${pattern}$`);
    } catch {
      // a bad pattern classifies no record; its files still count as data
    }
  }
  return {
    ignore: overlapIgnorePrefixes(cfg?.land),
    recordRx,
    dataRoots,
    copyRefresh: cfg?.land?.copyRefresh ?? null,
  };
}

/** `'left-out' | 'record' | 'data' | 'code'` for one path (a folder ends in `/`). */
export function classifyOverlapPath(path, rules) {
  const p = String(path).replaceAll('\\', '/');
  if (isCoordinationOnlyPath(p, rules.ignore)) return 'left-out';
  const json = p.endsWith('.sidecar') ? `${p.slice(0, -'.sidecar'.length)}.json` : p;
  if (rules.recordRx?.test(json)) return 'record';
  if (rules.dataRoots.some((r) => p === r || p.startsWith(`${r}/`))) return 'data';
  if (rules.copyRefresh) {
    try {
      if (matchCopyRefreshPath(p, rules.copyRefresh)) return 'data';
    } catch {
      // a bad pattern classifies nothing
    }
  }
  return 'code';
}
