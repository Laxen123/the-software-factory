// Name-paired coverage for the draft list and its pinned history reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import { gitIsolatedEnv, scrubGitRepoSelectors } from './child-env.mjs';
import { listDrafts, formatDraft } from './drafts-status.mjs';

scrubGitRepoSelectors();
const mkdtempSync = trackedMkdtempSync();
const hour = 3600000;
const now = Date.UTC(2026, 11, 28, 12);
const row = (id) => ({
  id,
  key: id,
  basename: id + '-Other-name.md',
  text: '# Title ' + id + '\n## Still open with the operator\n- Color?',
});
const read = (dir, opts) => {
  assert.equal(opts.fetch, true);
  return {
    sha: 'abc',
    listPlans: ({ status }) => {
      assert.equal(status, 'drafts');
      return [row('100'), row('101')];
    },
  };
};

test('draft list fetches for the board and reports every age, including recent changes', async () => {
  const log = async (dir, args) => {
    assert.ok(args.includes('abc'));
    return String((now - (args.at(-1) === 'records/100.json' ? 49 : 1) * hour) / 1000);
  };
  const rows = await listDrafts('.', { read, log, now });
  assert.match(formatDraft(rows[0]), /100.*Title 100.*49 hours[\s\S]*Color\?/);
  assert.match(formatDraft(rows[1]), /101.*1 hour ago/);
});

test('a subfolder sees the same draft ages and only reminds at 48 hours', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'draft-history-'));
  const nested = join(dir, 'scripts', 'coord');
  mkdirSync(nested, { recursive: true });
  mkdirSync(join(dir, 'records'));
  const git = (args, env = {}) =>
    execFileSync('git', args, {
      cwd: dir,
      env: gitIsolatedEnv({ COORD_MAIN_DIR: dir, ...env }),
      timeout: 10000, // Twice the draft reader's five-second Git budget.
    });
  git(['init', '-q']);
  git(['config', 'diff.relative', 'true']);
  function commit(hoursAgo) {
    const date = new Date(now - hoursAgo * hour).toISOString();
    git(['add', 'records']);
    git(
      ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', date],
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    );
  }
  for (const id of ['100', '101']) writeFileSync(join(dir, 'records', id + '.json'), '{}');
  commit(48);
  writeFileSync(join(dir, 'records', '101.json'), JSON.stringify(row('101')));
  commit(1);

  const opts = {
    now,
    fetch: false,
    read: () => ({ sha: 'HEAD', listPlans: () => [row('100'), row('101')] }),
  };
  for (const cwd of [dir, nested]) {
    const due = await listDrafts(cwd, { ...opts, staleOnly: true });
    assert.deepEqual(
      due.map(({ id, age }) => [id, age]),
      [['100', '48 hours ago']],
    );
    const all = await listDrafts(cwd, opts);
    assert.deepEqual(
      all.map(({ age }) => age),
      ['48 hours ago', '1 hour ago'],
    );
  }
});

test('no history scan without drafts, unknown ages never guess at a reminder', async () => {
  let scans = 0;
  const log = () => {
    scans++;
    throw new Error('timeout');
  };
  assert.deepEqual(await listDrafts('.', { read: () => ({ listPlans: () => [] }), log }), []);
  assert.equal(scans, 0);
  const rows = await listDrafts('.', { read, log, now });
  assert.match(formatDraft(rows[0]), /age unknown/);
  await assert.rejects(listDrafts('.', { read, log, now, staleOnly: true }), /timeout/);
});
