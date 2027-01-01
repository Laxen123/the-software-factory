// New paired real-Git coverage: CAS, create-only import preservation, ref faults and restartable view safety require actual refs/indexes.
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteTextSync } from './atomic-write.mjs';
// front-door-ok: these are the public cutover/control-plane APIs used by the CLI and documented migration tail.
import {
  readPlanSnapshot,
  planStoreWrite,
  refreshPlanView,
  PLANS_REF,
  frozenProjectionFilter,
} from './plan-store-ref.mjs';
import {
  PLAN,
  fixture,
  imported,
  addArchived,
  countingGit,
  edit,
} from '../test-helpers/plan-store-ref-fixtures.mjs';
// Split out of plan-store-ref.test.mjs under the 160 s per-file budget (plan 8063).

// plan 6903: in the generated view, a ready/ or in-progress/ plan naming an epic sits in a folder
// named after the epic; the plan store keeps its flat paths and every move re-derives the folders.
const PLANS_DIR = 'docs/superpowers/plans';
const epicText = (epic, title = 'T') =>
  `---\n${epic === undefined ? '' : `epic: ${epic}\n`}stage: specced\n---\n# ${title}\n`;
const storePath = (lane, name) => `${PLANS_DIR}/${lane}/${name}`;
const onDisk = (f, p) => join(f.dir, p);
function addPlans(f, specs) {
  planStoreWrite(f.dir, {
    message: 'add',
    tool: 'fixture',
    refresh: false,
    mutate: () => Object.fromEntries(specs),
  });
}
function setEpic(f, path, epic, opts = {}) {
  return planStoreWrite(f.dir, {
    message: 'epic',
    tool: 'fixture',
    refresh: false,
    ...opts,
    mutate: (reader) => ({
      [path]: reader
        .read(path)
        .replace(/^epic: .*\n/m, '')
        .replace(/^---\n/, `---\n${epic === undefined ? '' : `epic: ${epic}\n`}`),
    }),
  });
}
const P = (n, name) => `${n}-${name}.md`;
function epicFixture() {
  const f = fixture();
  imported(f);
  addPlans(f, [
    [storePath('ready', P(101, 'One')), epicText('alpha')],
    [storePath('in-progress', P(102, 'Two')), epicText('alpha')],
    [storePath('ready', P(103, 'Three')), epicText('none')],
    [storePath('ready', P(104, 'Four')), epicText(undefined)],
    [storePath('ready', P(105, 'Five')), epicText("'Not A Slug'")],
    [storePath('waiting-blocked', P(106, 'Six')), epicText('alpha')],
    [storePath('parked/country-x', P(107, 'Seven')), epicText('beta')],
  ]);
  return f;
}

test('plan 6903: a ready or in-progress plan naming an epic is viewed under the epic folder, the store stays flat', () => {
  const f = epicFixture();
  try {
    const tipBefore = f.g('ls-remote', 'origin', PLANS_REF).trim();
    refreshPlanView(f.dir);
    const at = (lane, name, epic) =>
      existsSync(onDisk(f, `${PLANS_DIR}/${lane}/${epic ? `${epic}/` : ''}${name}`));
    assert.ok(at('ready', P(101, 'One'), 'alpha') && !at('ready', P(101, 'One')));
    assert.ok(at('in-progress', P(102, 'Two'), 'alpha') && !at('in-progress', P(102, 'Two')));
    assert.ok(at('ready', P(103, 'Three')) && at('ready', P(104, 'Four')));
    assert.ok(at('ready', P(105, 'Five')));
    assert.ok(
      at('waiting-blocked', P(106, 'Six')) && !at('waiting-blocked', P(106, 'Six'), 'alpha'),
    );
    assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/parked/country-x/${P(107, 'Seven')}`)));
    const writes = [];
    const second = refreshPlanView(f.dir, {
      writeText: (p, t) => (writes.push(p), atomicWriteTextSync(p, t)),
    });
    assert.equal(second.written, 0);
    assert.deepEqual(writes, []);
    assert.equal(f.g('ls-remote', 'origin', PLANS_REF).trim(), tipBefore);
  } finally {
    f.cleanup();
  }
});

for (const mode of ['incremental', 'full']) {
  test(`plan 6903: an epic change, a lane move and a lost epic move the viewed file and drop emptied folders (${mode})`, () => {
    const f = epicFixture();
    try {
      refreshPlanView(f.dir);
      const name = P(101, 'One');
      const flat = (lane) => storePath(lane, name);
      const opts = mode === 'full' ? { refresh: false } : {};
      const step = (mutate) => {
        const r = planStoreWrite(f.dir, { message: 'step', tool: 'fixture', ...opts, mutate });
        if (mode === 'full') refreshPlanView(f.dir);
        else assert.equal(r.refresh.incremental, true);
      };
      const dir = (lane, epic) => existsSync(onDisk(f, `${PLANS_DIR}/${lane}/${epic}`));
      const here = (lane, epic) =>
        existsSync(onDisk(f, epic ? `${PLANS_DIR}/${lane}/${epic}/${name}` : flat(lane)));
      step((r) => ({
        [flat('ready')]: r.read(flat('ready')).replace('epic: alpha', 'epic: beta'),
      }));
      assert.ok(here('ready', 'beta') && !here('ready', 'alpha') && !here('ready'));
      assert.equal(dir('ready', 'alpha'), false, 'the emptied alpha folder is gone');
      step((r) => ({ [flat('ready')]: null, [flat('in-progress')]: r.read(flat('ready')) }));
      assert.ok(here('in-progress', 'beta') && !here('ready', 'beta') && !here('ready'));
      assert.equal(dir('ready', 'beta'), false);
      step((r) => ({
        [flat('in-progress')]: r.read(flat('in-progress')).replace('epic: beta', 'epic: none'),
      }));
      assert.ok(here('in-progress') && !here('in-progress', 'beta'));
      assert.equal(dir('in-progress', 'beta'), false);
      step((r) => ({
        [flat('in-progress')]: null,
        [flat('waiting-blocked')]: r.read(flat('in-progress')),
      }));
      assert.ok(here('waiting-blocked') && !here('in-progress'));
    } finally {
      f.cleanup();
    }
  });
}

for (const mode of ['full', 'incremental']) {
  test(`plan 6903: a flat view from before the change moves under its epic on the next refresh (${mode})`, () => {
    const f = fixture();
    try {
      imported(f);
      const a = storePath('ready', P(101, 'One')),
        b = storePath('in-progress', P(102, 'Two')),
        o = storePath('ready', P(110, 'Other'));
      addPlans(f, [
        [a, epicText('alpha')],
        [b, epicText('alpha')],
        [o, epicText(undefined)],
      ]);
      refreshPlanView(f.dir);
      // Put the view back as the code before this plan left it: flat files, flat provenance.
      const provenance = join(f.dir, '.git', 'plan-view.json');
      const record = JSON.parse(readFileSync(provenance, 'utf8'));
      for (const p of [a, b]) {
        const grouped = p.replace(/\/([^/]+)$/, '/alpha/$1');
        renameSync(onDisk(f, grouped), onDisk(f, p));
        record.paths[p] = record.paths[grouped];
        delete record.paths[grouped];
      }
      writeFileSync(provenance, JSON.stringify(record));
      if (mode === 'full') refreshPlanView(f.dir);
      else {
        const r = planStoreWrite(f.dir, {
          message: 'unrelated',
          tool: 'fixture',
          mutate: (rd) => ({ [o]: `${rd.read(o)}x\n` }),
        });
        assert.equal(r.refresh.incremental, true);
      }
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/ready/alpha/${P(101, 'One')}`)));
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/in-progress/alpha/${P(102, 'Two')}`)));
      assert.ok(!existsSync(onDisk(f, a)) && !existsSync(onDisk(f, b)), 'no flat copy is left');
    } finally {
      f.cleanup();
    }
  });
}

for (const kind of ['local', 'staged']) {
  test(`plan 6903: a ${kind} edit of an epic-folder file stops a refresh that would move it`, () => {
    const f = epicFixture();
    try {
      refreshPlanView(f.dir);
      const name = P(101, 'One');
      const viewed = onDisk(f, `${PLANS_DIR}/ready/alpha/${name}`);
      const other = onDisk(f, `${PLANS_DIR}/ready/${P(103, 'Three')}`);
      const otherBefore = readFileSync(other, 'utf8');
      writeFileSync(viewed, 'Local edit\n');
      if (kind === 'staged') f.g('add', '-f', viewed);
      setEpic(f, storePath('ready', name), 'beta');
      assert.throws(
        () => refreshPlanView(f.dir),
        (e) => e.code === 'view-conflict' && e.message.includes(`ready/alpha/${name}`),
      );
      assert.equal(readFileSync(viewed, 'utf8'), 'Local edit\n');
      assert.ok(!existsSync(onDisk(f, `${PLANS_DIR}/ready/beta/${name}`)));
      assert.equal(readFileSync(other, 'utf8'), otherBefore);
    } finally {
      f.cleanup();
    }
  });
}

test('plan 6903: an incremental refresh after an epic change reads no archived record and writes one file', () => {
  const reads = [];
  for (const archived of [50, 300]) {
    const f = epicFixture();
    try {
      addArchived(f, archived);
      edit(f, storePath('ready', P(103, 'Three')), 'Warm-up: this write saves the index.');
      refreshPlanView(f.dir);
      const name = P(101, 'One');
      const counted = countingGit(f);
      const writes = [];
      const r = setEpic(f, storePath('ready', name), 'beta', {
        refresh: true,
        _git: counted._git,
        writeText: (p, t) => (writes.push(p), atomicWriteTextSync(p, t)),
      });
      assert.equal(r.refresh.incremental, true);
      assert.deepEqual(writes, [onDisk(f, `${PLANS_DIR}/ready/beta/${name}`)]);
      assert.ok(!existsSync(onDisk(f, `${PLANS_DIR}/ready/alpha/${name}`)));
      reads.push(counted.read.length);
    } finally {
      f.cleanup();
    }
  }
  assert.equal(reads[0], reads[1], `reads by archive size: ${reads}`);
});

test('plan 6903: a file the view did not write keeps its epic folder', () => {
  const f = epicFixture();
  try {
    refreshPlanView(f.dir);
    const name = P(101, 'One');
    const note = onDisk(f, `${PLANS_DIR}/ready/alpha/notes.txt`);
    writeFileSync(note, 'mine\n');
    setEpic(f, storePath('ready', name), 'none');
    refreshPlanView(f.dir);
    assert.ok(existsSync(note), 'the foreign file and its folder stay');
    assert.ok(existsSync(onDisk(f, storePath('ready', name))));
  } finally {
    f.cleanup();
  }
});

const NUMBERED_LANES = {
  inProgress: '2.in-progress',
  pendingApproval: '3.pending-approval',
  ready: '4.ready',
  waitingGrill: '5.waiting-grill',
  waitingOperator: '6.waiting-operator',
  waitingBlocked: '7.waiting-blocked',
  waitingDate: '8.waiting-date',
  waitingTrip: '9.waiting-trip',
  archive: '10.archive',
  parked: '11.parked',
};
// plan 9516: the layout with mail-reply in a top-level folder of its own (NUMBERED_LANES stays the
// layout to move from).
const MAIL_FOLDER = '6.mail-reply';
const MAIL_LANES = {
  ...NUMBERED_LANES,
  parked: '7.parked',
  waitingBlocked: '8.waiting-blocked',
  waitingDate: '9.waiting-date',
};
const setMailLayout = (f) => setViewFolders(f, MAIL_LANES, [], { mailReplyFolder: MAIL_FOLDER });
function setViewFolders(f, viewFolders, extra = [], settings = {}) {
  const path = 'coord.config.json';
  const config = JSON.parse(readFileSync(onDisk(f, path), 'utf8'));
  const planStore = { ...config.planStore, viewFolders, ...settings };
  f.put(path, JSON.stringify({ ...config, planStore }));
  f.g('add', path, ...extra);
  f.g('commit', '-qm', 'configure the view folders');
  f.g('push', '-q', 'origin', 'master');
}

test('plan 7000: numbered refresh preserves store paths and groups epic tasks', () => {
  const f = epicFixture();
  try {
    const planInEachLane = Object.values(NUMBERED_LANES).map((folder, i) => [
      storePath(folder.split('.')[1], P(200 + i, 'Lane')),
      epicText(undefined),
    ]);
    addPlans(f, planInEachLane);
    setViewFolders(f, NUMBERED_LANES);
    const before = f.g('ls-remote', 'origin', PLANS_REF);
    refreshPlanView(f.dir);
    for (const [path] of planInEachLane) {
      const folder = Object.values(NUMBERED_LANES).find((name) =>
        path.includes('/' + name.split('.')[1] + '/'),
      );
      assert.ok(
        existsSync(onDisk(f, path.replace(folder.split('.')[1] + '/', folder + '/'))),
        folder,
      );
      assert.equal(existsSync(onDisk(f, path)), false, path);
    }
    for (const path of [
      '2.in-progress/alpha/102-Two.md',
      '4.ready/alpha/101-One.md',
      '11.parked/country-x/107-Seven.md',
    ])
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/${path}`)), path);
    assert.equal(refreshPlanView(f.dir).written, 0);
    assert.equal(f.g('ls-remote', 'origin', PLANS_REF), before);
    const path = storePath('ready', '101-One.md');
    assert.ok(
      readPlanSnapshot(f.dir)
        .listPlans({ status: 'ready' })
        .some((record) => record.path === path),
    );
    const cli = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../plan-store-ref.mjs', import.meta.url)),
        'read',
        '101',
        '--repo',
        f.dir,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).plan.path, path);
  } finally {
    f.cleanup();
  }
});

test('plan 7000: adding view folders forces a full migration and prunes emptied old folders', () => {
  const f = epicFixture();
  try {
    const { sha } = refreshPlanView(f.dir);
    f.put(storePath('ready', 'notes.txt'), 'keep me');
    setViewFolders(f, NUMBERED_LANES);
    const migrated = refreshPlanView(f.dir, { baseSha: sha, changedPaths: [] });
    assert.equal(migrated.incremental, undefined);
    for (const lane of ['in-progress', 'parked', 'waiting-blocked', 'ready/alpha'])
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/${lane}`)), false, lane);
    assert.equal(existsSync(onDisk(f, storePath('ready', '103-Three.md'))), false);
    assert.equal(readFileSync(onDisk(f, storePath('ready', 'notes.txt')), 'utf8'), 'keep me');
    assert.ok(existsSync(onDisk(f, storePath('4.ready/alpha', '101-One.md'))));
  } finally {
    f.cleanup();
  }
});

// Pin the numbered-folder migration the land relies on.
test('plan 7366: renumbering a browsed folder moves its plans and removes the emptied old folder', () => {
  const f = epicFixture();
  try {
    setViewFolders(f, { ...NUMBERED_LANES, inProgress: '1.in-progress' });
    const { sha } = refreshPlanView(f.dir);
    assert.ok(existsSync(onDisk(f, storePath('1.in-progress/alpha', '102-Two.md'))));

    setViewFolders(f, NUMBERED_LANES);
    const migrated = refreshPlanView(f.dir, { baseSha: sha, changedPaths: [] });
    assert.equal(migrated.incremental, undefined);
    assert.ok(existsSync(onDisk(f, storePath('2.in-progress/alpha', '102-Two.md'))));
    assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/1.in-progress`)), false);
    assert.equal(refreshPlanView(f.dir).written, 0);
  } finally {
    f.cleanup();
  }
});

for (const staged of [false, true]) {
  test(`plan 7000: migration preserves ${staged ? 'staged' : 'local'} edits without writing`, () => {
    const f = epicFixture();
    try {
      refreshPlanView(f.dir);
      setViewFolders(f, NUMBERED_LANES);
      const path = storePath('ready', '103-Three.md');
      const before = readFileSync(onDisk(f, path), 'utf8');
      if (staged) f.g('add', '-f', path);
      else f.put(path, 'local edit');
      assert.throws(
        () => refreshPlanView(f.dir),
        (err) => err.code === 'view-conflict' && err.conflicts.includes(path),
      );
      assert.equal(readFileSync(onDisk(f, path), 'utf8'), staged ? before : 'local edit');
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/4.ready`)), false);
      if (staged) f.g('reset', '--', path);
      else f.put(path, before);
      refreshPlanView(f.dir);
      assert.ok(existsSync(onDisk(f, storePath('4.ready', '103-Three.md'))));
    } finally {
      f.cleanup();
    }
  });
}

test('plan 7000: numbered incremental moves remove old copies and keep current lane roots', () => {
  const f = fixture();
  try {
    imported(f);
    setViewFolders(f, NUMBERED_LANES);
    const blocked = storePath('waiting-blocked', '106-Six.md');
    const ready = storePath('ready', '101-One.md');
    addPlans(f, [
      [blocked, epicText(undefined)],
      [ready, epicText('alpha')],
    ]);
    refreshPlanView(f.dir);
    for (const [from, to, prior, next] of [
      [
        blocked,
        storePath('pending-approval', '106-Six.md'),
        '7.waiting-blocked/106-Six.md',
        '3.pending-approval/106-Six.md',
      ],
      [
        ready,
        storePath('archive', '101-One.md'),
        '4.ready/alpha/101-One.md',
        '10.archive/101-One.md',
      ],
      [PLAN, storePath('archive', '001-One.md'), '4.ready/001-One.md', '10.archive/001-One.md'],
    ]) {
      const result = planStoreWrite(f.dir, {
        message: 'move',
        tool: 'fixture',
        mutate: (reader) => ({ [from]: null, [to]: reader.read(from) }),
      });
      assert.equal(result.refresh.incremental, true);
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/${prior}`)), false);
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/${next}`)), next);
    }
    assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/4.ready/alpha`)), false);
    assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/4.ready`)));
  } finally {
    f.cleanup();
  }
});

for (const [key, value, other] of [
  ['bogus', '4.ready'],
  ['ready', 'a/b'],
  ['ready', '..'],
  ['ready', 'ready.'],
  ['ready', '4.ready', { inProgress: '4.ready' }],
  ['ready', 'waiting-blocked'],
  ['ready', '1.epics'],
  // Pin the tracked-folder refusal the land relies on.
  ['inProgress', '1.epics'],
  ['ready', 'FOG.md'],
]) {
  test(`plan 7000: view-config refuses ${key}=${value}${other ? ' (duplicate)' : ''}`, () => {
    const f = fixture({
      [`${PLANS_DIR}/1.epics/alpha.md`]: '# Epic\n',
      [`${PLANS_DIR}/FOG.md`]: '# Fog\n',
    });
    try {
      imported(f);
      setViewFolders(f, { [key]: value, ...other });
      assert.throws(
        () => refreshPlanView(f.dir),
        (err) => err.code === 'view-config' && err.message.includes(key),
      );
      assert.equal(existsSync(onDisk(f, '.git/plan-view.json')), false);
    } finally {
      f.cleanup();
    }
  });
}

test('plan 7000: numbered projection is fenced on publish and named by the drift check', () => {
  const f = fixture();
  const path = storePath('4.ready', '9999-Coord-x.md');
  try {
    imported(f);
    setViewFolders(f, NUMBERED_LANES);
    const config = JSON.parse(readFileSync(onDisk(f, 'coord.config.json'), 'utf8'));
    f.put(
      'coord.config.json',
      JSON.stringify({
        ...config,
        planStore: { ...config.planStore, authority: 'coord/plans' },
      }),
    );
    f.g('commit', '-qam', 'configure plans authority');
    f.g('push', '-q', 'origin', 'master');
    const fence = frozenProjectionFilter({
      exists: () => false,
      read: (p) => (p === 'coord.config.json' ? readFileSync(onDisk(f, p), 'utf8') : null),
    });
    assert.equal(fence(path), true);
    assert.equal(fence(storePath('1.epics', 'alpha.md')), false);
    f.put(path, '# Stray projection\n');
    f.g('add', '-f', path);
    f.g('commit', '-qm', 'track a numbered projection');
    f.g('push', '-q', 'origin', 'master');
    assert.throws(
      () => readPlanSnapshot(f.dir),
      (err) => err.code === 'legacy-authority-drift' && err.changedPaths.includes(path),
    );
  } finally {
    f.cleanup();
  }
});

// plan 8642: in the generated view, a plan directly in waiting-date/ with a valid `heartbeat:` and
// no `heartbeatUntil:` sits in waiting-date/recurring/; the plan store keeps its flat path.
const dateText = (keys = '') =>
  `---\n${keys}stage: specced\n---\n# T\n\n**Trip-date:** 2027-01-05\n`;
const RECURRING = 'heartbeat: 7\n';
const viewedIn = (f, folder, name) => existsSync(onDisk(f, `${PLANS_DIR}/${folder}/${name}`));
const RECUR = P(301, 'Recurring');
const ONCE = P(302, 'Once');
function recurringFixture() {
  const f = fixture();
  imported(f);
  addPlans(f, [
    [storePath('waiting-date', RECUR), dateText(RECURRING)],
    [storePath('waiting-date', ONCE), dateText()],
  ]);
  return f;
}

test('plan 8642: only a recurring waiting-date plan is viewed under recurring/, the store stays flat', () => {
  const f = recurringFixture();
  try {
    const flat = {
      [P(303, 'Until')]: `${RECURRING}heartbeatUntil: "the site is open"\n`,
      [P(304, 'Invalid')]: 'heartbeat: weekly\n',
      [P(305, 'Epic')]: 'epic: alpha\n',
    };
    const grouped = {
      [P(306, 'Recurring-epic')]: `epic: alpha\n${RECURRING}`,
      [P(307, 'Blank-until')]: `${RECURRING}heartbeatUntil: ""\n`,
    };
    const category = P(308, 'Category');
    const ready = P(309, 'Ready');
    addPlans(f, [
      ...Object.entries({ ...flat, ...grouped }).map(([name, keys]) => [
        storePath('waiting-date', name),
        dateText(keys),
      ]),
      [storePath('waiting-date/country-x', category), dateText(RECURRING)],
      [storePath('ready', ready), dateText(RECURRING)],
    ]);
    const tipBefore = f.g('ls-remote', 'origin', PLANS_REF).trim();
    refreshPlanView(f.dir);
    for (const name of [RECUR, ...Object.keys(grouped)]) {
      assert.ok(viewedIn(f, 'waiting-date/recurring', name), name);
      assert.equal(viewedIn(f, 'waiting-date', name), false, name);
    }
    for (const name of [ONCE, ...Object.keys(flat)]) {
      assert.ok(viewedIn(f, 'waiting-date', name), name);
      assert.equal(viewedIn(f, 'waiting-date/recurring', name), false, name);
    }
    assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/waiting-date/alpha`)), false);
    assert.ok(viewedIn(f, 'waiting-date/country-x', category));
    assert.ok(viewedIn(f, 'ready', ready));
    const stored = readPlanSnapshot(f.dir).listPlans({ status: 'waiting-date' });
    assert.ok(stored.some((record) => record.path === storePath('waiting-date', RECUR)));
    assert.ok(stored.every((record) => !record.path.includes('/recurring/')));
    assert.equal(refreshPlanView(f.dir).written, 0);
    assert.equal(f.g('ls-remote', 'origin', PLANS_REF).trim(), tipBefore);
  } finally {
    f.cleanup();
  }
});

for (const mode of ['incremental', 'full']) {
  test(`plan 8642: a changed cadence key and a lane move relocate the viewed file and drop the emptied folder (${mode})`, () => {
    const f = recurringFixture();
    try {
      refreshPlanView(f.dir);
      const flat = storePath('waiting-date', RECUR);
      const step = (mutate) => {
        const r = planStoreWrite(f.dir, {
          message: 'step',
          tool: 'fixture',
          ...(mode === 'full' ? { refresh: false } : {}),
          mutate,
        });
        if (mode === 'full') refreshPlanView(f.dir);
        else assert.equal(r.refresh.incremental, true);
      };
      const rekey = (from, to) => step((r) => ({ [flat]: r.read(flat).replace(from, to) }));
      const only = (folder) => {
        for (const at of ['waiting-date', 'waiting-date/recurring', 'ready'])
          assert.equal(viewedIn(f, at, RECUR), at === folder, `${at} while in ${folder}`);
        assert.equal(
          existsSync(onDisk(f, `${PLANS_DIR}/waiting-date/recurring`)),
          folder === 'waiting-date/recurring',
        );
        assert.ok(viewedIn(f, 'waiting-date', ONCE));
      };
      only('waiting-date/recurring');
      rekey(RECURRING, '');
      only('waiting-date');
      rekey('stage:', `${RECURRING}stage:`);
      only('waiting-date/recurring');
      rekey(RECURRING, `${RECURRING}heartbeatUntil: "it opens"\n`);
      only('waiting-date');
      rekey('heartbeatUntil: "it opens"\n', '');
      only('waiting-date/recurring');
      step((r) => ({ [flat]: null, [storePath('ready', RECUR)]: r.read(flat) }));
      only('ready');
    } finally {
      f.cleanup();
    }
  });

  test(`plan 8642: a flat view from before the change moves to recurring/ on the next refresh (${mode})`, () => {
    const f = recurringFixture();
    try {
      refreshPlanView(f.dir);
      // Put the view back as the code before this plan left it: a flat file, flat provenance.
      const flat = storePath('waiting-date', RECUR);
      const grouped = storePath('waiting-date/recurring', RECUR);
      const provenance = join(f.dir, '.git', 'plan-view.json');
      const record = JSON.parse(readFileSync(provenance, 'utf8'));
      renameSync(onDisk(f, grouped), onDisk(f, flat));
      record.paths[flat] = record.paths[grouped];
      delete record.paths[grouped];
      writeFileSync(provenance, JSON.stringify(record));
      if (mode === 'full') refreshPlanView(f.dir);
      else {
        const r = planStoreWrite(f.dir, {
          message: 'unrelated',
          tool: 'fixture',
          mutate: (rd) => ({ [PLAN]: `${rd.read(PLAN)}x\n` }),
        });
        assert.equal(r.refresh.incremental, true);
      }
      assert.ok(existsSync(onDisk(f, grouped)));
      assert.equal(existsSync(onDisk(f, flat)), false, 'no flat copy is left');
    } finally {
      f.cleanup();
    }
  });
}

for (const kind of ['local', 'staged']) {
  test(`plan 8642: a ${kind} edit of a recurring/ file stops a refresh that would move it`, () => {
    const f = recurringFixture();
    try {
      refreshPlanView(f.dir);
      const flat = storePath('waiting-date', RECUR);
      const viewed = onDisk(f, storePath('waiting-date/recurring', RECUR));
      writeFileSync(viewed, 'Local edit\n');
      if (kind === 'staged') f.g('add', '-f', viewed);
      planStoreWrite(f.dir, {
        message: 'no cadence',
        tool: 'fixture',
        refresh: false,
        mutate: (r) => ({ [flat]: r.read(flat).replace(RECURRING, '') }),
      });
      assert.throws(
        () => refreshPlanView(f.dir),
        (e) => e.code === 'view-conflict' && e.message.includes(`waiting-date/recurring/${RECUR}`),
      );
      assert.equal(readFileSync(viewed, 'utf8'), 'Local edit\n');
      assert.equal(existsSync(onDisk(f, flat)), false, 'nothing is written');
    } finally {
      f.cleanup();
    }
  });
}

test('plan 8642: the numbered layout views a recurring plan in 8.waiting-date/recurring/', () => {
  const f = recurringFixture();
  try {
    setViewFolders(f, NUMBERED_LANES);
    refreshPlanView(f.dir);
    assert.ok(viewedIn(f, '8.waiting-date/recurring', RECUR));
    assert.ok(viewedIn(f, '8.waiting-date', ONCE));
    assert.equal(viewedIn(f, '8.waiting-date', RECUR), false);
    assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/waiting-date`)), false);
  } finally {
    f.cleanup();
  }
});

// plan 8969: in the generated view, a landed mail-request plan (`phase: mail-closeout`) directly in
// ready/ or waiting-operator/ sits in waiting-operator/mail-reply/; the plan store keeps its flat path.
const mailText = (keys = '') =>
  `---\n${keys}mailRequests: m1\nstage: specced\n---\n# T\n\n**Blocked-by:** the reply\n`;
const CLOSEOUT = 'phase: mail-closeout\n';
const MAIL_REPLY = 'waiting-operator/mail-reply';
const LANDED = P(401, 'Landed');
const DRAFTED = P(402, 'Drafted');
const UNLANDED = P(403, 'Unlanded');
const PARKED = P(404, 'Parked');
function mailFixture() {
  const f = fixture();
  imported(f);
  addPlans(f, [
    [storePath('ready', LANDED), mailText(CLOSEOUT)],
    [storePath('waiting-operator', DRAFTED), mailText(CLOSEOUT)],
    [storePath('ready', UNLANDED), mailText()],
    [storePath('waiting-operator', PARKED), epicText('alpha')],
  ]);
  return f;
}
const tip = (f) => f.g('ls-remote', 'origin', PLANS_REF).trim();
const storedPaths = (f) =>
  readPlanSnapshot(f.dir)
    .listPlans({ includeText: false })
    .map((record) => record.path)
    .sort();
const viewedAt = (f, name, folders) => folders.filter((folder) => viewedIn(f, folder, name));

test('plan 8969: a landed mail plan in either lane is viewed in mail-reply/, the store stays flat', () => {
  const f = mailFixture();
  try {
    const withEpic = P(405, 'Landed-epic');
    const nested = P(406, 'Nested');
    const working = P(407, 'Working');
    const blocked = P(408, 'Blocked');
    addPlans(f, [
      [storePath('ready', withEpic), mailText(`epic: alpha\n${CLOSEOUT}`)],
      [storePath('ready/country-x', nested), mailText(CLOSEOUT)],
      [storePath('in-progress', working), mailText(CLOSEOUT)],
      [storePath('waiting-blocked', blocked), mailText(CLOSEOUT)],
    ]);
    const tipBefore = tip(f);
    const pathsBefore = storedPaths(f);
    refreshPlanView(f.dir);
    const folders = [
      'ready',
      'ready/alpha',
      'ready/country-x',
      'ready/mail-reply',
      'waiting-operator',
      'waiting-operator/alpha',
      MAIL_REPLY,
      'in-progress',
      'waiting-blocked',
    ];
    for (const [name, folder] of [
      [LANDED, MAIL_REPLY],
      [DRAFTED, MAIL_REPLY],
      [withEpic, MAIL_REPLY],
      [UNLANDED, 'ready'],
      [PARKED, 'waiting-operator'],
      [nested, 'ready/country-x'],
      [working, 'in-progress'],
      [blocked, 'waiting-blocked'],
    ])
      assert.deepEqual(viewedAt(f, name, folders), [folder], name);
    const writes = [];
    const second = refreshPlanView(f.dir, {
      writeText: (p, t) => (writes.push(p), atomicWriteTextSync(p, t)),
    });
    assert.equal(second.written, 0);
    assert.deepEqual(writes, []);
    assert.equal(tip(f), tipBefore);
    assert.deepEqual(storedPaths(f), pathsBefore);
    assert.ok(pathsBefore.includes(storePath('ready', LANDED)));
    assert.ok(pathsBefore.every((path) => !path.includes('/mail-reply/')));
  } finally {
    f.cleanup();
  }
});

for (const mode of ['incremental', 'full']) {
  test(`plan 8969: the phase, a lane move and the archive relocate the viewed file and drop the emptied folder (${mode})`, () => {
    const f = mailFixture();
    try {
      refreshPlanView(f.dir);
      const step = (mutate) => {
        const r = planStoreWrite(f.dir, {
          message: 'step',
          tool: 'fixture',
          ...(mode === 'full' ? { refresh: false } : {}),
          mutate,
        });
        if (mode === 'full') refreshPlanView(f.dir);
        else assert.equal(r.refresh.incremental, true);
      };
      const only = (name, folder) =>
        assert.deepEqual(
          viewedAt(f, name, ['ready', 'waiting-operator', MAIL_REPLY, 'archive']),
          [folder],
          `${name} in ${folder}`,
        );
      const inReady = storePath('ready', LANDED);
      const inOperator = storePath('waiting-operator', LANDED);
      // Leave this plan alone in the folder, so that losing it empties the folder.
      const drafted = storePath('waiting-operator', DRAFTED);
      step((r) => ({ [drafted]: r.read(drafted).replace(CLOSEOUT, '') }));
      only(DRAFTED, 'waiting-operator');
      only(LANDED, MAIL_REPLY);
      step((r) => ({ [inReady]: r.read(inReady).replace(CLOSEOUT, '') }));
      only(LANDED, 'ready');
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/${MAIL_REPLY}`)), false);
      step((r) => ({ [inReady]: r.read(inReady).replace('stage:', `${CLOSEOUT}stage:`) }));
      only(LANDED, MAIL_REPLY);
      step((r) => ({ [inReady]: null, [inOperator]: r.read(inReady) }));
      only(LANDED, MAIL_REPLY);
      step((r) => ({ [inOperator]: null, [inReady]: r.read(inOperator) }));
      only(LANDED, MAIL_REPLY);
      step((r) => ({ [inReady]: null, [storePath('archive', LANDED)]: r.read(inReady) }));
      only(LANDED, 'archive');
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/${MAIL_REPLY}`)), false);
      assert.ok(viewedIn(f, 'waiting-operator', PARKED) && viewedIn(f, 'ready', UNLANDED));
    } finally {
      f.cleanup();
    }
  });

  test(`plan 8969: a view from before the change moves to mail-reply/ on the next refresh (${mode})`, () => {
    const f = mailFixture();
    try {
      const withEpic = P(405, 'Landed-epic');
      addPlans(f, [[storePath('ready', withEpic), mailText(`epic: alpha\n${CLOSEOUT}`)]]);
      refreshPlanView(f.dir);
      // Put the view back as the code before this plan left it: flat and epic paths.
      const provenance = join(f.dir, '.git', 'plan-view.json');
      const record = JSON.parse(readFileSync(provenance, 'utf8'));
      const before = [
        ['ready', LANDED],
        ['waiting-operator', DRAFTED],
        ['ready/alpha', withEpic],
      ].map(([folder, name]) => [storePath(folder, name), storePath(MAIL_REPLY, name)]);
      f.put(storePath('ready/alpha', 'notes.txt'), 'mine\n');
      for (const [was, now] of before) {
        renameSync(onDisk(f, now), onDisk(f, was));
        record.paths[was] = record.paths[now];
        delete record.paths[now];
      }
      writeFileSync(provenance, JSON.stringify(record));
      if (mode === 'full') refreshPlanView(f.dir);
      else {
        const r = planStoreWrite(f.dir, {
          message: 'unrelated',
          tool: 'fixture',
          mutate: (rd) => ({ [PLAN]: `${rd.read(PLAN)}x\n` }),
        });
        assert.equal(r.refresh.incremental, true);
      }
      for (const [was, now] of before) {
        assert.ok(existsSync(onDisk(f, now)), now);
        assert.equal(existsSync(onDisk(f, was)), false, was);
      }
      assert.ok(existsSync(onDisk(f, storePath('ready/alpha', 'notes.txt'))), 'foreign file stays');
    } finally {
      f.cleanup();
    }
  });
}

for (const kind of ['local', 'staged']) {
  test(`plan 8969: a ${kind} edit of a mail-reply/ file stops a refresh that would move it`, () => {
    const f = mailFixture();
    try {
      refreshPlanView(f.dir);
      const flat = storePath('ready', LANDED);
      const viewed = onDisk(f, storePath(MAIL_REPLY, LANDED));
      writeFileSync(viewed, 'Local edit\n');
      if (kind === 'staged') f.g('add', '-f', viewed);
      planStoreWrite(f.dir, {
        message: 'no phase',
        tool: 'fixture',
        refresh: false,
        mutate: (r) => ({ [flat]: r.read(flat).replace(CLOSEOUT, '') }),
      });
      assert.throws(
        () => refreshPlanView(f.dir),
        (e) => e.code === 'view-conflict' && e.message.includes(`${MAIL_REPLY}/${LANDED}`),
      );
      assert.equal(readFileSync(viewed, 'utf8'), 'Local edit\n');
      assert.equal(existsSync(onDisk(f, flat)), false, 'nothing is written');
    } finally {
      f.cleanup();
    }
  });
}

test('plan 8969: a mail-reply/ path another record already claims keeps its content', () => {
  // Two records share a file name only when both were imported before ids had to be unique.
  const f = fixture({
    [storePath('ready', LANDED)]: mailText(CLOSEOUT),
    [storePath(MAIL_REPLY, LANDED)]: `${epicText(undefined)}\nstored here\n`,
  });
  try {
    imported(f);
    refreshPlanView(f.dir);
    assert.match(readFileSync(onDisk(f, storePath(MAIL_REPLY, LANDED)), 'utf8'), /stored here/);
    assert.ok(viewedIn(f, 'ready', LANDED), 'the other record uses its flat path');
    assert.equal(refreshPlanView(f.dir).written, 0);
  } finally {
    f.cleanup();
  }
});

test('plan 8969: the numbered layout views both lanes in 6.waiting-operator/mail-reply/, and incremental moves follow', () => {
  const f = mailFixture();
  try {
    setViewFolders(f, NUMBERED_LANES);
    refreshPlanView(f.dir);
    const folders = ['4.ready', '4.ready/mail-reply', '6.waiting-operator', `6.${MAIL_REPLY}`];
    assert.deepEqual(viewedAt(f, LANDED, folders), [`6.${MAIL_REPLY}`]);
    assert.deepEqual(viewedAt(f, DRAFTED, folders), [`6.${MAIL_REPLY}`]);
    assert.deepEqual(viewedAt(f, UNLANDED, folders), ['4.ready']);
    assert.deepEqual(viewedAt(f, PARKED, folders), ['6.waiting-operator']);
    for (const lane of ['ready', 'waiting-operator'])
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/${lane}`)), false, lane);
    const inReady = storePath('ready', LANDED);
    const inOperator = storePath('waiting-operator', LANDED);
    const step = (mutate, name, folder) => {
      const r = planStoreWrite(f.dir, { message: 'step', tool: 'fixture', mutate });
      assert.equal(r.refresh.incremental, true);
      assert.deepEqual(viewedAt(f, name, [...folders, '10.archive']), [folder], name);
      assert.ok(storedPaths(f).every((path) => !path.includes('/mail-reply/')));
      const before = tip(f);
      assert.equal(refreshPlanView(f.dir).written, 0, 'a full refresh agrees');
      assert.equal(tip(f), before);
    };
    const drafted = storePath('waiting-operator', DRAFTED);
    const strip = (path) => (r) => ({ [path]: r.read(path).replace(CLOSEOUT, '') });
    step(strip(drafted), DRAFTED, '6.waiting-operator');
    step(strip(inReady), LANDED, '4.ready');
    assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/6.${MAIL_REPLY}`)), false);
    step(
      (r) => ({ [inReady]: r.read(inReady).replace('stage:', `${CLOSEOUT}stage:`) }),
      LANDED,
      `6.${MAIL_REPLY}`,
    );
    step((r) => ({ [inReady]: null, [inOperator]: r.read(inReady) }), LANDED, `6.${MAIL_REPLY}`);
    step(
      (r) => ({ [inOperator]: null, [storePath('archive', LANDED)]: r.read(inOperator) }),
      LANDED,
      '10.archive',
    );
    assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/6.${MAIL_REPLY}`)), false);
  } finally {
    f.cleanup();
  }
});

const MAIL_FOLDERS = [
  '4.ready',
  '4.ready/alpha',
  '4.ready/mail-reply',
  '6.waiting-operator',
  '6.waiting-operator/mail-reply',
  MAIL_FOLDER,
  '10.archive',
];
const onlyIn = (f, name, folder) =>
  assert.deepEqual(viewedAt(f, name, MAIL_FOLDERS), [folder], `${name} in ${folder}`);

for (const mode of ['incremental', 'full']) {
  test(`plan 9516: landed mail plans are viewed in 6.mail-reply/ only and every move follows (${mode})`, () => {
    const f = mailFixture();
    try {
      const withEpic = P(405, 'Landed-epic');
      addPlans(f, [[storePath('ready', withEpic), mailText(`epic: alpha\n${CLOSEOUT}`)]]);
      setMailLayout(f);
      refreshPlanView(f.dir);
      for (const name of [LANDED, DRAFTED, withEpic]) onlyIn(f, name, MAIL_FOLDER);
      onlyIn(f, UNLANDED, '4.ready');
      onlyIn(f, PARKED, '6.waiting-operator');
      assert.equal(refreshPlanView(f.dir).written, 0);
      const step = (mutate, name, folder) => {
        const r = planStoreWrite(f.dir, {
          message: 'step',
          tool: 'fixture',
          ...(mode === 'full' ? { refresh: false } : {}),
          mutate,
        });
        if (mode === 'full') refreshPlanView(f.dir);
        else assert.equal(r.refresh.incremental, true);
        onlyIn(f, name, folder);
        assert.ok(storedPaths(f).every((path) => !/mail-reply|\/\d+\./.test(path)));
        assert.equal(refreshPlanView(f.dir).written, 0, 'a full refresh agrees');
      };
      const inReady = storePath('ready', LANDED);
      const inOperator = storePath('waiting-operator', LANDED);
      const strip = (path) => (r) => ({ [path]: r.read(path).replace(CLOSEOUT, '') });
      const move = (from, to) => (r) => ({ [from]: null, [to]: r.read(from) });
      step(strip(storePath('waiting-operator', DRAFTED)), DRAFTED, '6.waiting-operator');
      step(strip(storePath('ready', withEpic)), withEpic, '4.ready/alpha');
      step(move(inReady, inOperator), LANDED, MAIL_FOLDER);
      step(move(inOperator, inReady), LANDED, MAIL_FOLDER);
      step(strip(inReady), LANDED, '4.ready');
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/${MAIL_FOLDER}`)), 'the emptied folder stays');
      step(
        (r) => ({ [inReady]: r.read(inReady).replace('stage:', `${CLOSEOUT}stage:`) }),
        LANDED,
        MAIL_FOLDER,
      );
      step(move(inReady, storePath('archive', LANDED)), LANDED, '10.archive');
      assert.ok(existsSync(onDisk(f, `${PLANS_DIR}/${MAIL_FOLDER}`)), 'the emptied folder stays');
    } finally {
      f.cleanup();
    }
  });
}

test('plan 9516: a view in the old numbered layout moves over with no copy left behind', () => {
  const f = mailFixture();
  try {
    const moved = [
      ['parked', P(411, 'Frozen'), '11.parked', '7.parked'],
      ['waiting-blocked', P(412, 'Blocked'), '7.waiting-blocked', '8.waiting-blocked'],
      ['waiting-date', P(413, 'Dated'), '8.waiting-date', '9.waiting-date'],
    ];
    addPlans(
      f,
      moved.map(([lane, name]) => [storePath(lane, name), epicText('none')]),
    );
    setViewFolders(f, NUMBERED_LANES);
    const { sha } = refreshPlanView(f.dir);
    onlyIn(f, LANDED, '6.waiting-operator/mail-reply');
    for (const [, name, was] of moved) assert.ok(viewedIn(f, was, name), was);
    const pathsBefore = storedPaths(f);

    setMailLayout(f);
    const migrated = refreshPlanView(f.dir, { baseSha: sha, changedPaths: [] });
    assert.equal(migrated.incremental, undefined, 'a changed layout redraws the whole view');
    onlyIn(f, LANDED, MAIL_FOLDER);
    onlyIn(f, DRAFTED, MAIL_FOLDER);
    for (const [, name, was, now] of moved) {
      assert.ok(viewedIn(f, now, name), now);
      assert.equal(viewedIn(f, was, name), false, was);
      assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/${was}`)), false, was);
    }
    assert.equal(existsSync(onDisk(f, `${PLANS_DIR}/6.waiting-operator/mail-reply`)), false);
    assert.equal(refreshPlanView(f.dir).written, 0);
    assert.deepEqual(storedPaths(f), pathsBefore);
  } finally {
    f.cleanup();
  }
});

test('plan 9516: a change of the mail reply name alone forces a full refresh', () => {
  const f = mailFixture();
  try {
    setViewFolders(f, MAIL_LANES);
    const { sha } = refreshPlanView(f.dir);
    onlyIn(f, LANDED, '6.waiting-operator/mail-reply');
    setMailLayout(f);
    const moved = refreshPlanView(f.dir, { baseSha: sha, changedPaths: [] });
    assert.equal(moved.incremental, undefined);
    onlyIn(f, LANDED, MAIL_FOLDER);
  } finally {
    f.cleanup();
  }
});

for (const kind of ['local', 'staged']) {
  test(`plan 9516: a ${kind} edit in 6.mail-reply/ stops the refresh before anything is written`, () => {
    const f = mailFixture();
    try {
      setMailLayout(f);
      refreshPlanView(f.dir);
      const flat = storePath('ready', LANDED);
      const viewed = onDisk(f, storePath(MAIL_FOLDER, LANDED));
      writeFileSync(viewed, 'Local edit\n');
      if (kind === 'staged') f.g('add', '-f', viewed);
      planStoreWrite(f.dir, {
        message: 'no phase',
        tool: 'fixture',
        refresh: false,
        mutate: (r) => ({ [flat]: r.read(flat).replace(CLOSEOUT, '') }),
      });
      assert.throws(
        () => refreshPlanView(f.dir),
        (e) => e.code === 'view-conflict' && e.message.includes(`${MAIL_FOLDER}/${LANDED}`),
      );
      assert.equal(readFileSync(viewed, 'utf8'), 'Local edit\n');
      assert.equal(viewedIn(f, '4.ready', LANDED), false, 'nothing is written');
    } finally {
      f.cleanup();
    }
  });
}

test('plan 9516: a staged stray file in 6.mail-reply/ stops the refresh', () => {
  const f = mailFixture();
  try {
    setMailLayout(f);
    refreshPlanView(f.dir);
    const stray = storePath(MAIL_FOLDER, '9999-Coord-stray.md');
    f.put(stray, 'stray\n');
    f.g('add', '-f', stray);
    assert.throws(
      () => refreshPlanView(f.dir),
      (e) => e.code === 'view-conflict' && e.conflicts.includes(stray),
    );
  } finally {
    f.cleanup();
  }
});

for (const [name, viewFolders] of [
  ['a/b', MAIL_LANES],
  ['..', MAIL_LANES],
  ['x.', MAIL_LANES],
  ['', MAIL_LANES],
  [6, MAIL_LANES],
  [null, MAIL_LANES],
  ['4.ready', MAIL_LANES],
  ['ready', MAIL_LANES],
  ['1.epics', MAIL_LANES],
  // A tracked folder is refused without any numbered lane too.
  ['1.epics', undefined],
]) {
  test(`plan 9516: view-config refuses mailReplyFolder=${JSON.stringify(name)}${viewFolders ? '' : ' without viewFolders'}`, () => {
    const f = fixture({ [`${PLANS_DIR}/1.epics/alpha.md`]: '# Epic\n' });
    try {
      imported(f);
      setViewFolders(f, viewFolders, [], { mailReplyFolder: name });
      assert.throws(
        () => refreshPlanView(f.dir),
        (err) => err.code === 'view-config' && err.message.includes('mailReplyFolder'),
      );
      assert.equal(existsSync(onDisk(f, '.git/plan-view.json')), false);
    } finally {
      f.cleanup();
    }
  });
}

test('plan 9516: a file in 6.mail-reply/ is fenced on publish and named by the drift check', () => {
  const f = fixture();
  const path = storePath(MAIL_FOLDER, '9999-Coord-x.md');
  try {
    imported(f);
    setViewFolders(f, MAIL_LANES, [], {
      mailReplyFolder: MAIL_FOLDER,
      authority: 'coord/plans',
    });
    const fence = frozenProjectionFilter({
      exists: () => false,
      read: (p) => (p === 'coord.config.json' ? readFileSync(onDisk(f, p), 'utf8') : null),
    });
    assert.equal(fence(path), true);
    assert.equal(fence(storePath('1.epics', 'alpha.md')), false);
    readPlanSnapshot(f.dir);
    f.put(path, '# Stray projection\n');
    f.g('add', '-f', path);
    f.g('commit', '-qm', 'track a mail reply projection');
    f.g('push', '-q', 'origin', 'master');
    assert.throws(
      () => readPlanSnapshot(f.dir),
      (err) => err.code === 'legacy-authority-drift' && err.changedPaths.includes(path),
    );
  } finally {
    f.cleanup();
  }
});

test('a draft appears in 3.drafts until it moves to 3.pending-approval', (t) => {
  const f = epicFixture();
  t.after(() => f.cleanup());
  setViewFolders(f, { ...NUMBERED_LANES, drafts: '3.drafts' });
  const name = '225-Other-open.md';
  const draft = storePath('drafts', name);
  const pending = storePath('pending-approval', name);
  addPlans(f, [[draft, '---\nstage: stub\n---\n# Open\n']]);
  refreshPlanView(f.dir);
  const visible = (lane) => existsSync(onDisk(f, storePath(lane, name)));
  assert.ok(visible('3.drafts'));
  planStoreWrite(f.dir, {
    message: 'settled',
    tool: 'fixture',
    mutate: (reader) => ({ [draft]: null, [pending]: reader.read(draft) }),
  });
  assert.equal(visible('3.drafts'), false);
  assert.ok(visible('3.pending-approval'));
});
