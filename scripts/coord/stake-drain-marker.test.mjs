import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/stake-drain-marker.test.mjs — name-pair of scripts/stake-drain-marker.mjs (plan 3621).
//
// New-test-file justification (CLAUDE.md § Pre-commit checks): this is the name-pair of a
// genuinely new module — scripts/stake-drain-marker.mjs had no prior test file to fold into.
//
// plan 3621: staking the unclaimed-drain marker must reject a second stake onto an existing
// marker (a plain fast-forwarding push does not).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  stakeDrainMarker,
  markerBranchFor,
  markerRefFor,
  StakeCollisionError,
  COLLISION_EXIT_CODE,
  ERROR_EXIT_CODE,
} from './stake-drain-marker.mjs';
import { DEAD_SEED_MIN_AGE_MS } from './coord-git.mjs';
import { statusRefFor, buildStatusPayload } from './drain-status.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// plan 338: git leaks GIT_DIR/GIT_WORK_TREE/… into the test process, overriding `git -C`.
for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

test('markerBranchFor / markerRefFor follow the claude/drain-<slug> naming convention', () => {
  assert.equal(markerBranchFor('3621-Coord-foo'), 'claude/drain-3621-Coord-foo');
  assert.equal(markerRefFor('3621-Coord-foo'), 'refs/heads/claude/drain-3621-Coord-foo');
});

test('stakeDrainMarker throws without a slug', () => {
  assert.throws(() => stakeDrainMarker('/main', ''), /slug/);
});

// --- real-git scratch remote, the makeOriginAndClones idiom (scripts/cut-worktree.test.mjs:143,
// scripts/coord-git.test.mjs:1230) copied locally per CLAUDE.md § scripts-module-layout: this
// helper is not exported from either sibling test file, nor added to scripts/test-helpers/.
function makeOriginAndClones() {
  const root = mkdtempSync(join(tmpdir(), 'stake-drain-'));
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin]);
  const clone = (name) => {
    const dir = join(root, name);
    execFileSync('git', ['clone', '-q', origin, dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.email', `${name}@t.t`]);
    execFileSync('git', ['-C', dir, 'config', 'user.name', name]);
    execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false']);
    return dir;
  };
  const commitPush = (dir, file, msg) => {
    writeFileSync(join(dir, file), `${msg}\n`);
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', msg]);
    execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'master']);
  };
  const A = clone('A'); // firing #1
  commitPush(A, 'base.txt', 'base');
  const B = clone('B'); // firing #2 (a parallel unclaimed drain)
  return { root, A, B, commitPush, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function remoteMarkerSha(dir, slug) {
  const out = execFileSync('git', ['-C', dir, 'ls-remote', 'origin', markerRefFor(slug)], {
    encoding: 'utf8',
  }).trim();
  return out ? out.split('\t')[0] : null;
}

test('stakeDrainMarker: first stake succeeds against a fresh scratch remote', () => {
  const s = makeOriginAndClones();
  try {
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', 'master']);
    const expectedSha = execFileSync('git', ['-C', s.A, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    }).trim();

    const r = stakeDrainMarker(s.A, 'plan-fresh');

    assert.equal(r.branch, 'claude/drain-plan-fresh');
    assert.equal(r.sha, expectedSha);
    assert.equal(remoteMarkerSha(s.A, 'plan-fresh'), expectedSha, 'marker landed on origin');
  } finally {
    s.cleanup();
  }
});

// The most important assertion in this file: two firings racing inside the SAME origin/master
// window stake the identical sha. This is the case a raw `--force-with-lease` alone does NOT
// catch — git reports "Everything up-to-date", exit 0, for both the plain push and the leased one
// — so this pins the ls-remote pre-check (and the belt-and-braces re-check of the push output)
// that actually closes it.
test('stakeDrainMarker: second stake at the SAME sha REJECTS (no intervening commit)', () => {
  const s = makeOriginAndClones();
  try {
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', 'master']);
    execFileSync('git', ['-C', s.B, 'fetch', '-q', 'origin', 'master']);

    const first = stakeDrainMarker(s.A, 'plan-race');
    assert.equal(remoteMarkerSha(s.A, 'plan-race'), first.sha);

    assert.throws(() => stakeDrainMarker(s.B, 'plan-race'), StakeCollisionError);

    // The marker must be exactly what firing #1 staked — untouched by the rejected second stake.
    assert.equal(
      remoteMarkerSha(s.A, 'plan-race'),
      first.sha,
      'the marker was not moved by the losing second stake',
    );
  } finally {
    s.cleanup();
  }
});

// Case 2: B's push would otherwise silently fast-forward the marker onto its own (newer) base —
// looking exactly like a fresh, uncontested stake to whoever calls it next.
test('stakeDrainMarker: second stake with an ADVANCED base REJECTS, marker stays at the original sha', () => {
  const s = makeOriginAndClones();
  try {
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', 'master']);
    const first = stakeDrainMarker(s.A, 'plan-advanced');
    assert.equal(remoteMarkerSha(s.A, 'plan-advanced'), first.sha);

    // B lands a fresh commit on master AFTER the marker was staked, then fetches and tries to
    // stake the SAME slug's marker off its now-advanced base.
    s.commitPush(s.B, 'advance.txt', 'advance-master');
    execFileSync('git', ['-C', s.B, 'fetch', '-q', 'origin', 'master']);
    const advancedSha = execFileSync('git', ['-C', s.B, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    }).trim();
    assert.notEqual(advancedSha, first.sha, 'sanity: B really is ahead of the staked marker');

    assert.throws(() => stakeDrainMarker(s.B, 'plan-advanced'), StakeCollisionError);

    assert.equal(
      remoteMarkerSha(s.A, 'plan-advanced'),
      first.sha,
      'the marker must still point at the ORIGINAL sha, not have been fast-forwarded onto B',
    );
  } finally {
    s.cleanup();
  }
});

// Regression guard: documents the pre-fix behaviour this module replaces — a bare
// `git push origin origin/master:refs/heads/claude/drain-<slug>` silently fast-forwards case 2.
// Optional per the plan, kept because it is the cheapest possible proof that the bug this module
// fixes is real and not merely asserted in a comment.
test('regression guard: a PLAIN push (no lease, no pre-check) silently fast-forwards over an advanced base', () => {
  const s = makeOriginAndClones();
  try {
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', 'master']);
    const first = stakeDrainMarker(s.A, 'plan-plain');
    s.commitPush(s.B, 'advance.txt', 'advance-master');
    execFileSync('git', ['-C', s.B, 'fetch', '-q', 'origin', 'master']);
    const advancedSha = execFileSync('git', ['-C', s.B, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    }).trim();

    // The old, unsafe shape — no --force-with-lease, no pre-check.
    execFileSync(
      'git',
      ['-C', s.B, 'push', 'origin', `origin/master:${markerRefFor('plan-plain')}`],
      { encoding: 'utf8' },
    );

    assert.equal(
      remoteMarkerSha(s.A, 'plan-plain'),
      advancedSha,
      'a plain push silently moved the marker — this is the bug stakeDrainMarker fixes',
    );
    assert.notEqual(remoteMarkerSha(s.A, 'plan-plain'), first.sha);
  } finally {
    s.cleanup();
  }
});

test('COLLISION_EXIT_CODE is a small non-zero constant distinct from a generic error exit', () => {
  assert.equal(COLLISION_EXIT_CODE, 2);
  assert.notEqual(COLLISION_EXIT_CODE, 0);
});

// --- FIX 1 (gpt-review): a failed push is not automatically a collision. A network drop, an
// auth failure, or a hook rejection must surface as a REAL error (plain Error, CLI exit 1), never
// as StakeCollisionError (CLI exit 2) — the latter tells a caller "another firing owns this plan",
// which is false and would make the drain silently skip a plan nothing was wrong with.

function fakeRunGitFor(pushResult) {
  return (mainDir, args) => {
    if (args[0] === 'rev-parse') {
      return { status: 0, stdout: 'cafebabecafebabecafebabecafebabecafebabe\n', stderr: '' };
    }
    if (args[0] === 'ls-remote') {
      return { status: 0, stdout: '', stderr: '' }; // pre-check: marker absent
    }
    if (args[0] === 'push') return pushResult;
    throw new Error(`fakeRunGitFor: unexpected git call: ${args.join(' ')}`);
  };
}

// FIX F (gpt-review round 2) renamed these two: they exercise `stakeDrainMarker` directly through
// the `_runGit` injection seam (there is no other way to force a network-failure or a fabricated
// lease-rejection push result), NOT the real CLI exit path — main()'s actual `main -> process.exitCode`
// mapping is proven separately by the real subprocess-spawn `CLI: …` tests further down this file.
// The previous names/comments here claimed to "exercise the CLI exit-code mapping directly", which
// was a reimplementation of that trivial ternary, not a check that the real CLI produces it.
test('stakeDrainMarker: a non-collision push failure (network) throws a PLAIN Error — NOT a StakeCollisionError', () => {
  const _runGit = fakeRunGitFor({
    status: 128,
    stdout: '',
    stderr:
      "fatal: unable to access 'https://github.com/x/vetapp.git/': Could not resolve host: github.com\n",
  });

  let thrown;
  try {
    stakeDrainMarker('/fake/main', 'plan-network-fail', { _runGit });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, 'stakeDrainMarker must throw on a failed push');
  assert.equal(
    thrown instanceof StakeCollisionError,
    false,
    'a network failure is NOT a collision — it must not read as "another firing owns this plan"',
  );
  assert.match(thrown.message, /resolve host/i, 'the real git error must reach the caller');
});

test('stakeDrainMarker: a real lease rejection ("stale info") throws a StakeCollisionError', () => {
  const _runGit = fakeRunGitFor({
    status: 1,
    stdout: '',
    stderr:
      ' ! [rejected]        cafebabecafebabecafebabecafebabecafebabe -> claude/drain-plan-race ' +
      '(stale info)\nerror: failed to push some refs\n',
  });

  let thrown;
  try {
    stakeDrainMarker('/fake/main', 'plan-race-fake', { _runGit });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown instanceof StakeCollisionError, 'a genuine lease rejection is a collision');
});

test('stakeDrainMarker: a "stale info" rejection WITHOUT the literal "[rejected]" text still classifies as a collision', () => {
  // Belt-and-braces case: classifyPushResult's NONFF_RX matches "[rejected]", which real git's
  // lease-rejection message always carries alongside "(stale info)" (verified empirically against
  // git 2.43.0) — but this pins the explicit local "stale info" check as insurance against a git
  // wording variant that drops the "[rejected]" token.
  const _runGit = fakeRunGitFor({
    status: 1,
    stdout: '',
    stderr: 'some hypothetical git wording carrying only (stale info)\n',
  });

  let thrown;
  try {
    stakeDrainMarker('/fake/main', 'plan-stale-only', { _runGit });
  } catch (e) {
    thrown = e;
  }
  assert.ok(
    thrown instanceof StakeCollisionError,
    '"stale info" alone must still be treated as a collision, not a generic error',
  );
});

// --- FIX A (gpt-review round 2): a DEAD marker must be restakeable ---------------------------
//
// A fixed clock so `deadSeedVerdict`'s age math is deterministic without sleeping (per the
// instructions: inject the clock and the dead-seed inputs rather than sleeping).
const FIXED_NOW_MS = Date.parse('2026-09-02T12:00:00.000Z');
const SIX_HOURS_MS = DEAD_SEED_MIN_AGE_MS; // 6h, imported so this file can't drift from coord-git.mjs

// A slug with a numeric plan-id prefix (`SLUG_PLAN_ID_RX` in drain-status.mjs requires 3+ digits) —
// the status-heartbeat lookup this module added is keyed by plan id, so only a slug shaped like a
// real plan slug can exercise it.
const DEAD_SLUG = '9001-FIX-A-dead-marker';
const DEAD_MARKER_SHA = 'deadfeeddeadfeeddeadfeeddeadfeeddeadfeed';
const NEW_BASE_SHA = 'ba5eba5eba5eba5eba5eba5eba5eba5eba5eba5e';

// Drives `stakeDrainMarker`'s ENTIRE git surface — including the calls `deadSeedVerdict` and
// `readDrainStatuses` make through the `gitStringAdapter`-wrapped seam — through the one injected
// `_runGit`, per the instructions ("add tests via the existing `_runGit` injection seam"). Records
// every call so a test can assert on the real argv (e.g. the exact `--force-with-lease` value).
function fakeRunGitForDeadSeed({
  markerLsRemoteStdout, // raw `ls-remote --heads <remote> <markerRef>` stdout: '' = absent
  mergeBaseStatus = 0, // 0 = existingSha IS an ancestor of origin/master ("not carries-work")
  logStdout = '', // raw `git log --ancestry-path --format=%ct <tip>..origin/master` stdout
  statusLsRemoteStdout = '', // raw `ls-remote --heads <remote> <DRAIN_STATUS_REF_GLOB>` stdout
  showOutputBySha = {}, // sha -> raw `git show <sha>:<path>` stdout (the status JSON payload)
  pushResult = { status: 0, stdout: '', stderr: 'To origin\n' },
} = {}) {
  const calls = [];
  const _runGit = (dir, args) => {
    calls.push(args);
    const [cmd] = args;
    if (cmd === 'rev-parse') return { status: 0, stdout: `${NEW_BASE_SHA}\n`, stderr: '' };
    if (cmd === 'ls-remote') {
      const target = args[3];
      if (target === markerRefFor(DEAD_SLUG)) {
        return { status: 0, stdout: markerLsRemoteStdout ?? '', stderr: '' };
      }
      return { status: 0, stdout: statusLsRemoteStdout, stderr: '' }; // the DRAIN_STATUS_REF_GLOB query
    }
    if (cmd === 'fetch') return { status: 0, stdout: '', stderr: '' }; // readDrainStatuses's namespace fetch
    if (cmd === 'merge-base') return { status: mergeBaseStatus, stdout: '', stderr: '' };
    if (cmd === 'log') return { status: 0, stdout: logStdout, stderr: '' };
    if (cmd === 'show') {
      const sha = args[1].split(':')[0];
      return { status: 0, stdout: showOutputBySha[sha] ?? '', stderr: '' };
    }
    if (cmd === 'push') return pushResult;
    throw new Error(`fakeRunGitForDeadSeed: unexpected git call: ${args.join(' ')}`);
  };
  return { _runGit, calls };
}

// commit-time (seconds since epoch) `ageMs` old relative to FIXED_NOW_MS, as `git log --format=%ct`
// would report it.
function ctAgo(ageMs) {
  return Math.floor((FIXED_NOW_MS - ageMs) / 1000);
}

test('FIX A: a marker present whose tip deadSeedVerdict judges DEAD is RESTAKED (push carries the observed-sha lease)', () => {
  const { _runGit, calls } = fakeRunGitForDeadSeed({
    markerLsRemoteStdout: `${DEAD_MARKER_SHA}\trefs/heads/${markerBranchFor(DEAD_SLUG)}\n`,
    mergeBaseStatus: 0, // existingSha ancestor of origin/master
    logStdout: `${ctAgo(SIX_HOURS_MS + 60 * 60 * 1000)}\n`, // 7h old — past the 6h dead threshold
    statusLsRemoteStdout: '', // no heartbeat published
  });

  const r = stakeDrainMarker('/fake/main', DEAD_SLUG, { _runGit, _now: () => FIXED_NOW_MS });

  assert.deepEqual(r.restakedFrom, { sha: DEAD_MARKER_SHA, ageMs: SIX_HOURS_MS + 60 * 60 * 1000 });
  assert.equal(r.sha, NEW_BASE_SHA);

  const pushCall = calls.find((c) => c[0] === 'push');
  assert.ok(pushCall, 'a restake must still push');
  assert.equal(
    pushCall[1],
    `--force-with-lease=${markerRefFor(DEAD_SLUG)}:${DEAD_MARKER_SHA}`,
    'the restake push must carry a compare-and-swap lease against the EXACT observed dead sha, ' +
      'not the expect-absent form',
  );
  assert.equal(pushCall[3], `${NEW_BASE_SHA}:${markerRefFor(DEAD_SLUG)}`);
});

test('FIX A: a marker present and FRESH still collides, exit 2 (no restake)', () => {
  const { _runGit, calls } = fakeRunGitForDeadSeed({
    markerLsRemoteStdout: `${DEAD_MARKER_SHA}\trefs/heads/${markerBranchFor(DEAD_SLUG)}\n`,
    mergeBaseStatus: 0,
    logStdout: `${ctAgo(60 * 60 * 1000)}\n`, // 1h old — well inside the 6h threshold
    statusLsRemoteStdout: '',
  });

  let thrown;
  try {
    stakeDrainMarker('/fake/main', DEAD_SLUG, { _runGit, _now: () => FIXED_NOW_MS });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown instanceof StakeCollisionError, 'a fresh marker must still collide');
  assert.match(thrown.message, /fresh/);
  assert.ok(
    !calls.some((c) => c[0] === 'push'),
    'a collision must never reach the push — nothing should be pushed over a fresh marker',
  );
});

test('FIX A: a marker present with a FRESH STATUS HEARTBEAT collides even though it would otherwise look dead', () => {
  const statusSha = 'ca5eca5eca5eca5eca5eca5eca5eca5eca5eca5e';
  const payload = buildStatusPayload({
    slug: DEAD_SLUG,
    blockedOn: 'scripts-battery',
    heldCommits: 3,
    nowMs: FIXED_NOW_MS - 5 * 60 * 1000, // heartbeat 5 minutes old — well inside the 6h suspension
  });
  const { _runGit, calls } = fakeRunGitForDeadSeed({
    markerLsRemoteStdout: `${DEAD_MARKER_SHA}\trefs/heads/${markerBranchFor(DEAD_SLUG)}\n`,
    mergeBaseStatus: 0,
    logStdout: `${ctAgo(SIX_HOURS_MS + 60 * 60 * 1000)}\n`, // 7h old — would be DEAD without the heartbeat
    statusLsRemoteStdout: `${statusSha}\t${statusRefFor(DEAD_SLUG)}\n`,
    showOutputBySha: { [statusSha]: JSON.stringify(payload) },
  });

  let thrown;
  try {
    stakeDrainMarker('/fake/main', DEAD_SLUG, { _runGit, _now: () => FIXED_NOW_MS });
  } catch (e) {
    thrown = e;
  }
  assert.ok(
    thrown instanceof StakeCollisionError,
    'a fresh status heartbeat must suspend the dead-seed clock, so this stays a collision',
  );
  assert.match(thrown.message, /status-heartbeat/);
  assert.ok(!calls.some((c) => c[0] === 'push'), 'a collision must never reach the push');
});

// --- FIX B (gpt-review round 2): a remote HOOK or PERMISSION rejection is not a collision -----
//
// One test per REMOTE_DENIAL_RX branch: each must surface as a plain Error (not a
// StakeCollisionError), because none of them means "another firing owns this marker".

for (const [label, stderrLine] of [
  [
    'a pre-receive hook rejection',
    ' ! [remote rejected] HEAD -> claude/drain-x (pre-receive hook declined)\n',
  ],
  [
    'a protected-branch rejection',
    ' ! [remote rejected] HEAD -> claude/drain-x (protected branch hook declined)\n',
  ],
  [
    'a permission-denied rejection',
    "remote: Permission denied to push to this repository.\nfatal: unable to access '...': The requested URL returned error: 403\n",
  ],
  [
    'a bare "unable to access" denial with no 403/hook wording',
    "fatal: unable to access 'https://gitlab.example.com/x/vetapp.git/': SSL certificate problem: self-signed certificate\n",
  ],
]) {
  test(`FIX B: ${label} surfaces as a plain Error, NOT a collision`, () => {
    const _runGit = fakeRunGitFor({ status: 1, stdout: '', stderr: stderrLine });
    let thrown;
    try {
      stakeDrainMarker('/fake/main', 'plan-remote-denial', { _runGit });
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown, 'a remote denial must still throw');
    assert.equal(
      thrown instanceof StakeCollisionError,
      false,
      `${label} must not read as "another firing owns this plan"`,
    );
  });
}

// --- FIX C (gpt-review round 2): ambient git repo-selector env must not override `-C` ---------

test('FIX C: an ambient GIT_DIR/GIT_WORK_TREE does not override `git -C <dir>` for a real stake', () => {
  const s = makeOriginAndClones();
  const saved = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
  };
  try {
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', 'master']);
    const expectedSha = execFileSync('git', ['-C', s.A, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    }).trim();

    // Point every repo-selector var at a directory that is NOT a git repo. If any of these leak
    // into the spawned `git -C <s.A> …` calls, `git -C` is overridden and the stake fails/targets
    // the wrong repo instead of succeeding against s.A.
    const bogus = join(s.root, 'not-a-git-repo');
    process.env.GIT_DIR = join(bogus, '.git');
    process.env.GIT_WORK_TREE = bogus;
    process.env.GIT_COMMON_DIR = join(bogus, '.git');

    const r = stakeDrainMarker(s.A, 'plan-gitdir-leak');

    assert.equal(r.branch, 'claude/drain-plan-gitdir-leak');
    assert.equal(r.sha, expectedSha);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    s.cleanup();
  }
});

// --- FIX 3 (gpt-review): the hand-rolled CLI arg parser was replaced with the shared
// scripts/coord/parse-flags.mjs. These pin the CLI contract stays byte-identical: <slug> positional,
// --remote (default origin), --base (default origin/master), an unknown --flag errors exit 1, and
// a missing slug prints the usage line and exits 1.

const MODULE_PATH = fileURLToPath(new URL('./stake-drain-marker.mjs', import.meta.url));

function runCli(cwd, args) {
  try {
    const stdout = execFileSync('node', [MODULE_PATH, ...args], { cwd, encoding: 'utf8' });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return { status: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

test('CLI: bare <slug> positional stakes using the default --remote origin / --base origin/master', () => {
  const s = makeOriginAndClones();
  try {
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', 'master']);
    const expectedSha = execFileSync('git', ['-C', s.A, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    }).trim();

    const r = runCli(s.A, ['plan-cli-default']);

    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /staked claude\/drain-plan-cli-default/);
    assert.equal(remoteMarkerSha(s.A, 'plan-cli-default'), expectedSha);
  } finally {
    s.cleanup();
  }
});

test('CLI: an explicit --base flag is actually read, not just its default', () => {
  const s = makeOriginAndClones();
  try {
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', 'master']);
    // A local branch at a DIFFERENT commit than origin/master proves --base is really consumed.
    execFileSync('git', ['-C', s.A, 'checkout', '-qb', 'custom-base']);
    writeFileSync(join(s.A, 'extra.txt'), 'extra\n');
    execFileSync('git', ['-C', s.A, 'add', '-A']);
    execFileSync('git', ['-C', s.A, 'commit', '-qm', 'extra-on-custom-base']);
    const customSha = execFileSync('git', ['-C', s.A, 'rev-parse', 'custom-base'], {
      encoding: 'utf8',
    }).trim();
    const masterSha = execFileSync('git', ['-C', s.A, 'rev-parse', 'origin/master'], {
      encoding: 'utf8',
    }).trim();
    assert.notEqual(customSha, masterSha, 'sanity: custom-base really differs from origin/master');

    const r = runCli(s.A, ['plan-cli-base-override', '--base', 'custom-base']);

    assert.equal(r.status, 0, r.stderr);
    assert.equal(remoteMarkerSha(s.A, 'plan-cli-base-override'), customSha);
  } finally {
    s.cleanup();
  }
});

test('CLI: an unknown --flag is an error, exit 1', () => {
  const s = makeOriginAndClones();
  try {
    const r = runCli(s.A, ['some-slug', '--bogus']);
    assert.equal(r.status, ERROR_EXIT_CODE);
    assert.match(r.stderr, /unknown flag --bogus/);
  } finally {
    s.cleanup();
  }
});

test('CLI: a missing positional <slug> prints the usage line and exits 1', () => {
  const s = makeOriginAndClones();
  try {
    const r = runCli(s.A, []);
    assert.equal(r.status, ERROR_EXIT_CODE);
    assert.match(r.stderr, /^usage: node scripts\/coord\/stake-drain-marker\.mjs <slug>/);
  } finally {
    s.cleanup();
  }
});

// FIX E (gpt-review round 2): a typo'd invocation with MORE THAN ONE positional must fail loudly
// rather than silently stake the first and ignore the rest.
test('CLI: more than one positional is an error, exit 1 — extra arguments are not silently ignored', () => {
  const s = makeOriginAndClones();
  try {
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', 'master']);

    const r = runCli(s.A, ['plan-extra-positional', 'oops-a-second-one']);

    assert.equal(r.status, ERROR_EXIT_CODE);
    assert.match(r.stderr, /unexpected extra argument/);
    assert.equal(
      remoteMarkerSha(s.A, 'plan-extra-positional'),
      null,
      'a rejected invocation must not stake anything',
    );
  } finally {
    s.cleanup();
  }
});
