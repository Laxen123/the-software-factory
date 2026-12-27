// Justification (writing-tests.md): the name-pair of cloud-history.mjs (plan 9066), against real git
// and disposable repositories. The deepen rounds' remaining cases (halving, partial progress, the
// closer) are covered through the drain's own command in cloud-checkout-preflight.test.mjs.
import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OFFLINE,
  UNSHALLOW_TIMEOUT_ENV,
  fetchCloudTips,
  fillTrees,
  filterSupport,
  historyState,
  hydratePlans,
  prepareMasterHistory,
  readiness,
} from './cloud-history.mjs';
import { processStartTime } from './kill-tree.mjs';
import { CLOUD_ENV, PLANS, cloudClone } from '../test-helpers/cloud-clone-fixture.mjs';

const CLI = fileURLToPath(new URL('./cloud-history.mjs', import.meta.url));
const FETCH_CLI = fileURLToPath(new URL('./fetch-origin.mjs', import.meta.url));

const withClone = (opts, fn) => async () => {
  const s = cloudClone(opts);
  try {
    await fn(s);
  } finally {
    s.cleanup();
  }
};
function prepare(s, over = {}) {
  const lines = [];
  const result = prepareMasterHistory({
    dir: s.dir,
    env: {},
    log: (m) => lines.push(m),
    err: (m) => lines.push(m),
    sleep: () => {},
    ...over,
  });
  return { ...result, text: lines.join('\n') };
}
const mustNotDownload = {
  fullFetch: () => assert.fail('downloaded the history again'),
  deepenFetch: () => assert.fail('deepened'),
};
const failingFetches = {
  fullFetch: () => {
    throw new Error('simulated full-fetch failure');
  },
  deepenFetch: () => {
    throw new Error('simulated round failure');
  },
};
const lockPath = (s) => join(s.dir, '.git', 'cloud-history.lock');
const boundaries = (s) =>
  readFileSync(join(s.dir, '.git', 'shallow'), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean);
const owner = (over = {}) =>
  JSON.stringify({
    pid: process.pid,
    startTime: processStartTime(process.pid),
    host: hostname(),
    token: 'other',
    ref: 'refs/cloud-preflight/full-history-other',
    startedAt: new Date().toISOString(),
    ...over,
  });

test(
  'a short clone gets the whole master history, filtered, and the checkout is untouched',
  withClone({}, (s) => {
    const before = s.checkout();
    assert.equal(historyState(s.dir).state, 'short');
    const r = prepare(s);
    assert.equal(r.outcome, 'repaired', r.text);
    assert.match(r.text, /one full fetch/);
    const state = historyState(s.dir);
    assert.deepEqual([state.state, state.commits], ['complete', 5]);
    assert.equal(s.shallow(), false);
    assert.equal(s.config('remote.origin.partialclonefilter'), 'blob:none');
    assert.ok(s.missing('origin/master').length > 0, 'old contents stay on origin');
    assert.equal(s.hasRef('refs/remotes/origin/side'), false, 'no other branch came along');
    assert.equal(s.checkout(), before);
    assert.equal(s.privateRefs(), '');
    assert.ok(!existsSync(lockPath(s)));
  }),
);

test(
  'a deleted file reads cold with a plain git show, then offline; a missing path is not a missing content',
  withClone({}, (s) => {
    prepare(s);
    const offline = (...a) =>
      spawnSync('git', ['-C', s.dir, ...a], {
        encoding: 'utf8',
        env: { ...process.env, ...OFFLINE },
      });
    const old = `${s.first}:gone.txt`;
    const uncached = offline('show', old);
    assert.notEqual(uncached.status, 0, 'fixture precondition: the content is not here');
    assert.doesNotMatch(uncached.stderr, /does not exist|exists on disk/);
    assert.equal(s.g('show', old), 'only in c0\n');
    assert.equal(offline('show', old).stdout, 'only in c0\n');
    assert.match(offline('show', `${s.first}:never.txt`).stderr, /does not exist/);
    assert.ok(!existsSync(join(s.dir, 'gone.txt')));
  }),
);

test(
  'a warm start downloads nothing, and later fetches stay filtered',
  withClone({}, (s) => {
    prepare(s);
    assert.equal(prepare(s, mustNotDownload).outcome, 'whole');
    const later = s.advance();
    s.advance('later still');
    s.g('fetch', '-q', 'origin');
    assert.equal(s.config('remote.origin.partialclonefilter'), 'blob:none');
    assert.deepEqual(
      s.missing(`${later}^{tree}`).length,
      1,
      'the new old content stayed on origin',
    );
    assert.equal(prepare(s, mustNotDownload).outcome, 'whole');
  }),
);

test(
  "a boundary of another ref neither triggers a download nor is removed, and master's is",
  withClone({}, (s) => {
    s.g('fetch', '-q', '--depth=1', 'origin', 'side:side');
    const side = s.g('rev-parse', 'side').trim();
    const r = prepare(s);
    assert.deepEqual([r.outcome, r.remaining], ['repaired', 1], r.text);
    assert.deepEqual(boundaries(s), [side]);
    assert.equal(s.shallow(), true);
    assert.deepEqual(prepare(s, mustNotDownload).outcome, 'whole');
  }),
);

test(
  'a full clone keeps its objects and settings',
  withClone({ depth: null }, (s) => {
    const config = readFileSync(join(s.dir, '.git', 'config'), 'utf8');
    assert.equal(prepare(s, mustNotDownload).outcome, 'whole');
    s.advance();
    fetchCloudTips(s.dir, { timeoutMs: 30_000 });
    assert.equal(readFileSync(join(s.dir, '.git', 'config'), 'utf8'), config);
    assert.deepEqual(s.missing('origin/master'), []);
  }),
);

test(
  'a server that declines filtering is named before anything is downloaded',
  withClone({ filter: false }, (s) => {
    assert.equal(filterSupport(s.dir), 'no');
    const r = prepare(s, mustNotDownload);
    assert.equal(r.outcome, 'no-filter');
    assert.match(r.text, /does not support filtered downloads/);
    assert.equal(historyState(s.dir).state, 'short');
    assert.equal(s.config('remote.origin.promisor'), null);
  }),
);

// The capability line can become unreadable (a new git, another trace format). git's own warning is
// then the backstop, on the full fetch and on every deepen round, with the real fetches.
for (const [name, over] of [
  ['the full fetch', {}],
  ['a deepen round', { fullFetch: failingFetches.fullFetch }],
])
  test(
    `an unread filter answer: ${name} that git says was not filtered is never reported as repaired`,
    withClone({ filter: false }, (s) => {
      const r = prepare(s, { ...over, probeFilter: () => 'unknown' });
      assert.deepEqual([r.ok, r.outcome], [false, 'no-filter'], r.text);
      assert.doesNotMatch(r.text, /REPAIRED|round 2/);
    }),
  );

test('filterSupport: a filtering origin answers yes, an unreachable one unknown', () => {
  const s = cloudClone();
  try {
    assert.equal(filterSupport(s.dir), 'yes');
    s.g('config', 'remote.origin.url', join(s.root, 'nowhere.git'));
    assert.equal(filterSupport(s.dir), 'unknown');
  } finally {
    s.cleanup();
  }
});

test(
  'a stop between download and proof is finished by the next run without a second download',
  withClone({}, (s) => {
    // The killed run: its objects arrived, its lock, private ref and the boundary are still there.
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const ref = 'refs/cloud-preflight/full-history-dead';
    s.g(
      ...['--shallow-file', '', 'fetch', '-q', '--refetch', '--filter=blob:none', '--refmap='],
      ...['--no-tags', 'origin', `+refs/heads/master:${ref}`],
    );
    writeFileSync(lockPath(s), owner({ pid: dead, startTime: null, ref }));
    assert.equal(historyState(s.dir).state, 'cut');
    const r = prepare(s, mustNotDownload);
    assert.equal(r.outcome, 'repaired', r.text);
    assert.match(r.text, /taking over/);
    assert.equal(historyState(s.dir).state, 'complete');
    assert.equal(s.privateRefs(), '', "the dead run's private ref is gone too");
  }),
);

test(
  'a live preparation is waited for and never robbed; the waiter then finds the work done',
  withClone({}, (s) => {
    writeFileSync(lockPath(s), owner());
    let clock = 0;
    const stuck = prepare(s, {
      ...mustNotDownload,
      now: () => clock,
      sleep: () => (clock += 60_000),
    });
    assert.equal(stuck.outcome, 'busy');
    assert.equal(JSON.parse(readFileSync(lockPath(s), 'utf8')).token, 'other');
    // The other one finishes while this one waits.
    let slept = 0;
    const r = prepare(s, {
      ...mustNotDownload,
      sleep: () => {
        if (slept++) return;
        s.g(
          'fetch',
          '-q',
          '--unshallow',
          'origin',
          '+refs/heads/master:refs/remotes/origin/master',
        );
        rmSync(lockPath(s));
      },
    });
    assert.equal(r.outcome, 'whole', r.text);
    assert.match(r.text, /waiting for it/);
  }),
);

test(
  "a lock from another host's image, or of a recycled pid, does not hold",
  withClone({}, (s) => {
    // Start times are readable on Linux only, where every cloud box runs.
    const recycled = processStartTime(process.pid) == null ? [] : [{ startTime: '1' }];
    for (const over of [{ host: 'some-other-container' }, ...recycled]) {
      writeFileSync(lockPath(s), owner(over));
      const r = prepare(s);
      assert.equal(r.ok, true, r.text);
      s.g('update-ref', 'refs/remotes/origin/master', s.masterTip());
      writeFileSync(join(s.dir, '.git', 'shallow'), `${s.masterTip()}\n`);
    }
  }),
);

test(
  "another git's shallow.lock is left alone, and the rerun needs no new download",
  withClone({}, (s) => {
    const lock = join(s.dir, '.git', 'shallow.lock');
    writeFileSync(lock, 'theirs');
    let clock = 0;
    const r = prepare(s, {
      now: () => clock,
      sleep: () => (clock += 10_000),
      shallowLockSeams: { gitAlive: () => true },
    });
    assert.equal(r.outcome, 'busy', r.text);
    assert.equal(readFileSync(lock, 'utf8'), 'theirs');
    assert.match(r.text, /holds \.git\/shallow\.lock/);
    rmSync(lock);
    assert.equal(prepare(s, mustNotDownload).outcome, 'repaired');
  }),
);

test(
  'a failed download is a failure with its reason, never a complete history',
  withClone({}, (s) => {
    const r = prepare(s, failingFetches);
    assert.deepEqual([r.ok, r.outcome], [false, 'failed']);
    assert.match(r.text, /simulated round failure/);
    assert.equal(historyState(s.dir).state, 'short');
    assert.ok(!existsSync(lockPath(s)));
    s.g('config', 'remote.origin.url', join(s.root, 'nowhere.git'));
    assert.equal(prepare(s).ok, false);
  }),
);

test(
  'when the full download fails, the real deepen rounds repair the clone; without budget they stop',
  withClone({}, (s) => {
    let clock = 0;
    const rounds = [];
    const stopped = prepare(s, {
      env: { [UNSHALLOW_TIMEOUT_ENV]: '1000' },
      now: () => clock,
      fullFetch: failingFetches.fullFetch,
      deepenFetch: (depth, { timeoutMs }) => {
        rounds.push(timeoutMs);
        clock += 600;
        throw Object.assign(new Error('slow'), { code: 'ETIMEDOUT' });
      },
    });
    assert.equal(stopped.ok, false);
    assert.deepEqual(rounds, [1000, 400], 'each round gets only what is left of the budget');
    assert.equal(historyState(s.dir).state, 'short');
    const r = prepare(s, { fullFetch: failingFetches.fullFetch });
    assert.equal(r.outcome, 'repaired', r.text);
    assert.match(r.text, /REPAIRED \(\d+ deepen round/);
    assert.equal(historyState(s.dir).commits, 5);
    assert.ok(s.missing('origin/master').length > 0, 'the rounds are filtered too');
  }),
);

test(
  'a partial clone that is not shallow and lacks a parent is repaired, not called whole',
  withClone({}, (s) => {
    s.g('config', 'remote.origin.promisor', 'true');
    s.g('config', 'remote.origin.partialclonefilter', 'blob:none');
    rmSync(join(s.dir, '.git', 'shallow'));
    assert.equal(s.shallow(), false, 'git itself calls this clone complete');
    assert.equal(historyState(s.dir).state, 'short');
    const r = prepare(s);
    assert.equal(r.outcome, 'repaired', r.text);
    assert.equal(historyState(s.dir).commits, 5);
  }),
);

test(
  'the preparation works from a linked worktree and leaves its checkout alone',
  withClone({}, (s) => {
    const linked = join(s.root, 'linked');
    s.g('worktree', 'add', '-q', '-b', 'mine', linked);
    writeFileSync(join(linked, 'dirt.txt'), 'dirt\n');
    const before = s.checkout();
    const r = prepare({ ...s, dir: linked });
    assert.equal(r.outcome, 'repaired', r.text);
    assert.equal(historyState(s.dir).state, 'complete');
    assert.equal(s.checkout(), before);
    assert.equal(readFileSync(join(linked, 'dirt.txt'), 'utf8'), 'dirt\n');
  }),
);

test(
  'two preparations started together download the history once',
  withClone({}, async (s) => {
    s.advance();
    const start = () =>
      new Promise((done) => {
        const p = spawn(process.execPath, [FETCH_CLI, '--cloud-history'], {
          cwd: s.dir,
          env: { ...process.env, ...CLOUD_ENV },
        });
        let text = '';
        for (const stream of [p.stdout, p.stderr]) stream.on('data', (d) => (text += d));
        p.on('close', (code) => done({ code, text }));
      });
    const both = await Promise.all([start(), start()]);
    const text = both.map((r) => r.text).join('\n');
    assert.deepEqual(
      both.map((r) => r.code),
      [0, 0],
      text,
    );
    assert.equal(text.match(/REPAIRED \(one full fetch/g)?.length, 1, text);
    assert.equal(historyState(s.dir).tip, s.masterTip());
    assert.deepEqual(
      readdirSync(join(s.dir, '.git')).filter((f) => /^(shallow|cloud-history)/.test(f)),
      [],
    );
  }),
);

test(
  'fillTrees downloads what whole trees miss, in batches; the plans tree is filled the same way',
  withClone({}, (s) => {
    prepare(s);
    fetchCloudTips(s.dir, { timeoutMs: 30_000 });
    const old = `${s.first}^{tree}`;
    assert.equal(s.missing(old).length, 2);
    let calls = 0;
    const counted = fillTrees(s.dir, [old], { fetchObjects: () => calls++ });
    assert.deepEqual([calls, counted], [1, { missing: 2, left: 2 }], 'one request for both');
    assert.deepEqual(fillTrees(s.dir, [old]), { missing: 2, left: 0 });
    assert.ok(s.missing('origin/master').length > 0, 'nothing beyond the asked tree');

    assert.equal(s.missing(`${PLANS}^{tree}`).length, 3);
    const lines = [];
    const say = (m) => lines.push(m);
    hydratePlans({ dir: s.dir, env: {}, log: say, err: say, fetchRef: false });
    assert.deepEqual(s.missing(`${PLANS}^{tree}`), [], lines.join('\n'));
    assert.ok(s.missing(PLANS).length > 0, 'the plans history stays on demand');
  }),
);

test('command line: ready says why not, then proves it; fill takes a range; anything else is usage', () => {
  const s = cloudClone();
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: s.dir, encoding: 'utf8' });
  try {
    const before = cli('ready');
    assert.equal(before.status, 1);
    assert.equal(JSON.parse(before.stdout).ready, false);
    assert.match(JSON.parse(before.stdout).repair, /--cloud-history$/);
    prepare(s);
    const after = cli('ready', '--wait-seconds', '1');
    assert.equal(after.status, 0, after.stderr);
    assert.deepEqual(JSON.parse(after.stdout), {
      ready: true,
      tip: s.masterTip(),
      commits: 5,
      oldContents: 'on demand',
    });
    const fill = cli('fill', `${s.first}..origin/master`);
    assert.match(fill.stdout, /filled 2 of 2 missing/, fill.stderr);
    assert.equal(cli('fill', 'no-such-commit').status, 1);
    for (const bad of [[], ['ready', '--soon'], ['fill'], ['fill', '--all'], ['prepare']])
      assert.equal(cli(...bad).status, 2, bad.join(' '));
  } finally {
    s.cleanup();
  }
});

test(
  'ready waits for a running preparation only as long as it was told',
  withClone({}, (s) => {
    prepare(s);
    writeFileSync(lockPath(s), owner());
    let clock = 0;
    const r = readiness(s.dir, {
      waitMs: 1_000,
      now: () => clock,
      sleep: (ms) => (clock += ms),
    });
    assert.equal(r.ready, false);
    assert.match(r.reason, /still runs after 1\.0s/);
    const freed = readiness(s.dir, {
      waitMs: 1_000,
      sleep: () => rmSync(lockPath(s)),
    });
    assert.equal(freed.ready, true);
  }),
);
