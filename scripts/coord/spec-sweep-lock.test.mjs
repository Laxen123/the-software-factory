import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/spec-sweep-lock.test.mjs — the per-plan spec-pass locks (plan 7009; the lock began
// in plan 1915). Contention, renewal and the server without atomic push run on an in-memory remote
// double through ref-lease's `gitImpl` seam (plan 7009 S13); one real bare-origin case drives every
// verb once. Session identity is passed as the CLI's `env` parameter, never read from the box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_TTL_MINUTES,
  buildLockMessage,
  parseLockMessage,
  buildLockReleaseMessage,
  isLockReleaseMessage,
  holderTtlMinutes,
  isStale,
  isPermissionDeniedStderr,
  RUN_ID_RX,
  resolveRunId,
  parsePlanList,
  planLockView,
  listPendingStubs,
  pickSpecPassSet,
  ACQUIRE_ROUNDS,
  SPEC_PASS_MIXED_CAP,
  main,
} from './spec-sweep-lock.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();
const configDir = mkdtempSync(join(tmpdir(), 'spec-sweep-config-'));
writeFileSync(
  join(configDir, 'coord.config.json'),
  JSON.stringify({ planCategories: { allowlist: ['Coord', 'DQ', 'UI', 'Pipe'] } }),
);
const REF = (s) => `refs/heads/coord/spec-locks/${s}`;
const T0 = Date.parse('2026-11-29T10:00:00Z');
const MIN = 60_000;

// An in-memory remote double, copied from ref-lease.test.mjs (plan 7009 S13) and extended with
// the two local reads this module makes on a fetched snapshot: `fetch origin +src:dst…` (a `*`
// refspec copies a prefix; `--prune` drops snapshot refs the remote no longer has) and
// `for-each-ref --format=… <pattern>…` (an exact name, or a prefix ending in `/`). Knobs:
//   noAtomic      refuse `--atomic` with the unsupported-server message
//   beforePush(r) runs once per push call before it is judged (a rival writes through `r.set`);
//                 settable later as `m.beforePush`
//   hangUp        apply the push, then throw a transport error (plan 3554)
//   denyPush      refuse every push with a permission error, moving nothing
function memRemote({ noAtomic = false, beforePush = null, hangUp = false, denyPush = false } = {}) {
  const objects = new Map(); // sha -> { parent, message }
  const refs = new Map(); // remote ref -> sha
  const local = new Map(); // local ref -> sha
  let n = 0;
  const mint = (parent, message) => {
    const sha = `c${String(++n).padStart(39, '0')}`;
    objects.set(sha, { parent, message });
    return sha;
  };
  const descends = (sha, from) => {
    for (let c = sha; c; c = objects.get(c)?.parent ?? null) if (c === from) return true;
    return false;
  };
  const fail = (msg) => {
    const e = new Error(msg);
    e.stderr = msg;
    throw e;
  };
  const pushes = [];
  const gitImpl = (_dir, args) => {
    const [cmd, ...rest] = args;
    if (cmd === 'mktree') return 'tree0\n';
    if (cmd === 'commit-tree') {
      const p = rest.indexOf('-p');
      return `${mint(p === -1 ? null : rest[p + 1], rest[rest.indexOf('-m') + 1])}\n`;
    }
    if (cmd === 'push') {
      const atomic = rest[0] === '--atomic';
      const specs = rest.slice(atomic ? 2 : 1).map((s) => s.split(':'));
      pushes.push({ atomic, specs });
      if (atomic && noAtomic) fail('fatal: the receiving end does not support --atomic push');
      api.beforePush?.(api);
      if (denyPush) fail('remote: Permission to origin denied.\nfatal: unable to access: 403');
      const ok = ([sha, ref]) => !refs.has(ref) || descends(sha, refs.get(ref));
      const bad = specs.filter((s) => !ok(s));
      if (bad.length && (atomic || specs.length === 1)) {
        fail(bad.map(([, ref]) => ` ! [rejected] ${ref} (non-fast-forward)`).join('\n'));
      }
      for (const [sha, ref] of specs) refs.set(ref, sha);
      if (hangUp) fail('fatal: the remote end hung up unexpectedly');
      return '';
    }
    if (cmd === 'ls-remote') {
      return rest
        .slice(1)
        .filter((r) => refs.has(r))
        .map((r) => `${refs.get(r)}\t${r}\n`)
        .join('');
    }
    if (cmd === 'fetch') {
      const prune = rest.includes('--prune');
      const specs = rest.slice(rest.indexOf('origin') + 1);
      for (const spec of specs) {
        const [src, dst] = spec.replace(/^\+/, '').split(':');
        if (!src.endsWith('*')) {
          if (!refs.has(src)) fail(`fatal: couldn't find remote ref ${src}`);
          local.set(dst, refs.get(src));
          continue;
        }
        const [sp, dp] = [src.slice(0, -1), dst.slice(0, -1)];
        if (prune) for (const k of [...local.keys()]) if (k.startsWith(dp)) local.delete(k);
        for (const [r, sha] of refs) if (r.startsWith(sp)) local.set(dp + r.slice(sp.length), sha);
      }
      return '';
    }
    if (cmd === 'for-each-ref') {
      const patterns = rest.slice(1);
      return [...local]
        .filter(([r]) => patterns.some((p) => (p.endsWith('/') ? r.startsWith(p) : r === p)))
        .map(([r, sha]) => `${r}\0${sha}\0${objects.get(sha)?.message ?? ''}\x1e`)
        .join('');
    }
    if (cmd === 'cat-file') return `tree tree0\n\n${objects.get(rest[1])?.message ?? ''}`;
    throw new Error(`memRemote: unexpected git ${args.join(' ')}`);
  };
  const api = {
    gitImpl,
    refs,
    objects,
    pushes,
    beforePush,
    set: (ref, message) => refs.set(ref, mint(refs.get(ref) ?? null, message)),
    msg: (ref) => objects.get(refs.get(ref))?.message ?? null,
  };
  return api;
}

// A rival run's live lock message on `subject`, started at `nowMs`.
const lockMsg = (subject, run, nowMs = T0, ttlMinutes = DEFAULT_TTL_MINUTES) =>
  buildLockMessage({
    subject,
    run,
    account: `acct-${run}`,
    startedAt: new Date(nowMs).toISOString(),
    host: 'h',
    ttlMinutes,
  });

// The CLI against the double: → { code, json, err }. `env` defaults to an empty environment, so
// no identity on the box leaks in.
async function cli(m, argv, { env = {}, nowMs = T0, mainDir = configDir, readPlanSnapshot } = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, {
    env,
    mainDir,
    gitImpl: m.gitImpl,
    nowMs,
    readPlanSnapshot: readPlanSnapshot ?? categorySnapshot([]),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  return { code, json: out.length ? JSON.parse(out.at(-1)) : null, err: err.join('\n') };
}

const runOf = (m, s) => parseLockMessage(m.msg(REF(s)))?.run ?? null;

// ── message shape and pure rules ────────────────────────────────────────────────────────────

test('message: the subject line carries plan and run; release markers parse as no lock', () => {
  const body = lockMsg('7', 'R1');
  assert.match(body, /^spec-lock plan=7 run=R1\naccount=acct-R1\nstarted=.+\nhost=h\nttl=90\n$/);
  assert.doesNotMatch(body, /token=|lease=|plans=/);
  assert.deepEqual(parseLockMessage(body), {
    subject: '7',
    run: 'R1',
    account: 'acct-R1',
    started: new Date(T0).toISOString(),
    host: 'h',
    ttl: 90,
  });
  const rel = buildLockReleaseMessage({ subject: '7', run: 'R1', host: 'h', iso: 'x' });
  assert.match(rel, /^spec-lock RELEASED plan=7 run=R1\nhost=h\niso=x\n$/);
  assert.equal(isLockReleaseMessage(rel), true);
  assert.equal(parseLockMessage(rel), null);
  assert.equal(parseLockMessage('spec-sweep-lock account=x\n'), null, 'the retired shape');
});

test('staleness is judged by the holder own TTL; an unreadable start is stale', () => {
  assert.equal(holderTtlMinutes({ ttl: 5 }), 5);
  assert.equal(holderTtlMinutes({ ttl: null }), DEFAULT_TTL_MINUTES);
  const iso = new Date(T0).toISOString();
  assert.equal(isStale(iso, 5, T0 + 4 * MIN), false);
  assert.equal(isStale(iso, 5, T0 + 5 * MIN), true);
  assert.equal(isStale('garbage', 90, T0), true);
  assert.equal(isPermissionDeniedStderr('remote: Permission denied'), true);
  assert.equal(isPermissionDeniedStderr('rejected abc4031def'), false, '403 inside a sha');
});

test('run id: --run, else the session id, else random (plan 7009 S1)', () => {
  assert.deepEqual(resolveRunId({ run: 'my.run:1', env: {} }), { run: 'my.run:1', source: 'flag' });
  assert.throws(() => resolveRunId({ run: 'bad run', env: {} }), /invalid --run/);
  assert.deepEqual(resolveRunId({ env: { COORD_SESSION_ID: 'sess-9' } }), {
    run: 'sess-9',
    source: 'session',
  });
  const ambiguous = { CLAUDE_CODE_SESSION_ID: 'a', CODEX_THREAD_ID: 'b' };
  assert.equal(resolveRunId({ env: ambiguous }).source, 'random');
  assert.match(resolveRunId({ env: {} }).run, /^run-[0-9a-f]{16}$/);
  assert.deepEqual(resolveRunId({ env: {}, random: false }), { run: null, source: 'none' });
});

// Review 7009 69d051, 771421: CLAUDE_SESSION_ID is unset in the harness (stamp-lib.mjs, plan 958),
// so it is never an identity here; a malformed or ambiguous canonical identity falls to random.
test('run id: CLAUDE_SESSION_ID is never read; a malformed identity falls to random', () => {
  assert.equal(resolveRunId({ env: { CLAUDE_SESSION_ID: 'cs-1' } }).source, 'random');
  assert.deepEqual(resolveRunId({ env: { CLAUDE_SESSION_ID: 'cs-1' }, random: false }), {
    run: null,
    source: 'none',
  });
  assert.equal(
    resolveRunId({ env: { COORD_SESSION_ID: 'c-1', CLAUDE_SESSION_ID: 'cs-1' } }).run,
    'c-1',
  );
  assert.equal(resolveRunId({ env: { COORD_SESSION_ID: 'has space' } }).source, 'random');
});

// Review 7009 020761: a session id outside RUN_ID_RX (a `/`, or over 128 characters) gives a
// deterministic run derived from it, so the stamp's no-random resolution names the run acquire used.
test('run id: a session id outside the run shape derives one stable run, the same with random off', () => {
  for (const sid of ['team/a+b=', 'x'.repeat(200)]) {
    const env = { COORD_SESSION_ID: sid };
    const a = resolveRunId({ env });
    assert.equal(a.source, 'session', sid);
    assert.match(a.run, /^s-[0-9a-f]{32}$/);
    assert.ok(RUN_ID_RX.test(a.run));
    assert.deepEqual(resolveRunId({ env }), a, 'stable across calls');
    assert.deepEqual(resolveRunId({ env, random: false }), a, 'the stamp resolves the same run');
  }
  assert.notEqual(
    resolveRunId({ env: { COORD_SESSION_ID: 'a/b' } }).run,
    resolveRunId({ env: { COORD_SESSION_ID: 'a/c' } }).run,
  );
});

test('--plans: digits only, canonicalised once (plan 7009 Done when 8)', () => {
  assert.deepEqual(parsePlanList('007,7,12'), ['7', '12']);
  for (const bad of ['', '7,', '7, 8', 'x', '0', '000', '7-x']) {
    assert.throws(() => parsePlanList(bad), /invalid --plans/, bad);
  }
});

// ── acquire ─────────────────────────────────────────────────────────────────────────────────

test('Done when 1: disjoint sets never wait; an overlapping set takes the rest', async () => {
  const m = memRemote();
  const r1 = await cli(m, ['acquire', '--plans', '101,102', '--run', 'R1', '--account', 'A1']);
  assert.equal(r1.code, 0);
  assert.deepEqual(r1.json, {
    run: 'R1',
    taken: ['101', '102'],
    reacquired: [],
    heldByOthers: [],
    drafts: [],
    deferred: [],
  });
  assert.equal(m.pushes.length, 1, 'one push for both');
  assert.equal(m.pushes[0].atomic, true);
  const r2 = await cli(m, ['acquire', '--plans', '103,104', '--run', 'R2']);
  assert.equal(r2.code, 0);
  assert.deepEqual(r2.json.taken, ['103', '104']);
  const r3 = await cli(m, ['acquire', '--plans', '102,105', '--run', 'R3']);
  assert.equal(r3.code, 0);
  assert.deepEqual(r3.json.taken, ['105']);
  assert.deepEqual(r3.json.heldByOthers, [
    { id: '102', run: 'R1', account: 'A1', started: new Date(T0).toISOString() },
  ]);
  assert.deepEqual(
    ['101', '102', '103', '104', '105'].map((s) => runOf(m, s)),
    ['R1', 'R1', 'R2', 'R2', 'R3'],
  );
  const busy = await cli(m, ['acquire', '--plans', '101', '--run', 'R3']);
  assert.equal(busy.code, 3, 'nothing taken');
  assert.match(busy.err, /plan 101 is held by run R1/);
});

const categoryPlans = (start, count, category) =>
  Array.from({ length: count }, (_, index) => ({ id: String(start + index), category }));

const categorySnapshot = (plans) => () => ({
  listPlans: () =>
    plans.map(({ id, category }) => ({
      id,
      basename: `${id}-${category}-x.md`,
      metadata: { stage: 'stub' },
    })),
});

test('plan 7587 A1: pick by category size, oldest id and existing locks', () => {
  const cases = [
    [categoryPlans(1, 45, 'DQ').reverse(), [], ['1', '2', '3', '4', '5', '6', '7', '8']],
    [
      [
        ...categoryPlans(4, 2, 'UI').reverse(),
        ...categoryPlans(1, 3, 'DQ'),
        ...categoryPlans(6, 1, 'Pipe'),
      ],
      [],
      ['1', '2', '3', '4'],
    ],
    [
      [...categoryPlans(2, 5, 'UI'), ...categoryPlans(1, 1, 'DQ'), ...categoryPlans(7, 4, 'DQ')],
      [],
      ['1', '7', '8', '9', '10'],
    ],
    [[...categoryPlans(1, 1, 'DQ'), ...categoryPlans(2, 1, 'UI')], [], ['1', '2']],
    [categoryPlans(1, 5, null).reverse(), [], ['1', '2', '3', '4']],
    [categoryPlans(5, 10, 'DQ'), [...categoryPlans(1, 3, 'DQ'), ...categoryPlans(4, 1, 'UI')], []],
    [
      [...categoryPlans(6, 10, 'DQ'), ...categoryPlans(16, 3, 'UI')],
      categoryPlans(1, 5, 'DQ'),
      ['6', '7', '8'],
    ],
    [
      [...categoryPlans(4, 3, 'UI'), ...categoryPlans(3, 1, 'DQ')],
      categoryPlans(1, 2, 'DQ'),
      ['3', '4'],
    ],
  ];
  for (const [candidates, held, take] of cases) {
    assert.deepEqual(
      pickSpecPassSet(candidates, held),
      { take },
      JSON.stringify({ candidates, held }),
    );
  }
});

test('plan 7587 A2–A4: pending cap, another run takes deferred stubs, and reacquire is idempotent', async () => {
  const m = memRemote();
  const plans = categoryPlans(101, 10, 'Coord').reverse();
  let reads = 0;
  const readPlanSnapshot = () => {
    reads++;
    return categorySnapshot(plans)();
  };
  const acquire = (run) => cli(m, ['acquire', '--pending', '--run', run], { readPlanSnapshot });
  const oldest = ['101', '102', '103', '104', '105', '106', '107', '108'];
  const first = await acquire('R1');
  assert.equal(first.code, 0);
  assert.equal(reads, 1);
  assert.deepEqual(first.json.taken, oldest);
  assert.deepEqual(first.json.deferred, ['109', '110']);
  for (const id of first.json.deferred) assert.equal(runOf(m, id), null);

  const second = await acquire('R2');
  assert.equal(second.code, 0);
  assert.deepEqual(second.json.taken, ['109', '110']);
  assert.deepEqual(second.json.deferred, []);
  assert.deepEqual(
    second.json.heldByOthers.map(({ id, run }) => [id, run]),
    oldest.map((id) => [id, 'R1']),
  );

  const pushCount = m.pushes.length;
  const again = await acquire('R1');
  assert.equal(again.code, 0);
  assert.deepEqual(again.json.reacquired, oldest);
  assert.deepEqual(again.json.taken, []);
  assert.equal(m.pushes.length, pushCount);
});

test('plan 7587: a config-less repo groups pending stubs by basename category', async () => {
  const result = await cli(memRemote(), ['acquire', '--pending', '--run', 'R1'], {
    mainDir: mkdtempSync(join(tmpdir(), 'spec-sweep-no-config-')),
    readPlanSnapshot: categorySnapshot(categoryPlans(101, 5, 'Coord')),
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.json.taken, ['101', '102', '103', '104', '105']);
  assert.deepEqual(result.json.deferred, []);
});

test('plan 7587 S8: legacy stubs sharing a slug prefix get the mixed cap', async () => {
  const records = ['a', 'b', 'c', 'd', 'e'].map((slug, index) => ({
    id: String(7001 + index),
    basename: `${7001 + index}-fix-${slug}.md`,
    metadata: { stage: 'stub' },
  }));
  const result = await cli(memRemote(), ['acquire', '--pending', '--run', 'R1'], {
    readPlanSnapshot: () => ({ listPlans: () => records }),
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.json.taken, ['7001', '7002', '7003', '7004']);
  assert.deepEqual(result.json.deferred, ['7005']);
});

test('plan 7587 A5: named plans are capped unless folding, and a failed draft lookup warns and continues', async () => {
  const plans = [
    ...categoryPlans(101, 3, 'DQ'),
    ...categoryPlans(104, 2, 'UI'),
    ...categoryPlans(106, 1, 'Pipe'),
  ];
  const argv = ['acquire', '--plans', plans.map(({ id }) => id).join(','), '--run', 'R1'];
  const readPlanSnapshot = categorySnapshot(plans);
  const m = memRemote();
  const capped = await cli(m, argv, { readPlanSnapshot });
  assert.equal(capped.code, 0);
  assert.deepEqual(capped.json.taken, ['101', '102', '103', '104']);
  assert.deepEqual(capped.json.deferred, ['105', '106']);

  const full = await cli(m, ['acquire', '--plans', '105,106', '--run', 'R1'], { readPlanSnapshot });
  assert.equal(full.code, 3);
  assert.deepEqual(full.json.deferred, ['105', '106']);
  assert.match(full.err, /holds 4.*2 deferred/);

  const noSnapshot = () => assert.fail('unexpected plan snapshot');
  const fold = await cli(memRemote(), [...argv, '--fold'], { readPlanSnapshot });
  assert.equal(fold.code, 0);
  assert.deepEqual(
    fold.json.taken,
    plans.map(({ id }) => id),
  );
  assert.deepEqual(fold.json.deferred, []);
  const invalid = await cli(memRemote(), ['acquire', '--fold', '--pending'], {
    readPlanSnapshot: noSnapshot,
  });
  assert.equal(invalid.code, 2);

  const single = await cli(memRemote(), ['acquire', '--plans', '101'], {
    readPlanSnapshot: () => {
      throw new Error('store unavailable');
    },
  });
  assert.match(single.err, /store unavailable/);
  assert.equal(single.code, 0);
  assert.deepEqual(single.json.taken, ['101']);
  assert.deepEqual(single.json.deferred, []);
});

test('plan 7587 A6: unavailable locking leaves deferred plans outside every lock outcome', async () => {
  const m = memRemote({ denyPush: true });
  const plans = categoryPlans(101, 10, 'Coord');
  const r = await cli(m, ['acquire', '--pending', '--run', 'R1'], {
    readPlanSnapshot: categorySnapshot(plans),
  });
  assert.equal(r.code, 4);
  assert.deepEqual(r.json.deferred, ['109', '110']);
  for (const key of ['taken', 'reacquired', 'rolledBack', 'rollbackFailed', 'lost']) {
    assert.deepEqual(
      r.json[key].filter((id) => r.json.deferred.includes(id)),
      [],
      key,
    );
  }
});

test('Done when 2: --pending takes the pending-approval stubs of that moment only', async () => {
  const m = memRemote();
  const records = [
    { id: '201', statusFolder: 'pending-approval', metadata: { stage: 'stub' } },
    { id: '202', statusFolder: 'pending-approval', metadata: { stage: 'stub' } },
    { id: '203', statusFolder: 'ready', metadata: { stage: 'stub' } },
    { id: '205', statusFolder: 'pending-approval', metadata: { stage: 'specced' } },
    // plan 7009 review round 3: --pending is the board's own spec-review gate
    // (build-index-lib specReviewGateCode): taken exactly when it answers 'stub' or 'provenance'.
    { id: '206', statusFolder: 'pending-approval', metadata: {} },
    { id: '207', statusFolder: 'pending-approval', metadata: { stage: '' } },
    { id: '208', statusFolder: 'pending-approval', metadata: { stage: ' Stub ' } },
    {
      id: '209',
      statusFolder: 'pending-approval',
      metadata: { stage: 'stub', specReview: 'abc1234' },
    },
    {
      id: '210',
      statusFolder: 'pending-approval',
      metadata: { stage: 'stub', specReview: 'exempt-mechanical' },
    },
    {
      id: '211',
      statusFolder: 'pending-approval',
      metadata: { stage: 'specced', specReview: 'abc1234', specReviewBy: 'undeclared' },
    },
    {
      id: '212',
      statusFolder: 'pending-approval',
      metadata: { specReview: 'abc1234', specReviewBy: 'Undeclared' },
    },
    {
      id: '213',
      statusFolder: 'pending-approval',
      metadata: { stage: 'stub', specReview: 'abc1234', specReviewBy: 'undeclared' },
    },
    { id: '214', statusFolder: 'pending-approval', metadata: { specReview: 'abc1234' } },
    {
      id: '215',
      statusFolder: 'pending-approval',
      metadata: { stage: 'stub', specReview: 'pending' },
    },
  ].map((record) => ({ ...record, basename: `${record.id}-Coord-x.md` }));
  const readPlanSnapshot = () => ({
    listPlans: ({ status }) => records.filter((r) => !status || r.statusFolder === status),
  });
  // plan 8296: a stub is swept whatever stamp is left on it (209 a sha, 215 a placeholder).
  const firstSet = ['201', '202', '208', '209', '211', '212', '213', '215'];
  assert.deepEqual(await listPendingStubs('/mem', { readSnapshot: readPlanSnapshot }), firstSet);
  const r1 = await cli(m, ['acquire', '--pending', '--run', 'R1'], { readPlanSnapshot });
  assert.equal(r1.code, 0);
  assert.deepEqual(r1.json.taken, firstSet);
  records.push({
    id: '204',
    basename: '204-Coord-x.md',
    statusFolder: 'pending-approval',
    metadata: { stage: 'stub' },
  });
  const r2 = await cli(m, ['acquire', '--pending', '--run', 'R2'], { readPlanSnapshot });
  assert.equal(r2.code, 0);
  assert.deepEqual(r2.json.taken, ['204']);
  assert.deepEqual(
    r2.json.heldByOthers.map((h) => [h.id, h.run]),
    firstSet.map((id) => [id, 'R1']),
  );
  assert.deepEqual([runOf(m, '201'), runOf(m, '202'), runOf(m, '204')], ['R1', 'R1', 'R2']);
  assert.equal(runOf(m, '203'), null, 'a ready plan is not taken');
  const none = await cli(memRemote(), ['acquire', '--pending', '--run', 'R3'], {
    readPlanSnapshot: () => ({ listPlans: () => [] }),
  });
  assert.equal(none.code, 3, 'nothing to ask');
});

test('Done when 3: a rival that moves one ref mid-push leaves it held by others, the rest taken', async () => {
  const m = memRemote({
    beforePush: (api) => {
      if (api.pushes.length === 1) api.set(REF('102'), lockMsg('102', 'RIVAL'));
    },
  });
  const r = await cli(m, ['acquire', '--plans', '101,102,103', '--run', 'R1']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.taken, ['101', '103']);
  assert.deepEqual(
    r.json.heldByOthers.map((h) => [h.id, h.run]),
    [['102', 'RIVAL']],
  );
  assert.equal(m.pushes.length, 2, 'the refused transaction, then the re-judged one');
  assert.equal(runOf(m, '102'), 'RIVAL', 'nothing of R1 on the lost ref');
  for (let c = m.refs.get(REF('102')); c; c = m.objects.get(c)?.parent) {
    assert.doesNotMatch(m.objects.get(c).message, /run=R1/);
  }
});

test('Done when 4: a server without atomic push keeps every one-by-one win', async () => {
  const m = memRemote({ noAtomic: true });
  m.set(REF('302'), lockMsg('302', 'OTHER'));
  m.beforePush = (api) => {
    // the second single push (plan 303) loses to a rival
    if (api.pushes.length === 3) api.set(REF('303'), lockMsg('303', 'RIVAL'));
  };
  const r = await cli(m, ['acquire', '--plans', '301,302,303,304', '--run', 'R1']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.taken, ['301', '304']);
  assert.deepEqual(
    r.json.heldByOthers.map((h) => [h.id, h.run]),
    [
      ['302', 'OTHER'],
      ['303', 'RIVAL'],
    ],
  );
  assert.equal(runOf(m, '301'), 'R1');
  assert.equal(runOf(m, '304'), 'R1');
});

test('Done when 5: the session id makes a second acquire a reacquire; no identity gives a random run', async () => {
  const m = memRemote();
  const env = { COORD_SESSION_ID: 'sess-1' };
  const a = await cli(m, ['acquire', '--plans', '301'], { env });
  assert.equal(a.code, 0);
  assert.equal(a.json.run, 'sess-1');
  assert.deepEqual(a.json.taken, ['301']);
  const pushes = m.pushes.length;
  const b = await cli(m, ['acquire', '--plans', '301'], { env, nowMs: T0 + 10 * MIN });
  assert.equal(b.code, 0);
  assert.deepEqual(b.json, {
    run: 'sess-1',
    taken: [],
    reacquired: ['301'],
    heldByOthers: [],
    drafts: [],
    deferred: [],
  });
  assert.equal(m.pushes.length, pushes, 'a reacquire leaves the lock as it is');
  const c = await cli(m, ['acquire', '--plans', '302']);
  assert.match(c.json.run, /^run-[0-9a-f]{16}$/);
  assert.equal(runOf(m, '302'), c.json.run);
  assert.equal((await cli(m, ['acquire', '--plans', '303', '--run', 'no spaces'])).code, 2);
});

test('Done when 5 (review 020761): an in-shape or off-shape session id reacquires', async () => {
  for (const env of [{ COORD_SESSION_ID: 'cs-77' }, { COORD_SESSION_ID: 'a/b' }]) {
    const m = memRemote();
    const a = await cli(m, ['acquire', '--plans', '311'], { env });
    assert.equal(a.code, 0, JSON.stringify(env));
    assert.deepEqual(a.json.taken, ['311']);
    const b = await cli(m, ['acquire', '--plans', '311'], { env, nowMs: T0 + 10 * MIN });
    assert.equal(b.code, 0);
    assert.deepEqual(b.json, {
      run: a.json.run,
      taken: [],
      reacquired: ['311'],
      heldByOthers: [],
      drafts: [],
      deferred: [],
    });
    assert.equal(runOf(m, '311'), resolveRunId({ env, random: false }).run, 'the stamp names it');
  }
});

test('a stale lock is taken over by CAS, a released one fast-forwarded', async () => {
  const m = memRemote();
  await cli(m, ['acquire', '--plans', '7', '--run', 'R1', '--ttl-minutes', '5']);
  const first = m.refs.get(REF('7'));
  const fresh = await cli(m, ['acquire', '--plans', '7', '--run', 'R2'], { nowMs: T0 + 4 * MIN });
  assert.equal(fresh.code, 3, 'live by its own 5-minute TTL');
  const stale = await cli(m, ['acquire', '--plans', '7', '--run', 'R2'], { nowMs: T0 + 6 * MIN });
  assert.equal(stale.code, 0);
  assert.match(stale.err, /took over stale lock\(s\) 7/);
  assert.equal(m.objects.get(m.refs.get(REF('7'))).parent, first, 'built on the stale tip');
  await cli(m, ['release', '--run', 'R2']);
  const marker = m.refs.get(REF('7'));
  assert.equal(isLockReleaseMessage(m.msg(REF('7'))), true);
  const again = await cli(m, ['acquire', '--plans', '7', '--run', 'R3']);
  assert.equal(again.code, 0);
  assert.equal(m.objects.get(m.refs.get(REF('7'))).parent, marker, 'fast-forward over the marker');
});

test('a push refused for a non-contention reason is locking unavailable (exit 4)', async () => {
  const m = memRemote({ denyPush: true });
  const r = await cli(m, ['acquire', '--plans', '7', '--run', 'R1']);
  assert.equal(r.code, 4);
  assert.equal(r.json.unavailable, true);
  assert.deepEqual(r.json.taken, []);
  assert.match(r.err, /UNAVAILABLE/);
});

// Exit 4 tells the pass to write `Lock: unlocked`, and the dispatch guard denies `unlocked` on a
// live lock of any run, so a partial win kept on exit 4 would deny the pass's own helpers. The
// call rolls back what it newly took and leaves what the run already held (plan 7009).
test('exit 4 rolls back the wins of the same call, never a lock the run held before', async () => {
  const m = memRemote({ noAtomic: true });
  await cli(m, ['acquire', '--plans', '300', '--run', 'R1']);
  const denyOn = (ref) => (api) => {
    if (api.pushes.at(-1).specs.some(([, r]) => r === ref)) {
      const e = new Error('remote: Permission to origin denied.\nfatal: unable to access: 403');
      e.stderr = e.message;
      throw e;
    }
  };
  m.beforePush = denyOn(REF('302'));
  const r = await cli(m, ['acquire', '--plans', '300,301,302', '--run', 'R1']);
  assert.equal(r.code, 4);
  assert.equal(r.json.unavailable, true);
  assert.deepEqual(r.json.taken, []);
  assert.deepEqual(r.json.rolledBack, ['301']);
  assert.deepEqual(r.json.reacquired, ['300']);
  assert.equal(isLockReleaseMessage(m.msg(REF('301'))), true, 'the new win is released');
  assert.equal(runOf(m, '300'), 'R1', 'the lock held before the call stands');
  assert.equal(m.refs.has(REF('302')), false);

  // The roll-back push itself fails: still exit 4, the win listed under rollbackFailed.
  const m2 = memRemote({ noAtomic: true });
  m2.beforePush = (api) => {
    const specs = api.pushes.at(-1).specs;
    const deny = specs.some(([, ref]) => ref === REF('402')) || api.pushes.length > 3;
    if (deny) denyOn(specs[0][1])(api);
  };
  const r2 = await cli(m2, ['acquire', '--plans', '401,402', '--run', 'R1']);
  assert.equal(r2.code, 4);
  assert.deepEqual(r2.json.taken, []);
  assert.deepEqual(r2.json.rollbackFailed, ['401']);
  assert.equal(runOf(m2, '401'), 'R1');
});

// Review 7009 fe6964: a plan the run still holds live after exit 4 (reacquired, or a failed
// roll-back) gets `Lock: run=<run>`, so the answer always carries the three keys the pass reads.
test('the exit-4 answer always carries run, reacquired and rollbackFailed', async () => {
  const m = memRemote({ noAtomic: true });
  await cli(m, ['acquire', '--plans', '500', '--run', 'R1']);
  m.beforePush = (api) => {
    if (api.pushes.at(-1).specs.some(([, r]) => r === REF('502'))) {
      const e = new Error('remote: Permission to origin denied.\nfatal: unable to access: 403');
      e.stderr = e.message;
      throw e;
    }
  };
  const r = await cli(m, ['acquire', '--plans', '500,501,502', '--run', 'R1']);
  assert.equal(r.code, 4);
  assert.equal(r.json.run, 'R1');
  assert.deepEqual(r.json.reacquired, ['500']);
  assert.deepEqual(r.json.rolledBack, ['501']);
  assert.deepEqual(r.json.rollbackFailed, [], 'present even when empty');
  assert.deepEqual(r.json.lost, [], 'present even when empty');
  assert.match(r.err, /Lock: run=R1/, 'the CLI names the plans still held');
  const bare = await cli(memRemote({ denyPush: true }), ['acquire', '--plans', '7', '--run', 'R2']);
  assert.equal(bare.code, 4);
  assert.deepEqual([bare.json.run, bare.json.reacquired, bare.json.rollbackFailed], ['R2', [], []]);
});

// Review 7009 e488c1: a win another run took over before the roll-back is `lost`, not this run's
// `rollbackFailed`, and the CLI never tells the pass it still holds it.
test('exit 4: a win taken over before the roll-back is lost, not rollbackFailed', async () => {
  const m = memRemote({ noAtomic: true });
  m.beforePush = (api) => {
    if (api.pushes.at(-1).specs.some(([, r]) => r === REF('602'))) {
      api.set(REF('601'), lockMsg('601', 'RIVAL'));
      const e = new Error('remote: Permission to origin denied.\nfatal: unable to access: 403');
      e.stderr = e.message;
      throw e;
    }
  };
  const r = await cli(m, ['acquire', '--plans', '601,602', '--run', 'R1']);
  assert.equal(r.code, 4);
  assert.deepEqual(r.json.lost, ['601']);
  assert.deepEqual(r.json.rollbackFailed, []);
  assert.deepEqual(r.json.rolledBack, []);
  assert.doesNotMatch(r.err, /Lock: run=R1/);
  assert.equal(runOf(m, '601'), 'RIVAL', 'the rival lock stands');
});

// Review 7009 5a7e5d: a snapshot fetch that loses a ref race is retried by git-fetch-retry.mjs's
// shared bound, not a bound of this module's own.
test('a snapshot fetch that loses a ref race once is retried and the lock is read', async () => {
  const m = memRemote();
  await cli(m, ['acquire', '--plans', '7', '--run', 'R1']);
  let raced = 0;
  const gitImpl = (dir, args, o) => {
    if (args[0] === 'fetch' && raced === 0) {
      raced += 1;
      const e = new Error(
        'error: fetching ref refs/remotes/spec-lock-snapshot/7 failed: incorrect old value provided',
      );
      e.stderr = e.message;
      throw e;
    }
    return m.gitImpl(dir, args, o);
  };
  const r = await cli({ ...m, gitImpl }, ['acquire', '--plans', '7', '--run', 'R1']);
  assert.equal(r.code, 0, r.err);
  assert.equal(raced, 1);
  assert.deepEqual(r.json.reacquired, ['7']);
});

test('a push that reports failure but landed counts as taken (plan 3554)', async () => {
  const m = memRemote({ hangUp: true });
  const r = await cli(m, ['acquire', '--plans', '7,8', '--run', 'R1']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.taken, ['7', '8']);
});

// ── renew, release, upkeep, status ──────────────────────────────────────────────────────────

test('Done when 6: renew renews every live lock of the run in one push; a taken-over one is lost', async () => {
  const m = memRemote();
  await cli(m, ['acquire', '--plans', '101,102', '--upkeep', '--run', 'R1', '--ttl-minutes', '30']);
  await cli(m, ['acquire', '--plans', '103', '--run', 'R2']);
  const before = m.pushes.length;
  const r = await cli(m, ['renew', '--run', 'R1'], { nowMs: T0 + 20 * MIN });
  assert.equal(r.code, 0);
  assert.deepEqual(r.json, { run: 'R1', renewed: ['101', '102', 'upkeep'], lost: [] });
  assert.equal(m.pushes.length, before + 1, 'one push');
  const h = parseLockMessage(m.msg(REF('101')));
  assert.equal(h.started, new Date(T0 + 20 * MIN).toISOString(), 'fresh start');
  assert.equal(h.ttl, 30, 'the holder own TTL');
  assert.equal(runOf(m, '103'), 'R2', 'another run untouched');

  m.beforePush = (api) => {
    if (api.pushes.length === before + 2) api.set(REF('102'), lockMsg('102', 'RIVAL', T0));
  };
  const lost = await cli(m, ['renew', '--run', 'R1', '--ttl-minutes', '45'], {
    nowMs: T0 + 40 * MIN,
  });
  m.beforePush = null;
  assert.equal(lost.code, 0);
  assert.deepEqual(lost.json.renewed, ['101', 'upkeep']);
  assert.deepEqual(lost.json.lost, ['102']);
  assert.equal(parseLockMessage(m.msg(REF('101'))).ttl, 45);

  const one = await cli(m, ['release', '--run', 'R1', '--plans', '101']);
  assert.equal(one.code, 0);
  assert.deepEqual(one.json.released, ['101']);
  assert.equal(runOf(m, 'upkeep'), 'R1', 'only 101 freed');
  const other = await cli(m, ['release', '--run', 'R2', '--plans', '102']);
  assert.equal(other.code, 0);
  assert.deepEqual(other.json.released, []);
  assert.deepEqual(
    other.json.notHolder.map((x) => [x.id, x.run]),
    [['102', 'RIVAL']],
  );
  assert.equal(runOf(m, '102'), 'RIVAL', 'notHolder frees nothing');
  const rest = await cli(m, ['release', '--run', 'R1']);
  assert.equal(rest.code, 0);
  assert.deepEqual(rest.json.released, ['upkeep']);
  const again = await cli(m, ['release', '--run', 'R1', '--plans', '101']);
  assert.equal(again.code, 0, 'idempotent');
  assert.deepEqual(again.json.absent, ['101']);
  const none = await cli(m, ['renew', '--run', 'R1'], { nowMs: T0 + 41 * MIN });
  assert.equal(none.code, 3, 'none of R1 is live');
  const forced = await cli(m, ['release', '--plans', '102', '--force']);
  assert.equal(forced.code, 0);
  assert.deepEqual(forced.json.released, ['102']);
  assert.match(m.msg(REF('102')), /^spec-lock RELEASED plan=102 run=RIVAL\n/);
});

test('Done when 7: the upkeep subject is first-one-in', async () => {
  const m = memRemote();
  const r1 = await cli(m, ['acquire', '--upkeep', '--run', 'R1'], {
    env: { COORD_ACCOUNT: 'cloud-a' },
  });
  assert.equal(r1.code, 0);
  assert.deepEqual(r1.json.upkeep, { taken: true });
  assert.deepEqual(r1.json.taken, []);
  const r2 = await cli(m, ['acquire', '--upkeep', '--run', 'R2']);
  assert.equal(r2.code, 3);
  assert.deepEqual(r2.json.upkeep, {
    taken: false,
    heldBy: { run: 'R1', account: 'cloud-a', started: new Date(T0).toISOString() },
  });
  const r3 = await cli(m, ['acquire', '--upkeep', '--plans', '9', '--run', 'R2']);
  assert.equal(r3.code, 0, 'a plan taken still counts');
  assert.deepEqual(r3.json.taken, ['9']);
  assert.equal(r3.json.upkeep.taken, false);
});

test('Done when 8: 7, 007 and 0007-x name one lock, at the CLI and in planLockView', async () => {
  const m = memRemote();
  await cli(m, ['acquire', '--plans', '007', '--run', 'R1']);
  assert.ok(m.refs.has(REF('7')));
  const again = await cli(m, ['acquire', '--plans', '7', '--run', 'R1']);
  assert.deepEqual(again.json.reacquired, ['7']);
  const v = planLockView('/mem', '0007-x', { gitImpl: m.gitImpl, nowMs: T0 + MIN });
  assert.equal(v.state, 'live');
  assert.equal(v.id, '7');
  assert.equal(v.run, 'R1');
  assert.equal(v.ttlMinutes, DEFAULT_TTL_MINUTES);
  assert.equal(v.sha, m.refs.get(REF('7')));
  assert.equal(
    planLockView('/mem', '7', { gitImpl: m.gitImpl, nowMs: T0 + 91 * MIN }).state,
    'stale',
  );
  assert.deepEqual(planLockView('/mem', '8', { gitImpl: m.gitImpl }), { state: 'free', id: '8' });
  assert.throws(() => planLockView('/mem', '0', { gitImpl: m.gitImpl }));
  const st = await cli(m, ['status', '--plans', '0007']);
  assert.deepEqual(Object.keys(st.json.runs), ['R1']);
  assert.equal(st.json.runs.R1[0].id, '7');
});

test('status groups live locks by run and marks stale ones', async () => {
  const m = memRemote();
  await cli(m, ['acquire', '--plans', '1,2', '--run', 'R1', '--ttl-minutes', '5']);
  await cli(m, ['acquire', '--plans', '3', '--upkeep', '--run', 'R2']);
  await cli(m, ['acquire', '--plans', '4', '--run', 'R3']);
  await cli(m, ['release', '--run', 'R3']);
  const s = await cli(m, ['status'], { nowMs: T0 + 10 * MIN, env: { COORD_SESSION_ID: 'me' } });
  assert.equal(s.code, 0);
  assert.equal(s.json.run, 'me');
  assert.deepEqual(Object.keys(s.json.runs).sort(), ['R1', 'R2'], 'a released lock is not listed');
  assert.deepEqual(
    s.json.runs.R1.map((x) => [x.id, x.stale, x.ageMinutes]),
    [
      ['1', true, 10],
      ['2', true, 10],
    ],
  );
  assert.deepEqual(
    s.json.runs.R2.map((x) => [x.id, x.stale]),
    [
      ['3', false],
      ['upkeep', false],
    ],
  );
});

test('Done when 11: the retired board-wide shapes exit 2 naming the per-plan form', async () => {
  const m = memRemote();
  for (const argv of [
    ['acquire'],
    ['acquire', '--account', 'x'],
    ['renew', '--sha', 'abc'],
    ['release', '--sha', 'abc'],
    ['renew', '--plans', '1'],
    ['renew', '--run', 'R1', '--plans', '1'],
    ['acquire', '--plans', '1', '--ref', 'refs/heads/x'],
  ]) {
    const r = await cli(m, argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /per plan since plan 7009: acquire --plans/, argv.join(' '));
  }
  assert.equal(m.pushes.length, 0, 'nothing written');
  for (const argv of [
    ['release'],
    ['release', '--force'],
    ['renew'],
    ['acquire', '--plans', '1', '--pending'],
    ['acquire', '--plans', '1', '--ttl-minutes', '0'],
    ['bogus'],
  ]) {
    assert.equal((await cli(m, argv)).code, 2, argv.join(' '));
  }
});

// ── one real bare origin, every verb once (plan 7009 S13) ───────────────────────────────────

test('real git: acquire, status, renew and release on a temp bare origin', async () => {
  const origin = mkdtempSync(join(tmpdir(), 'speclock-origin-'));
  const dir = mkdtempSync(join(tmpdir(), 'speclock-work-'));
  try {
    execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
    const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    g('init', '-q', '-b', 'master');
    g('config', 'user.email', 't@t.t');
    g('config', 'user.name', 'T');
    g('config', 'commit.gpgsign', 'false');
    g('remote', 'add', 'origin', origin);
    writeFileSync(join(dir, 'f.txt'), 'one\n');
    g('add', 'f.txt');
    g('commit', '-qm', 'init');
    g('push', '-q', 'origin', 'master');
    const run = async (argv, nowMs = Date.now()) => {
      const out = [];
      const code = await main(argv, {
        env: {},
        mainDir: dir,
        nowMs,
        out: (s) => out.push(s),
        err: () => {},
      });
      return { code, json: JSON.parse(out.at(-1)) };
    };
    const a = await run(['acquire', '--plans', '11,12', '--upkeep', '--run', 'R1']);
    assert.equal(a.code, 0);
    assert.deepEqual(a.json.taken, ['11', '12']);
    assert.deepEqual(a.json.upkeep, { taken: true });
    const b = await run(['acquire', '--plans', '12,13', '--run', 'R2']);
    assert.deepEqual([b.json.taken, b.json.heldByOthers.map((h) => h.run)], [['13'], ['R1']]);
    const s = await run(['status']);
    assert.deepEqual(
      s.json.runs.R1.map((x) => x.id),
      ['11', '12', 'upkeep'],
    );
    const r = await run(['renew', '--run', 'R1']);
    assert.deepEqual([r.code, r.json.renewed], [0, ['11', '12', 'upkeep']]);
    const rel = await run(['release', '--run', 'R1']);
    assert.deepEqual([rel.code, rel.json.released], [0, ['11', '12', 'upkeep']]);
    const tip = execFileSync('git', ['ls-remote', origin, REF('11')], { encoding: 'utf8' });
    assert.ok(tip.trim(), 'the ref survives release');
    const c = await run(['acquire', '--plans', '11', '--run', 'R2']);
    assert.deepEqual(c.json.taken, ['11'], 'a released lock is free');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(origin, { recursive: true, force: true });
  }
});

test('drafts are skipped for pending, named and fold locks', async () => {
  const rows = [
    { id: '100', statusFolder: 'drafts' },
    { id: '101', statusFolder: 'pending-approval', metadata: { stage: 'stub' } },
  ];
  const readPlanSnapshot = () => ({
    listPlans: ({ status }) => rows.filter((r) => !status || r.statusFolder === status),
  });
  for (const flags of [
    ['--pending'],
    ['--plans', '100,101'],
    ['--plans', '100,101', '--fold'],
    ['--plans', '100'],
  ]) {
    const m = memRemote();
    const r = await cli(m, ['acquire', ...flags, '--run', 'R1'], { readPlanSnapshot });
    const alone = flags[1] === '100';
    assert.equal(r.code, alone ? 3 : 0, r.err);
    assert.deepEqual(r.json.taken, alone ? [] : ['101']);
    assert.equal(runOf(m, '100'), null);
    if (flags[0] === '--plans') {
      assert.deepEqual(r.json.drafts, ['100']);
      assert.match(r.err, /100.*still being discussed/);
    }
  }
});

// ── a lost pick is refilled (acquire --pending only) ────────────────────────────────────────

const ids = (from, count) => Array.from({ length: count }, (_, i) => String(from + i));
const steal = (api, stolen) => {
  for (const id of stolen) api.set(REF(id), lockMsg(id, 'RIVAL'));
};
const denied = () => {
  const e = new Error('remote: Permission to origin denied.\nfatal: unable to access: 403');
  e.stderr = e.message;
  throw e;
};
const pending = (m, plans, argv = [], opts = {}) =>
  cli(m, ['acquire', '--pending', '--run', 'R1', ...argv], {
    readPlanSnapshot: categorySnapshot(plans),
    ...opts,
  });

test('a wholly or partly stolen pick is refilled from the deferred plans, within the cap', async () => {
  for (const [stolen, taken] of [
    [ids(101, 8), ids(109, 2)],
    [ids(101, 2), ids(103, 8)],
  ]) {
    const m = memRemote({
      beforePush: (api) => {
        if (api.pushes.length === 1) steal(api, stolen);
      },
    });
    const r = await pending(m, categoryPlans(101, 10, 'DQ'));
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json.taken, taken);
    assert.equal(r.json.holds, taken.length);
    assert.deepEqual(r.json.deferred, []);
    assert.deepEqual(
      r.json.heldByOthers.map((h) => h.id),
      stolen,
    );
  }
});

test('a refill picks by category from what is left, counting the live locks of the run', async () => {
  const plans = [
    ...categoryPlans(101, 8, 'DQ'),
    ...categoryPlans(109, 3, 'UI'),
    ...categoryPlans(112, 3, 'Pipe'),
  ];
  const m = memRemote({
    beforePush: (api) => {
      if (api.pushes.length === 1) steal(api, ids(101, 8));
    },
  });
  const r = await pending(m, plans);
  assert.deepEqual(r.json.taken, ids(109, 4), 'two categories fall under the mixed cap');
  assert.deepEqual(r.json.deferred, ['113', '114']);
  assert.equal(r.json.holds, 4);

  // Two locks held before the call, one of them on a plan that is no longer pending.
  const m2 = memRemote();
  m2.set(REF('900'), lockMsg('900', 'R1'));
  m2.set(REF('101'), lockMsg('101', 'R1'));
  m2.set(REF('upkeep'), lockMsg('upkeep', 'R1'));
  m2.beforePush = (api) => {
    if (api.pushes.length === 1) steal(api, ['109', '110']);
  };
  const mixed = [...categoryPlans(101, 6, 'DQ'), ...categoryPlans(109, 6, 'UI')];
  const r2 = await pending(m2, mixed, ['--upkeep']);
  assert.equal(r2.code, 0, r2.err);
  assert.deepEqual(r2.json.reacquired, ['101']);
  assert.deepEqual(r2.json.taken, ['102', '103'], 'DQ is now the larger group');
  assert.deepEqual(r2.json.deferred, [...ids(104, 3), ...ids(111, 4)]);
  assert.equal(r2.json.holds, SPEC_PASS_MIXED_CAP, '900, 101 and two takes; no upkeep');
});

test('refills stop after ACQUIRE_ROUNDS rounds and report nothing held', async () => {
  let picked = [];
  const m = memRemote({
    beforePush: (api) => {
      const next = api.pushes.at(-1).specs.map(([, ref]) => ref.split('/').at(-1));
      picked = picked.concat(next);
      steal(api, next);
    },
  });
  const r = await pending(m, categoryPlans(101, 30, 'DQ'));
  assert.equal(r.code, 3);
  assert.equal(m.pushes.length, ACQUIRE_ROUNDS);
  assert.equal(r.json.holds, 0);
  assert.deepEqual(r.json.taken, []);
  assert.deepEqual(r.json.deferred, ids(125, 6));
  assert.deepEqual(
    r.json.heldByOthers.map((h) => h.id),
    picked,
  );
});

test('a refill takes only plans that are still pending', async () => {
  let reads = 0;
  const readPlanSnapshot = () => categorySnapshot(categoryPlans(101, reads++ ? 9 : 10, 'DQ'))();
  const m = memRemote({
    beforePush: (api) => {
      if (api.pushes.length === 1) steal(api, ids(101, 8));
    },
  });
  const r = await cli(m, ['acquire', '--pending', '--run', 'R1'], { readPlanSnapshot });
  assert.deepEqual(r.json.taken, ['109']);
  assert.deepEqual(r.json.deferred, []);
});

test('exit 4 in a refill releases the takes of every round and keeps older locks', async () => {
  const m = memRemote();
  m.set(REF('100'), lockMsg('100', 'R1'));
  m.beforePush = (api) => {
    if (api.pushes.length === 1) steal(api, ['101']);
    // Push 1 is refused, push 2 takes the rest, push 3 is the refill; a rival takes 102 first.
    if (api.pushes.length === 3) {
      steal(api, ['102']);
      denied();
    }
  };
  const r = await pending(m, categoryPlans(100, 12, 'DQ'), ['--upkeep']);
  assert.equal(r.code, 4, r.err);
  assert.deepEqual(r.json.taken, []);
  assert.deepEqual(r.json.reacquired, ['100']);
  assert.deepEqual(r.json.lost, ['102']);
  assert.deepEqual(r.json.rolledBack, [...ids(103, 5), 'upkeep']);
  assert.deepEqual(r.json.rollbackFailed, []);
  assert.deepEqual(r.json.upkeep, { taken: false });
  assert.deepEqual(
    r.json.heldByOthers.map((h) => h.id),
    ['101'],
  );
  assert.equal(r.json.holds, 1);
  assert.equal(runOf(m, '100'), 'R1');
  assert.equal(isLockReleaseMessage(m.msg(REF('103'))), true);
});

test('a failed read in a refill is never read as contention', async () => {
  for (const stolen of [ids(101, 2), ids(101, 8)]) {
    const m = memRemote({
      beforePush: (api) => {
        if (api.pushes.length === 1) steal(api, stolen);
      },
    });
    let reads = 0;
    const readPlanSnapshot = () => {
      if (reads++) throw new Error('store unreachable');
      return categorySnapshot(categoryPlans(101, 10, 'DQ'))();
    };
    const r = await cli(m, ['acquire', '--pending', '--run', 'R1'], { readPlanSnapshot });
    assert.match(r.err, /store unreachable/);
    if (stolen.length === 8) {
      assert.equal(r.code, 2, 'nothing held: the failure is the answer');
    } else {
      assert.equal(r.code, 0);
      assert.deepEqual(r.json.taken, ids(103, 6));
      assert.equal(r.json.holds, 6);
    }
  }
});

test('named requests are not refilled and carry no holds count', async () => {
  for (const fold of [[], ['--fold']]) {
    const m = memRemote({
      beforePush: (api) => {
        if (api.pushes.length === 1) steal(api, ids(101, 8));
      },
    });
    const argv = ['acquire', '--plans', ids(101, 10).join(','), '--run', 'R1', ...fold];
    const r = await cli(m, argv, {
      readPlanSnapshot: categorySnapshot(categoryPlans(101, 10, 'DQ')),
    });
    assert.deepEqual(r.json.taken, fold.length ? ['109', '110'] : []);
    assert.equal(m.pushes.length, fold.length ? 2 : 1);
    assert.equal('holds' in r.json, false);
  }
});
