import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Pushed refs on stdin, just as the shell guard; no origin means no diff to judge. */
export async function main(
  refs,
  {
    run = spawnSync,
    env = process.env,
    log = console.log,
    sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
  } = {},
) {
  const lines = refs
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/));
  if (!lines.some(([, sha, ref]) => /^refs\/heads\/worktree-.+/.test(ref) && !/^0+$/.test(sha)))
    return 0;
  const git = (args) => run('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (git(['rev-parse', '--verify', '--quiet', 'origin/master']).status !== 0) return 0;
  const backoffs = env.PP_WIKI_RETRY_BACKOFFS_SEC || '0.25 0.75 1.5';
  for (const [, tip, ref] of lines) {
    if (!/^refs\/heads\/worktree-./.test(ref) || /^0+$/.test(tip)) continue;
    let result;
    for (const delay of ['', ...backoffs.trim().split(/\s+/)]) {
      if (delay) await sleep(Number(delay));
      result = git([
        'diff',
        '--name-only',
        `origin/master...${tip}`,
        '--',
        'wiki/**',
        'WIKI.md',
        'docs/handoff/infra-debt.md',
        'docs/handoff/grammar-debt.md', // [dangling-ok: optional project debt ledger, absent in the kit]
        'docs/handoff/pipeline-debt.md', // [dangling-ok: optional project debt ledger, absent in the kit]
      ]);
      if (result.status === 0) break;
    }
    if (result.status !== 0) {
      log(
        `pre-push: BLOCKED — the wiki/debt-ledger guard could not compute its diff after retries (backoff ${backoffs}s). Check origin/master and stale ref locks, then re-push.`,
      );
      return 1;
    }
    const diff = (result.stdout || '').replace(/\n+$/, '');
    if (diff) {
      log('pre-push: BLOCKED — this worktree branch carries wiki or debt-ledger commit(s):');
      log(diff);
      log(
        "pre-push:   wiki pages: push them with `node scripts/wiki-commit.mjs <pages…> -m \"chore(wiki): …\"` from this worktree (it routes to master), then drop the wiki commit(s) from this branch. If you never edited these pages (a merge of master swept them in and a formatter rewrote them), discard them instead: `git checkout origin/master -- 'wiki/**' 'WIKI.md'`.",
      );
      log(
        "pre-push:   debt ledgers (docs/handoff/*-debt.md): hand-edit them on the MAIN checkout's master and push there, then drop the ledger commit(s) from this branch.",
      );
      return 1;
    }
  }
  return 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(readFileSync(0, 'utf8'));
