// New paired real-Git coverage: CAS, create-only import preservation, ref faults and restartable view safety require actual refs/indexes.
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
// front-door-ok: these are the public cutover/control-plane APIs used by the CLI and documented migration tail.
import {
  readPlanSnapshot,
  planStoreWrite,
  resolvePlanBase,
  updatePlanStoreManifest,
  RECORD_INDEX,
} from './plan-store-ref.mjs';
import { boardViewIo } from './board-view.mjs';
import { buildClaimMessage } from './claim-plan-lib.mjs';
import { claimRef } from './coord-refs.mjs';
import {
  temp,
  PLAN,
  BOARD,
  fixture,
  imported,
  ARCHIVE,
  PLANS_BRANCH,
  recordJson,
  archivedRecord,
  rawPlansCommit,
  addArchived,
  countingGit,
  edit,
  indexOf,
} from '../test-helpers/plan-store-ref-fixtures.mjs';
// Split out of plan-store-ref.test.mjs under the 160 s per-file budget (plan 8063).

// ---------------------------------------------------------------------------------------------
// Plan 6315: a plan read or write costs the same with 6,000 plans as with 60.
// ---------------------------------------------------------------------------------------------

test('plan 6315: one read and one stamp attempt open the same record blobs with 50 or 5,000 archived plans', () => {
  const counts = [];
  for (const archived of [50, 5000]) {
    const f = fixture();
    try {
      imported(f);
      addArchived(f, archived);
      edit(f, PLAN, 'Warm-up: this write saves the index.');
      const { listed, index } = indexOf(f);
      assert.deepEqual(
        Object.fromEntries(Object.entries(index).map(([k, e]) => [k, e.b])),
        listed,
        'the saved index names every record with its blob id',
      );
      const read = countingGit(f);
      assert.match(resolvePlanBase(f.dir, '001', { _git: read._git }).text, /Warm-up/);
      const write = countingGit(f);
      edit(f, PLAN, 'Counted stamp.', { _git: write._git });
      assert.match(readPlanSnapshot(f.dir).readPlan('001').text, /Counted stamp/);
      counts.push({ archived, read: read.read.length, write: write.read.length });
    } finally {
      f.cleanup();
    }
  }
  // A probe that saw no record read would pass the bounds below vacuously.
  assert.ok(
    counts.every((c) => c.read > 0 && c.write > 0),
    `the counting probe saw a record read: ${JSON.stringify(counts)}`,
  );
  assert.equal(counts[0].read, counts[1].read, JSON.stringify(counts));
  assert.equal(counts[0].write, counts[1].write, JSON.stringify(counts));
  assert.ok(counts[1].read <= 2 && counts[1].write <= 2, JSON.stringify(counts));
});

test('plan 6315: a store without an index, or with a stale one, reads correctly and the next write repairs it', () => {
  const f = fixture({ 'docs/superpowers/plans/archive/002-Two.md': '# Two\n' });
  try {
    imported(f);
    edit(f, PLAN, 'Index saved.');
    // An older writer: moves 002, adds 003 and deletes nothing, leaving the index alone.
    const moved = 'docs/superpowers/plans/ready/002-Two.md';
    const old = JSON.parse(f.g('show', `refs/remotes/origin/${PLANS_BRANCH}:records/002.json`));
    const added = { ...archivedRecord(1), key: '003', id: '003' };
    added.path = added.originalPath = `${ARCHIVE}/003-Three.md`;
    added.basename = '003-Three.md';
    rawPlansCommit(
      f,
      {
        'records/002.json': recordJson({
          ...old,
          path: moved,
          statusFolder: 'ready',
          text: '# Two again\n',
        }),
        'records/003.json': recordJson(added),
      },
      (m) => ({ ...m, recordKeys: [...m.recordKeys, '003'].sort() }),
    );
    let snap = readPlanSnapshot(f.dir);
    assert.equal(snap.readPlan('002').path, moved);
    assert.equal(snap.readPlan('002').statusFolder, 'ready');
    assert.equal(snap.io.read(moved), '# Two again\n');
    assert.equal(snap.readPlan('003').path, added.path);
    assert.deepEqual(
      snap.listPlans({ status: 'archive', includeText: false }).map((r) => r.key),
      ['003'],
    );
    // No index at all: every entry is rebuilt from the records.
    rawPlansCommit(f, { [RECORD_INDEX]: null });
    snap = readPlanSnapshot(f.dir);
    assert.equal(snap.readPlan('002').path, moved);
    assert.equal(snap.readPlan('001').text.endsWith('Index saved.\n'), true);
    // The next write by this code saves an index that matches every record again.
    edit(f, PLAN, 'Repaired.');
    const { listed, index } = indexOf(f);
    assert.deepEqual(Object.fromEntries(Object.entries(index).map(([k, e]) => [k, e.b])), listed);
    assert.equal(index['002'].p, moved);
  } finally {
    f.cleanup();
  }
});

test('plan 6315: every whole-store rule still refuses its bad store, with the index present', () => {
  const f = fixture({ 'docs/superpowers/plans/archive/002-Two.md': '# Two\n' });
  try {
    imported(f);
    edit(f, PLAN, 'Index saved.');
    const tip = () => f.g('rev-parse', `refs/remotes/origin/${PLANS_BRANCH}`).trim();
    const good = tip();
    const restore = () => f.g('push', '-q', '-f', 'origin', `${good}:refs/heads/${PLANS_BRANCH}`);
    const refuses = (message, files, manifest) => {
      rawPlansCommit(f, files, manifest);
      assert.throws(
        () => readPlanSnapshot(f.dir),
        { code: 'malformed-store', message },
        message.source,
      );
      restore();
    };
    const rec002 = JSON.parse(f.g('show', `${good}:records/002.json`));
    refuses(/duplicate manifest record keys/, {}, (m) => ({
      ...m,
      recordKeys: [...m.recordKeys, '001'],
    }));
    refuses(/manifest record missing: records\/004\.json/, {}, (m) => ({
      ...m,
      recordKeys: [...m.recordKeys, '004'].sort(),
    }));
    refuses(/record inventory differs from manifest/, {
      'records/005.json': recordJson({ ...rec002, key: '005' }),
    });
    refuses(/duplicate virtual plan paths/, {
      'records/002.json': recordJson({ ...rec002, path: PLAN }),
    });
    refuses(/record path invalid/, {
      'records/002.json': recordJson({ ...rec002, path: 'elsewhere/002-Two.md' }),
    });
    refuses(/unsafe record key/, {}, (m) => ({ ...m, recordKeys: [...m.recordKeys, '../x'] }));
    // The per-record rules run on every record whose index entry is rebuilt, and on any write.
    rawPlansCommit(f, { 'records/002.json': recordJson({ ...rec002, key: '999' }) });
    assert.throws(() => readPlanSnapshot(f.dir), {
      code: 'malformed-store',
      message: /record invalid/,
    });
    assert.throws(() => edit(f, PLAN, 'touch'), {
      code: 'malformed-store',
      message: /record invalid/,
    });
    restore();
    // An index that names the right blob but the wrong path is caught when the record opens.
    const index = JSON.parse(f.g('show', `${good}:${RECORD_INDEX}`));
    index.records['002'].p = `${ARCHIVE}/002-Renamed.md`;
    rawPlansCommit(f, { [RECORD_INDEX]: `${JSON.stringify(index)}\n` });
    assert.throws(() => readPlanSnapshot(f.dir).readPlan('002').text, {
      code: 'malformed-store',
      message: /record index differs from record/,
    });
    restore();
    // An index that names the right blob but a folder its path does not give is rebuilt.
    index.records['002'] = { ...index.records['002'], p: rec002.path, s: 'ready' };
    rawPlansCommit(f, { [RECORD_INDEX]: `${JSON.stringify(index)}\n` });
    const moved = readPlanSnapshot(f.dir);
    assert.deepEqual(
      moved.listPlans({ status: 'ready', includeText: false }).map((r) => r.key),
      ['001'],
    );
    assert.equal(moved.readPlan('002').statusFolder, 'archive');
    restore();
    assert.equal(readPlanSnapshot(f.dir).readPlan('002').text, '# Two\n');
  } finally {
    f.cleanup();
  }
});

test('plan 6315: a listed record opens on first read and edits stay on the copy', () => {
  const f = fixture({ 'docs/superpowers/plans/archive/002-Two.md': '# Two\n' });
  try {
    imported(f);
    edit(f, PLAN, 'Index saved.');
    const counter = countingGit(f);
    const snap = readPlanSnapshot(f.dir, { _git: counter._git });
    const listed = snap.listPlans({ includeText: false });
    assert.deepEqual(
      listed.map((r) => [r.key, r.statusFolder]),
      [
        ['001', 'ready'],
        ['002', 'archive'],
      ],
    );
    assert.equal(counter.read.length, 0, 'paths, folders and ids need no record body');
    assert.equal('text' in listed[1], false);
    assert.equal(listed[1].metadata.frontmatterText, null);
    assert.equal(counter.read.length, 1, 'reading one archived field opened that record only');
    const copy = snap.listPlans()[1];
    copy.text = 'changed';
    assert.equal(snap.readPlan('002').text, '# Two\n');
    assert.deepEqual(JSON.parse(JSON.stringify(snap.readPlan('002'))), {
      ...JSON.parse(f.g('show', `refs/remotes/origin/${PLANS_BRANCH}:records/002.json`)),
    });
    assert.deepEqual({ ...copy, text: '# Two\n' }, { ...snap.readPlan('002') });
  } finally {
    f.cleanup();
  }
});

// The loader as it was on the spec-pass commit, run from history: it must read and write a store
// that carries the index, and this loader must read what it wrote afterwards.
const OLD_LOADER_SHA = '4d2dd9d7b9a9082e15fc1961911512c582021596';
const HERE = dirname(fileURLToPath(import.meta.url));
// This clone's top level, or null when the spec-pass commit is not in it (a shallow clone).
function oldLoaderClone() {
  const has = spawnSync('git', ['-C', HERE, 'cat-file', '-e', `${OLD_LOADER_SHA}^{commit}`]);
  if (has.status !== 0) return null;
  return execFileSync('git', ['-C', HERE, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
  }).trim();
}
// The scripts tree as it was on the spec-pass commit, unpacked ONCE per test file; returns its
// module.
let oldRoot = null;
async function importOldModule(top, module) {
  oldRoot ??= temp(join(tmpdir(), 'plan-store-old-'));
  const root = oldRoot;
  mkdirSync(root, { recursive: true });
  if (!existsSync(join(root, 'scripts'))) {
    const tar = execFileSync(
      'git',
      [
        '-C',
        top,
        'archive',
        '--format=tar',
        OLD_LOADER_SHA,
        '--',
        'scripts',
        ':(exclude,glob)**/*.test.mjs',
        ':(exclude,glob)scripts/**/fixtures/**',
      ],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    execFileSync('tar', ['-x', '-f', '-', '-C', root], { input: tar });
  }
  return import(pathToFileURL(join(root, 'scripts', 'coord', module)).href);
}
test('plan 6315: the loader on the spec-pass commit reads and writes a store carrying the index', async (t) => {
  const top = oldLoaderClone();
  if (!top) {
    t.skip(`commit ${OLD_LOADER_SHA.slice(0, 11)} is not in this clone`);
    return;
  }
  const f = fixture({ 'docs/superpowers/plans/archive/002-Two.md': '# Two\n' });
  try {
    imported(f);
    edit(f, PLAN, 'Index saved.');
    const oldStore = await importOldModule(top, 'plan-store-ref.mjs');
    const before = oldStore.readPlanSnapshot(f.dir);
    assert.match(before.readPlan('001').text, /Index saved\./);
    assert.equal(before.readPlan('002').text, '# Two\n');
    oldStore.planStoreWrite(f.dir, {
      message: 'old writer',
      tool: 'fixture',
      refresh: false,
      mutate: (reader) => ({
        [PLAN]: `${reader.read(PLAN)}Old writer.\n`,
        'docs/superpowers/plans/archive/002-Two.md': null,
        'docs/superpowers/plans/ready/002-Two.md': '# Two, back\n',
      }),
    });
    const after = readPlanSnapshot(f.dir);
    assert.match(after.readPlan('001').text, /Old writer\.\n$/);
    assert.equal(after.readPlan('002').path, 'docs/superpowers/plans/ready/002-Two.md');
    assert.equal(after.readPlan('002').text, '# Two, back\n');
    const { index } = indexOf(f);
    assert.equal(index['002'].p, 'docs/superpowers/plans/archive/002-Two.md', 'left stale');
    edit(f, PLAN, 'New writer.');
    assert.equal(indexOf(f).index['002'].p, 'docs/superpowers/plans/ready/002-Two.md');
    assert.match(oldStore.readPlanSnapshot(f.dir).readPlan('001').text, /New writer\.\n$/);
  } finally {
    f.cleanup();
  }
});

// The binding check on the live board: over this clone's own plans ref, the loader as it was on
// the spec-pass commit and this loader give the same record for every plan, and the current
// board code gives the same board, the same rendered in-progress plans and the same blocker
// verdicts over either. Only the loader changed, so any difference is the loader's.
test("plan 6315: on this clone's plans ref the old and new loader give the same records and board verdicts", async (t) => {
  const top = oldLoaderClone();
  const ref = `refs/remotes/origin/${PLANS_BRANCH}`;
  const tip =
    top && spawnSync('git', ['-C', top, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' });
  if (!top || tip.status !== 0) {
    t.skip('this clone has no plans ref or no spec-pass commit');
    return;
  }
  const opts = {
    plansSha: tip.stdout.trim(),
    policyRef: OLD_LOADER_SHA,
    fetch: false,
  };
  const oldStore = await importOldModule(top, 'plan-store-ref.mjs');
  const snaps = { old: oldStore.readPlanSnapshot(top, opts), new: readPlanSnapshot(top, opts) };
  const records = Object.fromEntries(
    Object.entries(snaps).map(([k, s]) => [
      k,
      new Map(s.listPlans().map((r) => [r.key, JSON.stringify(r)])),
    ]),
  );
  const differ = [...new Set([...records.old.keys(), ...records.new.keys()])].filter(
    (key) => records.old.get(key) !== records.new.get(key),
  );
  assert.deepEqual(differ, [], 'records that differ between the old and new loader');
  const { readBoardView } = await import('./board-view.mjs');
  const { loadCorpusView } = await import('./board-write-gate.mjs');
  const sources = { claims: new Map(), queue: { parsed: { entries: [] } } };
  const verdicts = (snap) => {
    const view = readBoardView(top, { snapshot: snap, ...sources });
    const corpus = loadCorpusView(snap.io, []);
    const lanes = snap.io.config().lanes;
    const plans = snap.listPlans({ includeText: false });
    return {
      board: view.content,
      inProgress: plans
        .filter((r) => r.statusFolder === lanes.inProgress)
        .map((r) => [r.key, view.renderPlan(snap.readPlan(r.key))]),
      status: plans.map((r) => [r.id, corpus.statusOf(r.id)]),
      shipped: plans
        .filter((r) => r.statusFolder === lanes.archive && r.id)
        .map((r) => [r.id, corpus.isShipped(r.id)]),
    };
  };
  const before = verdicts(snaps.old);
  const after = verdicts(snaps.new);
  for (const kind of Object.keys(before)) assert.deepEqual(after[kind], before[kind], kind);
});

test('plan 6315: five writers each landing three one-plan writes all get in within three attempts', async () => {
  const plans = Array.from({ length: 5 }, (_, i) => `docs/superpowers/plans/ready/10${i}-W${i}.md`);
  const f = fixture(Object.fromEntries(plans.map((p, i) => [p, `# Writer ${i}\n`])));
  try {
    imported(f);
    addArchived(f, 300);
    edit(f, PLAN, 'Index saved.');
    const moduleUrl = new URL('./plan-store-ref.mjs', import.meta.url).href;
    const script = `
      const { planStoreWrite } = await import(${JSON.stringify(moduleUrl)});
      const [dir, path] = process.argv.slice(1);
      const attempts = [];
      for (let n = 1; n <= 3; n++) {
        const r = planStoreWrite(dir, {
          message: 'writer ' + n, tool: 'fixture', refresh: false,
          mutate: (reader) => ({ [path]: reader.read(path) + 'write ' + n + '\\n' }),
        });
        attempts.push(r.attempts);
      }
      process.stdout.write(JSON.stringify(attempts));`;
    const { spawn } = await import('node:child_process');
    const run = (path) =>
      new Promise((resolveRun, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.dir, path], {
          env: { ...process.env, HUSKY: '0' },
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolveRun(JSON.parse(out)) : reject(new Error(`${path}: ${err}`)),
        );
      });
    const attempts = await Promise.all(plans.map(run));
    const snap = readPlanSnapshot(f.dir);
    for (const p of plans) assert.match(snap.io.read(p), /write 1\nwrite 2\nwrite 3\n$/);
    assert.ok(Math.max(...attempts.flat()) <= 3, JSON.stringify(attempts));
  } finally {
    f.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// Plan 9313: `list` prints five fields per plan; `list --full` prints the whole records.
// ---------------------------------------------------------------------------------------------

const CLI = fileURLToPath(new URL('../plan-store-ref.mjs', import.meta.url));
const SHORT_FIELDS = ['key', 'id', 'basename', 'path', 'statusFolder'];
const IN_PROGRESS = 'docs/superpowers/plans/in-progress/003-Three.md';
const EMPTY_BOARD =
  '<!-- BOARD-START -->\n| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |\n' +
  '|---|---|---|---|---|---|\n<!-- BOARD-END -->\n';
const planText = (name) => `---\nstage: specced\n---\n# ${name}\n\n**Status:** old words.\n`;

// The public command. `opened` and `rebuilt` count the phases that open record bodies.
function cli(f, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args, '--repo', f.dir], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, HUSKY: '0', PLAN_STORE_TIMINGS: '1' },
  });
  const phases = (name) =>
    r.stderr.split('\n').filter((l) => l.startsWith(`[timings] phase=${name} `)).length;
  return { ...r, opened: phases('openRecords'), rebuilt: phases('indexRebuild') };
}
function cliJson(f, ...args) {
  const r = cli(f, ...args);
  assert.equal(r.status, 0, r.stderr);
  return { ...r, result: JSON.parse(r.stdout) };
}
const shortOf = (r) => Object.fromEntries(SHORT_FIELDS.map((k) => [k, r[k]]));

// One ready, one archived, one in-progress (with a live claim) and one parked plan, with the
// board derived from the claims, as on the live store.
function listFixture() {
  const f = fixture({
    [`${ARCHIVE}/002-Two.md`]: planText('Two'),
    [IN_PROGRESS]: planText('Three'),
    'docs/superpowers/plans/parked/004-Four.md': planText('Four'),
    [BOARD]: EMPTY_BOARD,
  });
  imported(f);
  updatePlanStoreManifest(f.dir, {
    ready: true,
    phase2Complete: true,
    evidence: { fixture: true },
  });
  const message = buildClaimMessage({
    planId: '003',
    sessionUuid: 'fixture-owner',
    host: 'host-a',
    iso: '2026-12-28T00:00:00Z',
  });
  const sha = f.g('commit-tree', `${f.source}^{tree}`, '-m', message).trim();
  f.g('push', '-q', 'origin', `${sha}:${claimRef('003')}`);
  edit(f, PLAN, 'Index saved.');
  return f;
}

test('plan 9313: list prints five fields for every plan and opens no plan body', () => {
  const f = listFixture();
  try {
    // A null id and a second plan under an id already used, as the archive holds.
    const extra = [archivedRecord(1), archivedRecord(2)];
    extra[0].id = null;
    extra[1].id = '002';
    rawPlansCommit(
      f,
      Object.fromEntries(extra.map((r) => [`records/${r.key}.json`, recordJson(r)])),
      (m) => ({ ...m, recordKeys: [...m.recordKeys, ...extra.map((r) => r.key)].sort() }),
    );
    // The two raw records have no index entry yet: the load rebuilds those and opens no other.
    const repaired = cliJson(f, 'list');
    assert.equal(repaired.rebuilt, 1);
    assert.equal(repaired.opened, 0);
    edit(f, PLAN, 'Index repaired.');

    const full = cliJson(f, 'list', '--full');
    assert.ok(full.opened > 0, 'the control: a full list opens the bodies');
    const short = cliJson(f, 'list');
    assert.equal(short.opened, 0);
    assert.equal(short.rebuilt, 0);
    assert.deepEqual(Object.keys(short.result), ['source', 'sha', 'policySha', 'plans']);
    assert.equal(short.stdout, `${JSON.stringify(short.result, null, 2)}\n`);
    for (const row of short.result.plans) assert.deepEqual(Object.keys(row), SHORT_FIELDS);
    assert.deepEqual(short.result, { ...full.result, plans: full.result.plans.map(shortOf) });
    assert.deepEqual(
      short.result.plans.map((r) => [r.key, r.id, r.statusFolder]),
      [
        ['001', '001', 'ready'],
        ['002', '002', 'archive'],
        ['003', '003', 'in-progress'],
        ['004', '004', 'parked'],
        ['9001', null, 'archive'],
        ['9002', '002', 'archive'],
      ],
    );
    assert.deepEqual(repaired.result.plans, short.result.plans);
    // A folder selection opens nothing either.
    const some = cliJson(f, 'list', '--status', 'ready,archive');
    assert.equal(some.opened + some.rebuilt, 0);
    assert.equal(some.result.plans.length, 4);
  } finally {
    f.cleanup();
  }
});

test('plan 9313: list --full prints what list printed before, for current and historical reads', () => {
  const f = listFixture();
  try {
    // The command's own expression before this plan, over the same pins, claims and queue.
    const before = (opts = {}, status) => {
      const snapshot = readPlanSnapshot(f.dir, opts);
      const view = opts.historicalRef ? snapshot.io : boardViewIo(f.dir, snapshot, opts);
      return {
        source: snapshot.source,
        sha: snapshot.sha,
        policySha: snapshot.policySha,
        plans: snapshot.listPlans({ status }).map((r) => ({ ...r, text: view.read(r.path) })),
      };
    };
    const printed = (result) => `${JSON.stringify(result, null, 2)}\n`;
    const pins = readPlanSnapshot(f.dir);
    const opts = { plansSha: pins.sha, policyRef: pins.policySha, fetch: false };
    const flags = ['--plans-sha', pins.sha, '--policy-ref', pins.policySha, '--no-fetch'];
    const full = cliJson(f, 'list', '--full', ...flags);
    assert.equal(full.stdout, printed(before(opts)));
    const text = (key) => full.result.plans.find((r) => r.key === key).text;
    assert.doesNotMatch(text('003'), /old words/, 'the Status comes from the live claim');
    assert.doesNotMatch(text('001'), /old words/);
    assert.equal(
      cliJson(f, 'list', '--status', 'archive', '--full', ...flags).stdout,
      printed(before(opts, 'archive')),
    );

    const past = cliJson(f, 'list', '--full', '--historical-ref', f.source);
    assert.equal(past.stdout, printed(before({ historicalRef: f.source })));
    assert.match(past.result.plans.find((r) => r.id === '003').text, /old words/);
    assert.deepEqual(
      cliJson(f, 'list', '--historical-ref', f.source).result.plans,
      past.result.plans.map(shortOf),
    );

    // One plan, as JSON and raw, reads as before.
    const one = cliJson(f, 'read', '003', ...flags).result;
    assert.deepEqual(
      one.plan,
      full.result.plans.find((r) => r.key === '003'),
    );
    const raw = cli(f, 'read', '003', '--raw', ...flags);
    assert.equal(raw.stdout, planText('Three'));
    assert.match(raw.stderr, new RegExp(`^baseSha ${one.baseSha}$`, 'm'));
  } finally {
    f.cleanup();
  }
});

test('plan 9313: --status takes one folder or a comma-separated selection, in both forms', () => {
  const f = listFixture();
  try {
    const keys = (...args) => cliJson(f, 'list', ...args).result.plans.map((r) => r.key);
    for (const form of [[], ['--full']]) {
      assert.deepEqual(keys('--status', 'ready', ...form), ['001']);
      // Store order, whatever order the folders are named in, and no row twice.
      assert.deepEqual(keys('--status', 'in-progress,ready', ...form), ['001', '003']);
      assert.deepEqual(keys('--status', 'ready, ready,in-progress', ...form), ['001', '003']);
      assert.deepEqual(keys('--status', 'no-such-folder', ...form), []);
    }
    const texts = cliJson(f, 'list', '--status', 'ready,in-progress', '--full').result.plans;
    assert.ok(texts.every((r) => r.text.includes('# ')));
    for (const [flag, ...args] of [
      ['status', 'list', '--status'],
      ['status', 'list', '--status', ''],
      ['status', 'list', '--status', ','],
      ['status', 'list', '--status', '--full'],
      ['status', 'list', '--status', 'ready', '--status', 'in-progress'],
      ['full', 'read', '001', '--full'],
      ['full', 'status', '--full'],
    ]) {
      // No --repo here: a bare trailing --status must not take it as its value.
      const r = spawnSync(process.execPath, [CLI, ...args], { cwd: f.dir, encoding: 'utf8' });
      assert.equal(r.status, 1, args.join(' '));
      assert.equal(r.stdout, '', args.join(' '));
      assert.ok(JSON.parse(r.stderr).error.includes(`--${flag}`), r.stderr);
    }
  } finally {
    f.cleanup();
  }
});
