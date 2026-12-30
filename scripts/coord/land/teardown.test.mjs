import { scrubGitRepoSelectors } from '../child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/land/teardown.test.mjs — the name-pair of scripts/coord/land/teardown.mjs.
// NEW-FILE JUSTIFICATION (plan 6579): teardown() reads its collaborators through the land
// container, which must be bound with fakes in the test's own process; no existing test file
// can host that binding (done-worktree.mjs binds the real container).
//
// FAKE-DEPS STRATEGY. Same shape as seam-runner.test.mjs: every LAND_DEPS_GROUPS name is an inert
// placeholder except the members teardown() reads (CONTAINER_READS). `spawn.run` is a recorder
// whose behaviour each case swaps through `handler`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindLandDeps, LAND_DEPS_GROUPS } from './deps.mjs';
import { teardown, claimReleaseVerdict } from './teardown.mjs'; // front-door-ok: plan 6939 S9 prescribes a pure verdict function tested directly.

let handler = () => '';
let deferred = [];

function bindFakeDeps() {
  const deps = {};
  for (const name of LAND_DEPS_GROUPS) deps[name] = { marker: name };
  deps.env = { DRY: false };
  deps.spawn = {
    run: (cmd, args) => handler(cmd, args),
    gitMain: () => {
      throw new Error('no local ref');
    },
    pwshExe: () => 'fake-pwsh',
    node: () => '',
  };
  deps.L = { buildProcessKillCommand: () => '', isCloudLand: () => false };
  deps.spine = {
    tryStep: (state, name, fn) => {
      try {
        return fn();
      } catch (e) {
        (state.teardownErrors ||= []).push(`${name}: ${e.message || e}`);
        return undefined;
      }
    },
  };
  deps.sweepDeferredWorktrees = {
    recordDeferredRemoval: (_main, entry) => deferred.push(entry),
    runSweepAndReport: () => {},
  };
  return bindLandDeps(deps);
}
bindFakeDeps();

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'teardown-6579-'));
  const victim = join(base, 'victim');
  mkdirSync(join(victim, 'sub'), { recursive: true });
  writeFileSync(join(victim, 'package.json'), '{}');
  const wt = join(base, 'wt');
  mkdirSync(join(wt, 'shared'), { recursive: true });
  writeFileSync(join(wt, 'shared', 'index.ts'), 'x');
  symlinkSync(victim, join(wt, 'shared', 'node_modules'), 'junction');
  return { base, victim, wt };
}

test('step 3: a link at shared/node_modules is already gone at the first worktree remove', () => {
  const { base, victim, wt } = fixture();
  deferred = [];
  const seen = [];
  handler = (cmd, args) => {
    if (cmd === 'git' && args.includes('worktree') && args.includes('remove')) {
      seen.push(existsSync(join(wt, 'shared', 'node_modules')));
      rmSync(wt, { recursive: true, force: true }); // rmSync never follows a link
    }
    return '';
  };
  try {
    const state = { slug: 's' };
    teardown('/main', wt, 'worktree-s', state);
    assert.deepEqual(seen, [false], 'the link was unlinked before git removed the tree');
    assert.equal(existsSync(join(victim, 'package.json')), true, 'the link target survives');
    assert.equal(deferred.length, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('step 3: a guard that answers failed issues no deleter, still prunes, and defers once', () => {
  const { base, wt } = fixture();
  deferred = [];
  const cmds = [];
  handler = (cmd, args) => {
    cmds.push([cmd, ...args]);
    return '';
  };
  try {
    const state = { slug: 's' };
    assert.doesNotThrow(() =>
      teardown('/main', wt, 'worktree-s', state, { disarm: () => 'failed' }),
    );
    const flat = cmds.map((c) => c.join(' '));
    assert.equal(
      flat.some((c) => /worktree remove/.test(c)),
      false,
      'no git worktree remove',
    );
    assert.equal(
      cmds.some((c) => c[0] === 'fake-pwsh' && /Remove-Item/.test(c.join(' '))),
      false,
      'no PowerShell delete',
    );
    assert.equal(
      cmds.some((c) => c[0] === 'cmd' || c[0] === 'rm'),
      false,
      'no rmdir / rm',
    );
    assert.equal(
      flat.some((c) => /worktree prune/.test(c)),
      true,
      'prune still runs',
    );
    assert.equal(deferred.length, 1, 'one deferred-removal record');
    assert.equal(deferred[0].reason, 'armed-link teardown defer (plan 6579)');
    assert.match(state.teardownErrors.join('\n'), /could not be unlinked/);
    assert.equal(existsSync(wt), true, 'nothing was removed');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// plan 6939: the claim-release decision is a pure function; cases per the plan's Done when 6.
const T0 = 1_700_000_000;
const lease = (offsetSec) => ({
  held: true,
  sha: 'c'.repeat(40),
  holder: { iso: new Date((T0 + offsetSec) * 1000).toISOString() },
});
const TIP = 't'.repeat(40);
const MERGE = 'm'.repeat(40);
const base = { branch: 'worktree-1-x', branchTip: TIP };

test('6939: no live claim has nothing to release', () => {
  assert.deepEqual(claimReleaseVerdict({ ...base, lease: { held: false }, keySha: MERGE }), {
    sha: null,
  });
  assert.deepEqual(claimReleaseVerdict({ ...base, lease: null, keySha: MERGE }), { sha: null });
});

test('6939: a real merge key releases a claim acquired at or before the merge commit', () => {
  for (const off of [-60, 0]) {
    const v = claimReleaseVerdict({ ...base, lease: lease(off), keySha: MERGE, keyTimeSec: T0 });
    assert.deepEqual(v, { sha: 'c'.repeat(40) });
  }
});

test("6939: a real merge key refuses a newer claim and never says it is not the dead land's", () => {
  const v = claimReleaseVerdict({ ...base, lease: lease(60), keySha: MERGE, keyTimeSec: T0 });
  assert.match(v.refusal, /cannot prove it is the dead land's/);
  assert.match(v.refusal, new RegExp(MERGE.slice(0, 12)));
  assert.doesNotMatch(v.refusal, /not the dead land's/);
});

test('6939: an empty cycle (key is the tip) releases a claim older than the tip commit', () => {
  const v = claimReleaseVerdict({ ...base, lease: lease(-60), keySha: TIP, keyTimeSec: T0 });
  assert.deepEqual(v, { sha: 'c'.repeat(40) });
});

test('6939: an empty cycle refuses a newer claim, naming the empty cycle and no older merge', () => {
  const v = claimReleaseVerdict({
    ...base,
    lease: lease(60),
    keySha: TIP,
    keyTimeSec: T0,
    mergeLine: `${MERGE} ${T0 + 600}`,
  });
  assert.match(v.refusal, /merged nothing/);
  assert.match(v.refusal, new RegExp(TIP.slice(0, 12)));
  assert.doesNotMatch(v.refusal, new RegExp(MERGE.slice(0, 12)));
});

test('6939: with no key the newest-merge lookup decides', () => {
  const line = `${MERGE} ${T0}`;
  assert.deepEqual(claimReleaseVerdict({ ...base, lease: lease(-1), mergeLine: line }), {
    sha: 'c'.repeat(40),
  });
  assert.match(
    claimReleaseVerdict({ ...base, lease: lease(5), mergeLine: line }).refusal,
    /cannot prove it is the dead land's/,
  );
  assert.match(
    claimReleaseVerdict({ ...base, lease: lease(0), mergeLine: '' }).refusal,
    /no "Merge worktree-1-x: …" commit was found/,
  );
});

test('6939: an unreadable acquire time refuses, with or without a key', () => {
  const bad = { held: true, sha: 'c'.repeat(40), holder: { iso: 'not-a-date' } };
  assert.match(
    claimReleaseVerdict({ ...base, lease: bad, keySha: MERGE, keyTimeSec: T0 }).refusal,
    /acquire time is unreadable/,
  );
  assert.match(
    claimReleaseVerdict({ ...base, lease: bad, mergeLine: `${MERGE} ${T0}` }).refusal,
    /acquire time is unreadable/,
  );
});
test('a refused recovery deletion is recorded without failing teardown', () => {
  const { base, wt } = fixture();
  handler = () => '';
  const state = { slug: '9206-test', snapshot: { branchSha: 'a'.repeat(40) } };
  try {
    teardown(base, wt, 'worktree-9206-test', state, {
      retire: () => ({ retry: ['b'.repeat(40)] }),
    });
    assert.ok(state.teardownErrors.some((line) => line.includes('b'.repeat(40))));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
