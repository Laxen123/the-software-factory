// scripts/drain-status.test.mjs — plan 3619.
//
// New test FILE justification (CLAUDE.md § "A new `scripts/*.test.mjs` FILE requires a one-line
// justification"): the name-pair of a genuinely new module, `scripts/drain-status.mjs`. There is no
// existing name-paired file to fold into.
//
// The module writes with git PLUMBING and reads from origin, so every test here injects `_git` and
// asserts on the exact argv the module would run — the same style `coord-git.test.mjs` uses for
// deadSeedVerdict. Two properties carry the weight and are asserted directly rather than inferred:
// the commit is PINNED TO ITS FORK SNAPSHOT (so the pre-push exemption keeps firing after master
// moves), and every unreadable/garbage status degrades to "no status" rather than to a state that
// could suspend a dead-seed clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeNoRepoRoot } from '../test-helpers/no-repo-root.mjs';
import { DRAIN_STATUS_PATH_RX } from './compute-push-diff.mjs';
import {
  DRAIN_STATUS_REF_GLOB,
  DRAIN_STATUS_FETCH_REFSPEC,
  main,
  buildStatusPayload,
  clearDrainStatus,
  parseStatusHeads,
  parseStatusPayload,
  planIdFromSlug,
  countHeldCommits,
  readDrainStatuses,
  statusBranchFor,
  statusPathFor,
  statusRefFor,
  writeDrainStatus,
  parseGateWalls,
} from './drain-status.mjs';

const SLUG = '3595-SOL-Infra-recurring-oneoff-archive-sweep';
const SHA_MASTER = 'm'.repeat(40).replace(/m/g, 'a');
const SHA_PREV = 'b'.repeat(40);
const SHA_BLOB = 'c'.repeat(40);
const SHA_TREE = 'd'.repeat(40);
const SHA_COMMIT = 'e'.repeat(40);

const WALL_LOG = [
  '2026-10-09T01:00:00Z branch=work gate=old result=pass dur_s=99 sel=full',
  '2026-10-09T02:00:00Z branch=work gate=pytest result=pass dur_s=312 sel=full',
  '2026-10-09T02:01:00Z branch=other gate=foreign result=pass dur_s=9 sel=full',
  '2026-10-09T02:02:00Z branch=work gate=battery result=fail dur_s=140 sel=full',
  '2026-10-09T02:03:00Z branch=work gate=battery result=pass dur_s=12 sel=full',
  '2026-10-09T02:03:30Z branch=work gate=unknown result=pass dur_s=20 sel=full',
  '2026-10-09T02:04:00Z branch=work gate=unknown result=fail dur_s=unknown sel=full',
  '2026-10-09T02:05:00Z branch=work gate=deploy result=pass dur_s=40 sel=full phase=deploy',
  '# malformed trailing line',
].join('\n');

test('parseGateWalls: latest push block on this branch, latest gate wins', () => {
  assert.deepEqual(parseGateWalls(WALL_LOG, 'work'), {
    gateWalls: { battery: 12, pytest: 312 },
    gateWallsAt: '2026-10-09T02:04:00.000Z',
  });
  assert.equal(parseGateWalls(WALL_LOG, 'absent'), null);
});

test('parseGateWalls: tolerates old rows, phase=prep rows and hook rows carrying sha= and reason= (plan 4669 T7)', () => {
  const log = [
    // old row: no phase/sha/reason
    '2026-10-09T02:00:00Z branch=work gate=pytest result=pass dur_s=312 sel=full',
    // prep row (another writer): must be ignored, never counted as push cost
    '2026-10-09T02:01:00Z branch=work gate=build result=pass dur_s=500 sel=full phase=prep',
    // new hook rows: sha= always, reason= on FULL verdicts, failed= still last
    '2026-10-09T02:02:00Z branch=work gate=scripts-battery result=pass dur_s=77 sel=full sha=abc123def456 reason=selector-failed',
    '2026-10-09T02:03:00Z branch=work gate=mobile-gate result=pass dur_s=21 sel=n/a sha=abc123def456',
    '2026-10-09T02:04:00Z branch=work gate=data-dependency result=fail dur_s=3 sel=full sha=abc123def456 reason=forced failed=a.test.mjs',
  ].join('\n');
  assert.deepEqual(parseGateWalls(log, 'work'), {
    gateWalls: { pytest: 312, 'scripts-battery': 77, 'mobile-gate': 21, 'data-dependency': 3 },
    gateWallsAt: '2026-10-09T02:04:00.000Z',
  });
});

test('writeDrainStatus: injected telemetry is additive and keeps heartbeat-only path', () => {
  const root = makeNoRepoRoot('drain-walls-');
  try {
    const logPath = join(root, 'telemetry.log');
    writeFileSync(logPath, WALL_LOG);
    writeFileSync(join(root, 'gate-outcome-telemetry.log'), WALL_LOG);
    let published;
    const { calls, _git } = recordingGit([
      [(a) => a[0] === 'hash-object', SHA_BLOB],
      [(a) => a[0] === 'rev-parse' && a[1] === '--abbrev-ref', 'work'],
      [(a) => a[0] === 'rev-parse' && a[1] === '--git-common-dir', root],
    ]);
    const seam = (dir, args, opts) => {
      if (args[0] === 'hash-object') published = JSON.parse(readFileSync(args[2], 'utf8'));
      return _git(dir, args, opts);
    };
    for (const telemetryLogPath of [logPath, undefined, join(root, 'missing'), root]) {
      const r = writeDrainStatus(
        root,
        SLUG,
        { branch: 'work' },
        {
          _git: seam,
          telemetryLogPath,
        },
      );
      assert.match(r.path, DRAIN_STATUS_PATH_RX);
      if (telemetryLogPath === logPath || telemetryLogPath === undefined) {
        assert.deepEqual(published.gateWalls, { battery: 12, pytest: 312 });
        assert.equal(published.gateWallsAt, '2026-10-09T02:04:00.000Z');
      } else {
        assert.equal('gateWalls' in published, false);
        assert.equal('gateWallsAt' in published, false);
      }
    }
    assert.equal(calls.filter((a) => a[0] === 'push').length, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('naming: the slug decides the path, the branch and the ref', () => {
  assert.equal(statusPathFor(SLUG), `.drain-status/${SLUG}.json`);
  assert.equal(statusBranchFor(SLUG), `claude/status/${SLUG}`);
  assert.equal(statusRefFor(SLUG), `refs/heads/claude/status/${SLUG}`);
  assert.equal(DRAIN_STATUS_REF_GLOB, 'refs/heads/claude/status/*');
});

test('the status namespace does NOT collide with the execution-branch glob', () => {
  // Load-bearing, not cosmetic: `queue-drain.mjs` and `reconcile-worktree-branches.mjs` both read
  // `refs/heads/claude/drain-*` and mine a plan id out of every name they match. A status branch
  // under that glob would be parsed as an EXECUTION branch — i.e. as work awaiting adoption.
  assert.equal(statusBranchFor(SLUG).startsWith('claude/drain-'), false);
  assert.match(statusBranchFor(SLUG), /^claude\/status\//);
});

test('planIdFromSlug: the same id grammar the execution-branch regexes use', () => {
  assert.equal(planIdFromSlug(SLUG), '3595');
  assert.equal(planIdFromSlug('3595'), '3595');
  // A legacy date-slugged name must NOT yield `2026` — the exact false-id trap
  // ORIGIN_EXECUTED_BRANCH_RXS documents, mirrored here so the two cannot drift.
  assert.equal(planIdFromSlug('2026-05-17-vetpris-thing'), null);
  assert.equal(planIdFromSlug('batch-2026-07-05-coord'), null);
  assert.equal(planIdFromSlug(''), null);
});

test('parseStatusHeads: reads its own refs out of a MIXED ls-remote payload', () => {
  // The whole namespace rides queue-drain's single ls-remote alongside the drain markers and the
  // worktree branches, so this parser must ignore everything that is not its own.
  const heads = parseStatusHeads(
    [
      `${SHA_PREV}\trefs/heads/claude/drain-3595-SOL-Infra-x`,
      `${SHA_MASTER}\trefs/heads/worktree-3600-Coord-y`,
      `${SHA_COMMIT}\trefs/heads/claude/status/${SLUG}`,
      `${SHA_TREE}\trefs/heads/claude/status/0912-Pipe-padded`,
      'garbage line with no tab',
      '',
    ].join('\n'),
  );
  assert.deepEqual(
    heads.map((h) => [h.slug, h.planId, h.sha]),
    [
      [SLUG, '3595', SHA_COMMIT],
      ['0912-Pipe-padded', '0912', SHA_TREE],
    ],
  );
});

test('buildStatusPayload: carries heartbeat, held commits and the failing gate', () => {
  const payload = buildStatusPayload({
    slug: SLUG,
    branch: 'claude/drain-3595-SOL-Infra-x',
    blockedOn: 'scripts-battery',
    heldCommits: 4,
    session: 'cse_01DypFRSuzjnWGnLodeBDWiC',
    nowMs: Date.parse('2026-09-01T20:40:00Z'),
  });
  assert.equal(payload.planId, '3595', 'the plan id is derived from the slug when not passed');
  assert.equal(payload.heartbeatAt, '2026-09-01T20:40:00.000Z');
  assert.equal(payload.heldCommits, 4);
  assert.equal(payload.blockedOn, 'scripts-battery');
});

test('parseStatusPayload: a well-formed payload round-trips to epoch ms', () => {
  const raw = JSON.stringify(
    buildStatusPayload({
      slug: SLUG,
      blockedOn: 'pytest-backend-scripts',
      heldCommits: 2,
      nowMs: Date.parse('2026-09-01T20:40:00Z'),
    }),
  );
  const parsed = parseStatusPayload(raw);
  assert.equal(parsed.heartbeatMs, Date.parse('2026-09-01T20:40:00Z'));
  assert.equal(parsed.blockedOn, 'pytest-backend-scripts');
  assert.equal(parsed.heldCommits, 2);
  assert.equal(parsed.planId, '3595');
});

for (const [label, raw] of [
  ['not JSON at all', 'not json {{{'],
  ['a JSON scalar', '"just a string"'],
  ['null', 'null'],
  ['an object with no heartbeat', '{"slug":"3595-x"}'],
  ['an unparsable heartbeat', '{"slug":"3595-x","heartbeatAt":"whenever"}'],
]) {
  test(`parseStatusPayload: ${label} degrades to NO status`, () => {
    // A published status is EVIDENCE, not a flag. Anything that does not parse must land on null,
    // because the caller turns a parsed heartbeat into a SUSPENDED dead-seed clock — suspending
    // that clock on garbage is how a plan gets pinned out of selection by a corrupt file.
    assert.equal(parseStatusPayload(raw), null);
  });
}

test('parseStatusPayload: hostile field TYPES are dropped, not trusted through', () => {
  const parsed = parseStatusPayload(
    JSON.stringify({
      slug: SLUG,
      heartbeatAt: '2026-09-01T20:40:00Z',
      heldCommits: 'lots',
      blockedOn: { gate: 'battery' },
      session: 42,
    }),
  );
  assert.equal(parsed.heldCommits, null);
  assert.equal(parsed.blockedOn, null);
  assert.equal(parsed.session, null);
  assert.equal(parsed.heartbeatMs, Date.parse('2026-09-01T20:40:00Z'));
});

// ── write ───────────────────────────────────────────────────────────────────

// A stub that behaves like a COMPLIANT git seam: it forwards `opts.env` (so the `git var` identity
// probe sees the injected author name) and, like real `read-tree`, creates the index file that
// GIT_INDEX_FILE points at. `writeDrainStatus` refuses to build a tree without both, because a seam
// that silently drops env would run the index work against the caller's REAL index and stage a
// stray `.drain-status/*.json` into the very commit a drain is about to push.
function recordingGit(responses, { honourEnv = true, createIndex = true } = {}) {
  const calls = [];
  const _git = (_dir, args, opts = {}) => {
    calls.push(args);
    if (args[0] === 'var') {
      return honourEnv
        ? `${opts.env?.GIT_AUTHOR_NAME ?? ''} <x> 0 +0000`
        : 'someone else <x> 0 +0000';
    }
    if (args[0] === 'read-tree' && createIndex && opts.env?.GIT_INDEX_FILE) {
      writeFileSync(opts.env.GIT_INDEX_FILE, '');
    }
    for (const [match, out] of responses) if (match(args)) return out;
    return '';
  };
  return { calls, _git };
}

test('writeDrainStatus: a FIRST write parents on origin/master and pushes the status ref', () => {
  const { calls, _git } = recordingGit([
    [(a) => a[0] === 'ls-remote', ''], // no status branch yet
    [(a) => a[0] === 'rev-parse', `${SHA_MASTER}\n`],
    [(a) => a[0] === 'hash-object', `${SHA_BLOB}\n`],
    [(a) => a[0] === 'write-tree', `${SHA_TREE}\n`],
    [(a) => a[0] === 'commit-tree', `${SHA_COMMIT}\n`],
  ]);
  const r = writeDrainStatus(
    '/repo',
    SLUG,
    { blockedOn: 'scripts-battery', heldCommits: 4, nowMs: Date.parse('2026-09-01T20:40:00Z') },
    { _git },
  );

  const readTree = calls.find((a) => a[0] === 'read-tree');
  assert.deepEqual(readTree.slice(0, 2), ['read-tree', SHA_MASTER]);
  const commitTree = calls.find((a) => a[0] === 'commit-tree');
  assert.deepEqual(commitTree.slice(0, 4), ['commit-tree', SHA_TREE, '-p', SHA_MASTER]);
  const updateIndex = calls.find((a) => a[0] === 'update-index');
  assert.equal(updateIndex[3], `100644,${SHA_BLOB},${statusPathFor(SLUG)}`);
  const push = calls.find((a) => a[0] === 'push');
  assert.deepEqual(push, ['push', '--quiet', 'origin', `${SHA_COMMIT}:${statusRefFor(SLUG)}`]);
  assert.equal(r.branch, statusBranchFor(SLUG));
  assert.equal(r.commit, SHA_COMMIT);
});

test('writeDrainStatus: a HEARTBEAT pins its tree to the previous status tip, never to origin/master', () => {
  // THE load-bearing property of the whole channel. Re-reading origin/master on each heartbeat is
  // the tempting shape: once master advances, the branch's fork-point diff would then carry every
  // intervening master change, the content-based pre-push exemption would stop firing, and the
  // status push — the one push that must get out while the gate is red — would start running the
  // full battery. Pinning to the fork snapshot keeps the branch's entire diff equal to one file.
  const { calls, _git } = recordingGit([
    [(a) => a[0] === 'ls-remote', `${SHA_PREV}\trefs/heads/claude/status/${SLUG}\n`],
    [(a) => a[0] === 'hash-object', `${SHA_BLOB}\n`],
    [(a) => a[0] === 'write-tree', `${SHA_TREE}\n`],
    [(a) => a[0] === 'commit-tree', `${SHA_COMMIT}\n`],
  ]);
  writeDrainStatus('/repo', SLUG, { blockedOn: 'pytest-backend-scripts' }, { _git });

  assert.deepEqual(
    calls.find((a) => a[0] === 'read-tree').slice(0, 2),
    ['read-tree', SHA_PREV],
    'the tree comes from the previous status tip',
  );
  assert.deepEqual(
    calls.find((a) => a[0] === 'commit-tree').slice(2, 4),
    ['-p', SHA_PREV],
    'and so does the parent — the push stays a fast-forward',
  );
  assert.equal(
    calls.some((a) => a[0] === 'rev-parse' && a.includes('origin/master')),
    false,
    'origin/master is never consulted once the branch exists',
  );
});

test('writeDrainStatus: nothing in the caller working tree is touched', () => {
  // A drain heartbeats mid-gate, from inside a dirty worktree holding the very commits it is
  // trying to push. A checkout, a branch switch or a bare `git add` here would disturb the work.
  const { calls, _git } = recordingGit([
    [(a) => a[0] === 'ls-remote', ''],
    [(a) => a[0] === 'rev-parse', `${SHA_MASTER}\n`],
    [(a) => a[0] === 'hash-object', `${SHA_BLOB}\n`],
    [(a) => a[0] === 'write-tree', `${SHA_TREE}\n`],
    [(a) => a[0] === 'commit-tree', `${SHA_COMMIT}\n`],
  ]);
  writeDrainStatus('/repo', SLUG, {}, { _git });
  for (const forbidden of ['checkout', 'switch', 'add', 'commit', 'stash', 'reset', 'branch']) {
    assert.equal(
      calls.some((a) => a[0] === forbidden),
      false,
      `writeDrainStatus must never run \`git ${forbidden}\``,
    );
  }
});

test('clearDrainStatus: deletes the ref, and is a no-op when there is nothing to delete', () => {
  const present = recordingGit([
    [(a) => a[0] === 'ls-remote', `${SHA_PREV}\trefs/heads/claude/status/${SLUG}\n`],
  ]);
  assert.deepEqual(clearDrainStatus('/repo', SLUG, { _git: present._git }), { deleted: true });
  assert.deepEqual(
    present.calls.find((a) => a[0] === 'push'),
    ['push', '--quiet', 'origin', `:${statusRefFor(SLUG)}`],
  );

  const absent = recordingGit([[(a) => a[0] === 'ls-remote', '']]);
  assert.deepEqual(clearDrainStatus('/repo', SLUG, { _git: absent._git }), { deleted: false });
  assert.equal(
    absent.calls.some((a) => a[0] === 'push'),
    false,
    'no ref, no push — clear is idempotent',
  );
});

// ── read ────────────────────────────────────────────────────────────────────

test('readDrainStatuses: ONE fetch for the whole namespace, then local reads', () => {
  const heads = parseStatusHeads(
    [
      `${SHA_COMMIT}\trefs/heads/claude/status/${SLUG}`,
      `${SHA_PREV}\trefs/heads/claude/status/3600-Coord-other`,
    ].join('\n'),
  );
  const calls = [];
  const statuses = readDrainStatuses('/repo', heads, {
    log: () => {},
    _git: (_dir, args) => {
      calls.push(args);
      if (args[0] === 'fetch') return '';
      return JSON.stringify(
        buildStatusPayload({
          slug: args[1].includes('3600') ? '3600-Coord-other' : SLUG,
          blockedOn: 'scripts-battery',
          heldCommits: 4,
          nowMs: Date.parse('2026-09-01T20:40:00Z'),
        }),
      );
    },
  });
  assert.equal(calls.filter((a) => a[0] === 'fetch').length, 1, 'exactly one network round trip');
  assert.deepEqual([...statuses.keys()], ['3595', '3600']);
  assert.equal(statuses.get('3595').heartbeatMs, Date.parse('2026-09-01T20:40:00Z'));
  assert.equal(statuses.get('3595').blockedOn, 'scripts-battery');
});

test('readDrainStatuses: no heads means no fetch at all', () => {
  // The normal case — nobody is gate-blocked — must cost nothing.
  let called = false;
  const statuses = readDrainStatuses('/repo', [], {
    _git: () => {
      called = true;
      return '';
    },
  });
  assert.equal(statuses.size, 0);
  assert.equal(called, false);
});

test('readDrainStatuses: a failed fetch fails OPEN and LOUDLY', () => {
  // Fail-open in the same direction as the gate it feeds: an unreadable status namespace degrades
  // to the pre-3619 behaviour (the ordinary dead-seed age test), never to a silent suspension.
  const logged = [];
  const statuses = readDrainStatuses(
    '/repo',
    parseStatusHeads(`${SHA_COMMIT}\trefs/heads/claude/status/${SLUG}`),
    {
      log: (m) => logged.push(m),
      _git: (_dir, args) => {
        if (args[0] === 'fetch') throw new Error('network is down');
        return '';
      },
    },
  );
  assert.equal(statuses.size, 0);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /WARNING/);
  assert.match(logged[0], /network is down/);
});

test('readDrainStatuses: one unreadable status does not lose the others', () => {
  const heads = parseStatusHeads(
    [
      `${SHA_COMMIT}\trefs/heads/claude/status/${SLUG}`,
      `${SHA_PREV}\trefs/heads/claude/status/3600-Coord-other`,
    ].join('\n'),
  );
  const logged = [];
  const statuses = readDrainStatuses('/repo', heads, {
    log: (m) => logged.push(m),
    _git: (_dir, args) => {
      if (args[0] === 'fetch') return '';
      if (args[1].includes('3600')) throw new Error('object missing');
      return JSON.stringify(buildStatusPayload({ slug: SLUG, nowMs: 1_700_000_000_000 }));
    },
  });
  assert.deepEqual([...statuses.keys()], ['3595']);
  assert.equal(logged.length, 1);
});

test('readDrainStatuses: a head whose slug yields no plan id is skipped', () => {
  const statuses = readDrainStatuses(
    '/repo',
    parseStatusHeads(`${SHA_COMMIT}\trefs/heads/claude/status/2026-05-17-legacy-slug`),
    {
      log: () => {},
      _git: () => JSON.stringify(buildStatusPayload({ slug: 'x', nowMs: 1_700_000_000_000 })),
    },
  );
  assert.equal(statuses.size, 0);
});

test('writeDrainStatus: REFUSES a git seam that drops opts.env, before mutating anything', () => {
  // The guarantee this module sells is "nothing in the caller's working tree is touched", and it
  // rests entirely on `opts.env` reaching git so GIT_INDEX_FILE redirects the index. A seam that
  // drops env would instead run read-tree/update-index against the caller's REAL index, staging a
  // stray status file into the commit a drain is about to push — the exact pollution this design
  // avoided by keeping status off the work marker. So it is checked, not assumed. Found by
  // exercising the module against a scratch remote with a lying stub, which did precisely that.
  const { calls, _git } = recordingGit([], { honourEnv: false });
  assert.throws(
    () => writeDrainStatus('/repo', SLUG, {}, { _git }),
    /does not pass `opts.env` through/,
  );
  assert.deepEqual(
    calls.map((a) => a[0]),
    ['var'],
    'it refuses BEFORE touching the index',
  );
});

test('writeDrainStatus: REFUSES when GIT_INDEX_FILE was not honoured, before write-tree', () => {
  // Belt-and-braces behind the probe: real `read-tree` creates the index it writes, so an absent
  // temp file after it proves the redirect did not take — abort rather than commit a tree built
  // from the caller's real index.
  const { calls, _git } = recordingGit([[(a) => a[0] === 'rev-parse', `${SHA_MASTER}\n`]], {
    createIndex: false,
  });
  assert.throws(
    () => writeDrainStatus('/repo', SLUG, {}, { _git }),
    /GIT_INDEX_FILE was not honoured/,
  );
  assert.equal(
    calls.some((a) => a[0] === 'write-tree' || a[0] === 'commit-tree' || a[0] === 'push'),
    false,
    'nothing is written or pushed once the redirect is known to have failed',
  );
});

test('countHeldCommits: counts what this sandbox holds unpushed, and is ADVISORY on failure', () => {
  // Regression pin (delta-review finding, 10 finders): swapping the hand-rolled flag parser for the
  // shared one deleted this helper and left its call site behind, so `write` WITHOUT an explicit
  // `--held-commits` — the way the routine prompt actually calls it — died with a ReferenceError.
  // The live probe missed it because it passed the flag. This walks the default path instead.
  const calls = [];
  assert.equal(
    countHeldCommits('/repo', 'claude/drain-3595-x', {
      _exec: (cmd, args) => {
        calls.push(args);
        return '4\n';
      },
    }),
    4,
  );
  assert.deepEqual(calls[0], [
    '-C',
    '/repo',
    'rev-list',
    '--count',
    'origin/claude/drain-3595-x..HEAD',
  ]);

  // No branch ⇒ the tracking upstream.
  countHeldCommits('/repo', null, { _exec: (_c, args) => (calls.push(args), '0\n') });
  assert.deepEqual(calls[1], ['-C', '/repo', 'rev-list', '--count', '@{u}..HEAD']);

  // Advisory: a failure yields null, never a throw — the heartbeat matters more than the count.
  assert.equal(
    countHeldCommits('/repo', null, {
      _exec: () => {
        throw new Error('no upstream configured');
      },
    }),
    null,
  );
});

test('CLI refuses a flag-shaped value before publishing (plan 5394)', () => {
  assert.throws(
    () => main(['write', '5394-test', '--blocked-on', '--session', 'cse_x']),
    /--blocked-on was given the flag-shaped value/,
  );
});

test('review e586f6 accepts a single-dash note before checking write operands', () => {
  // Missing slug stops before any publication; reaching that check proves argv acceptance.
  assert.throws(() => main(['write', '--note', '- stalled: CI red']), /write needs a <slug>/);
});

test('review 13e031 refuses negative held commits through the CLI', () => {
  assert.throws(
    () => main(['write', '--held-commits', '-3']),
    /--held-commits is outside min\/max bounds/,
  );
});

test('review 13e031 accepts zero and positive held commits before checking write operands', () => {
  for (const value of ['0', '4']) {
    assert.throws(() => main(['write', '--held-commits', value]), /write needs a <slug>/);
  }
});

// ── plan 9479: the board's combined fetch already carried the namespace ──────

const twoHeads = parseStatusHeads(
  [
    `${SHA_COMMIT}\trefs/heads/claude/status/${SLUG}`,
    `${SHA_PREV}\trefs/heads/claude/status/3600-Coord-other`,
  ].join('\n'),
);
// `held` answers the local check; `calls` keeps every command with its options.
function prefetchedGit(held) {
  const calls = [];
  const _git = (_dir, args, opts) => {
    calls.push({ args, opts });
    if (args[0] === 'cat-file') return held();
    if (args[0] === 'fetch') return '';
    return JSON.stringify(buildStatusPayload({ slug: SLUG, nowMs: 1_700_000_000_000 }));
  };
  return { calls, _git, commands: () => calls.map((c) => c.args[0]) };
}

test('readDrainStatuses (plan 9479): prefetched and every listed commit held locally means no fetch', () => {
  const g = prefetchedGit(() => 'commit\ncommit\n');
  const statuses = readDrainStatuses('/repo', twoHeads, { ...g, prefetched: true });
  assert.deepEqual(g.commands(), ['cat-file', 'show', 'show']);
  assert.ok(statuses.has('3595'));
  const [check] = g.calls;
  assert.equal(check.opts.input, `${SHA_COMMIT}\n${SHA_PREV}\n`, 'the listed commits, on stdin');
  assert.equal(check.opts.env.GIT_NO_LAZY_FETCH, '1', 'the check itself downloads nothing');
  assert.equal(check.opts.env.GIT_ALLOW_PROTOCOL, '');
});

for (const [label, held] of [
  ['one listed commit is missing', () => `commit\n${SHA_PREV} missing\n`],
  ['an answer is short', () => 'commit\n'],
  ['a listed id is no commit', () => 'commit\nblob\n'],
  [
    'the check fails',
    () => {
      throw new Error('cat-file died');
    },
  ],
]) {
  test(`readDrainStatuses (plan 9479): prefetched, but ${label}: the ordinary fetch runs`, () => {
    const g = prefetchedGit(held);
    const statuses = readDrainStatuses('/repo', twoHeads, { ...g, prefetched: true });
    assert.deepEqual(g.commands(), ['cat-file', 'fetch', 'show', 'show']);
    assert.deepEqual(g.calls[1].args, ['fetch', '--quiet', 'origin', DRAIN_STATUS_FETCH_REFSPEC]);
    assert.ok(statuses.has('3595'));
  });
}

test('readDrainStatuses (plan 9479): not prefetched keeps the plain fetch and asks nothing first', () => {
  const g = prefetchedGit(() => assert.fail('no local check'));
  readDrainStatuses('/repo', twoHeads, g);
  assert.deepEqual(g.commands(), ['fetch', 'show', 'show']);
  assert.deepEqual(g.calls[0].opts, { env: { HUSKY: '0' }, timeout: 5000 });
});

test('readDrainStatuses (plan 9479): an unreadable payload on the prefetched path still warns and loses only itself', () => {
  const logged = [];
  const statuses = readDrainStatuses('/repo', twoHeads, {
    prefetched: true,
    log: (m) => logged.push(m),
    _git: (_dir, args) => {
      if (args[0] === 'cat-file') return 'commit\ncommit\n';
      if (args[1].includes('3600')) throw new Error('object missing');
      return JSON.stringify(buildStatusPayload({ slug: SLUG, nowMs: 1_700_000_000_000 }));
    },
  });
  assert.deepEqual([...statuses.keys()], ['3595']);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /unreadable status for 3600-Coord-other/);
});
