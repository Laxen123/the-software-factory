// New module's name-pair: authoritative projection needs real independent Git refs.
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';
import {
  importPlanStore,
  updatePlanStoreManifest,
  readPlanSnapshot,
  planStoreWrite,
  currentPlanIo,
} from './plan-store-ref.mjs';
import {
  readBoardView,
  boardViewIo,
  mutateBoardMetadata,
  validationPlanIo,
  readIntentClaims,
} from './board-view.mjs';
import { planEntries } from './plan-reader-io.mjs';
import { isShippedArchiveContent } from './blocked-by-lib.mjs';
import { assertBoardInvariants } from './board-write-gate.mjs';
import { annotateBatch } from './batches-view.mjs';
import { buildClaimMessage } from './claim-plan-lib.mjs';
import { claimRef } from './coord-refs.mjs';
import { initialQueueDoc, enqueueEntry, renderQueue } from './landing-queue-lib.mjs';
import { publishToRef } from './coord-git.mjs';
import { QUEUE_REF, QUEUE_DOC_NAME } from './landing-queue-ref.mjs';
import { setRowState, updateRow } from './board-lib.mjs';

process.env.COORD_SESSION_ID = 'fixture-owner';
const temp = trackedMkdtempSync();
const boardPath = 'docs/handoff/board.md';
const path = (id, folder = 'in-progress') => `docs/superpowers/plans/${folder}/${id}-Test-One.md`;
const original =
  '---\nstage: specced\nlane: fast\n---\n# One\n\n**Status:** 📋 READY — historical source.\n**Previous status:** historical note\n\nBody stays.\n';
function fixture(setup = () => {}) {
  const root = temp(join(tmpdir(), 'board-view-'));
  const dir = join(root, 'main');
  const origin = join(root, 'origin.git');
  const run = (...args) =>
    execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HUSKY: '0' },
    });
  run('init', '--bare', '-q', origin);
  run('init', '-q', '-b', 'master', dir);
  const g = (...args) => run('-C', dir, ...args);
  g('config', 'user.name', 'Fixture');
  g('config', 'user.email', 'fixture@example.invalid');
  const put = (p, s) => {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), s);
  };
  put(
    'coord.config.json',
    JSON.stringify({
      handoffDir: 'docs/handoff',
      planStore: { plansRoot: 'docs/superpowers/plans' },
    }),
  );
  for (const id of ['001', '002', '004', '005', '006']) put(path(id), original);
  put(path('003', 'archive'), original);
  const row = (id, state, extra = '') =>
    `| ${id}-Test-One | pending | ${state} | \`in-progress/${id}-Test-One.md\` · host=\`host-a\` ${extra} | 2026-10-28 | resume ${id} |`;
  put(
    boardPath,
    [
      '<!-- BOARD-START -->',
      '| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |',
      '|---|---|---|---|---|---|',
      row('001', '⏸ PAUSED'),
      row('002', '🔄 ACTIVE'),
      row('003', '🔄 ACTIVE'),
      row('004', '🟢 LANDING', 'batch=`batch-one`'),
      row('006', '⏸ PAUSED'),
      '<!-- BOARD-END -->',
    ].join('\n'),
  );
  setup(put);
  g('add', '.');
  g('commit', '-qm', 'source');
  g('remote', 'add', 'origin', origin);
  g('push', '-qu', 'origin', 'master');
  importPlanStore(dir, { ready: true });
  updatePlanStoreManifest(dir, { ready: true, phase2Complete: true, evidence: { fixture: true } });
  const claim = (
    id,
    {
      host = 'host-a',
      owner = 'fixture-owner',
      released = false,
      iso = '2026-10-28T00:00:00Z',
    } = {},
  ) => {
    let message = buildClaimMessage({
      planId: id,
      sessionUuid: owner,
      host,
      iso,
    });
    if (released) message = message.replace('claim plan=', 'claim RELEASED plan=');
    const tree = g('mktree').trim();
    const sha = g('commit-tree', tree, '-m', message).trim();
    g('update-ref', claimRef(id), sha);
    g('push', '-q', '--force', 'origin', claimRef(id));
    return sha;
  };
  const queue = (entries) =>
    publishToRef({
      repoDir: dir,
      ref: QUEUE_REF.slice('refs/heads/'.length),
      message: 'fixture queue',
      tool: 'fixture',
      preserveFormatting: true,
      mutate: () => ({ [QUEUE_DOC_NAME]: entries }),
    });
  return { root, dir, g, put, claim, queue };
}

test('projection ignores stale tracked board, honors foreign claims, pause, release, missing metadata and archive', () => {
  const f = fixture();
  try {
    for (const id of ['001', '003', '004', '005']) f.claim(id);
    f.claim('006', { host: 'other-host', owner: 'other-session' });
    f.put(boardPath, 'deliberately stale local table');
    const io = currentPlanIo(f.dir);
    const text = io.read(boardPath);
    assert.match(text, /001-Test-One \| pending \| ⏸ PAUSED/);
    assert.match(text, /002-Test-One \| pending \| ⚠ UNCLAIMED/);
    assert.match(text, /003-Test-One \| pending \| ✅ COMPLETED.*archive\/003-Test-One.md/);
    assert.match(text, /004-Test-One \| pending \| 🟢 LANDING/);
    assert.match(text, /005-Test-One \| `PENDING` \| 🔄 ACTIVE/);
    assert.match(text, /006-Test-One \| pending \| ⏸ PAUSED.*host=`other-host`/);
    assert.match(io.read(path('001')), /Status:\*\* ⏸ PAUSED/);
    assert.match(io.read(path('002')), /Status:\*\* ⚠ UNCLAIMED/);
    assert.equal(io.read(path('003', 'archive')), original);
    f.claim('001', { released: true });
    assert.match(currentPlanIo(f.dir).read(path('001')), /Status:\*\* ⚠ UNCLAIMED/);
    // Existing facade keeps its pinned observations, even after a release.
    assert.match(io.read(path('001')), /Status:\*\* ⏸ PAUSED/);
    assert.equal(readPlanSnapshot(f.dir).readPlan('001').text, original);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('fresh-base metadata replay imports siblings, preserves identity, and cannot turn a queue head into LANDING', () => {
  const f = fixture();
  try {
    f.claim('001');
    mutateBoardMetadata(
      f.dir,
      (text) => updateRow(text, '001-Test-One', { resume: 'new resume' }),
      { tool: 'fixture', message: 'metadata' },
    );
    const one = readPlanSnapshot(f.dir);
    assert.doesNotMatch(one.io.read(boardPath), /intent-claim:/);
    assert.equal(one.boardSessions['004-Test-One'].landing, true);
    const before = one.boardSessions['002-Test-One'];
    mutateBoardMetadata(f.dir, (text) => setRowState(text, '001-Test-One', '🔄 ACTIVE'), {
      tool: 'fixture',
      message: 'active',
    });
    assert.deepEqual(readPlanSnapshot(f.dir).boardSessions['002-Test-One'], before);
    f.claim('001', { owner: 'other-session' });
    assert.match(currentPlanIo(f.dir).read(path('001')), /Status:\*\* 🔄 IN PROGRESS/);
    const doc = enqueueEntry([], {
      slug: '001-Test-One',
      lane: 'free',
      session: '1',
      host: 'host-a',
      enqueuedIso: '2026-10-28T00:00:00Z',
      heartbeatIso: '2026-10-28T00:00:00Z',
    });
    f.queue(renderQueue(initialQueueDoc(), doc, []));
    assert.doesNotMatch(currentPlanIo(f.dir).read(path('001')), /Status:\*\* 🟢 LANDING/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('archive writes persist archival Status and lane; retries are no-ops', () => {
  const f = fixture();
  try {
    const target = path('002', 'archive');
    const move = () =>
      planStoreWrite(f.dir, {
        refresh: false,
        message: 'move',
        tool: 'fixture',
        mutate(reader) {
          if (reader.read(path('002')) === null) return {};
          return {
            [path('002')]: null,
            [target]: original.replace(
              '📋 READY — historical source.',
              '✅ COMPLETED — newly rewritten.',
            ),
          };
        },
      });
    move();
    const snap = readPlanSnapshot(f.dir);
    assert.equal(
      snap.readPlan('002').text,
      original.replace('📋 READY — historical source.', '✅ COMPLETED — newly rewritten.'),
    );
    assert.equal(snap.readPlan('002').metadata.lane, 'fast');
    assert.match(currentPlanIo(f.dir).read(target), /Status:\*\* ✅ COMPLETED/);
    assert.equal(move().noop, true);
    assert.equal(readPlanSnapshot(f.dir).sha, snap.sha);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('ref faults never report a free owner or an empty queue', () => {
  const f = fixture();
  try {
    const snap = readPlanSnapshot(f.dir);
    f.g('remote', 'set-url', 'origin', join(f.root, 'missing.git'));
    assert.throws(() => readBoardView(f.dir, { snapshot: snap }), /fetch|repository|remote/);
    assert.throws(
      () => readBoardView(f.dir, { snapshot: snap, claims: new Map() }),
      /queue authority/,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('queue status exposes a claim projection fault even when the queue fetch succeeds', () => {
  const f = fixture();
  try {
    f.claim('001');
    const bad = f.g('commit-tree', f.g('mktree').trim(), '-m', 'unreadable claim payload').trim();
    f.g('update-ref', claimRef('001'), bad);
    f.g('push', '-q', '--force', 'origin', claimRef('001'));
    const script = fileURLToPath(new URL('./landing-queue.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, 'status', '--json'], {
      cwd: f.dir,
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '0' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).readFault, /unreadable claim/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('every board CLI mode uses authority and preserves strict sentinel and absence contracts', () => {
  const f = fixture();
  const script = fileURLToPath(new URL('./board.mjs', import.meta.url));
  const call = (...args) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: f.dir,
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '0' },
    });
  try {
    f.claim('001');
    f.claim('004');
    f.put(boardPath, 'stale tracked view');
    assert.equal(call('list').status, 0);
    assert.match(call('get', '001-Test-One').stdout, /⏸ PAUSED/);
    assert.equal(call('get', 'missing').status, 1);
    assert.equal(call('landing-held', '--strict').status, 0);
    assert.equal(call('landing-age', '004-Test-One').stdout.trim(), 'unknown');
    const claimed = call(
      'claim',
      '001-Test-One',
      '--state',
      'ACTIVE',
      '--plan-claim',
      '`in-progress/001-Test-One.md` · host=`host-a`',
    );
    assert.equal(claimed.status, 0, claimed.stderr);
    assert.equal(call('update', '001-Test-One', '--resume', 'continue here').status, 0);
    assert.match(call('get', '001-Test-One').stdout, /continue here/);
    assert.equal(
      call('set-state', '001-Test-One', 'LANDING', '--landing-at', '2026-10-28T00:00:00Z').status,
      0,
    );
    assert.match(call('landing-age', '001-Test-One').stdout, /^\d+\s*$/);
    assert.equal(call('set-state', '001-Test-One', 'PAUSED').status, 0);
    assert.equal(call('landing-age', '001-Test-One').status, 1);
    assert.equal(call('set-state', 'missing', 'LANDING').status, 2);
    assert.equal(call('remove', '004-Test-One').status, 0);
    assert.equal(call('remove', '004-Test-One').status, 0);
    const free = call('landing-held', '--strict');
    assert.equal(free.status, 1);
    assert.equal(free.stdout.trim(), 'LANDING_HELD=no');
    f.g('remote', 'set-url', 'origin', join(f.root, 'missing.git'));
    const failed = call('landing-held', '--strict');
    assert.equal(failed.status, 2);
    assert.doesNotMatch(failed.stdout, /LANDING_HELD=no/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('adopted branches use the same pinned queue merge signal; a later queue read cannot rewrite an existing view', () => {
  const f = fixture();
  try {
    f.claim('005');
    planStoreWrite(f.dir, {
      tool: 'fixture',
      message: 'adopt branch',
      refresh: false,
      mutate: (reader) => ({
        [path('005')]: reader
          .read(path('005'))
          .replace('lane: fast', 'lane: fast\nadoptBranch: worktree-adopted-five'),
      }),
    });
    f.queue(
      renderQueue(
        initialQueueDoc(),
        [
          {
            slug: 'adopted-five',
            lane: 'free',
            session: '1',
            host: 'host-a',
            enqueuedIso: '2026-10-28T00:00:00Z',
            heartbeatIso: '2026-10-28T00:00:00Z',
            state: 'IN_LAND',
          },
        ],
        [],
      ),
    );
    const io = currentPlanIo(f.dir);
    assert.match(io.read(boardPath), /adopted-five \| `PENDING` \| 🟢 LANDING/);
    assert.match(io.read(path('005')), /Status:\*\* 🟢 LANDING/);
    assert.ok(io.boardView().sources.queue);
    f.queue(initialQueueDoc());
    assert.match(io.read(path('005')), /Status:\*\* 🟢 LANDING/);
    assert.match(currentPlanIo(f.dir).read(path('005')), /Status:\*\* 🔄 IN PROGRESS/);
    f.queue('# malformed queue');
    assert.throws(() => currentPlanIo(f.dir).read(boardPath), /queue authority/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a ready batch member with a live claim is refused, and release makes the same view claimable', () => {
  const f = fixture();
  try {
    planStoreWrite(f.dir, {
      refresh: false,
      tool: 'fixture',
      message: 'ready member',
      mutate: (reader) => ({
        [path('002')]: null,
        [path('002', 'ready')]: reader.read(path('002')),
      }),
    });
    f.claim('002');
    const batch = { slug: 'batch-claim-race', members: ['002'], theme: 'Fixture' };
    const held = annotateBatch(f.dir, batch, [], { io: currentPlanIo(f.dir) });
    assert.match(held.batchRefusal, /claimed members: 002/);
    f.claim('002', { released: true });
    assert.equal(annotateBatch(f.dir, batch, [], { io: currentPlanIo(f.dir) }).batchRefusal, null);
    f.queue('# malformed queue');
    assert.throws(
      () => annotateBatch(f.dir, batch, [], { io: currentPlanIo(f.dir) }),
      /queue authority/,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('transitional guards validate current lifecycle without rewriting the stored historical Status', () => {
  const f = fixture();
  try {
    const dest = path('002', 'pending-approval');
    planStoreWrite(f.dir, {
      refresh: false,
      tool: 'fixture',
      message: 'respec',
      mutate: (reader) => ({
        [path('002')]: null,
        [dest]: reader.read(path('002')).replace('stage: specced', 'stage: stub'),
      }),
    });
    const snapshot = readPlanSnapshot(f.dir);
    assert.match(snapshot.io.read(dest), /Status:\*\* 📋 READY — historical source/);
    const pending = validationPlanIo(snapshot.io, {
      [dest]: snapshot.io.read(dest) + '\nEdit after respec.\n',
    });
    assert.doesNotThrow(() => assertBoardInvariants(pending, [dest], { tool: 'edit-plan' }));
    assert.match(pending.read(dest), /Status:\*\* 📋 PENDING-APPROVAL/);
    assert.match(readPlanSnapshot(f.dir).io.read(dest), /Status:\*\* 📋 READY — historical source/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('move CLI persists archival Status without replacing the policy lane', () => {
  const f = fixture();
  try {
    const script = fileURLToPath(new URL('./move-plan.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [script, '002', 'archive'], {
      cwd: f.dir,
      encoding: 'utf8',
      env: { ...process.env, HUSKY: '0' },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const record = readPlanSnapshot(f.dir).readPlan('002');
    assert.equal(record.statusFolder, 'archive');
    assert.equal(record.metadata.lane, 'fast');
    assert.match(record.text, /Status:\*\* ✅ COMPLETED — archived .* \(move-plan\)\./);
    assert.equal(currentPlanIo(f.dir).read(record.path), record.text);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('303cfc: distinct historical records retain their own references', () => {
  const f = fixture((put) => {
    put('docs/superpowers/plans/archive/001-Other.md', original);
    put(
      boardPath,
      '<!-- BOARD-START -->\n| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |\n|---|---|---|---|---|---|\n| history | pending | active | `in-progress/001-Test-One.md` and `archive/001-Other.md` | now | resume |\n<!-- BOARD-END -->',
    );
  });
  try {
    const text = readBoardView(f.dir).content;
    assert.match(text, /`in-progress\/001-Test-One.md` and `archive\/001-Other.md`/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('7218a4 bb0270: merge-window host comparison normalizes case and domain', () => {
  const f = fixture();
  try {
    f.claim('002', { host: 'HOST-A.local' });
    f.queue(
      renderQueue(
        initialQueueDoc(),
        [
          {
            slug: '002-Test-One',
            lane: 'free',
            session: '1',
            host: 'host-a',
            enqueuedIso: '2026-10-28T00:00:00Z',
            heartbeatIso: '2026-10-28T00:00:00Z',
            state: 'IN_LAND',
          },
        ],
        [],
      ),
    );
    assert.match(currentPlanIo(f.dir).read(path('002')), /Status:\*\* 🟢 LANDING/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('d073d2: bare references resolve without a numeric worktree slug', () => {
  const f = fixture((put) =>
    put(
      boardPath,
      '<!-- BOARD-START -->\n| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |\n|---|---|---|---|---|---|\n| historical | pending | active | `003-Test-One.md` | now | resume |\n<!-- BOARD-END -->',
    ),
  );
  try {
    assert.match(
      readBoardView(f.dir).content,
      /historical \| pending \| ✅ COMPLETED \| `archive\/003-Test-One.md`/,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a87df0: stale basename rewrites through a unique plan id', () => {
  const f = fixture((put) =>
    put(
      boardPath,
      '<!-- BOARD-START -->\n| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |\n|---|---|---|---|---|---|\n| history | pending | active | `in-progress/003-Old-Name.md` | now | resume |\n<!-- BOARD-END -->',
    ),
  );
  try {
    assert.match(readBoardView(f.dir).content, /`archive\/003-Test-One.md`/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a87df0: dated basename is not a numeric plan id', () => {
  const f = fixture((put) => {
    put(path('2026', 'archive'), original);
    put(
      boardPath,
      '<!-- BOARD-START -->\n| Worktree | Branch tip | State | Plan / claim | Last touched | Resume |\n|---|---|---|---|---|---|\n| history | pending | legacy | `in-progress/2026-10-28-x.md` | now | resume |\n<!-- BOARD-END -->',
    );
  });
  try {
    assert.match(
      readBoardView(f.dir).content,
      /history \| pending \| legacy \| `in-progress\/2026-10-28-x.md`/,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const [label, state] of [
  ['PAUSED', '⏸ PAUSED'],
  ['LANDING', '🟢 LANDING'],
]) {
  test(`claim intent: ${label} survives sibling writes and projects takeover safely`, () => {
    const f = fixture();
    const stamp = () => {
      const intentClaims = readIntentClaims(f.dir);
      return mutateBoardMetadata(
        f.dir,
        (text) => setRowState(text, '001-Test-One', state, { intentClaims }),
        {
          tool: 'fixture',
          message: 'state intent',
        },
      );
    };
    try {
      f.claim('001');
      stamp();
      const before = readPlanSnapshot(f.dir).io.read(boardPath);
      if (label === 'PAUSED') assert.match(before, /<!-- intent-claim:001=[a-f0-9]+ -->/);
      else assert.doesNotMatch(before, /intent-claim:/);
      assert.match(currentPlanIo(f.dir).read(path('001')), new RegExp(label));
      mutateBoardMetadata(f.dir, (text) => updateRow(text, '002-Test-One', { resume: 'sibling' }), {
        tool: 'fixture',
        message: 'sibling',
      });
      assert.equal(
        readPlanSnapshot(f.dir)
          .io.read(boardPath)
          .split('\n')
          .find((l) => l.startsWith('| 001-')),
        before.split('\n').find((l) => l.startsWith('| 001-')),
      );
      f.claim('001', { owner: 'takeover', iso: '2026-10-27T02:00:00Z' });
      assert.match(
        currentPlanIo(f.dir).read(path('001')),
        label === 'LANDING' ? /Status:\*\* 🟢 LANDING/ : /Status:\*\* 🔄 IN PROGRESS/,
      );
      stamp();
      assert.match(currentPlanIo(f.dir).read(path('001')), new RegExp(label));
      mutateBoardMetadata(f.dir, (text) => setRowState(text, '001-Test-One', '🔄 ACTIVE'), {
        tool: 'fixture',
        message: 'active',
      });
      assert.doesNotMatch(readPlanSnapshot(f.dir).io.read(boardPath), /intent-claim:/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test('markerless legacy pause survives a foreign holder and sibling write', () => {
  const f = fixture();
  try {
    f.claim('001', { host: 'foreign-host', owner: 'foreign' });
    mutateBoardMetadata(f.dir, (text) => updateRow(text, '002-Test-One', { resume: 'sibling' }), {
      tool: 'fixture',
      message: 'sibling',
    });
    assert.match(currentPlanIo(f.dir).read(path('001')), /Status:\*\* ⏸ PAUSED/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('S8: batch PAUSED requires every live member commit; release cannot pass intent to a takeover', () => {
  const f = fixture((put) =>
    put(
      boardPath,
      '<!-- BOARD-START -->\n| Worktree | Tip | State | Plan | Touched | Resume |\n|---|---|---|---|---|---|\n| batch-test | tip | 🔄 ACTIVE | `in-progress/001-Test-One.md` `in-progress/002-Test-One.md` | today | resume |\n<!-- BOARD-END -->',
    ),
  );
  try {
    f.claim('001');
    f.claim('002');
    const intentClaims = readIntentClaims(f.dir);
    const pause = (text) => setRowState(text, 'batch-test', '⏸ PAUSED', { intentClaims });
    mutateBoardMetadata(f.dir, pause, { tool: 'fixture', message: 'pause batch' });
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| ⏸ PAUSED/);
    f.claim('002', { owner: 'takeover', iso: '2020-01-01T00:00:00Z' });
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| 🔄 ACTIVE/);
    // Replay the exact transform against a fresh board: it must retain the old sha.
    mutateBoardMetadata(
      f.dir,
      (text) => pause(updateRow(text, 'batch-test', { resume: 'fresh base' })),
      { tool: 'fixture', message: 'retry' },
    );
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| 🔄 ACTIVE/);
    f.claim('001', { released: true });
    f.claim('002', { released: true });
    const released = readIntentClaims(f.dir);
    assert.equal(released.size, 0);
    mutateBoardMetadata(
      f.dir,
      (text) => setRowState(text, 'batch-test', '⏸ PAUSED', { intentClaims: released }),
      { tool: 'fixture', message: 'released pause' },
    );
    assert.match(readPlanSnapshot(f.dir).io.read(boardPath), /intent-claim:001=none,002=none/);
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| ⚠ UNCLAIMED/);
    mutateBoardMetadata(f.dir, (text) => setRowState(text, 'batch-test', '🟢 LANDING'), {
      tool: 'fixture',
      message: 'landing without owner',
    });
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| 🟢 LANDING/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const mode of ['absent', 'released', 'fault']) {
  test(`F1: PAUSED with ${mode} claims cannot become a legacy pause`, () => {
    const f = fixture();
    try {
      if (mode === 'released') f.claim('001', { released: true });
      if (mode === 'fault') f.g('remote', 'set-url', 'origin', join(f.root, 'missing.git'));
      const intentClaims = readIntentClaims(f.dir);
      if (mode === 'fault') f.g('remote', 'set-url', 'origin', join(f.root, 'origin.git'));
      mutateBoardMetadata(
        f.dir,
        (text) => setRowState(text, '001-Test-One', '⏸ PAUSED', { intentClaims }),
        { tool: 'fixture', message: 'pause without observed owner' },
      );
      assert.match(
        readPlanSnapshot(f.dir).io.read(boardPath),
        mode === 'fault' ? /<!-- intent-claim:\? -->/ : /<!-- intent-claim:001=none -->/,
      );
      f.claim('001', { owner: 'later-owner' });
      assert.match(
        readBoardView(f.dir).renderPlan(readPlanSnapshot(f.dir).readPlan('001')),
        /Status:\*\* 🔄 IN PROGRESS/,
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

for (const prefix of ['worktree-', 'claude/drain-']) {
  test(`F2: ${prefix} adoption has an addressable slug and matches a queue signal`, () => {
    const f = fixture();
    try {
      f.claim('005');
      planStoreWrite(f.dir, {
        tool: 'fixture',
        message: 'adopt',
        refresh: false,
        mutate: (reader) => ({
          [path('005')]: reader
            .read(path('005'))
            .replace('lane: fast', `lane: fast\nadoptBranch: ${prefix}adopted-five`),
        }),
      });
      const script = fileURLToPath(new URL('./board.mjs', import.meta.url));
      const get = spawnSync(process.execPath, [script, 'get', 'adopted-five'], {
        cwd: f.dir,
        encoding: 'utf8',
        env: { ...process.env, HUSKY: '0' },
      });
      assert.equal(get.status, 0, get.stderr);
      f.queue(
        renderQueue(
          initialQueueDoc(),
          [
            {
              slug: 'adopted-five',
              lane: 'free',
              session: '1',
              host: 'host-a',
              enqueuedIso: '2026-10-28T00:00:00Z',
              heartbeatIso: '2026-10-28T00:00:00Z',
              state: 'IN_LAND',
            },
          ],
          [],
        ),
      );
      assert.match(readBoardView(f.dir).content, /adopted-five \| `PENDING` \| 🟢 LANDING/);
      // Also exercise queue matching when an existing metadata row has another slug.
      mutateBoardMetadata(
        f.dir,
        (text) =>
          text
            .replace('006-Test-One |', '005-Test-One |')
            .replace('in-progress/006-Test-One.md', 'in-progress/005-Test-One.md'),
        { tool: 'fixture', message: 'existing metadata' },
      );
      assert.match(readBoardView(f.dir).content, /005-Test-One \| pending \| 🟢 LANDING/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

for (const batch of [false, true]) {
  test(`F3: ownerless ${batch ? 'batch' : 'row'} IN_LAND fails closed as LANDING`, () => {
    const f = fixture();
    try {
      if (batch)
        mutateBoardMetadata(
          f.dir,
          (text) =>
            updateRow(text, '002-Test-One', {
              planClaim: '`in-progress/002-Test-One.md` batch=`batch-test`',
            }),
          { tool: 'fixture', message: 'batch metadata' },
        );
      const entry = {
        slug: batch ? 'batch-test' : '002-Test-One',
        lane: 'free',
        session: '1',
        host: 'host-a',
        enqueuedIso: '2026-10-28T00:00:00Z',
        heartbeatIso: '2026-10-28T00:00:00Z',
      };
      f.queue(renderQueue(initialQueueDoc(), [entry], []));
      assert.match(readBoardView(f.dir).content, /002-Test-One \| pending \| ⚠ UNCLAIMED/);
      f.queue(
        renderQueue(
          initialQueueDoc(),
          [...(batch ? [{ ...entry, slug: '002-Test-One' }] : []), { ...entry, state: 'IN_LAND' }],
          [],
        ),
      );
      assert.match(readBoardView(f.dir).content, /002-Test-One \| pending \| 🟢 LANDING/);
      f.claim('002', { host: 'other-host' });
      assert.match(readBoardView(f.dir).content, /002-Test-One \| pending \| 🔄 ACTIVE/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test('F4: a production legacy claim body remains held with null metadata', () => {
  const f = fixture();
  try {
    const sha = f.g('commit-tree', f.g('mktree').trim(), '-m', 'claim plan=002').trim();
    f.g('update-ref', claimRef('002'), sha);
    f.g('push', '-q', 'origin', claimRef('002'));
    const view = readBoardView(f.dir);
    assert.deepEqual(
      [
        view.claims.get('002').sha,
        view.claims.get('002').released,
        view.claims.get('002').host,
        view.claims.get('002').iso,
        view.claims.get('002').sessionUuid,
      ],
      [sha, false, null, null, null],
    );
    assert.match(view.content, /002-Test-One \| pending \| 🔄 ACTIVE.*host=`\?`/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('F5 R3-1: lifecycle reads render without queue authority; in-progress body stays readable', () => {
  const f = fixture();
  try {
    f.queue('# malformed queue');
    const io = currentPlanIo(f.dir);
    assert.equal(io.read(path('003', 'archive')), original);
    assert.equal(
      io.read(path('001')),
      original.replace('📋 READY — historical source.', '⚠ STATUS UNAVAILABLE'),
    );
    assert.throws(() => io.boardView(), /queue authority/);
    assert.throws(() => io.read(boardPath), /queue authority/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const folder of ['ready', 'waiting-operator']) {
  test(`R3-1: ${folder} renders lifecycle despite unavailable queue`, () => {
    const f = fixture((put) => put(path('007', folder), original));
    try {
      f.queue('# malformed queue');
      const text = currentPlanIo(f.dir).read(path('007', folder));
      assert.match(
        text,
        folder === 'ready' ? /Status:\*\* 📋 READY/ : /Status:\*\* ⏸ WAITING-OPERATOR/,
      );
      assert.doesNotMatch(text, /historical source/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test('archive consumer receives stored Status through planEntries', () => {
  const f = fixture();
  try {
    const entries = planEntries(currentPlanIo(f.dir), 'docs/superpowers/plans/archive');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].content, original);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const slug of ['batch-members', '2026-05-17-x']) {
  test(`R3-2 R3-3: ${slug} invalidates PAUSED after membership changes`, () => {
    const f = fixture((put) =>
      put(
        boardPath,
        '<!-- BOARD-START -->\n| Worktree | Tip | State | Plan | Touched | Resume |\n|---|---|---|---|---|---|\n' +
          `| ${slug} | tip | 🔄 ACTIVE | \`in-progress/001-Test-One.md\` | today | resume |\n<!-- BOARD-END -->`,
      ),
    );
    try {
      f.claim('001');
      f.claim('002');
      const intentClaims = readIntentClaims(f.dir);
      mutateBoardMetadata(f.dir, (text) => setRowState(text, slug, '⏸ PAUSED', { intentClaims }), {
        tool: 'fixture',
        message: 'pause',
      });
      assert.match(readBoardView(f.dir).content, new RegExp(`${slug} \\| tip \\| ⏸ PAUSED`));
      mutateBoardMetadata(
        f.dir,
        (text) =>
          updateRow(text, slug, { planClaim: '`in-progress/002-Test-One.md`' }, { intentClaims }),
        { tool: 'fixture', message: 'new membership' },
      );
      assert.match(readBoardView(f.dir).content, new RegExp(`${slug} \\| tip \\| 🔄 ACTIVE`));
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

for (const [stamp, shipped] of [
  ['🧹 SUPERSEDED — folded into another plan.', false],
  ['🔄 IN PROGRESS', false],
  ['⚠️ SPIKE INVALIDATED — evidence rejected.', false],
  ['✅ COMPLETED — shipped.', true],
]) {
  test(`R4-1: archive preserves terminal stamp ${stamp}`, () => {
    const stored = original.replace('📋 READY — historical source.', stamp);
    const f = fixture((put) => put(path('003', 'archive'), stored));
    try {
      const io = currentPlanIo(f.dir);
      const expected = stored;
      assert.equal(io.read(path('003', 'archive')), expected);
      assert.equal(isShippedArchiveContent(io.read(path('003', 'archive'))), shipped);
      assert.equal(io.boardView().renderPlan(readPlanSnapshot(f.dir).readPlan('003')), expected);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test('R4-3: planClaim-only update preserves PAUSED intent when claim read faults', () => {
  const f = fixture();
  try {
    f.claim('001');
    const intentClaims = readIntentClaims(f.dir);
    mutateBoardMetadata(
      f.dir,
      (text) => setRowState(text, '001-Test-One', '⏸ PAUSED', { intentClaims }),
      { tool: 'fixture', message: 'pause' },
    );
    const before = readPlanSnapshot(f.dir).io.read(boardPath);
    const marker = /<!-- intent-claim:[^>]* -->/.exec(before)[0];
    mutateBoardMetadata(
      f.dir,
      (text) =>
        updateRow(
          text,
          '001-Test-One',
          { planClaim: '`in-progress/001-Test-One.md` updated metadata' },
          { intentClaims: { fault: true } },
        ),
      { tool: 'fixture', message: 'metadata with faulted claims' },
    );
    const after = readPlanSnapshot(f.dir).io.read(boardPath);
    assert.equal(/<!-- intent-claim:[^>]* -->/.exec(after)[0], marker);
    assert.match(currentPlanIo(f.dir).read(path('001')), /Status:\*\* ⏸ PAUSED/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('plan reads rethrow malformed board metadata but tolerate authority faults', () => {
  const f = fixture();
  try {
    const snapshot = readPlanSnapshot(f.dir);
    const malformed = {
      ...snapshot,
      reader: {
        ...snapshot.reader,
        read: (p) => (p === boardPath ? '# malformed present board' : snapshot.reader.read(p)),
      },
    };
    const emptyQueue = { fetched: true, parsed: { entries: [] } };
    assert.throws(
      () =>
        boardViewIo(f.dir, malformed, { claims: new Map(), queue: emptyQueue }).read(path('001')),
      /sentinels/,
    );
    const unavailable = original.replace('📋 READY — historical source.', '⚠ STATUS UNAVAILABLE');
    assert.equal(
      boardViewIo(f.dir, snapshot, {
        claims: new Map(),
        queue: { fault: new Error('queue offline') },
      }).read(path('001')),
      unavailable,
    );
    f.g('remote', 'set-url', 'origin', join(f.root, 'missing.git'));
    assert.equal(
      boardViewIo(f.dir, snapshot, { queue: emptyQueue }).read(path('001')),
      unavailable,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('faulted membership update marks a legacy pause unknown and projects a live claim ACTIVE', () => {
  const f = fixture();
  try {
    f.claim('001');
    mutateBoardMetadata(
      f.dir,
      (text) =>
        updateRow(
          text,
          '001-Test-One',
          { planClaim: '`in-progress/001-Test-One.md`' },
          { intentClaims: { fault: true } },
        ),
      { tool: 'fixture', message: 'faulted membership' },
    );
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| 🔄 ACTIVE/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('F2: metadata cannot transfer pause to takeover', () => {
  const f = fixture();
  try {
    const sha = f.claim('001');
    mutateBoardMetadata(
      f.dir,
      (text) =>
        setRowState(text, '001-Test-One', '⏸ PAUSED', { intentClaims: new Map([['001', sha]]) }),
      { tool: 'fixture', message: 'pause A' },
    );
    f.claim('001', { owner: 'takeover' });
    const intentClaims = readIntentClaims(f.dir);
    mutateBoardMetadata(
      f.dir,
      (text) =>
        updateRow(
          text,
          '001-Test-One',
          { planClaim: '`in-progress/001-Test-One.md` metadata' },
          { intentClaims },
        ),
      { tool: 'fixture', message: 'metadata B' },
    );
    assert.match(readPlanSnapshot(f.dir).io.read(boardPath), new RegExp('intent-claim:001=' + sha));
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| 🔄 ACTIVE/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
test('stamped member removed from a PAUSED row invalidates intent while its record exists', () => {
  const f = fixture();
  try {
    const intentClaims = new Map([
      ['001', f.claim('001')],
      ['002', f.claim('002')],
    ]);
    mutateBoardMetadata(
      f.dir,
      (text) =>
        updateRow(
          text,
          '001-Test-One',
          {
            state: '⏸ PAUSED',
            planClaim: '`in-progress/001-Test-One.md` `in-progress/002-Test-One.md`',
          },
          { intentClaims },
        ),
      { tool: 'fixture', message: 'pause both members' },
    );
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| ⏸ PAUSED/);
    mutateBoardMetadata(
      f.dir,
      (text) =>
        text.replace(
          '`in-progress/001-Test-One.md` `in-progress/002-Test-One.md`',
          '`in-progress/001-Test-One.md`',
        ),
      { tool: 'fixture', message: 'strip member while retaining pause marker' },
    );
    assert.ok(
      readPlanSnapshot(f.dir)
        .listPlans()
        .some((r) => r.id === '002'),
    );
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| 🔄 ACTIVE/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('F3: unresolved stamped member preserves matching resolved pause', () => {
  const f = fixture();
  try {
    const sha = f.claim('001');
    mutateBoardMetadata(
      f.dir,
      (text) =>
        updateRow(
          text,
          '001-Test-One',
          {
            state: '⏸ PAUSED',
            planClaim: '`in-progress/001-Test-One.md` `in-progress/999-Missing.md`',
          },
          {
            intentClaims: new Map([
              ['001', sha],
              ['999', 'none'],
            ]),
          },
        ),
      { tool: 'fixture', message: 'pause with absent member' },
    );
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| ⏸ PAUSED/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const [label, reference] of [
  ['ambiguous historical id', 'archive/024-Missing.md'],
  ['basename outside PLAN_REF_RX', 'archive/001-2026-05-21-something.md'],
]) {
  test(`fresh writer PAUSED intent survives ${label}`, () => {
    const f = fixture((put) => {
      put(path('024-First', 'archive'), original);
      put(path('024-Second', 'archive'), original);
    });
    try {
      f.claim('002');
      const intentClaims = readIntentClaims(f.dir);
      mutateBoardMetadata(
        f.dir,
        (text) =>
          updateRow(
            text,
            '002-Test-One',
            {
              state: '⏸ PAUSED',
              planClaim: '`in-progress/002-Test-One.md` `' + reference + '`',
            },
            { intentClaims },
          ),
        { tool: 'fixture', message: 'fresh pause with exceptional reference' },
      );
      assert.match(readBoardView(f.dir).content, /002-Test-One \| pending \| ⏸ PAUSED/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}
