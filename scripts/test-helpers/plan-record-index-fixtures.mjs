// scripts/test-helpers/plan-record-index-fixtures.mjs: a throwaway repository whose plans ref holds
// records and their index at chosen moments (plan 9531). Shared by
// scripts/coord/plan-record-index.test.mjs and scripts/hooks/drafts-status-on-start.test.mjs.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitIsolatedEnv } from '../coord/child-env.mjs';
import { RECORD_INDEX, RECORD_INDEX_VERSION } from '../coord/plan-record-index.mjs';
import { gitBlobId } from '../coord/plan-store-ref.mjs';

export const PLANS_ROOT = 'docs/superpowers/plans';
export const TRACKING_REF = 'refs/remotes/origin/coord/plans';

// One commit on the tracking ref per entry of `states`, oldest first. A state is the whole store:
//   at      the commit time in ms
//   plans   { <id>: { folder, text, name? } }
//   index   the index file's text instead of the right one, or null for no index file
//   absent  ids the index names whose record file is not there
export function planStoreRepo(dir, states) {
  const git = (args, env = {}) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: gitIsolatedEnv(env) }).trim();
  mkdirSync(dir, { recursive: true });
  git(['init', '-q']);
  git(['config', 'core.autocrlf', 'false']);
  for (const { at, plans, index, absent = [] } of states) {
    for (const folder of ['records', 'metadata']) {
      rmSync(join(dir, folder), { recursive: true, force: true });
      mkdirSync(join(dir, folder));
    }
    const records = {};
    for (const [id, { folder, text, name = 'Other-open' }] of Object.entries(plans)) {
      const basename = `${id}-${name}.md`;
      const path = `${PLANS_ROOT}/${folder}/${basename}`;
      const body = JSON.stringify({ key: id, id, originalPath: path, path, basename, text });
      records[id] = { b: gitBlobId(body), p: path, i: id };
      if (!absent.includes(id)) writeFileSync(join(dir, 'records', `${id}.json`), body);
    }
    const text = index ?? JSON.stringify({ version: RECORD_INDEX_VERSION, records });
    if (index !== null) writeFileSync(join(dir, RECORD_INDEX), text);
    const date = new Date(at).toISOString();
    git(['add', '-A', 'records', 'metadata']);
    git(
      // prettier-ignore
      ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', 'commit', '-q', '--allow-empty', '-m', date],
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    );
    git(['update-ref', TRACKING_REF, 'HEAD']);
  }
  return git;
}
