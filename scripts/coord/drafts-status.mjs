#!/usr/bin/env node
// Board pass lists all drafts. SessionStart asks only about unchanged drafts,
// using the same snapshot for the text and the history of every record.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DRAFTS_FOLDER, PENDING_APPROVAL_FOLDER } from './build-index-lib.mjs';
import { readPlanSnapshot, PLANS_REF } from './plan-store-ref.mjs';
import { readPlanRecord } from './plan-record.mjs';
import { gitIsolatedEnv } from './child-env.mjs';

const HOUR = 3600000;
const STALE_HOURS = 48;
const exec = promisify(execFile);
async function history(dir, args) {
  // Both the record paths and --name-only output must be root-relative,
  // even when a session starts in a subfolder with diff.relative enabled.
  const firstPath = args.indexOf('--') + 1;
  const paths = args.slice(firstPath).map((path) => ':(top,literal)' + path);
  const command = ['log', '--no-relative', ...args.slice(0, firstPath), ...paths];
  const { stdout } = await exec('git', command, {
    cwd: dir,
    env: gitIsolatedEnv(),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000,
  });
  return stdout.trim();
}

export async function listDrafts(
  dir,
  {
    fetch = true,
    staleOnly = false,
    now = Date.now(),
    read = readPlanSnapshot,
    log = history,
  } = {},
) {
  // With no local tracking ref readPlanSnapshot normally asks the remote about
  // its existence even with fetch:false. Pin it explicitly to stay offline.
  const snapshot = read(
    dir,
    fetch
      ? { fetch }
      : { fetch, plansSha: PLANS_REF.replace('refs/heads/', 'refs/remotes/origin/') },
  );
  const pathOf = (r) => 'records/' + r.key + '.json';
  let drafts = snapshot.listPlans({ status: DRAFTS_FOLDER });
  if (staleOnly && drafts.length) {
    // Git stores whole seconds. A change exactly 48 hours ago is due.
    const since = Math.floor((now - STALE_HOURS * HOUR) / 1000) + 1;
    const recent = await log(dir, [
      '--since=@' + since,
      '--name-only',
      '--format=',
      snapshot.sha,
      '--',
      ...drafts.map(pathOf),
    ]);
    const changed = new Set(recent.split(/\r?\n/));
    drafts = drafts.filter((r) => !changed.has(pathOf(r)));
  }
  return Promise.all(
    drafts.map(async (r) => {
      let age = staleOnly ? 'over 2 days' : 'age unknown';
      try {
        const stamp = await log(dir, ['-1', '--format=%ct', snapshot.sha, '--', pathOf(r)]);
        if (/^\d+$/.test(stamp)) {
          const hours = Math.max(0, Math.floor((now - Number(stamp) * 1000) / HOUR));
          age = hours + ' hour' + (hours === 1 ? '' : 's') + ' ago';
        }
      } catch {
        /* The grouped history read has already established staleness. */
      }
      const title =
        r.text.match(/^#[ \t]+(.+)$/m)?.[1].trim() || r.basename.replace(/^\d+-|\.md$/g, '');
      return { id: r.id, title, age, openChoices: readPlanRecord(r.text).openChoices };
    }),
  );
}

export function formatDraft({ id, title, age, openChoices }) {
  const detail = openChoices.length
    ? openChoices.map((choice) => '  - ' + choice)
    : ['  No choices remain. The move to ' + PENDING_APPROVAL_FOLDER + '/ is due.'];
  return [id + ' ' + title + ' (last changed ' + age + ')', ...detail].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = await listDrafts(process.cwd(), { fetch: !process.argv.includes('--no-fetch') });
  console.log(rows.length ? rows.map(formatDraft).join('\n') : 'No drafts.');
}
