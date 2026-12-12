// plan 5394: the migrated CLI had no name-paired test, so the push gate would select nothing
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, needsMainRerun, MAIN_RERUN_ENV } from './cloud-land.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
const cli = fileURLToPath(new URL('./cloud-land.mjs', import.meta.url));

for (const [argv, message] of [
  [['slug', '--typo'], /unknown flag --typo/],
  [['slug', '--dry-run=yes'], /flag --dry-run takes no value/],
  [['bounce', 'slug'], /drain-side bounce counter/],
  [['route-local', 'slug'], /fit-check local route/],
  [['slug', '--gates-cloud-safe'], /S2 land-gate assertion/],
  [['slug', '--fit-override'], /cloud fit check/],
]) {
  test(`plan 5394: cloud-land refuses ${argv.join(' ')} before repository work`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cloud-land-argv-'));
    const r = spawnSync(process.execPath, [cli, ...argv], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, message);
    assert.match(r.stderr, /usage: node scripts\/cloud-land\.mjs/);
    assert.equal(r.stdout, '');
    assert.doesNotMatch(r.stderr, /not a git repository/);
  });
}

// plan 5741 S28: every hand-off logs `<branch>@<sha>` on the claim before releasing it.
const handoffLogs = [];

test('plan 5394: cloud-land keeps dry-run ordering, repeated flags and extra positionals', () => {
  const previousMain = process.env.COORD_MAIN_DIR;
  const originalError = console.error;
  const root = mkdtempSync(join(tmpdir(), 'cloud-land-accepted-'));
  process.env.COORD_MAIN_DIR = root;
  try {
    for (const [argv, dryRun] of [
      [['slug'], false],
      [['--dry-run', 'slug'], true],
      [['first', 'slug', '--dry-run', '--dry-run'], true],
      [['first', 'bounce', '--dry-run'], true],
      [['first', 'route-local', '--dry-run'], true],
    ]) {
      const errors = [];
      console.error = (message) => errors.push(message);
      let reaped = false;
      const status = main(argv, {
        // Plan 6099: the reap starts after the snapshot fetch, so it succeeds here; the absent
        // worktree then stops the command after parsing, before writes.
        readSnapshot: () => ({}),
        timing: () => {},
        git: (_cwd, args) => {
          if (args[0] === 'worktree' || args[0] === 'fetch') return '';
          throw new Error(`unexpected git ${args[0]}`);
        },
        reap: (dir, options) => {
          assert.equal(dir, root);
          assert.equal(options.apply, !dryRun);
          reaped = true;
        },
      });
      const slug = argv.filter((a) => !a.startsWith('--')).at(-1);
      assert.equal(reaped, true, `parser accepted ${argv.join(' ')}`);
      assert.equal(status, 2);
      assert.deepEqual(errors, [
        `cloud-land: no plan id in "${slug}" or no worktree on worktree-${slug}`,
      ]);
    }
  } finally {
    console.error = originalError;
    if (previousMain === undefined) delete process.env.COORD_MAIN_DIR;
    else process.env.COORD_MAIN_DIR = previousMain;
  }
});

// plan 6099 (A8): the reap starts only after the command's own first fetch, which since plan
// 6527 is the one snapshot read.
test('plan 6099: the reap starts only after the cloud-land snapshot fetch succeeded', () => {
  const previousMain = process.env.COORD_MAIN_DIR;
  const originalError = console.error;
  const root = mkdtempSync(join(tmpdir(), 'cloud-land-reap-order-'));
  process.env.COORD_MAIN_DIR = root;
  const calls = [];
  console.error = () => {};
  try {
    const status = main(['slug'], {
      readSnapshot: () => {
        calls.push('snapshot');
        throw new Error('fetch failed');
      },
      git: (_cwd, args) => {
        calls.push(`git ${args[0]}`);
        return '';
      },
      reap: () => calls.push('reap'),
    });
    assert.equal(status, 2);
    assert.deepEqual(calls, ['snapshot'], 'no sweep is started when the fetch failed');
  } finally {
    console.error = originalError;
    if (previousMain === undefined) delete process.env.COORD_MAIN_DIR;
    else process.env.COORD_MAIN_DIR = previousMain;
  }
});

// A world of fakes for one plan, with every seam the hand-off reaches counted.
function handoffWorld({
  id = '6527',
  folder = 'in-progress',
  body = '---\npriority: medium\nstage: specced\n---\n# Test\n',
  queue = [],
  prefetched = true,
  release = { released: true, reason: 'owner' },
  movePlan = null,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cloud-land-world-'));
  const wtPath = join(root, 'worktree');
  const slug = `${id}-Coord-test`;
  const branch = `worktree-${slug}`;
  const state = {
    id,
    slug,
    branch,
    root,
    body,
    folder,
    events: [],
    git: [],
    snapshots: 0,
    claimReads: 0,
    spawns: [],
    writes: [],
    queueWrites: [],
    releases: [],
  };
  const rel = () => `docs/superpowers/plans/${state.folder}/${slug}.md`;
  const hooks = {
    resolveMain: () => root,
    reap: () => state.events.push('reap'),
    timing: () => {},
    git: (_cwd, args) => {
      state.git.push(args[0]);
      if (args[0] === 'worktree') return `worktree ${wtPath}\nbranch refs/heads/${branch}\n`;
      if (args[0] === 'ls-remote') return `abc\trefs/heads/${branch}`;
      if (args[0] === 'status' || args[0] === 'diff') return '';
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return '';
      if (args[0] === 'rev-parse' || args[0] === 'merge-base') return 'abc';
      return '';
    },
    readSnapshot: (_dir, opts = {}) => {
      state.snapshots++;
      if (opts.boardSources && prefetched) opts.boardSources.prefetched = true;
      return {
        io: { list: () => [rel()], read: () => state.body },
        readPlan: () => ({ path: rel(), statusFolder: state.folder }),
      };
    },
    readQueueDoc: () => ({ fault: null, parsed: { entries: queue.map((slug) => ({ slug })) } }),
    dequeue: (_dir, s, opts = {}) => {
      state.events.push('dequeue');
      state.queueWrites.push({ slug: s, selfHeal: opts.selfHeal !== false });
    },
    movePlan:
      movePlan ||
      ((call) => {
        state.events.push('commit');
        state.moveCall = call;
        assert.equal(call.takeSnapshot().io.read(), state.body, 'the move gets our snapshot');
        if (call.dry) return { path: rel(), body: null };
        state.body = call
          .bodyTransform(state.body)
          .replace('---\n', `---\nadoptBranch: ${branch}\n`);
        state.folder = 'ready';
        return { path: rel(), body: state.body };
      }),
    writePlans: (_dir, opts) => {
      state.events.push('note');
      const changes = opts.mutate({ read: () => state.body });
      state.writes.push(changes);
      state.body = Object.values(changes)[0];
    },
    logHandoff: (_dir, call) => {
      handoffLogs.push(call);
      state.events.push('event');
      return { appended: true, sha: 'e'.repeat(40) };
    },
    releaseExpected: (_dir, call) => {
      state.events.push('release');
      state.releases.push(call);
      return release;
    },
    claimStatus: () => {
      state.claimReads++;
      return {
        held: true,
        sha: 'c'.repeat(40),
        ref: `refs/heads/coord/claims/${id}`,
        youAreHolder: true,
        holder: { sessionUuid: 'test' },
      };
    },
    reviewFacts: () => ({ review: { verdict: 'PASS', current: true }, findingsOpen: null }),
    spawnSync: (_node, args, options) => {
      state.spawns.push(args[0]);
      assert.equal(options.cwd, wtPath);
      if (args[0].endsWith('plan-adopt-branch.mjs'))
        state.body = state.body.replace('---\n', `---\nadoptBranch: ${branch}\n`);
      return { status: 0 };
    },
  };
  return { state, hooks };
}

function quiet(fn) {
  const errors = [];
  const previous = console.error;
  const previousLog = console.log;
  console.error = (m) => errors.push(String(m));
  console.log = () => {};
  try {
    return { result: fn(), errors };
  } finally {
    console.error = previous;
    console.log = previousLog;
  }
}

// plan 6527 A5: the common path is one snapshot, one claim read, one ls-remote and no fetch on
// the hand-off's own git seam, no child process, and the order commit → dequeue → release.
test('plan 6527: the happy path reads once, spawns nothing, and runs commit → release', () => {
  const { state, hooks } = handoffWorld();
  const { result, errors } = quiet(() => main([state.slug], hooks));
  assert.equal(result, 0, errors.join('\n'));
  assert.equal(state.snapshots, 1, 'the plans snapshot is read once');
  assert.equal(state.claimReads, 1, 'the claim is read once');
  assert.deepEqual(
    state.git.filter((c) => c === 'ls-remote' || c === 'fetch'),
    ['ls-remote'],
    'one ls-remote, no fetch',
  );
  assert.deepEqual(state.spawns, [], 'no step starts a child process');
  assert.deepEqual(state.events, ['reap', 'commit', 'event', 'release']);
  assert.deepEqual(state.queueWrites, [], 'no slot: no queue write');
  assert.equal(state.moveCall.requireAdoptBranch, state.branch);
  assert.equal(state.moveCall.claimStatus.sha, 'c'.repeat(40), 'the move reuses the claim read');
  assert.match(state.body, /^landCloudExec: true$/m);
  assert.match(state.body, /## Cloud-land hand-off /);
  assert.deepEqual(state.releases, [
    {
      planId: state.id,
      expectedSha: 'c'.repeat(40),
      tip: 'e'.repeat(40),
      ref: `refs/heads/coord/claims/${state.id}`,
      reason: 'owner',
    },
  ]);
});

test('plan 6527: a held queue slot is freed after the commit, without the self-heal', () => {
  const { state, hooks } = handoffWorld({ id: '6528', queue: ['6528-Coord-test'] });
  const { result, errors } = quiet(() => main([state.slug], hooks));
  assert.equal(result, 0, errors.join('\n'));
  assert.deepEqual(state.events, ['reap', 'commit', 'dequeue', 'event', 'release']);
  assert.deepEqual(state.queueWrites, [{ slug: state.slug, selfHeal: false }]);
});

test('plan 6527: a queue read that is not fresh runs the ordinary dequeue', () => {
  const { state, hooks } = handoffWorld({ id: '6529' });
  // The move rebuilt on a moved tip and forgot the board sources (forgetBoardSources).
  const move = hooks.movePlan;
  hooks.movePlan = (call) => {
    delete call.boardSources.prefetched;
    return move(call);
  };
  const { result } = quiet(() => main([state.slug], hooks));
  assert.equal(result, 0);
  assert.deepEqual(state.queueWrites, [{ slug: state.slug, selfHeal: true }]);
});

test('plan 6527: a commit the lane gates refuse exits 2 — no queue write, no event, no release', () => {
  const { state, hooks } = handoffWorld({
    id: '6530',
    queue: ['6530-Coord-test'],
    movePlan: () => {
      throw Object.assign(new Error('move-plan: stage: stub without a specReview stamp'), {
        fatal: true,
      });
    },
  });
  const { result, errors } = quiet(() => main([state.slug], hooks));
  assert.equal(result, 2);
  assert.match(errors.join('\n'), /REFUSED.*Nothing was written/);
  assert.match(errors.join('\n'), /stage: stub/);
  assert.deepEqual(state.events, ['reap']);
});

test('plan 6527: a commit that fails for another reason exits 1 with the claim held', () => {
  const { state, hooks } = handoffWorld({
    id: '6531',
    movePlan: () => {
      throw new Error(
        'move-plan: adopt stamp for x is noop, not adoptBranch y — nothing published',
      );
    },
  });
  const { result, errors } = quiet(() => main([state.slug], hooks));
  assert.equal(result, 1);
  assert.match(errors.join('\n'), /step "commit" FAILED.*claim is STILL HELD/s);
  assert.deepEqual(state.events, ['reap']);
});

// plan 5741 S6 (A8): the release names the claim this session holds; a changed holder fails it.
test('plan 5741: a release that finds another holder fails the hand-off with the claim reported held', () => {
  const { state, hooks } = handoffWorld({
    id: '6532',
    release: { released: false, reason: 'holder-changed', holder: { sessionUuid: 'rival' } },
  });
  const { result, errors } = quiet(() => main([state.slug], hooks));
  assert.equal(result, 1);
  assert.match(errors.join('\n'), /step "release" FAILED.*rival.*STILL HELD/s);
});

test('plan 6527: a failed event log never blocks the release, which then has no tip', () => {
  const { state, hooks } = handoffWorld({ id: '6533' });
  hooks.logHandoff = () => {
    throw new Error('event push failed');
  };
  const { result, errors } = quiet(() => main([state.slug], hooks));
  assert.equal(result, 0, errors.join('\n'));
  assert.equal(state.releases[0].tip, null);
  assert.match(errors.join('\n'), /could not log the hand-off/);
});

// plan 5485 / 5490 (A8): a plan already in ready/ (a re-run after a failed dequeue or release, or
// one moved by someone else) skips the commit and still gets the verify repair from MAIN's
// plan-adopt-branch and the read-back before the release.
for (const repair of ['stamped', 'already', 'still-null', 'absent']) {
  test(`plan 5485: a plan already in ready/ gets the verify repair and read-back (${repair})`, () => {
    const { state, hooks } = handoffWorld({ id: '6534', folder: 'ready' });
    if (repair === 'already')
      state.body = state.body.replace('---\n', `---\nadoptBranch: ${state.branch}\n`);
    const snapshot = hooks.readSnapshot;
    if (repair === 'absent')
      hooks.readSnapshot = (dir, opts) =>
        state.snapshots >= 1
          ? (state.snapshots++, { io: { list: () => [] }, readPlan: () => null })
          : snapshot(dir, opts);
    if (repair === 'still-null')
      hooks.spawnSync = (_n, args) => (state.spawns.push(args[0]), { status: 0 });
    const { result, errors } = quiet(() => main([state.slug], hooks));
    const ok = repair === 'stamped' || repair === 'already';
    assert.equal(result, ok ? 0 : 1, errors.join('\n'));
    assert.ok(!state.events.includes('commit'), 'the commit is skipped');
    assert.equal(state.events[1], 'note', 'the missing note is written first');
    assert.equal(state.events.includes('release'), ok);
    const repairs = state.spawns.filter((p) => p.endsWith('plan-adopt-branch.mjs'));
    assert.equal(repairs.length, repair === 'stamped' || repair === 'still-null' ? 1 : 0);
    for (const path of state.spawns)
      assert.equal(path, join(state.root, 'scripts', basename(path)));
    if (repair === 'absent')
      assert.match(errors.join('\n'), /no longer in the plan store at verify/);
    if (repair === 'still-null') assert.match(errors.join('\n'), /step "verify" FAILED/);
  });
}

test('plan 6527: a re-run after a failed dequeue skips the commit and the note', () => {
  const { state, hooks } = handoffWorld({ id: '6535', queue: ['6535-Coord-test'] });
  let fail = true;
  const dequeue = hooks.dequeue;
  hooks.dequeue = (...a) => {
    if (fail) throw new Error('queue push failed');
    return dequeue(...a);
  };
  assert.equal(quiet(() => main([state.slug], hooks)).result, 1);
  assert.equal(state.folder, 'ready');
  fail = false;
  state.events.length = 0;
  const { result, errors } = quiet(() => main([state.slug], hooks));
  assert.equal(result, 0, errors.join('\n'));
  assert.deepEqual(state.events, ['reap', 'dequeue', 'event', 'release']);
});

// plan 6527 A7: a dry run reports a lane refusal and writes nothing.
test('plan 6527: --dry-run on a plan the lane gates refuse exits 2 and writes nothing', () => {
  const { state, hooks } = handoffWorld({
    id: '6536',
    movePlan: (call) => {
      assert.equal(call.dry, true);
      throw Object.assign(new Error('move-plan: stage: stub without a specReview stamp'), {
        fatal: true,
      });
    },
  });
  const reaps = [];
  hooks.reap = (_dir, opts) => reaps.push(opts.apply);
  const { result, errors } = quiet(() => main([state.slug, '--dry-run'], hooks));
  assert.equal(result, 2);
  assert.match(errors.join('\n'), /stage: stub/);
  assert.deepEqual(reaps, [false], 'a dry run starts no sweep');
  assert.deepEqual(state.events, []);
});

// plan 6527 A6: from any copy but MAIN's own, the command re-runs MAIN's once and returns its code.
test('plan 6527: a copy outside MAIN re-runs MAIN once; MAIN itself and the re-run start nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-land-rerun-'));
  const mainCopy = join(root, 'scripts', 'coord', 'cloud-land.mjs');
  mkdirSync(dirname(mainCopy), { recursive: true });
  writeFileSync(mainCopy, '// MAIN copy\n');
  writeFileSync(join(root, 'scripts', 'cloud-land.mjs'), '// shim\n');
  const spawns = [];
  const spawnSync = (node, args, options) => {
    spawns.push({ node, args, env: options.env, stdio: options.stdio });
    return { status: 7 };
  };
  const code = main(['6527-Coord-test', '--dry-run'], {
    resolveMain: () => root,
    selfPath: cli,
    spawnSync,
    env: {},
  });
  assert.equal(code, 7);
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].args, [
    join(root, 'scripts', 'cloud-land.mjs'),
    '6527-Coord-test',
    '--dry-run',
  ]);
  assert.equal(spawns[0].env[MAIN_RERUN_ENV], '1');
  assert.equal(spawns[0].stdio, 'inherit');
  assert.equal(needsMainRerun(mainCopy, root, { env: {} }), false, 'MAIN itself starts nothing');
  assert.equal(
    needsMainRerun(cli, root, { env: { [MAIN_RERUN_ENV]: '1' } }),
    false,
    'the re-run starts nothing',
  );
  assert.equal(
    needsMainRerun(mainCopy.toUpperCase(), root, { env: {}, platform: 'win32' }),
    false,
    'case-insensitive on Windows',
  );
});

// review 13tkyax (rounds 1-3): the re-run starts MAIN's root shim (it injects the live-check
// advisory); a MAIN copy with no shim beside it fails loudly instead of silently running here.
test('plan 6527: a MAIN copy without its root shim fails loudly, never runs the stale copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-land-rerun-noshim-'));
  const mainCopy = join(root, 'scripts', 'coord', 'cloud-land.mjs');
  mkdirSync(dirname(mainCopy), { recursive: true });
  writeFileSync(mainCopy, '// MAIN copy\n');
  assert.equal(needsMainRerun(cli, root, { env: {} }), true);
  const spawns = [];
  const { result, errors } = quiet(() =>
    main(['6527-Coord-test'], {
      resolveMain: () => root,
      selfPath: cli,
      env: {},
      spawnSync: (_node, args) => (spawns.push(args[0]), { status: 0 }),
    }),
  );
  assert.equal(result, 1);
  assert.deepEqual(spawns, []);
  assert.match(errors.join('\n'), /scripts\/cloud-land\.mjs is missing/);
});
