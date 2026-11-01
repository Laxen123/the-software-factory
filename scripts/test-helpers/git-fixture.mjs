import { scrubGitRepoSelectors } from '../coord/child-env.mjs';
scrubGitRepoSelectors();
// Shared fixture git: use gitIn(dir)(...args) for isolated identity and child env.
import { execFileSync } from 'node:child_process';
import { cleanGitEnv } from './clean-git-env.mjs';

export function gitIn(dir) {
  return (...args) =>
    execFileSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'user.email=t@t.t',
        '-c',
        'user.name=t',
        '-c',
        'core.hooksPath=',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      { encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
}

export function initRepo(dir, { bare = false, branch = 'master' } = {}) {
  gitIn(dir)('init', '-q', ...(bare ? ['--bare'] : []), '-b', branch);
}
