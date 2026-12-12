import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/release-claim.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireRef, readHolder } from './claim-plan.mjs';
import { appendClaimEvent } from './ref-lease.mjs';
import { buildClaimMessage } from './claim-plan-lib.mjs';
import { CLAIM_GLOB, claimRef } from './coord-refs.mjs';

// plan 3756: a release no longer DELETES the ref — it appends a tombstone — so "released"
// is asserted through readHolder (which reads a tombstone as unheld), and "still held"
// through a pattern built from the seam rather than a pinned legacy literal.
const claimRx = (id) => new RegExp(claimRef(id).replace(/[/]/g, '\\/'));
import { releaseDecision, releaseClaim } from './release-claim.mjs';
import { makeNoRepoRoot } from '../test-helpers/no-repo-root.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

for (const name of [
  'COORD_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
  'GROK_SESSION_ID',
])
  delete process.env[name];

for (const k of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
])
  delete process.env[k];

function makeBareOrigin() {
  const origin = mkdtempSync(join(tmpdir(), 'rel-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
  const dir = mkdtempSync(join(tmpdir(), 'rel-work-'));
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
  return {
    dir,
    origin,
    lsClaims: () => g('ls-remote', origin, CLAIM_GLOB),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(origin, { recursive: true, force: true });
    },
  };
}

test('releaseDecision: unheld -> no-op; force -> delete; owner -> delete; foreign -> refuse', () => {
  assert.deepEqual(releaseDecision({ holder: null, sessionUuid: 'me' }), {
    delete: false,
    reason: 'unheld',
  });
  assert.equal(
    releaseDecision({ holder: { sessionUuid: 'them' }, sessionUuid: 'me', force: true }).delete,
    true,
  );
  assert.equal(releaseDecision({ holder: { sessionUuid: 'me' }, sessionUuid: 'me' }).delete, true);
  assert.deepEqual(releaseDecision({ holder: { sessionUuid: 'them' }, sessionUuid: 'me' }), {
    delete: false,
    reason: 'foreign',
  });
});

test('releaseClaim --force releases the ref on origin', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    acquireRef(dir, {
      planId: '368',
      message: buildClaimMessage({ planId: '368', sessionUuid: 'X', host: 'H', iso: 'I' }),
    });
    assert.match(lsClaims(), claimRx('368'));
    const r = releaseClaim(dir, '368', { force: true, sessionUuid: 'test-force' });
    assert.equal(r.released, true);
    assert.equal(readHolder(dir, '368'), null, 'released — the ref survives, the lock does not');
  } finally {
    cleanup();
  }
});

test('releaseClaim by the OWNING session releases it (no --force needed)', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    acquireRef(dir, {
      planId: '368',
      message: buildClaimMessage({ planId: '368', sessionUuid: 'ME', host: 'H', iso: 'I' }),
    });
    const r = releaseClaim(dir, '368', { sessionUuid: 'ME' });
    assert.equal(r.released, true);
    assert.equal(readHolder(dir, '368'), null);
  } finally {
    cleanup();
  }
});

// plan 6527 A2: an event on the claim no longer costs a rejected push and a second holder read.
test('releaseClaim: a claim with an event on top is released with ONE holder read', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquireRef(dir, {
      planId: '368',
      message: buildClaimMessage({ planId: '368', sessionUuid: 'ME', host: 'H', iso: 'I' }),
    });
    appendClaimEvent(dir, {
      planId: '368',
      claimSha: a.sha,
      type: 'handoff',
      set: { handoff: 'b@1' },
    });
    let reads = 0;
    const r = releaseClaim(dir, '368', {
      sessionUuid: 'ME',
      _readHolder: (d, id) => {
        reads++;
        return readHolder(d, id);
      },
    });
    assert.equal(r.released, true);
    assert.equal(reads, 1, 'one read: the release parents on the tip it read');
    assert.equal(readHolder(dir, '368'), null);
  } finally {
    cleanup();
  }
});

test('releaseClaim refuses a FOREIGN-held ref without --force (and never throws)', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    acquireRef(dir, {
      planId: '368',
      message: buildClaimMessage({ planId: '368', sessionUuid: 'OTHER', host: 'H', iso: 'I' }),
    });
    const r = releaseClaim(dir, '368', { sessionUuid: 'ME' });
    assert.equal(r.released, false);
    assert.equal(r.reason, 'foreign');
    assert.match(lsClaims(), claimRx('368')); // still held
    assert.ok(readHolder(dir, '368'), 'a refused release leaves the claim live');
  } finally {
    cleanup();
  }
});

test('releaseClaim: F-014 — a re-acquired claim in the read->delete window is NOT clobbered (force-with-lease CAS)', () => {
  const { dir, lsClaims, cleanup } = makeBareOrigin();
  try {
    // OLD holder claims the plan; capture what a stale-info observer (e.g. reconcile-board's
    // advisory --force suggestion) would have read at that moment.
    acquireRef(dir, {
      planId: '368',
      message: buildClaimMessage({ planId: '368', sessionUuid: 'OLD', host: 'H', iso: 'I' }),
    });
    const staleHolder = readHolder(dir, '368');
    assert.match(staleHolder.body, /OLD/);
    // Simulate the REAL race happening underneath: OLD released it, then a NEW session
    // re-acquired fresh (a plain non-force push onto the now-empty ref — no `--force` needed for
    // a genuinely re-created ref, exactly like the real acquire/release lifecycle).
    releaseClaim(dir, '368', { force: true });
    acquireRef(dir, {
      planId: '368',
      message: buildClaimMessage({ planId: '368', sessionUuid: 'NEW', host: 'H', iso: 'I' }),
    });
    assert.match(readHolder(dir, '368').body, /NEW/, "NEW's claim is live");

    // Now release, but INJECT the STALE holder view for the release's own read (simulating an
    // operator/tool that observed OLD's claim before the race, then acted on it) — the SECOND
    // (disambiguation) read must see the REAL current state.
    let calls = 0;
    const staleThenFresh = (d, id) => {
      calls++;
      return calls === 1 ? staleHolder : readHolder(d, id);
    };
    const r = releaseClaim(dir, '368', {
      force: true,
      sessionUuid: 'test-force',
      _readHolder: staleThenFresh,
    });

    assert.equal(r.released, false, 'a re-acquired claim must NOT be released out from under NEW');
    assert.equal(r.reason, 'raced');
    assert.equal(r.holder.sessionUuid, 'NEW', 'the disambiguation re-read reports the TRUE holder');
    assert.match(readHolder(dir, '368').body, /NEW/, "NEW's claim survives, untouched");
  } finally {
    cleanup();
  }
});

test('releaseClaim on an unheld plan is an idempotent no-op', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const r = releaseClaim(dir, '999', { force: true, sessionUuid: 'test-force' });
    assert.equal(r.released, false);
    assert.equal(r.reason, 'unheld');
  } finally {
    cleanup();
  }
});

const releaseCli = fileURLToPath(new URL('./release-claim.mjs', import.meta.url));
function cliRelease(dir, args) {
  return spawnSync(process.execPath, [releaseCli, 'release', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, COORD_MAIN_DIR: dir },
  });
}

for (const newUuid of ['OLD', 'NEW']) {
  test(`release CLI: stale expected sha refuses a re-claim by ${newUuid}`, () => {
    const { dir, cleanup } = makeBareOrigin();
    try {
      acquireRef(dir, {
        planId: '368',
        message: buildClaimMessage({
          planId: '368',
          sessionUuid: 'OLD',
          host: 'H',
          iso: 'before',
        }),
      });
      const expected = readHolder(dir, '368').sha;
      releaseClaim(dir, '368', { force: true });
      acquireRef(dir, {
        planId: '368',
        message: buildClaimMessage({
          planId: '368',
          sessionUuid: newUuid,
          host: 'H',
          iso: 'after',
        }),
      });
      const live = readHolder(dir, '368');
      assert.notEqual(live.sha, expected);
      const result = cliRelease(dir, ['--expect-holder', expected, '368', '--force']);
      // plan 5741 task 2: holder-changed is a non-zero exit (3), never exit 0.
      assert.equal(result.status, 3);
      assert.deepEqual(JSON.parse(result.stdout), {
        released: false,
        reason: 'holder-changed',
        holder: {
          planId: '368',
          sessionUuid: newUuid,
          host: 'H',
          iso: 'after',
          released: false,
          sha: live.sha,
        },
        expected,
      });
      assert.match(result.stderr, /NOT releasing/);
      assert.ok(!Object.hasOwn(JSON.parse(result.stdout).holder, 'body'));
      assert.ok(result.stderr.includes(`now ${live.sha}`));
      assert.equal(readHolder(dir, '368').sha, live.sha);
    } finally {
      cleanup();
    }
  });
}

test('release CLI: matching expected sha preserves force and owner checks', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    acquireRef(dir, {
      planId: '368',
      message: buildClaimMessage({
        planId: '368',
        sessionUuid: 'OTHER',
        host: 'H',
        iso: 'I',
      }),
    });
    const expected = readHolder(dir, '368').sha;
    const refused = cliRelease(dir, ['368', '--expect-holder', expected]);
    assert.equal(JSON.parse(refused.stdout).reason, 'foreign');
    // plan 5741 task 2: a foreign refusal leaves the claim held, so it is a non-zero exit (4).
    assert.equal(refused.status, 4);
    const released = cliRelease(dir, ['--expect-holder', expected, '--force', '368']);
    assert.equal(JSON.parse(released.stdout).released, true);
    assert.equal(released.status, 0);
    assert.equal(readHolder(dir, '368'), null);
    const again = cliRelease(dir, ['368', '--force', '--expect-holder', expected]);
    assert.equal(JSON.parse(again.stdout).reason, 'unheld');
    assert.equal(again.status, 0);
  } finally {
    cleanup();
  }
});

for (const value of [
  [],
  ['--force'],
  ['not-a-sha'],
  ['a'.repeat(39)],
  ['a'.repeat(41)],
  ['g'.repeat(40)],
]) {
  test(`release CLI: invalid expected holder ${JSON.stringify(value)} refuses with usage`, () => {
    const dir = makeNoRepoRoot('rel-invalid-', { _mkdtempSync: mkdtempSync });
    try {
      const result = cliRelease(dir, ['368', '--expect-holder', ...value]);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /usage:/);
      assert.equal(result.stdout, '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('release CLI: unknown flags refuse with usage', () => {
  const dir = makeNoRepoRoot('rel-unknown-', { _mkdtempSync: mkdtempSync });
  try {
    const result = cliRelease(dir, ['368', '--bogus']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /usage:/);
    assert.equal(result.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const kind of ['64-hex', 'uppercase live']) {
  test(`release CLI: accepts ${kind} expected sha`, () => {
    const { dir, cleanup } = makeBareOrigin();
    try {
      acquireRef(dir, {
        planId: '368',
        message: buildClaimMessage({ planId: '368', sessionUuid: 'OTHER', host: 'H', iso: 'I' }),
      });
      const live = readHolder(dir, '368');
      const expected = kind === '64-hex' ? 'a'.repeat(64) : live.sha.toUpperCase();
      const result = cliRelease(dir, ['368', '--force', '--expect-holder', expected]);
      assert.equal(result.status, kind === '64-hex' ? 3 : 0);
      const body = JSON.parse(result.stdout);
      if (kind === '64-hex') {
        assert.equal(body.reason, 'holder-changed');
        assert.equal(readHolder(dir, '368').sha, live.sha);
      } else {
        assert.equal(body.released, true);
        assert.equal(readHolder(dir, '368'), null);
      }
    } finally {
      cleanup();
    }
  });
}

// plan 5741 task 2: a release that could not even run (the origin is unreachable) is a
// non-zero exit (1), so a caller can tell it from a release.
test('release CLI: an unreachable origin exits 1, never 0', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    acquireRef(dir, {
      planId: '368',
      message: buildClaimMessage({ planId: '368', sessionUuid: 'OTHER', host: 'H', iso: 'I' }),
    });
    const expected = readHolder(dir, '368').sha;
    rmSync(origin, { recursive: true, force: true });
    const result = cliRelease(dir, ['368', '--force', '--expect-holder', expected]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /release failed/);
  } finally {
    cleanup();
  }
});

// plan 5741 review round 4 (caf44f): a held claim whose body does not parse is still HELD. It
// must never report `unheld` (exit 0) — cloud-land trusts the exit code with no second read.
test('release CLI: a held claim with an unparseable body is foreign, and --force releases it', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    acquireRef(dir, { planId: '368', message: 'not a claim message' });
    const sha = readHolder(dir, '368')?.sha;
    assert.ok(sha, 'the malformed claim reads as held');
    const refused = cliRelease(dir, ['368', '--expect-holder', sha]);
    assert.equal(JSON.parse(refused.stdout).reason, 'foreign');
    assert.equal(refused.status, 4);
    const released = cliRelease(dir, ['368', '--force', '--expect-holder', sha]);
    assert.equal(JSON.parse(released.stdout).released, true);
    assert.equal(released.status, 0);
  } finally {
    cleanup();
  }
});
