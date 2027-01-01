// The plan store's record index (plan 6315), read without loading the store (plan 9531).
//
// `metadata/record-index.json` on the plans ref holds each plan's folder and content id. The store
// (plan-store-ref.mjs) writes it and parses it with the one parser below. A caller that only needs
// to know which plans of a folder have not changed for a while compares the index of today with
// the index of that moment: two git calls, no plan text and no search through the history.
import { execFileSync } from 'node:child_process';
import { gitIsolatedEnv, GIT_MAXBUFFER } from './child-env.mjs';

export const RECORD_INDEX = 'metadata/record-index.json';
export const RECORD_INDEX_VERSION = 1;
export const folderOf = (path, plansRoot) => path.slice(plansRoot.length + 1).split('/')[0];

// A missing, unparsable or foreign index is an empty one: every entry is then rebuilt.
export function parseRecordIndex(text, plansRoot) {
  const index = new Map();
  if (text == null) return index;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return index;
  }
  if (value?.version !== RECORD_INDEX_VERSION || typeof value.records !== 'object') return index;
  for (const [key, c] of Object.entries(value.records || {})) {
    if (typeof c?.b !== 'string' || typeof c.p !== 'string') continue;
    index.set(key, {
      blob: c.b,
      key,
      id: c.i ?? null,
      originalPath: typeof c.o === 'string' ? c.o : c.p,
      path: c.p,
      basename: typeof c.n === 'string' ? c.n : c.p.split('/').pop(),
      statusFolder: typeof c.s === 'string' ? c.s : folderOf(c.p, plansRoot),
    });
  }
  return index;
}

// The folder the plans live under. `sourceConfig` is coord.config.json as written: the normalized
// config does not carry `planStore`.
export function plansRootOf(sourceConfig, override) {
  return String(override || sourceConfig?.planStore?.plansRoot || 'docs/superpowers/plans')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/$/, '');
}

// One git call may take 4 s: the session-start hook has 10 s for two of them and its own start
// (plan 9531). GIT_NO_LAZY_FETCH is not set: in a partial clone `cat-file --batch` of git 2.43 then
// hangs on an object that is not here, where the download it forbids took 0.6 s (2026-12-31).
const GIT_TIMEOUT_MS = 4000;
function gitBytes(dir, args, input) {
  return execFileSync('git', args, {
    cwd: dir,
    env: gitIsolatedEnv(),
    input,
    maxBuffer: GIT_MAXBUFFER,
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
}

// The texts of several objects (`<commit>:<path>`) in one call, `null` for one that is not there.
// git prints lengths in bytes, so the output is cut as bytes and decoded afterwards.
export function readObjects(dir, names, { git = gitBytes } = {}) {
  const out = git(dir, ['cat-file', '--batch'], names.join('\n') + '\n');
  let at = 0;
  return names.map(() => {
    const end = out.indexOf(10, at);
    if (end < 0) return null; // cut-off output
    const size = /^[0-9a-f]+ \w+ (\d+)$/.exec(out.toString('utf8', at, end))?.[1];
    at = end + 1;
    if (size === undefined) return null; // `<name> missing`
    const text = out.toString('utf8', at, at + Number(size));
    at += Number(size) + 1;
    return text;
  });
}

// The plans of `folder` at `ref` whose content was the same at `before` (ms). A change in that
// very second counts as before it. Nothing when the history does not reach back that far or an
// index cannot be read.
export function unchangedSince(dir, { ref, folder, plansRoot, before, git = gitBytes }) {
  const seconds = Math.floor(before / 1000);
  const old = String(git(dir, ['rev-list', '-1', `--before=@${seconds}`, ref])).trim();
  if (!old) return [];
  const [now, then] = readObjects(dir, [`${ref}:${RECORD_INDEX}`, `${old}:${RECORD_INDEX}`], {
    git,
  }).map((text) => parseRecordIndex(text, plansRoot));
  return [...now.values()]
    .filter((e) => e.statusFolder === folder && then.get(e.key)?.blob === e.blob)
    .map(({ id, key, basename, path }) => ({ id, key, basename, path }));
}
