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
const isFolderName = (name) =>
  typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.endsWith('.');
/** Translate configured lane keys into a complete store-folder to view-folder map. */
export function viewFoldersFrom(rawPlanStore, lanes) {
  const configured = rawPlanStore?.viewFolders;
  const laneEntries = Object.entries(lanes).filter(([, name]) => typeof name === 'string');
  if (configured !== undefined) {
    if (!configured || typeof configured !== 'object' || Array.isArray(configured))
      throw fault('view-config', 'viewFolders must be an object');
    const seen = new Map();
    const laneKeys = new Map(laneEntries);
    const storeFolders = new Set(laneKeys.values());
    for (const [key, name] of Object.entries(configured)) {
      if (!laneKeys.has(key)) throw fault('view-config', `viewFolders.${key} is not a lane key`);
      if (!isFolderName(name))
        throw fault('view-config', `viewFolders.${key} must be one valid folder name`);
      if (seen.has(name))
        throw fault(
          'view-config',
          `viewFolders.${key} duplicates viewFolders.${seen.get(name)}: ${name}`,
        );
      if (name !== laneKeys.get(key) && storeFolders.has(name))
        throw fault(
          'view-config',
          `viewFolders.${key} reuses another lane's store folder: ${name}`,
        );
      seen.set(name, key);
    }
  }
  return Object.fromEntries(
    laneEntries.map(([key, lane]) => [
      lane,
      Object.hasOwn(configured ?? {}, key) ? configured[key] : lane,
    ]),
  );
}
/**
 * The top-level view folder for landed mail-request plans, or null when none is configured. It is a
 * setting beside `viewFolders`, never a key in it: a checkout from before the setting stops every
 * plan-store read on a view folder key that is not one of its lanes.
 */
export function mailReplyFolderFrom(rawPlanStore, lanes) {
  const name = rawPlanStore?.mailReplyFolder;
  if (name === undefined) return null;
  if (!isFolderName(name))
    throw fault('view-config', 'mailReplyFolder must be one valid folder name');
  for (const [lane, viewFolder] of Object.entries(viewFoldersFrom(rawPlanStore, lanes))) {
    if (name === viewFolder)
      throw fault('view-config', `mailReplyFolder reuses a view folder: ${name}`);
    if (name === lane)
      throw fault('view-config', `mailReplyFolder reuses a lane's store folder: ${name}`);
  }
  return name;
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
/**
 * Generated Markdown in either the store or the browsed layout, plus the board. Normalized settings
 * carry no `planStore`, so a caller that passes `viewFolders` passes `mailReplyFolder` too.
 */
export function isPlanProjectionPath(
  path,
  { config, plansRoot, boardPath, viewFolders, mailReplyFolder } = {},
) {
  if (isPlanStorePath(path, { config, plansRoot, boardPath })) return true;
  const p = norm(path);
  const root = norm(plansRoot || config?.planStore?.plansRoot || 'docs/superpowers/plans');
  if (!p.startsWith(`${root}/`) || !p.endsWith('.md')) return false;
  const parts = p.slice(root.length + 1).split('/');
  const folders = viewFolders ?? viewFoldersFrom(config?.planStore, config?.lanes ?? {});
  const mailFolder =
    mailReplyFolder === undefined
      ? mailReplyFolderFrom(config?.planStore, config?.lanes ?? {})
      : mailReplyFolder;
  return (
    parts.length >= 2 && (parts[0] === mailFolder || Object.values(folders).includes(parts[0]))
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
    const viewFolders = viewFoldersFrom(raw.planStore, cfg.lanes);
    const mailReplyFolder = mailReplyFolderFrom(raw.planStore, cfg.lanes);
    const layout = { config: cfg, plansRoot, boardPath, viewFolders, mailReplyFolder };
    return (path) => isPlanProjectionPath(path, layout);
  } catch {
    // An unrelated invalid config field must never disable the projection fence.
    const plansRoot = norm(raw.planStore?.plansRoot || 'docs/superpowers/plans');
    const boardPath = derivePaths(
      typeof raw.handoffDir === 'string' ? raw.handoffDir : undefined,
    ).boardFile;
    return (path) => isPlanStorePath(path, { config: {}, plansRoot, boardPath });
  }
}
