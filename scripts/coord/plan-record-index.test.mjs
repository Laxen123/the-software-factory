// Name-paired coverage of the index comparison (plan 9531), over real Git: commit times, the
// object batch and its byte lengths are what decide the answer.
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readObjects, unchangedSince } from './plan-record-index.mjs';
import {
  planStoreRepo,
  PLANS_ROOT,
  TRACKING_REF,
} from '../test-helpers/plan-record-index-fixtures.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
const HOUR = 3600000;
const NOW = Date.UTC(2026, 11, 28, 12);
const plan = (folder, text = 'one', extra = {}) => ({ folder, text, ...extra });

function repo(states) {
  const dir = mkdtempSync(join(tmpdir(), 'record-index-'));
  planStoreRepo(dir, states);
  return dir;
}
const dueIn = (dir) =>
  unchangedSince(dir, {
    ref: TRACKING_REF,
    folder: 'drafts',
    plansRoot: PLANS_ROOT,
    before: NOW - 48 * HOUR,
  });

test('a plan is due when its content and folder are the same as 48 hours ago', () => {
  // The name holds letters of two bytes, so a reader that counts characters cuts the second
  // index in the wrong place.
  const old = plan('drafts', 'old', { name: 'Other-räksmörgås' });
  const dir = repo([
    {
      at: NOW - 72 * HOUR,
      plans: {
        100: plan('drafts', 'before'),
        102: old,
        103: plan('pending-approval'),
        104: plan('drafts'),
      },
    },
    {
      at: NOW - 48 * HOUR,
      plans: {
        100: plan('drafts', 'before'),
        101: plan('drafts', 'exactly 48 hours old'),
        102: old,
        103: plan('pending-approval'),
        104: plan('drafts'),
      },
    },
    {
      at: NOW - HOUR,
      plans: {
        100: plan('drafts', 'changed an hour ago'),
        101: plan('drafts', 'exactly 48 hours old'),
        102: old,
        103: plan('drafts'),
        104: plan('pending-approval'),
      },
    },
  ]);
  const nested = join(dir, 'scripts', 'coord');
  mkdirSync(nested, { recursive: true });
  for (const cwd of [dir, nested]) {
    assert.deepEqual(dueIn(cwd), [
      {
        id: '101',
        key: '101',
        basename: '101-Other-open.md',
        path: `${PLANS_ROOT}/drafts/101-Other-open.md`,
      },
      {
        id: '102',
        key: '102',
        basename: '102-Other-räksmörgås.md',
        path: `${PLANS_ROOT}/drafts/102-Other-räksmörgås.md`,
      },
    ]);
  }
});

test('nothing is due when no commit is 48 hours old', () => {
  assert.deepEqual(dueIn(repo([{ at: NOW - 47 * HOUR, plans: { 100: plan('drafts') } }])), []);
});

test('an index that is missing or unreadable, then or now, names nothing and is no error', () => {
  const plans = { 100: plan('drafts') };
  const at = (hours, extra = {}) => ({ at: NOW - hours * HOUR, plans, ...extra });
  assert.equal(dueIn(repo([at(72), at(1)])).length, 1, 'the same store with both indexes');
  for (const index of [null, 'not json', '{"version":99,"records":{}}']) {
    assert.deepEqual(dueIn(repo([at(72, { index }), at(1)])), [], `then: ${index}`);
    assert.deepEqual(dueIn(repo([at(72), at(1, { index })])), [], `now: ${index}`);
  }
});

test('readObjects: a missing object is null and does not shift the ones after it', () => {
  const dir = repo([{ at: NOW, plans: { 100: plan('drafts', 'å'), 101: plan('drafts', 'b') } }]);
  const [first, none, last] = readObjects(dir, [
    `${TRACKING_REF}:records/100.json`,
    `${TRACKING_REF}:records/999.json`,
    `${TRACKING_REF}:records/101.json`,
  ]);
  assert.equal(JSON.parse(first).text, 'å');
  assert.equal(none, null);
  assert.equal(JSON.parse(last).text, 'b');
});
