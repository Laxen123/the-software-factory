// Close-out algorithms share one scoped IO seam: a pending merge tree in production,
// and a directory for the legacy standalone helpers. No checkout or shared index is mutated.
import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { git, treeReaderAt } from '../coord-git.mjs';
import { ioFromReader, overlayIo } from '../tree-io.mjs';
import { resolveSessionEntry } from '../review-markers.mjs';
import { applyAdoptBranchStamp, resolveAdoptBranchNames } from '../plan-adopt-branch.mjs';
import { landDeps } from './deps.mjs';

// Which pass a close-out scope belongs to. Its caller states it: the sha on the land state proves
// nothing, because the sealing pass carries a provisional one. A scope without a phase is a recovery
// pass, whose merge is checked against origin/master when a halt has to name it.
export const CLOSE_OUT_PHASE = Object.freeze({
  CANDIDATE: 'candidate', // sealing the overlay into a merge that is not pushed yet
  DELIVERED: 'delivered', // filing a merge already proven to be on origin/master
});

const scope = new AsyncLocalStorage();
export const pendingCloseOut = () => scope.getStore();
const rel = (p) => relative(pendingCloseOut().root, p).replace(/\\/g, '/');
export function readFileSync(p, ...args) {
  const s = pendingCloseOut();
  if (!s) return fs.readFileSync(p, ...args);
  const content = s.io().read(rel(p));
  if (content === null)
    throw Object.assign(new Error(`Missing close-out path: ${p}`), { code: 'ENOENT' });
  return content;
}
export function writeFileSync(p, content, ...args) {
  if (!pendingCloseOut()) return fs.writeFileSync(p, content, ...args);
  pendingCloseOut().changes[rel(p)] = String(content);
}
export function existsSync(p) {
  return pendingCloseOut() ? pendingCloseOut().io().exists(rel(p)) : fs.existsSync(p);
}
export function closeOutConfig(root) {
  return pendingCloseOut()?.io().config() ?? landDeps().coordConfig.loadCoordConfig(root);
}
export function ensureDestination(root, dest) {
  if (!pendingCloseOut()) landDeps().coordGit.ensureMvDestDir(root, dest);
}
export function removeStaleCopies(root, base) {
  // Object trees contain only tracked blobs, so untracked duplicate cleanup is unnecessary.
  if (!pendingCloseOut()) landDeps().coordGit.deleteStaleArchiveDups(root, base);
}
export function closeOutGit(root, args) {
  const s = pendingCloseOut();
  if (!s) return landDeps().spawn.gitMain(root, args);
  const [cmd, ...rest] = args;
  const paths = rest.filter((a) => !a.startsWith('-'));
  if (cmd === 'add') return '';
  if (cmd === 'mv') {
    const [src, dest] = paths;
    const content = s.io().read(src);
    if (content === null) throw new Error(`close-out move source missing: ${src}`);
    if (!rest.includes('-f') && s.io().exists(dest))
      throw new Error(`close-out destination exists: ${dest}`);
    s.changes[src] = null;
    s.changes[dest] = content;
    return '';
  }
  if (cmd === 'rm') {
    for (const p of paths) s.changes[p] = null;
    return '';
  }
  throw new Error(`Unsupported close-out mutation: git ${cmd}`);
}
export function closeOutRun(cmd, args) {
  const s = pendingCloseOut();
  if (!s || cmd !== 'git') return landDeps().spawn.run(cmd, args);
  const op = args.indexOf('ls-files');
  if (op !== -1)
    return s
      .io()
      .list(args[op + 1] || '', { recursive: true })
      .join('\n');
  const treeOp = args.indexOf('ls-tree');
  if (treeOp !== -1) {
    const p = args.at(-1);
    return s.base.exists(p) ? p : '';
  }
  return landDeps().spawn.run(cmd, args);
}
export function closeOutSession(root, slug, layout) {
  const s = pendingCloseOut();
  if (!s) return landDeps().spine.findSessionFile(root, slug, layout);
  const paths = s.io().config().paths;
  if (layout === 'single') return paths.rollingHandoffFile;
  const entries = s.io().list(paths.sessionsDir, { recursive: true });
  // Resolve the session with one batch read, rather than one Git process per entry.
  s.io().prefetch?.(entries);
  const r = resolveSessionEntry(
    (pattern, _spec, mode) =>
      entries
        .filter((p) => {
          const content = s.io().read(p) || '';
          return mode === 'regex'
            ? new RegExp(pattern, 'm').test(content)
            : content.includes(pattern);
        })
        .join('\n'),
    slug,
    paths,
    (p) => s.io().read(p),
  );
  return r.ambiguous || r.ownerConflict ? null : r.sf;
}
export function syncCloseOutAdopt(root, dest, options) {
  const D = landDeps();
  const s = pendingCloseOut();
  if (!s) return D.planAdoptBranch.syncAdoptBranchStamp(root, dest, options);
  const content = s.io().read(dest);
  const map = options.lsRemote(root);
  if (!map) return { action: 'unavailable' };
  const id = dest
    .split('/')
    .pop()
    .match(/^(\d+)-/)?.[1];
  const { names, keepStamp } = resolveAdoptBranchNames(map.get(id), content);
  if (keepStamp) return { action: 'noop' };
  const result = applyAdoptBranchStamp(content, names);
  if (result.action !== 'ambiguous') s.changes[dest] = result.content;
  return result;
}

export function closeOutChanges(root, reader, mutate, phase = null) {
  const base = reader.io ?? ioFromReader(reader);
  const changes = {};
  const s = {
    root,
    base,
    changes,
    phase,
    io: () => Object.assign(overlayIo(base, changes), { boardView: base.boardView }),
  };
  scope.run(s, mutate);
  return changes;
}

export function withCloseOutTree(
  root,
  tree,
  mutate,
  { reader = null, includePath = () => true, phase = null } = {},
) {
  const changes = closeOutChanges(root, reader || treeReaderAt(root, tree), mutate, phase);
  const temp = fs.mkdtempSync(join(tmpdir(), 'sealed-closeout-'));
  const env = { HUSKY: '0', GIT_INDEX_FILE: join(temp, 'index') };
  try {
    git(root, ['read-tree', tree], { env });
    for (const [path, content] of Object.entries(changes)) {
      if (!includePath(path)) continue;
      if (content === null) git(root, ['update-index', '--force-remove', '--', path], { env });
      else {
        const sha = git(root, ['hash-object', '-w', '--stdin'], { env, input: content }).trim();
        git(root, ['update-index', '--add', '--cacheinfo', '100644', sha, path], { env });
      }
    }
    return git(root, ['write-tree'], { env }).trim();
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export const CONTAINER_READS = Object.freeze({
  coordConfig: Object.freeze(['loadCoordConfig']),
  coordGit: Object.freeze(['deleteStaleArchiveDups', 'ensureMvDestDir']),
  planAdoptBranch: Object.freeze(['syncAdoptBranchStamp']),
  spawn: Object.freeze(['gitMain', 'run']),
  spine: Object.freeze(['findSessionFile']),
});
