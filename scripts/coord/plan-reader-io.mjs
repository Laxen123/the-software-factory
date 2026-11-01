// Compatibility adapters for current plan readers. Authority selection stays in
// plan-store-ref; explicit fixture and historical IO never enters this adapter.
import { readFileSync } from 'node:fs';
import { parseRefLines } from './compute-push-diff.mjs';
import { currentPlanIo } from './plan-store-ref.mjs';

export { currentPlanIo };

export function pushedMasterPolicyOptions() {
  if (!process.env.PUSH_REFS_FILE) return {};
  const row = parseRefLines(readFileSync(process.env.PUSH_REFS_FILE, 'utf8')).find(
    (r) => r.remoteRef === 'refs/heads/master' && !/^0+$/.test(r.localSha),
  );
  return row ? { policyRef: row.localSha } : {};
}
export const PLAN_READER_ROOT = 'docs/superpowers/plans';

export function readPlanText(io, path) {
  const text = io.read(path);
  if (text === null)
    throw Object.assign(new Error(`Plan snapshot path absent: ${path}`), { code: 'ENOENT' });
  return text;
}

export function planEntries(io, dir = PLAN_READER_ROOT) {
  const paths = io.list(dir, { recursive: true }).filter((p) => p.endsWith('.md'));
  io.prefetch?.(paths);
  return paths.map((path) => ({ path, content: readPlanText(io, path) }));
}

// Dirent-shaped entries let existing recursive walkers use one immutable snapshot.
export function planDirEntries(io, dir = PLAN_READER_ROOT) {
  const prefix = `${String(dir).replace(/\\/g, '/').replace(/\/+$/, '')}/`;
  const entries = new Map();
  for (const path of io.list(dir, { recursive: true })) {
    const tail = path.slice(prefix.length);
    if (!tail) continue;
    const slash = tail.indexOf('/');
    const name = slash < 0 ? tail : tail.slice(0, slash);
    const directory = slash >= 0;
    entries.set(name, directory || entries.get(name) === true);
  }
  return [...entries]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, directory]) => ({
      name,
      isDirectory: () => directory,
      isFile: () => !directory,
    }));
}
