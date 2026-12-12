import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord-probe.test.mjs — name-paired test of scripts/coord-probe.mjs (plan 3812).
//
// New-test-file justification (CLAUDE.md § Pre-commit checks): name-pair of a genuinely new
// module — scripts/coord-probe.mjs had no prior test file to fold into.
//
// Hermetic: every test drives the injectable `_runGit` seam — no real git subprocess, no
// network, no real git push. (Contrast scripts/stake-drain-marker.test.mjs, deleted by plan 5741,
// which additionally exercised a real bare-repo scratch remote for its own collision-safety machinery; this
// module carries no such machinery by design — see its own header's REJECTED ALTERNATIVE
// note — so a fake seam covers its entire surface. The CLI test below runs the real script as
// a subprocess but only exercises the flag-parsing failure path, which never touches git.)

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coordProbe, probeRefName, ERROR_EXIT_CODE } from './coord-probe.mjs';
import { COORD_PREFIX, PROBE_PREFIX } from './coord-refs.mjs';
import { makeNoRepoRoot } from '../test-helpers/no-repo-root.mjs';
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

test('probeRefName lives under the branch-shaped COORD_PREFIX, derived from coord-refs.mjs — not a hand-built literal', () => {
  const ref = probeRefName();
  assert.ok(
    ref.startsWith(COORD_PREFIX),
    `expected ${ref} to start with COORD_PREFIX (${COORD_PREFIX}) imported from coord-refs.mjs`,
  );
  assert.match(ref, /^refs\/heads\/coord\/probes\/zzz-[0-9a-f]+$/);
  assert.doesNotMatch(
    ref,
    /refs\/claims\//,
    'must never target the retired refs/claims/ namespace',
  );
});

test("probeRefName is built from coord-refs.mjs's own PROBE_PREFIX constant, never a free-form coordRef(...) string (plan 3812)", () => {
  // The sweeper (gcProbeRefs, claim-plan.mjs) reads PROBE_GLOB = `${PROBE_PREFIX}*`. If this
  // module ever went back to building the name from a hand-typed 'probes/…' string instead of
  // importing PROBE_PREFIX, the writer and the sweeper could drift apart again silently — the
  // exact failure mode plan 3812 exists to close.
  assert.ok(probeRefName().startsWith(PROBE_PREFIX));
});

test('probeRefName is randomised — two calls never collide on the same ref', () => {
  assert.notEqual(probeRefName(), probeRefName());
});

function fakeRunGit({
  revStatus = 0,
  revStdout = 'cafebabecafebabecafebabecafebabecafebabe\n',
  pushStatus = 0,
  pushStdout = '',
  pushStderr = 'To https://github.com/x/vetapp.git\n * [new branch]      HEAD -> refs/heads/coord/probes/zzz-xyz\n',
} = {}) {
  const calls = [];
  const _runGit = (dir, args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return { status: revStatus, stdout: revStdout, stderr: '' };
    if (args[0] === 'push') return { status: pushStatus, stdout: pushStdout, stderr: pushStderr };
    throw new Error(`fakeRunGit: unexpected git call: ${args.join(' ')}`);
  };
  return { _runGit, calls };
}

test('coordProbe: success returns the created ref, sha and remote', () => {
  const { _runGit, calls } = fakeRunGit();
  const r = coordProbe('/fake/main', { _runGit });

  assert.equal(r.sha, 'cafebabecafebabecafebabecafebabecafebabe');
  assert.equal(r.remote, 'origin');
  assert.ok(r.ref.startsWith(COORD_PREFIX));

  const pushCall = calls.find((c) => c[0] === 'push');
  assert.ok(pushCall, 'must push exactly once');
  assert.deepEqual(pushCall, ['push', 'origin', `${r.sha}:${r.ref}`]);
});

test('coordProbe: --remote and --base are actually threaded through to the git calls', () => {
  const { _runGit, calls } = fakeRunGit();
  const r = coordProbe('/fake/main', { _runGit, remote: 'upstream', base: 'origin/main' });

  assert.equal(r.remote, 'upstream');
  const revCall = calls.find((c) => c[0] === 'rev-parse');
  assert.ok(revCall.includes('origin/main'), 'the base ref must be passed to rev-parse');
  const pushCall = calls.find((c) => c[0] === 'push');
  assert.equal(pushCall[1], 'upstream');
});

test('coordProbe: NO delete anywhere in the probe path — exactly one push, and it never carries a delete refspec or --delete', () => {
  const { _runGit, calls } = fakeRunGit();
  coordProbe('/fake/main', { _runGit });

  const pushCalls = calls.filter((c) => c[0] === 'push');
  assert.equal(pushCalls.length, 1, 'exactly one push call — no follow-up delete/tombstone push');
  for (const args of pushCalls) {
    assert.ok(!args.includes('--delete'), 'push must never carry --delete');
    // A delete refspec is either a bare ":<ref>" (empty local side) or "<sha>:" (empty remote
    // side) — this probe's only push is "<sha>:<ref>", a CREATE, never either delete shape.
    for (const a of args) {
      assert.ok(!a.startsWith(':'), `arg "${a}" looks like a delete refspec (":<ref>")`);
      assert.ok(!/^[0-9a-f]{7,40}:$/.test(a), `arg "${a}" looks like a delete refspec ("<sha>:")`);
    }
  }
});

test('coordProbe: a failed push throws a plain Error carrying the exact git error text', () => {
  const { _runGit } = fakeRunGit({
    pushStatus: 1,
    pushStderr:
      "fatal: unable to access 'https://github.com/x/vetapp.git/': The requested URL returned error: 403\n",
  });

  assert.throws(() => coordProbe('/fake/main', { _runGit }), /403/);
});

test('coordProbe: an unresolvable base ref throws clearly, without ever attempting a push', () => {
  const { _runGit, calls } = fakeRunGit({ revStatus: 128, revStdout: '' });
  assert.throws(() => coordProbe('/fake/main', { _runGit }), /cannot resolve base ref/);
  assert.ok(!calls.some((c) => c[0] === 'push'), 'an unresolvable base must never reach the push');
});

test('ERROR_EXIT_CODE is a small non-zero constant', () => {
  assert.equal(ERROR_EXIT_CODE, 1);
  assert.notEqual(ERROR_EXIT_CODE, 0);
});

// --- the real git env scrub (plan 3812 issue 2: reuse child-env.mjs's shared scrub) ------------
//
// The default `_runGit` (no fake seam) must strip the FULL 10-var GIT_REPO_SELECTOR_VARS set
// (child-env.mjs), not just the 4-key local copy this module used to hand-roll. This drives the
// REAL runGit against a real, local-only temp repo — no network, since the push target is a
// deliberately non-existent remote NAME, which git rejects locally before ever touching the
// wire. GIT_OBJECT_DIRECTORY is the discriminating var: left ambient and unstripped, it makes
// even a local `git rev-parse HEAD` fail outright ("not a git repository") because git can no
// longer find its own object store — a case the OLD 4-key list (GIT_DIR/WORK_TREE/COMMON_DIR/
// INDEX_FILE) never covered.

test('coordProbe (real runGit): an ambient GIT_OBJECT_DIRECTORY does not break rev-parse — the shared 10-var scrub, not the old 4-key list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coord-probe-envtest-'));
  const savedObjDir = process.env.GIT_OBJECT_DIRECTORY;
  try {
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', [
      '-C',
      dir,
      '-c',
      'user.email=coord-probe-test@example.com',
      '-c',
      'user.name=coord-probe-test',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ]);

    process.env.GIT_OBJECT_DIRECTORY = join(tmpdir(), 'coord-probe-bogus-objdir-does-not-exist');

    let thrown;
    try {
      coordProbe(dir, { base: 'HEAD', remote: 'coord-probe-test-nonexistent-remote-xyz' });
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown, 'coordProbe must still throw — there is no real remote to push to');
    // The failure must come from the PUSH (a real git error about the missing remote), never
    // from "cannot resolve base ref" — that message means GIT_OBJECT_DIRECTORY leaked into the
    // rev-parse call and broke local ref resolution entirely, which is exactly what the old
    // 4-key REPO_SELECTOR_ENV_KEYS list failed to strip.
    assert.doesNotMatch(thrown.message, /cannot resolve base ref/);
    assert.match(thrown.message, /push of .* FAILED/);
  } finally {
    if (savedObjDir === undefined) delete process.env.GIT_OBJECT_DIRECTORY;
    else process.env.GIT_OBJECT_DIRECTORY = savedObjDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- CLI: flag-parsing failures never touch git, so these are hermetic real-subprocess runs ---

const MODULE_PATH = fileURLToPath(new URL('./coord-probe.mjs', import.meta.url));

// coord-probe.mjs's default `main()` calls `coordProbe(process.cwd(), …)` — the CLI subprocess
// MUST NEVER inherit this test process's own cwd (the real vetapp checkout), or a CLI test whose
// flag-parsing bug is not yet fixed (i.e. the RED half of a red→green pair) would run the REAL
// default `runGit` against the REAL origin remote and could push a real ref. Every runCli() call
// below runs from a scratch directory that is deliberately NOT a git repository at all, so even
// an unguarded fallback fails locally at `git rev-parse` ("not a git repository") — never a push,
// never the network.
// plan 3812 issue 3: a bare `mkdtempSync(join(tmpdir(), prefix))` is "outside a repo" only if
// the MACHINE happens to have no repo above tmpdir() — a property of the host, not of the path
// (CLAUDE.md's ambient-git-state rule, plan 3622). Route through `_tmpdir`/`_mkdtempSync` here
// (mirroring makeNoRepoRoot's own injectable seam) so the test below can prove the property
// under a deliberately planted ambient repo, and so a real future git behavior change fails
// loudly here instead of passing vacuously.
function buildCliSafeCwd({ _tmpdir = tmpdir, _mkdtempSync = mkdtempSync } = {}) {
  return makeNoRepoRoot('coord-probe-cli-safe-cwd-', { _tmpdir, _mkdtempSync });
}
const CLI_SAFE_CWD = buildCliSafeCwd();
after(() => rmSync(CLI_SAFE_CWD, { recursive: true, force: true }));

test('CLI_SAFE_CWD resolves NO git repository even nested under an ambient one (plan 3812 issue 3)', () => {
  // Plant a real ambient repo and build a safe-cwd candidate nested inside it — the exact
  // condition a bare mkdtempSync(join(tmpdir(), prefix)) cannot survive, and the one
  // makeNoRepoRoot() is built to survive.
  const ambientRepoParent = mkdtempSync(join(tmpdir(), 'coord-probe-ambient-repo-'));
  execFileSync('git', ['init', '-q', ambientRepoParent]);
  let root;
  try {
    root = buildCliSafeCwd({ _tmpdir: () => ambientRepoParent });
    const probe = spawnSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
    });
    assert.notEqual(
      probe.status,
      0,
      `CLI_SAFE_CWD's construction must resolve no repository even nested under an ambient ` +
        `one — got --git-common-dir → ${String(probe.stdout).trim()}`,
    );
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
    rmSync(ambientRepoParent, { recursive: true, force: true });
  }
});

function runCli(args) {
  try {
    const stdout = execFileSync('node', [MODULE_PATH, ...args], {
      encoding: 'utf8',
      cwd: CLI_SAFE_CWD,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (e) {
    return { status: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

test('CLI: an unknown --flag is an error, exit 1, no git ever runs', () => {
  const r = runCli(['--bogus']);
  assert.equal(r.status, ERROR_EXIT_CODE);
  assert.match(r.stderr, /unknown flag --bogus/);
});

test('CLI: a bare positional argument is rejected, exit 1', () => {
  const r = runCli(['unexpected-positional']);
  assert.equal(r.status, ERROR_EXIT_CODE);
  assert.match(r.stderr, /unexpected argument/);
});

test('CLI: --remote with no value (last token) is a clear ERROR, never a silent fallback to origin (plan 3812 issue 3)', () => {
  // Before requireValues:true this stored `undefined` under flags.remote and the CLI silently
  // took the `?? 'origin'` default — a malformed invocation succeeding against the wrong thing.
  // This never touches git: parseFlags throws before any git call, same as the two tests above.
  const r = runCli(['--remote']);
  assert.equal(r.status, ERROR_EXIT_CODE);
  assert.match(r.stderr, /flag --remote is missing its value/);
});

test('CLI: --base with no value (last token) is a clear ERROR too', () => {
  const r = runCli(['--base']);
  assert.equal(r.status, ERROR_EXIT_CODE);
  assert.match(r.stderr, /flag --base is missing its value/);
});

test('CLI: --remote= (explicitly empty) is also rejected under requireValues', () => {
  const r = runCli(['--remote=']);
  assert.equal(r.status, ERROR_EXIT_CODE);
  assert.match(r.stderr, /flag --remote is missing its value/);
});
