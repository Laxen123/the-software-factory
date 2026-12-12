#!/usr/bin/env node
// plan 6545: `git fetch origin` with one built-in retry on the ref-lock clash a fresh cloud box hits
// (see git-fetch-retry.mjs). Used by the spec-sweep routine text in place of a bare fetch.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GIT_MAXBUFFER } from './coord-git.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { fetchRetryingRefClash } from './git-fetch-retry.mjs';

// stderr is piped, not inherited: the classifiers read it from the thrown error.
// C locale: the classifiers match git's English wording only.
const defaultRunFetch = (cwd) =>
  execFileSync('git', ['-C', cwd, 'fetch', 'origin'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: gitRepoIsolatedEnv({ LC_ALL: 'C', LANG: 'C' }),
    maxBuffer: GIT_MAXBUFFER,
  });

export function main({
  cwd = process.cwd(),
  runFetch = () => defaultRunFetch(cwd),
  sleep,
  out = (m) => process.stdout.write(`${m}\n`),
  err = (m) => process.stderr.write(`${m}\n`),
} = {}) {
  let firstError = null;
  try {
    const text = fetchRetryingRefClash(runFetch, {
      sleep,
      onRetry: (e) => {
        firstError = e;
      },
    });
    if (text && String(text).trim()) out(String(text).trimEnd());
    if (firstError) {
      const first = String(
        `${firstError.stderr || ''}${firstError.message || ''}`
          .split(/\r?\n/)
          .find((l) => l.trim()) || '',
      ).trim();
      out(`fetch-origin: ok after 1 retry (first try: ${first})`);
    } else {
      out('fetch-origin: ok');
    }
    return 0;
  } catch (e) {
    if (e?.stdout) err(String(e.stdout).trimEnd());
    if (e?.stderr) err(String(e.stderr).trimEnd());
    else if (e?.message) err(String(e.message));
    err('fetch-origin: FAILED');
    return Number.isInteger(e?.status) && e.status > 0 ? e.status : 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main({}));
}
