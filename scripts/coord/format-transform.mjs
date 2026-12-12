// Object-space formatting shared by publishing, landing and review identity (plan 5440).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, basename, resolve, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { listTreeEntries, readBlobBuffers } from './git-blob-batch.mjs';

const MAX_BUFFER = 128 * 1024 * 1024;
const SETTINGS =
  /^(?:\.prettierignore|\.gitignore|\.editorconfig|\.prettierrc(?:\..+)?|prettier\.config\..+|package\.json)$/;

function repoGit(repoDir) {
  return (args, opts = {}) =>
    execFileSync('git', ['-C', repoDir, ...args], {
      env: gitRepoIsolatedEnv(),
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      ...opts,
    });
}

function runWorker(mode, payload) {
  return JSON.parse(
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), mode], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      env: gitRepoIsolatedEnv(),
    }),
  );
}

// Both entrypoints use the same committed settings and worker. The callback keeps
// a tree rewrite's private index inside the temporary directory's lifetime.
function withFormattedBlobs(
  repoDir,
  { tree, paths, blobs, loadBlobs, git, worker = runWorker },
  apply,
) {
  const env = gitRepoIsolatedEnv();
  const tmp = mkdtempSync(join(tmpdir(), 'coord-format-'));
  try {
    const ancestors = new Set();
    for (const path of paths) {
      for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) {
        ancestors.add(`${dir}/`);
      }
    }
    const settings = [
      ...listTreeEntries(git, tree),
      ...(ancestors.size ? listTreeEntries(git, tree, [...ancestors]) : []),
    ].filter((e) => e.type === 'blob' && SETTINGS.test(basename(e.path)));
    const settingsKey = createHash('sha256')
      .update(
        settings
          .map((e) => `${e.path} ${e.mode} ${e.sha}`)
          .sort()
          .join('\n'),
      )
      .digest('hex');
    const materialize = () => {
      const settingsBytes = readBlobBuffers(
        git,
        settings.map((entry) => entry.sha),
      );
      for (const [i, entry] of settings.entries()) {
        const dest = join(tmp, entry.path);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, settingsBytes[i]);
      }
    };
    if (loadBlobs) blobs = loadBlobs(tmp, env, settingsKey, materialize);
    else materialize();
    if (!blobs.length) return apply([], tmp, env, settingsKey);
    const formatted = worker('--worker', { repoDir, root: tmp, blobs });
    return apply(formatted, tmp, env, settingsKey);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Only changed regular blobs are rewritten; executable bits, symlinks and binary data survive.
// Settings come from the exact candidate tree, never a checkout's uncommitted configuration.
export function formatTree(
  repoDir,
  { tree, base, paths = null, git: runGit = null, memo = new Map(), worker = runWorker } = {},
) {
  repoDir = resolve(repoDir);
  const git = runGit || repoGit(repoDir);
  const selected =
    paths ||
    String(git(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', base, tree]))
      .split('\0')
      .filter(Boolean);
  if (!selected.length) return tree;
  const wanted = new Set(selected);
  const entries = listTreeEntries(git, tree, selected).filter(
    (e) => wanted.has(e.path) && /^100(?:644|755)$/.test(e.mode),
  );
  const cached = [];
  let misses = [];
  const keyOf = (entry, settingsKey) => `${entry.path}\0${entry.sha}\0${settingsKey}`;
  const loadBlobs = (root, env, settingsKey, materialize) => {
    misses = entries.filter((entry) => {
      const key = keyOf(entry, settingsKey);
      if (!memo.has(key)) return true;
      const sha = memo.get(key);
      if (sha !== null) cached.push({ ...entry, sha });
      return false;
    });
    if (!misses.length) return [];
    materialize();
    const kept = new Set(
      worker('--worker-filter', {
        repoDir,
        root,
        paths: misses.map((entry) => entry.path),
      }),
    );
    const candidates = misses.filter((entry) => kept.has(entry.path));
    const buffers = readBlobBuffers(
      git,
      candidates.map((entry) => entry.sha),
    );
    return candidates.flatMap((entry, i) => {
      const bytes = buffers[i];
      // Check the original bytes before allowing text through the formatter.
      if (!bytes || bytes.includes(0) || !isUtf8(bytes)) return [];
      return [{ ...entry, content: bytes.toString('utf8') }];
    });
  };
  return withFormattedBlobs(
    repoDir,
    { tree, paths: selected, loadBlobs, git, worker },
    (formatted, tmp, env, settingsKey) => {
      // Only commit memo outcomes after filtering and formatting have both succeeded.
      for (const entry of misses) memo.set(keyOf(entry, settingsKey), null);
      const updates = [...cached];
      for (const entry of formatted) {
        const sha = String(
          git(['hash-object', '-w', '--stdin', '--no-filters'], { input: entry.content }),
        ).trim();
        memo.set(keyOf(entry, settingsKey), sha);
        updates.push({ ...entry, sha });
      }
      if (!updates.length) return tree;
      const idxEnv = { ...env, GIT_INDEX_FILE: join(tmp, 'index') };
      git(['read-tree', tree], { env: idxEnv });
      for (const entry of updates) {
        const sha = entry.sha;
        git(['update-index', '--add', '--cacheinfo', `${entry.mode},${sha},${entry.path}`], {
          env: idxEnv,
        });
      }
      return String(git(['write-tree'], { env: idxEnv })).trim();
    },
  );
}

// Normalize authored text for publication identity without creating Git objects.
// Every input key is returned, including ignored, unsupported and NUL-containing text.
export function formatContents(repoDir, { tree, contents } = {}) {
  repoDir = resolve(repoDir);
  const paths = Object.keys(contents);
  const result = { ...contents };
  if (!paths.length) return result;
  const blobs = paths
    .filter((path) => !contents[path].includes('\0'))
    .map((path) => ({ path, content: contents[path] }));
  return withFormattedBlobs(repoDir, { tree, paths, blobs, git: repoGit(repoDir) }, (formatted) => {
    for (const { path, content } of formatted) result[path] = content;
    return result;
  });
}

if (process.argv[2] === '--worker' || process.argv[2] === '--worker-filter') {
  try {
    const { repoDir, root, blobs, paths } = JSON.parse(readFileSync(0, 'utf8'));
    const filterOnly = process.argv[2] === '--worker-filter';
    const require = createRequire(join(repoDir, 'package.json'));
    let prettierPath;
    try {
      prettierPath = require.resolve('prettier');
    } catch {
      prettierPath = createRequire(import.meta.url).resolve('prettier');
    }
    const imported = await import(pathToFileURL(prettierPath).href);
    const prettier = imported.default ?? imported;
    const changed = [];
    for (const entry of filterOnly ? paths.map((path) => ({ path })) : blobs) {
      const filepath = join(root, entry.path);
      const info = await prettier.getFileInfo(filepath, {
        ignorePath: [join(root, '.gitignore'), join(root, '.prettierignore')],
      });
      if (info.ignored || !info.inferredParser) continue;
      if (filterOnly) {
        changed.push(entry.path);
        continue;
      }
      const config = await prettier.resolveConfig(filepath, { editorconfig: true });
      let content;
      try {
        content = await prettier.format(entry.content, { ...config, filepath });
      } catch (error) {
        throw new Error(`format-transform: ${entry.path}: ${error.message}`, { cause: error });
      }
      if (content !== entry.content) changed.push({ ...entry, content });
    }
    process.stdout.write(JSON.stringify(changed));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
