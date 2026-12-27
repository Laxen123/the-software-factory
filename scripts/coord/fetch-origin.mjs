#!/usr/bin/env node
// plan 6545: `git fetch origin` with one built-in retry on the ref-lock clash a fresh cloud box hits
// (see git-fetch-retry.mjs). Used by hand-written routine texts in place of a bare fetch.
//
//   fetch-origin.mjs                  every branch, as `git fetch origin` does
//   fetch-origin.mjs --cloud-history  cloud boxes only (plan 9066): master's complete history with
//                                     old file contents on demand (cloud-history.mjs), then the
//                                     current tips of master and coord/plans, then the plans tree.
//                                     Exits 0 only when the history of the fetched tip is proved.
//     --before-checkout               with --cloud-history, for a routine whose next command replaces
//                                     its local master: exit 3 when the checkout holds uncommitted
//                                     changes or a local master with commits origin does not have.
//   fetch-origin.mjs --cloud-tips     cloud boxes only: the two tips and the plans tree again,
//                                     later in the same run. Never downloads history.
//
// The two cloud modes fetch no other branch and no other coord ref: the tools that read those fetch
// them themselves. They leave HEAD, the index and the working tree alone.
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { GIT_MAXBUFFER } from './coord-git.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import {
  CLOUD_SIGNAL_ENV,
  DEEPEN_TOTAL_BUDGET_MS,
  fetchCloudTips,
  historyState,
  hydratePlans,
  notCloudReason,
  prepareMasterHistory,
  readLocalHostDenylist,
} from './cloud-history.mjs';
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

// A routine runs this in one 600 s call, so the parts together end 10 s before that. The tip fetch
// is small once the history is there and gets what a preparation with a spent budget leaves.
const CALL_BUDGET_MS = 590_000;
const TIPS_TIMEOUT_MS = CALL_BUDGET_MS - DEEPEN_TOTAL_BUDGET_MS;

const MODES = ['--cloud-history', '--cloud-tips'];
const GUARD_FLAG = '--before-checkout';

// What `git checkout -B master origin/master` would lose or carry along, or null.
function unsafeToReplaceMaster(cwd) {
  const git = (...a) =>
    execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: gitRepoIsolatedEnv() }).trim();
  // Named explicitly: an inherited status.showUntrackedFiles=no would hide untracked files.
  const dirt = git('status', '--porcelain', '--untracked-files=normal');
  if (dirt)
    return `the checkout holds uncommitted changes:\n${dirt.split('\n').slice(0, 10).join('\n')}`;
  if (!git('for-each-ref', '--format=%(refname)', 'refs/heads/master')) return null;
  const own = git('rev-list', '--count', 'refs/remotes/origin/master..refs/heads/master');
  return own === '0'
    ? null
    : `the local master holds ${own} commit(s) that are not on origin/master`;
}

export function main({
  argv = [],
  cwd = process.cwd(),
  runFetch,
  sleep,
  out = (m) => process.stdout.write(`${m}\n`),
  err = (m) => process.stderr.write(`${m}\n`),
  env = process.env,
  host = hostname(),
  // Seams of the cloud modes, passed through to cloud-history.mjs.
  history = {},
  hydrate = {},
} = {}) {
  const started = Date.now();
  let firstError = null;
  const onRetry = (e) => {
    firstError = e;
  };
  const failed = (e) => {
    if (e?.stdout) err(String(e.stdout).trimEnd());
    if (e?.stderr) err(String(e.stderr).trimEnd());
    else if (e?.message) err(String(e.message));
    err('fetch-origin: FAILED');
    return Number.isInteger(e?.status) && e.status > 0 ? e.status : 1;
  };
  const [mode, ...extra] = argv;
  const beforeCheckout = mode === '--cloud-history' && extra[0] === GUARD_FLAG;
  if (extra.length > (beforeCheckout ? 1 : 0) || (mode !== undefined && !MODES.includes(mode))) {
    err(`usage: fetch-origin.mjs [--cloud-history [${GUARD_FLAG}] | --cloud-tips]`);
    return 2;
  }
  try {
    let text = '';
    if (mode === undefined) {
      text = fetchRetryingRefClash(runFetch || (() => defaultRunFetch(cwd)), { sleep, onRetry });
    } else {
      const notCloud = notCloudReason({
        env,
        host,
        localHostDenylist: readLocalHostDenylist(cwd),
      });
      if (notCloud) {
        err(
          `fetch-origin: REFUSED — ${mode} is for cloud boxes only (` +
            (notCloud === 'no-signal'
              ? `${CLOUD_SIGNAL_ENV} unset`
              : `"${host}" is a known operator machine`) +
            '). Nothing was fetched; elsewhere run it without the flag.',
        );
        return 2;
      }
      const say = { log: (m) => out(`fetch-origin: ${m}`), err: (m) => err(`fetch-origin: ${m}`) };
      if (mode === '--cloud-history') {
        const prepared = prepareMasterHistory({ dir: cwd, env, sleep, ...say, ...history });
        if (!prepared.ok) {
          err('fetch-origin: FAILED');
          return 1;
        }
      }
      fetchCloudTips(cwd, { timeoutMs: TIPS_TIMEOUT_MS, sleep, onRetry, runFetch });
      // master may have moved while the history came down, so the tip the caller will use is proved.
      const state = historyState(cwd);
      if (state.state !== 'complete')
        throw new Error(
          `master's history is not proved complete at ${state.tip || 'origin/master'}: ` +
            `${state.reason || state.state}`,
        );
      say.log(`origin/master ${state.tip} has its complete history (${state.commits} commits)`);
      const budgetCapMs = CALL_BUDGET_MS - (Date.now() - started);
      hydratePlans({ dir: cwd, env, ...say, budgetCapMs, fetchRef: false, ...hydrate });
      const unsafe = beforeCheckout ? unsafeToReplaceMaster(cwd) : null;
      if (unsafe) {
        err(
          `fetch-origin: STOP — ${unsafe}\nNothing was replaced. Keep that work and look at it first.`,
        );
        return 3;
      }
    }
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
    return failed(e);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main({ argv: process.argv.slice(2) }));
}
