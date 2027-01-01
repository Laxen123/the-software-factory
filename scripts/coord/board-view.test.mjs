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
  readPlanSnapshotForWrite,
} from './plan-store-ref.mjs';
import {
  readBoardView,
  boardViewIo,
  mutateBoardMetadata,
  validationPlanIo,
  forgetBoardSources,
  boardSourceRefspecs,
  boardSourcesFromListing,
  listedBoardTips,
} from './board-view.mjs';
import { DRAIN_STATUS_FETCH_REFSPEC } from './drain-status.mjs';
import { planEntries } from './plan-reader-io.mjs';
import { isShippedArchiveContent } from './blocked-by-lib.mjs';
import { assertBoardInvariants } from './board-write-gate.mjs';
import { annotateBatch } from './batches-view.mjs';
import { buildClaimMessage, buildClaimEventMessage, parseClaimMessage } from './claim-plan-lib.mjs';
import { claimRef, CLAIM_GLOB } from './coord-refs.mjs';
import { initialQueueDoc, enqueueEntry, renderQueue } from './landing-queue-lib.mjs';
import { publishToRef, git as gitRun } from './coord-git.mjs';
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
  const holders = new Map();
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
    holders.set(id, { sha, tip: sha, holder: { sessionUuid: owner, host, iso }, fields: {} });
    return sha;
  };
  // plan 5741 task 4: the session state is a `state` event commit on the claim's tip. `stamp:
  // false` drops the `stateAt` line, the shape of a LANDING with no recorded time.
  const state = (id, value, { at = '2026-10-28T01:00:00Z', stamp = true } = {}) => {
    const h = holders.get(id);
    let message = buildClaimEventMessage({
      planId: id,
      claimSha: h.sha,
      holder: h.holder,
      type: 'state',
      by: h.holder.sessionUuid,
      at,
      prior: h.fields,
      set: { state: value },
    });
    if (!stamp) message = message.replace(/^stateAt=.*\n/m, '');
    const tip = g('commit-tree', g('mktree').trim(), '-p', h.tip, '-m', message).trim();
    g('update-ref', claimRef(id), tip);
    g('push', '-q', '--force', 'origin', claimRef(id));
    h.tip = tip;
    h.fields = parseClaimMessage(message).fields ?? {};
    return tip;
  };
  const claimSha = (id) => holders.get(id).sha;
  const queue = (entries) =>
    publishToRef({
      repoDir: dir,
      ref: QUEUE_REF.slice('refs/heads/'.length),
      message: 'fixture queue',
      tool: 'fixture',
      preserveFormatting: true,
      mutate: () => ({ [QUEUE_DOC_NAME]: entries }),
    });
  return { root, dir, g, put, claim, state, claimSha, queue };
}

test('projection ignores stale tracked board, honors foreign claims, pause, release, missing metadata and archive', () => {
  const f = fixture();
  try {
    for (const id of ['001', '003', '004', '005']) f.claim(id);
    f.claim('006', { host: 'other-host', owner: 'other-session' });
    f.state('001', 'PAUSED');
    f.state('004', 'LANDING');
    f.state('006', 'PAUSED');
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
    // plan 5741 task 4: a new claim starts ACTIVE; the row's ⏸ PAUSED cell is not its state.
    f.claim('001');
    assert.match(currentPlanIo(f.dir).read(path('001')), /Status:\*\* 🔄 IN PROGRESS/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('plan 6083: a writer run fetches claims and queue with its snapshot, then builds the board with no fetch', () => {
  const f = fixture();
  try {
    f.claim('001');
    f.state('001', 'PAUSED');
    f.claim('005');
    f.queue(initialQueueDoc());
    const expected = readBoardView(f.dir).content;
    const boardSources = {};
    const fetches = [];
    const counting = (dir, args, opts) => {
      if (args[0] === 'fetch') fetches.push(args.join(' '));
      return gitRun(dir, args, opts);
    };
    const snapshot = readPlanSnapshotForWrite(f.dir, { boardSources, _git: counting });
    assert.equal(fetches.length, 1, 'one fetch for master, plans, queue and claims');
    assert.match(fetches[0], /--prune/);
    assert.match(fetches[0], /claim-snapshot/);
    assert.equal(boardSources.prefetched, true);
    const noFetch = (dir, args, opts) => {
      if (args[0] === 'fetch') throw new Error('the board must not fetch again');
      return gitRun(dir, args, opts);
    };
    const view = readBoardView(f.dir, { snapshot, boardSources, _git: noFetch });
    assert.equal(view.content, expected);
    assert.ok(boardSources.claims instanceof Map, 'the run keeps the claims it read');
    // A second build in the same run reuses them, again without a fetch.
    assert.equal(readBoardView(f.dir, { snapshot, boardSources, _git: noFetch }).content, expected);
    // A writer rebuilding on a moved tip forgets them, so the rebuild sees a claim taken since.
    f.claim('002');
    assert.equal(
      readBoardView(f.dir, { snapshot, boardSources }).content,
      expected,
      'still cached',
    );
    forgetBoardSources(boardSources);
    assert.equal(boardSources.prefetched, undefined);
    assert.match(
      readBoardView(f.dir, { snapshot, boardSources }).content,
      /002-Test-One \| pending \| 🔄 ACTIVE/,
    );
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
    assert.equal('landing' in one.boardSessions['004-Test-One'], false);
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
    f.state('001', 'PAUSED');
    f.claim('004');
    // A LANDING written before the claim carried `stateAt` has no age.
    f.state('004', 'LANDING', { stamp: false });
    f.put(boardPath, 'stale tracked view');
    assert.equal(call('list').status, 0);
    assert.match(call('get', '001-Test-One').stdout, /⏸ PAUSED/);
    assert.equal(call('get', 'missing').status, 1);
    const held = call('landing-held', '--strict');
    assert.equal(held.status, 0, held.stderr);
    assert.equal(
      held.stdout.trim(),
      `004 LANDING since unknown claim=${f.claimSha('004')} plan=004-Test-One batch=-`,
    );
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
    const landing = call('set-state', '001-Test-One', 'LANDING');
    assert.equal(landing.status, 0, landing.stderr);
    assert.match(call('landing-age', '001-Test-One').stdout, /^\d+\s*$/);
    assert.match(
      call('landing-held', '--except', '004-Test-One').stdout,
      new RegExp(
        `^001 LANDING since \\S+ claim=${f.claimSha('001')} plan=001-Test-One batch=-$`,
        'm',
      ),
    );
    assert.equal(call('set-state', '001-Test-One', 'PAUSED').status, 0);
    assert.equal(call('landing-age', '001-Test-One').status, 1);
    assert.equal(call('set-state', 'missing', 'LANDING').status, 2);
    assert.equal(call('remove', '004-Test-One').status, 0);
    assert.equal(call('remove', '004-Test-One').status, 0);
    // The LANDING lives on the claim: removing the row does not free it, the demote does.
    assert.equal(call('landing-held', '--strict').status, 0);
    assert.equal(call('set-state', '004-Test-One', 'ACTIVE').status, 0);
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

// plan 5896 S1: the store re-derives the Status token for the destination folder and keeps the
// authored (historical) tail; the transitional guards still judge the current lifecycle.
test('transitional guards validate current lifecycle; the store renders the token and keeps the historical Status tail', () => {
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
    assert.match(snapshot.io.read(dest), /Status:\*\* 📋 PENDING-APPROVAL — historical source/);
    const pending = validationPlanIo(snapshot.io, {
      [dest]: snapshot.io.read(dest) + '\nEdit after respec.\n',
    });
    assert.doesNotThrow(() => assertBoardInvariants(pending, [dest], { tool: 'edit-plan' }));
    assert.match(pending.read(dest), /Status:\*\* 📋 PENDING-APPROVAL/);
    assert.match(
      readPlanSnapshot(f.dir).io.read(dest),
      /Status:\*\* 📋 PENDING-APPROVAL — historical source\.\n\*\*Previous status:\*\* historical note/,
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('move CLI persists archival Status without replacing the policy lane', () => {
  const f = fixture();
  try {
    const script = fileURLToPath(new URL('./move-plan.mjs', import.meta.url));
    const args = [script, '002', 'archive', '--delivered', '--archive-note', 'x'];
    const result = spawnSync(process.execPath, args, {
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

// plan 5741 task 4: the session state rides on the claim, so a PAUSED or LANDING survives any
// board write and ends with the claim it was written on (a takeover starts ACTIVE).
for (const [label, state] of [
  ['PAUSED', '⏸ PAUSED'],
  ['LANDING', '🟢 LANDING'],
]) {
  test(`claim state: ${label} survives sibling writes and ends with its claim on a takeover`, () => {
    const f = fixture();
    try {
      f.claim('001');
      const rowOf = () =>
        readPlanSnapshot(f.dir)
          .io.read(boardPath)
          .split('\n')
          .find((l) => l.startsWith('| 001-'));
      const before = rowOf();
      f.state('001', label);
      assert.equal(rowOf(), before, 'a claim state write never touches the board row');
      assert.doesNotMatch(readPlanSnapshot(f.dir).io.read(boardPath), /intent-claim:/);
      assert.match(currentPlanIo(f.dir).read(path('001')), new RegExp(`Status:\\*\\* ${state}`));
      mutateBoardMetadata(f.dir, (text) => updateRow(text, '002-Test-One', { resume: 'sibling' }), {
        tool: 'fixture',
        message: 'sibling',
      });
      assert.match(currentPlanIo(f.dir).read(path('001')), new RegExp(`Status:\\*\\* ${state}`));
      f.claim('001', { owner: 'takeover', iso: '2026-10-27T02:00:00Z' });
      assert.match(currentPlanIo(f.dir).read(path('001')), /Status:\*\* 🔄 IN PROGRESS/);
      f.state('001', label);
      assert.match(currentPlanIo(f.dir).read(path('001')), new RegExp(`Status:\\*\\* ${state}`));
      f.state('001', 'ACTIVE');
      assert.match(currentPlanIo(f.dir).read(path('001')), /Status:\*\* 🔄 IN PROGRESS/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test('a legacy PAUSED State cell is ignored: a foreign ACTIVE claim projects IN PROGRESS', () => {
  const f = fixture();
  try {
    f.claim('001', { host: 'foreign-host', owner: 'foreign' });
    mutateBoardMetadata(f.dir, (text) => updateRow(text, '002-Test-One', { resume: 'sibling' }), {
      tool: 'fixture',
      message: 'sibling',
    });
    assert.match(currentPlanIo(f.dir).read(path('001')), /Status:\*\* 🔄 IN PROGRESS/);
    f.state('001', 'PAUSED');
    assert.match(currentPlanIo(f.dir).read(path('001')), /Status:\*\* ⏸ PAUSED/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('S8: batch PAUSED needs every member claim PAUSED, LANDING any one; the row cell decides nothing', () => {
  const f = fixture((put) =>
    put(
      boardPath,
      '<!-- BOARD-START -->\n| Worktree | Tip | State | Plan | Touched | Resume |\n|---|---|---|---|---|---|\n| batch-test | tip | 🔄 ACTIVE | `in-progress/001-Test-One.md` `in-progress/002-Test-One.md` | today | resume |\n<!-- BOARD-END -->',
    ),
  );
  try {
    f.claim('001');
    f.claim('002');
    f.state('001', 'PAUSED');
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| 🔄 ACTIVE/);
    f.state('002', 'PAUSED');
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| ⏸ PAUSED/);
    f.claim('002', { owner: 'takeover', iso: '2020-01-01T00:00:00Z' });
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| 🔄 ACTIVE/);
    f.state('001', 'LANDING');
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| 🟢 LANDING/);
    f.claim('001', { released: true });
    f.claim('002', { released: true });
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| ⚠ UNCLAIMED/);
    mutateBoardMetadata(f.dir, (text) => setRowState(text, 'batch-test', '🟢 LANDING'), {
      tool: 'fixture',
      message: 'landing cell without owner',
    });
    assert.match(readBoardView(f.dir).content, /batch-test \| tip \| ⚠ UNCLAIMED/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const mode of ['absent', 'released']) {
  test(`F1: a PAUSED cell written with ${mode} claims never pauses a later claim`, () => {
    const f = fixture();
    try {
      if (mode === 'released') f.claim('001', { released: true });
      mutateBoardMetadata(f.dir, (text) => setRowState(text, '001-Test-One', '⏸ PAUSED'), {
        tool: 'fixture',
        message: 'pause without observed owner',
      });
      assert.doesNotMatch(readPlanSnapshot(f.dir).io.read(boardPath), /intent-claim:/);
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
  test(`R3-2 R3-3: ${slug} re-reads PAUSED after membership changes`, () => {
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
      f.state('001', 'PAUSED');
      assert.match(readBoardView(f.dir).content, new RegExp(`${slug} \\| tip \\| ⏸ PAUSED`));
      mutateBoardMetadata(
        f.dir,
        (text) => updateRow(text, slug, { planClaim: '`in-progress/002-Test-One.md`' }),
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

test('R4-3: a planClaim-only update leaves the claim PAUSED and stamps no intent', () => {
  const f = fixture();
  try {
    f.claim('001');
    f.state('001', 'PAUSED');
    mutateBoardMetadata(
      f.dir,
      (text) =>
        updateRow(text, '001-Test-One', {
          planClaim: '`in-progress/001-Test-One.md` updated metadata',
        }),
      { tool: 'fixture', message: 'metadata only' },
    );
    assert.doesNotMatch(readPlanSnapshot(f.dir).io.read(boardPath), /intent-claim:/);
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

test('a membership update over a legacy PAUSED cell projects the live ACTIVE claim', () => {
  const f = fixture();
  try {
    f.claim('001');
    mutateBoardMetadata(
      f.dir,
      (text) => updateRow(text, '001-Test-One', { planClaim: '`in-progress/001-Test-One.md`' }),
      { tool: 'fixture', message: 'membership update' },
    );
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| 🔄 ACTIVE/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('F2: metadata cannot transfer pause to takeover', () => {
  const f = fixture();
  try {
    f.claim('001');
    f.state('001', 'PAUSED');
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| ⏸ PAUSED/);
    f.claim('001', { owner: 'takeover' });
    mutateBoardMetadata(
      f.dir,
      (text) =>
        updateRow(text, '001-Test-One', { planClaim: '`in-progress/001-Test-One.md` metadata' }),
      { tool: 'fixture', message: 'metadata B' },
    );
    assert.doesNotMatch(readPlanSnapshot(f.dir).io.read(boardPath), /intent-claim:/);
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| 🔄 ACTIVE/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('a member removed from a row re-reads the remaining member claims while its record exists', () => {
  const f = fixture();
  try {
    f.claim('001');
    f.claim('002');
    f.state('001', 'PAUSED');
    mutateBoardMetadata(
      f.dir,
      (text) =>
        updateRow(text, '001-Test-One', {
          planClaim: '`in-progress/001-Test-One.md` `in-progress/002-Test-One.md`',
        }),
      { tool: 'fixture', message: 'two members, one paused' },
    );
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| 🔄 ACTIVE/);
    mutateBoardMetadata(
      f.dir,
      (text) =>
        text.replace(
          '`in-progress/001-Test-One.md` `in-progress/002-Test-One.md`',
          '`in-progress/001-Test-One.md`',
        ),
      { tool: 'fixture', message: 'strip the active member' },
    );
    assert.ok(
      readPlanSnapshot(f.dir)
        .listPlans()
        .some((r) => r.id === '002'),
    );
    assert.match(readBoardView(f.dir).content, /001-Test-One \| pending \| ⏸ PAUSED/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('F3: an unresolved member reference keeps the resolved member claim PAUSED', () => {
  const f = fixture();
  try {
    f.claim('001');
    f.state('001', 'PAUSED');
    mutateBoardMetadata(
      f.dir,
      (text) =>
        updateRow(text, '001-Test-One', {
          planClaim: '`in-progress/001-Test-One.md` `in-progress/999-Missing.md`',
        }),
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
  test(`a PAUSED claim survives a row reference with an ${label}`, () => {
    const f = fixture((put) => {
      put(path('024-First', 'archive'), original);
      put(path('024-Second', 'archive'), original);
    });
    try {
      f.claim('002');
      f.state('002', 'PAUSED');
      mutateBoardMetadata(
        f.dir,
        (text) =>
          updateRow(text, '002-Test-One', {
            planClaim: '`in-progress/002-Test-One.md` `' + reference + '`',
          }),
        { tool: 'fixture', message: 'exceptional reference' },
      );
      assert.match(readBoardView(f.dir).content, /002-Test-One \| pending \| ⏸ PAUSED/);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

// ── plan 9479: the process that draws the ready board reads the refs the checker fetched ──

const listedNow = (f) =>
  listedBoardTips(f.g('ls-remote', 'origin', CLAIM_GLOB, QUEUE_REF, 'refs/heads/master'));
const withoutNetwork = (dir, args, opts) => {
  if (['fetch', 'ls-remote'].includes(args[0])) assert.fail(`network: git ${args.join(' ')}`);
  return gitRun(dir, args, opts);
};
// What the checker's combined fetch leaves behind.
const prefetch = (f) =>
  f.g('fetch', '-q', '--prune', 'origin', ...boardSourceRefspecs({ statuses: true }));

test('boardSourceRefspecs (plan 9479): the statuses ride only when asked for', () => {
  assert.equal(boardSourceRefspecs().length, 2);
  assert.ok(!boardSourceRefspecs().includes(DRAIN_STATUS_FETCH_REFSPEC));
  assert.deepEqual(boardSourceRefspecs({ statuses: true }), [
    ...boardSourceRefspecs(),
    DRAIN_STATUS_FETCH_REFSPEC,
  ]);
});

test('boardSourcesFromListing (plan 9479): refs that hold the listed tips give the same board with no network', () => {
  const f = fixture();
  try {
    f.claim('001');
    f.state('001', 'PAUSED'); // an event: the tip is not the claim's own commit
    f.claim('002', { released: true });
    f.claim('005');
    f.queue(initialQueueDoc());
    prefetch(f);
    const listed = listedNow(f);
    assert.deepEqual(Object.keys(listed.claims).sort(), ['1', '2', '5'], 'parsed ids');
    assert.match(listed.queue, /^[0-9a-f]{40}$/);
    const holder = boardSourcesFromListing(f.dir, listed, { _git: withoutNetwork });
    assert.equal(holder.claims.get('001').tip, listed.claims['1']);
    assert.notEqual(holder.claims.get('001').sha, listed.claims['1'], 'sha names the claim');
    assert.equal(holder.claims.get('002').released, true, 'a release is a listed tip too');
    const snapshot = readPlanSnapshot(f.dir);
    const view = readBoardView(f.dir, { snapshot, boardSources: holder, _git: withoutNetwork });
    assert.equal(view.content, readBoardView(f.dir, { snapshot }).content);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('boardSourcesFromListing (plan 9479): a claim event, a release or a claim taken after the fetch sends the claims, and only them, back to a fresh read', () => {
  const f = fixture();
  try {
    f.claim('001');
    f.queue(initialQueueDoc());
    for (const [change, status] of [
      [() => f.state('001', 'PAUSED'), /001-Test-One \| pending \| ⏸ PAUSED/],
      [() => f.claim('001', { released: true }), /001-Test-One \| pending \| ⚠ UNCLAIMED/],
      [() => f.claim('002'), /002-Test-One \| pending \| 🔄 ACTIVE/],
    ]) {
      prefetch(f);
      const unchanged = boardSourcesFromListing(f.dir, listedNow(f), { _git: withoutNetwork });
      assert.ok(unchanged.claims, 'the control');
      change();
      const holder = boardSourcesFromListing(f.dir, listedNow(f), { _git: withoutNetwork });
      assert.equal(holder.claims, undefined);
      assert.ok(holder.queue, 'the queue did not move');
      const fetched = [];
      const view = readBoardView(f.dir, {
        snapshot: readPlanSnapshot(f.dir),
        boardSources: holder,
        _git: (dir, args, opts) => {
          if (args[0] === 'fetch') fetched.push(args.at(-1));
          return gitRun(dir, args, opts);
        },
      });
      assert.equal(fetched.length, 1);
      assert.match(fetched[0], /claim-snapshot/);
      assert.match(view.content, status);
      assert.ok(holder.claims, 'the fresh read is handed on');
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('boardSourcesFromListing (plan 9479): a claim origin no longer lists, or a claim record nobody can read, is not reused', () => {
  const f = fixture();
  try {
    f.claim('001');
    f.claim('005');
    f.queue(initialQueueDoc());
    prefetch(f);
    const listed = listedNow(f);
    assert.ok(boardSourcesFromListing(f.dir, listed).claims, 'the control');
    const { 5: _gone, ...fewer } = listed.claims;
    assert.equal(boardSourcesFromListing(f.dir, { ...listed, claims: fewer }).claims, undefined);
    const bad = f.g('commit-tree', f.g('mktree').trim(), '-m', 'not a claim').trim();
    f.g('update-ref', 'refs/remotes/claim-snapshot/005', bad);
    const claims = { ...listed.claims, 5: bad };
    assert.equal(boardSourcesFromListing(f.dir, { claims, queue: null }).claims, undefined);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('boardSourcesFromListing (plan 9479): a moved, absent or malformed queue keeps its ordinary read and its fault', () => {
  const f = fixture();
  try {
    f.claim('001');

    assert.equal(listedNow(f).queue, null, 'no queue yet');
    f.g('fetch', '-q', 'origin', '+refs/heads/coord/claims/*:refs/remotes/claim-snapshot/*');
    const absent = boardSourcesFromListing(f.dir, listedNow(f));
    assert.ok(absent.claims);
    assert.equal(absent.queue, undefined);

    f.queue(initialQueueDoc());
    prefetch(f);
    const before = f.g('rev-parse', 'refs/remotes/origin/coord/landing-queue').trim();
    f.queue(renderQueue(initialQueueDoc(), [], ['moved']));
    const listed = listedNow(f);
    f.g('update-ref', 'refs/remotes/origin/coord/landing-queue', before);
    assert.notEqual(listed.queue, before);
    assert.equal(boardSourcesFromListing(f.dir, listed).queue, undefined, 'the queue moved');

    f.queue('no table here');
    prefetch(f);
    const holder = boardSourcesFromListing(f.dir, listedNow(f));
    assert.ok(holder.claims);
    assert.equal(holder.queue, undefined, 'a queue that does not parse is a fault, not a source');
    assert.throws(
      () => readBoardView(f.dir, { snapshot: readPlanSnapshot(f.dir), boardSources: holder }),
      { code: 'BOARD_AUTHORITY_UNAVAILABLE' },
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('boardSourcesFromListing (plan 9479): no listing leaves both sources to their readers and asks git nothing', () => {
  const _git = () => assert.fail('no git');
  for (const listed of [null, undefined, {}])
    assert.deepEqual(boardSourcesFromListing('/repo', listed, { _git }), {});
});
