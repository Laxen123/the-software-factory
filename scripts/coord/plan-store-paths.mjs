// Leaf path policy shared by plan-store readers and publication machinery.
import { ioFromReader } from './tree-io.mjs';
import { derivePaths } from './coord-config.mjs';

const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');

export function fault(code, message, fields = {}) {
  return Object.assign(new Error(`plan-store ${code}: ${message}`), { code, ...fields });
}
export function parse(text, where) {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw fault('malformed-store', where, { cause });
  }
}
/** Authority classifier used to split mixed publications before either destination is written. */
export function isPlanStorePath(path, { config, snapshot, plansRoot, boardPath } = {}) {
  if (snapshot?.ownsPath) return snapshot.ownsPath(path);
  const p = norm(path);
  const root = norm(plansRoot || config?.planStore?.plansRoot || 'docs/superpowers/plans');
  const board = norm(
    boardPath ||
      config?.paths?.boardFile ||
      config?.boardFile ||
      (config?.handoffDir ? `${config.handoffDir}/board.md` : 'handoff-board.md'),
  );
  const parts = p.slice(root.length + 1).split('/');
  const lanes = config?.lanes
    ? new Set(Object.values(config.lanes).filter((v) => typeof v === 'string'))
    : null;
  return (
    p === board ||
    (p.startsWith(`${root}/`) &&
      parts.length >= 2 &&
      parts.at(-1).endsWith('.md') &&
      (!lanes || lanes.has(parts[0])))
  );
}
/** Frozen master projection policy, normalized from the publication tip at call time. */
export function frozenProjectionFilter(reader) {
  const text = reader.read('coord.config.json');
  const raw = text === null ? {} : parse(text, 'coord.config.json');
  if (!raw.planStore?.authority) return null;
  try {
    const cfg = ioFromReader(reader).config();
    const plansRoot = norm(raw.planStore?.plansRoot || 'docs/superpowers/plans');
    const boardPath = norm(cfg.paths.boardFile);
    return (path) => isPlanStorePath(path, { config: cfg, plansRoot, boardPath });
  } catch {
    // An unrelated invalid config field must never disable the projection fence.
    const plansRoot = norm(raw.planStore?.plansRoot || 'docs/superpowers/plans');
    const boardPath = derivePaths(
      typeof raw.handoffDir === 'string' ? raw.handoffDir : undefined,
    ).boardFile;
    return (path) => isPlanStorePath(path, { config: {}, plansRoot, boardPath });
  }
}
