import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// The whole "nothing in the caller's working tree is touched" guarantee rests on ONE thing: the git
// seam actually passing `opts.env` through, so `GIT_INDEX_FILE` redirects the index work to a temp
// file. `coord-git.mjs`'s `git()`/`gitRaw()` do (env is composed by `spawnEnv` and handed to
// execFileSync), but this module takes an INJECTABLE `_git`, and a seam that silently drops env
// would run `read-tree`/`update-index` against the caller's REAL index — staging a stray
// `.drain-status/*.json` into the very commit a drain is about to push. That is exactly the
// pollution this design avoided by keeping status off the work marker, so it is checked rather than
// assumed, BEFORE anything is mutated. `git var` reads and writes nothing, so the probe itself is
// harmless whichever way it comes out.
const ENV_PROBE_NAME = 'drain-status-env-probe';

function assertGitSeamHonoursEnv(mainDir, _git) {
  let out = '';
  try {
    out = _git(mainDir, ['var', 'GIT_AUTHOR_IDENT'], {
      env: { GIT_AUTHOR_NAME: ENV_PROBE_NAME, GIT_AUTHOR_EMAIL: 'probe@drain-status.invalid' },
    });
  } catch {
    out = '';
  }
  if (!String(out).includes(ENV_PROBE_NAME)) {
    throw new Error(
      'private-index: the injected git seam does not pass `opts.env` through, so GIT_INDEX_FILE ' +
        "would not redirect the index and the private files would be staged into the caller's REAL " +
        'index. Refusing to write. Pass a seam that forwards env (coord-git.mjs `git()` does).',
    );
  }
}

export function withPrivateIndex(dir, git, tree, action) {
  assertGitSeamHonoursEnv(dir, git);
  const scratch = mkdtempSync(join(tmpdir(), 'private-index-'));
  try {
    const base = typeof tree === 'function' ? tree() : tree;
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    git(dir, ['read-tree', base], { env });
    if (!existsSync(env.GIT_INDEX_FILE))
      throw new Error('GIT_INDEX_FILE was not honoured. Refusing to write.');
    return action({ scratch, env, base });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
