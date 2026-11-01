// scripts/coord/tree-io.mjs
// plan 5400 Phase 2 step A: ONE read seam for the coord corpus readers (build-index's INDEX regen,
// board-write-gate's corpus view and gate, lint-board's planBasenameMap), so the same function can
// read a checkout on disk OR a commit with no working tree (the `treeReaderAt` view coordWrite
// hands its `mutate`). An `io` is:
//
//   list(dir, { recursive }) → repo-relative BLOB paths under `dir` (tracked, git path order)
//   read(path)               → utf8 string | null
//   exists(path)             → boolean
//   prefetch(paths)          → optional cache warm-up (one `cat-file --batch` on a tree reader)
//   config()                 → the normalized coord.config.json of that tree (memoized)
//   head()                   → an io over the PRE-IMAGE of that tree, or null (board-write-gate's
//                              strict-improvement rule judges a plan against it): HEAD for a
//                              checkout, the commit itself for a tree reader
//
// Lives in its own module (not coord-git.mjs) so build-index / board-write-gate / lint-board can
// import it without pulling the corpus vocabulary into the git layer. Acyclic: it imports
// coord-git.mjs and coord-config.mjs, neither of which imports it.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, treeReaderAt } from './coord-git.mjs';
import { loadCoordConfig, normalizeConfig, loadBatteryTestMap } from './coord-config.mjs';

const slash = (p) =>
  String(p)
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '');

// git's path order (byte-wise over UTF-8), so a merged listing reads the way git would list it.
function gitPathOrder(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** True when `x` is an io object rather than a directory string. */
export function isIo(x) {
  return Boolean(x) && typeof x === 'object' && typeof x.list === 'function';
}

/** A directory string becomes `ioFromDir(dir)`; an io passes through. */
export function asIo(dirOrIo) {
  return isIo(dirOrIo) ? dirOrIo : ioFromDir(dirOrIo);
}

// coord.config.json read through a tree reader and normalized exactly as loadCoordConfig does,
// including the battery-test-map dataDependencies merge.
function configFromReader(reader) {
  const raw = reader.read('coord.config.json');
  const config = normalizeConfig(raw === null ? null : JSON.parse(raw));
  if (reader.exists('scripts/coord/battery-test-map.json')) {
    try {
      const map = loadBatteryTestMap('scripts', {
        readFile: (p) => {
          const c = reader.read(slash(p));
          if (c === null) throw new Error(`battery-test-map: ${p} absent from the tree`);
          return c;
        },
      });
      config.dataDependencyMap = { ...(map.dataDependencies ?? {}), ...config.dataDependencyMap };
    } catch (e) {
      config.batteryTestMapError = e.message;
    }
  }
  return config;
}

/**
 * An io over one commit's tree (no working tree). `reader` is a `treeReaderAt(...)` result (the
 * object coordWrite's `mutate` receives works too). Its pre-image is itself: the commit is what
 * a pending write is judged against.
 */
export function ioFromReader(reader, { policyReader, policyIo } = {}) {
  let cfg;
  const io = {
    kind: 'tree',
    sha: reader.sha ?? reader.tip ?? null,
    list: (dir = '', opts) => reader.list(dir, opts),
    read: (path) => reader.read(path),
    exists: (path) => reader.exists(path),
    prefetch: (paths) => reader.prefetch?.(paths),
    config: () => (cfg ??= policyIo ? policyIo.config() : configFromReader(policyReader || reader)),
    head: () => io,
  };
  return io;
}

/**
 * The disk io: tracked paths from `git ls-files` (the same tracked-only listing build-index and
 * the board gate already used, so an untracked foreign file never counts), content from the
 * working tree, config from `loadCoordConfig(dir)`, pre-image = HEAD.
 */
export function ioFromDir(dir, { _git = git } = {}) {
  let cfg;
  let head;
  const ls = (d, recursive) => {
    const p = slash(d);
    const out = String(
      _git(dir, ['ls-files', '-z', ...(p ? ['--', `${p}/`] : [])], { env: { HUSKY: '0' } }) ?? '',
    );
    const all = out.split('\0').filter(Boolean);
    if (recursive) return all;
    const prefix = p ? `${p}/` : '';
    return all.filter((q) => !q.slice(prefix.length).includes('/'));
  };
  return {
    kind: 'dir',
    dir,
    list: (d = '', { recursive = false } = {}) => ls(d, recursive),
    read: (path) => {
      try {
        return readFileSync(join(dir, slash(path)), 'utf8');
      } catch (e) {
        if (e && (e.code === 'ENOENT' || e.code === 'EISDIR' || e.code === 'ENOTDIR')) return null;
        throw e;
      }
    },
    exists: (path) => existsSync(join(dir, slash(path))),
    prefetch: () => {},
    config: () => (cfg ??= loadCoordConfig(dir)),
    head: () => {
      if (head !== undefined) return head;
      try {
        const sha = String(
          _git(dir, ['rev-parse', '--verify', 'HEAD^{commit}'], { env: { HUSKY: '0' } }),
        ).trim();
        head = ioFromReader(treeReaderAt(dir, sha, { _git }));
      } catch {
        head = null; // no HEAD (a fresh repo) or not a repo: no pre-image
      }
      return head;
    },
  };
}

/**
 * `base` with a pending `{ path: content | null }` map layered on top — what a coordWrite
 * `mutate` sees when it must regenerate a derived doc (INDEX, the board gate) over the tree it is
 * ABOUT to publish: a rename is a delete plus a create. The pre-image (`head()`) stays the base's,
 * so the board gate still judges the change against the tip. `config()` is the base's.
 */
export function overlayIo(base, changes = {}) {
  const pending = new Map(
    Object.entries(changes || {}).map(([p, c]) => [
      slash(p),
      c === null || c === undefined ? null : Buffer.isBuffer(c) ? c.toString('utf8') : String(c),
    ]),
  );
  const under = (dir, recursive) => {
    const d = slash(dir);
    const prefix = d ? `${d}/` : '';
    return (p) => p.startsWith(prefix) && (recursive || !p.slice(prefix.length).includes('/'));
  };
  return {
    kind: 'overlay',
    base,
    list: (dir = '', { recursive = false } = {}) => {
      const inDir = under(dir, recursive);
      const out = new Set(base.list(dir, { recursive }).filter((p) => pending.get(p) !== null));
      for (const [p, c] of pending) if (c !== null && inDir(p)) out.add(p);
      return [...out].sort(gitPathOrder);
    },
    read: (path) => {
      const p = slash(path);
      return pending.has(p) ? pending.get(p) : base.read(p);
    },
    exists: (path) => {
      const p = slash(path);
      if (pending.has(p)) return pending.get(p) !== null;
      if (base.exists(p)) return true;
      for (const [q, c] of pending) if (c !== null && q.startsWith(`${p}/`)) return true;
      return false;
    },
    prefetch: (paths) => base.prefetch?.((paths || []).filter((p) => !pending.has(slash(p)))),
    config: () => base.config(),
    head: () => (base.head ? base.head() : null),
  };
}
