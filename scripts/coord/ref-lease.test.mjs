import { scrubGitRepoSelectors } from './child-env.mjs';
scrubGitRepoSelectors();
// scripts/coord/ref-lease.test.mjs — new file: the name-pair of the genuinely new module
// ref-lease.mjs (plan 5741 task 1), the one writer of the claim ref.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquire,
  acquireAll,
  releaseExpected,
  releaseOwn,
  readLease,
  readHolder,
  readClaimRefTip,
  appendClaimEvent,
  claimView,
  setClaimState,
  pauseClaimIfActive,
  claimState,
  claimStateAt,
  acquireRefLease,
  releaseRefLease,
  readRefTip,
  heldClaimsMap,
  pushLeasesAtomic,
} from './ref-lease.mjs';
import { CLAIM_PREFIX } from './coord-refs.mjs';
import { parseClaimMessage, buildClaimMessage } from './claim-plan-lib.mjs';
import { git } from './coord-git.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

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
  const origin = mkdtempSync(join(tmpdir(), 'lease-origin-'));
  execFileSync('git', ['init', '--bare', '-q', '-b', 'master', origin]);
  const dir = mkdtempSync(join(tmpdir(), 'lease-work-'));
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
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(origin, { recursive: true, force: true });
    },
  };
}

const msg = (session) => `claim plan=5741\nsession=${session}\nhost=h\niso=2026-11-07T00:00:00Z\n`;

test('acquire: the first caller wins, a second loses while the claim is held', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    assert.equal(a.won, true);
    const b = acquire(dir, { planId: '5741', message: msg('B') });
    assert.equal(b.won, false);
    assert.equal(b.lost, true);
    const lease = readLease(dir, '5741');
    assert.equal(lease.sha, a.sha);
    assert.equal(lease.held, true);
    assert.equal(lease.holder.sessionUuid, 'A');
  } finally {
    cleanup();
  }
});

test('releaseExpected: releases the exact claim, and acquire then takes it over the tombstone', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const r = releaseExpected(dir, { planId: '5741', expectedSha: a.sha, reason: 'landed' });
    assert.deepEqual(r, { released: true, reason: 'landed' });
    const lease = readLease(dir, '5741');
    assert.equal(lease.held, false, 'a tombstone reads as released');
    assert.equal(readHolder(dir, '5741'), null);
    const b = acquire(dir, { planId: '5741', message: msg('B') });
    assert.equal(b.won, true, 'a released plan is claimable again');
    assert.equal(readHolder(dir, '5741').sha, b.sha);
  } finally {
    cleanup();
  }
});

test('releaseExpected: a stale sha reports holder-changed and leaves the new claim intact', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    releaseExpected(dir, { planId: '5741', expectedSha: a.sha });
    const b = acquire(dir, { planId: '5741', message: msg('B') });
    const r = releaseExpected(dir, { planId: '5741', expectedSha: a.sha, reason: 'stale' });
    assert.equal(r.released, false);
    assert.equal(r.reason, 'holder-changed');
    assert.equal(r.holder.sha, b.sha);
    assert.equal(r.holder.sessionUuid, 'B');
    assert.equal(readHolder(dir, '5741').sha, b.sha, "B's claim survived");
    assert.equal(releaseOwn(dir, { planId: '5741', expectedSha: a.sha }), false);
  } finally {
    cleanup();
  }
});

test('releaseExpected: a claim a sibling already released reads as already-gone', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    releaseExpected(dir, { planId: '5741', expectedSha: a.sha });
    // A second release pinned to the same claim sha: origin now points at the tombstone, so
    // the append is not a fast-forward, but nobody holds the plan, so the goal state holds.
    const r = releaseExpected(dir, { planId: '5741', expectedSha: a.sha });
    assert.deepEqual(r, { released: true, reason: 'already-gone' });
  } finally {
    cleanup();
  }
});

test('releaseExpected: a refusal that leaves OUR claim in place throws, never reads as a race', () => {
  // A server-side hook refusal prints `! [remote rejected]`, which isNonFastForward also matches.
  // The tip is still the caller's expectedSha, so this is a failed push, not holder-changed.
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const hook = join(origin, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho denied by hook >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    assert.throws(() => releaseExpected(dir, { planId: '5741', expectedSha: a.sha }), /denied/);
    assert.equal(releaseOwn(dir, { planId: '5741', expectedSha: a.sha }), false);
    assert.equal(readHolder(dir, '5741').sha, a.sha, 'the claim is still held');
  } finally {
    cleanup();
  }
});

test('releaseExpected: refuses to run without an expected sha', () => {
  assert.throws(() => releaseExpected('/nonexistent', { planId: '5741' }), /expectedSha/);
});

test('readLease: an unclaimed plan has no lease', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.equal(readLease(dir, '5741'), null);
  } finally {
    cleanup();
  }
});

// ── plan 5741 task 3 (S3): acquireAll claims a batch in ONE atomic push ─────────────────────────

const planMsg = (planId, session) =>
  `claim plan=${planId}\nsession=${session}\nhost=h\niso=2026-11-07T00:00:00Z\n`;
const claimsFor = (ids, session) =>
  ids.map((planId) => ({ planId, message: planMsg(planId, session) }));

// A git that refuses `push --atomic` the way a server without the capability does.
const noAtomicGit = (dir, args, opts) => {
  if (args[0] === 'push' && args[1] === '--atomic') {
    const e = new Error('fatal: the receiving end does not support --atomic push');
    e.stderr = e.message;
    throw e;
  }
  return git(dir, args, opts);
};

test('acquireAll: every member is claimed, including one over a released tombstone', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const old = acquire(dir, { planId: '7101', message: planMsg('7101', 'OLD') });
    releaseExpected(dir, { planId: '7101', expectedSha: old.sha });
    const r = acquireAll(dir, { claims: claimsFor(['7101', '7102', '7103'], 'A') });
    assert.equal(r.won, true);
    assert.deepEqual(
      r.claims.map((c) => c.planId),
      ['7101', '7102', '7103'],
    );
    for (const c of r.claims) {
      const h = readHolder(dir, c.planId);
      assert.equal(h.sha, c.sha, `${c.planId} is held at the reported sha`);
    }
  } finally {
    cleanup();
  }
});

test('acquireAll: one member held by a rival claims NONE of them (never partly)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    acquire(dir, { planId: '7112', message: planMsg('7112', 'RIVAL') });
    const r = acquireAll(dir, { claims: claimsFor(['7111', '7112', '7113'], 'A') });
    assert.equal(r.won, false);
    assert.equal(r.lostOn, '7112');
    assert.equal(r.holder.sessionUuid, 'RIVAL');
    assert.equal(readClaimRefTip(dir, '7111'), null, '7111 was never pushed');
    assert.equal(readClaimRefTip(dir, '7113'), null, '7113 was never pushed');
  } finally {
    cleanup();
  }
});

test('acquireAll: a rival that lands between the read and the push rejects the WHOLE push', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    let raced = false;
    const racingGit = (d, args, opts) => {
      if (!raced && args[0] === 'push' && args[1] === '--atomic') {
        raced = true;
        acquire(d, { planId: '7122', message: planMsg('7122', 'RIVAL') });
      }
      return git(d, args, opts);
    };
    const r = acquireAll(dir, { claims: claimsFor(['7121', '7122'], 'A'), gitImpl: racingGit });
    assert.equal(r.won, false);
    assert.equal(r.lostOn, '7122');
    assert.equal(readClaimRefTip(dir, '7121'), null, 'the atomic push moved no ref');
    assert.equal(readHolder(dir, '7122').body.includes('session=RIVAL'), true);
  } finally {
    cleanup();
  }
});

test('acquireAll fallback (no --atomic): a later THROW releases every member already won', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    let calls = 0;
    const dieOnSecond = (d, opts) => {
      if (++calls === 2) throw new Error('simulated transient ref push failure');
      return acquire(d, opts);
    };
    assert.throws(
      () =>
        acquireAll(dir, {
          claims: claimsFor(['7131', '7132'], 'A'),
          gitImpl: noAtomicGit,
          _acquire: dieOnSecond,
        }),
      /simulated transient ref push failure/,
    );
    assert.equal(readHolder(dir, '7131'), null, '7131 was handed back, not leaked');
  } finally {
    cleanup();
  }
});

test('acquireAll fallback (no --atomic): the roll-back is leased and cannot clobber a rival', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    let calls = 0;
    const rivalStealsFirst = (d, opts) => {
      calls += 1;
      if (calls === 1) {
        const mine = acquire(d, opts);
        // 7141 is ours; a foreign cleanup releases it and a RIVAL re-acquires it before our
        // roll-back runs. Our tombstone is parented on OUR claim, so origin refuses it.
        releaseExpected(d, { planId: '7141', expectedSha: mine.sha, reason: 'foreign cleanup' });
        acquire(d, { planId: '7141', message: planMsg('7141', 'RIVAL') });
        return mine;
      }
      throw new Error('simulated transient ref push failure');
    };
    assert.throws(
      () =>
        acquireAll(dir, {
          claims: claimsFor(['7141', '7142'], 'A'),
          gitImpl: noAtomicGit,
          _acquire: rivalStealsFirst,
        }),
      /simulated transient ref push failure/,
    );
    assert.match(readHolder(dir, '7141').body, /session=RIVAL/, "the rival's claim survived");
  } finally {
    cleanup();
  }
});

test('acquireAll: refuses an empty claim list', () => {
  assert.throws(() => acquireAll('/nowhere', { claims: [] }), /at least one claim/);
});

// ---------------------------------------------------------------------------
// plan 5741 task 4: the typed event chain on the claim ref
// ---------------------------------------------------------------------------

test('appendClaimEvent: the tip moves, the claim keeps its identity, holder and state read off the tip', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const before = Date.now();
    const ev = appendClaimEvent(dir, {
      planId: '5741',
      claimSha: a.sha,
      type: 'state',
      set: { state: 'PAUSED' },
    });
    assert.equal(ev.appended, true);
    // plan 5741 task 4: a state change stamps `stateAt` (the event's own time), never the caller.
    const { stateAt } = ev.fields;
    assert.deepEqual(ev.fields, { state: 'PAUSED', stateAt });
    const t = Date.parse(stateAt);
    assert.ok(t >= before - 1000 && t <= Date.now() + 1000, `stateAt ${stateAt} is the event time`);
    const lease = readLease(dir, '5741');
    assert.equal(lease.sha, a.sha, 'the lease names the CLAIM, not the event');
    assert.equal(lease.tip, ev.sha);
    assert.equal(lease.held, true);
    assert.equal(lease.holder.sessionUuid, 'A', 'the event carries the holder, not its writer');
    assert.equal(
      lease.holder.iso,
      '2026-11-07T00:00:00Z',
      'acquire time is the claim, not the event',
    );
    assert.deepEqual(lease.fields, { state: 'PAUSED', stateAt });
    const h = readHolder(dir, '5741');
    assert.equal(h.sha, a.sha);
    assert.equal(h.tip, ev.sha);
    // A second event folds onto the first: the tip alone carries the whole state.
    const b = appendClaimEvent(dir, {
      planId: '5741',
      claimSha: a.sha,
      type: 'batch',
      set: { batch: 'batch-2026-11-07-x' },
    });
    assert.deepEqual(b.fields, { state: 'PAUSED', stateAt, batch: 'batch-2026-11-07-x' });
    assert.deepEqual(readLease(dir, '5741').fields, b.fields);
  } finally {
    cleanup();
  }
});

test('appendClaimEvent: the same state again writes nothing; a null value clears a field', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const set = (state) =>
      appendClaimEvent(dir, { planId: '5741', claimSha: a.sha, type: 'state', set: { state } });
    const first = set('LANDING');
    const again = set('LANDING');
    assert.equal(again.unchanged, true);
    assert.equal(readLease(dir, '5741').tip, first.sha, 'no second commit');
    assert.equal(again.fields.stateAt, first.fields.stateAt, 'a repeated LANDING keeps its time');
    const cleared = set(null);
    assert.deepEqual(cleared.fields, {});
    assert.deepEqual(readLease(dir, '5741').fields, {});
  } finally {
    cleanup();
  }
});

test('appendClaimEvent: a stale claim sha reports holder-changed; a released claim reads as released', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    releaseExpected(dir, { planId: '5741', expectedSha: a.sha });
    const gone = appendClaimEvent(dir, {
      planId: '5741',
      claimSha: a.sha,
      type: 'state',
      set: { state: 'PAUSED' },
    });
    assert.deepEqual(gone, { appended: false, reason: 'released' });
    const b = acquire(dir, { planId: '5741', message: msg('B') });
    const stale = appendClaimEvent(dir, {
      planId: '5741',
      claimSha: a.sha,
      type: 'state',
      set: { state: 'PAUSED' },
    });
    assert.equal(stale.appended, false);
    assert.equal(stale.reason, 'holder-changed');
    assert.equal(stale.holder.sessionUuid, 'B');
    assert.equal(stale.holder.sha, b.sha);
    assert.deepEqual(readLease(dir, '5741').fields, {}, 'the new claim was not touched');
  } finally {
    cleanup();
  }
});

test('appendClaimEvent: refuses a field its event type may not set, and an out-of-vocabulary state', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const ev = (type, set) => () =>
      appendClaimEvent(dir, { planId: '5741', claimSha: a.sha, type, set });
    assert.throws(ev('state', { batch: 'x' }), /cannot set "batch"/);
    assert.throws(ev('nope', { state: 'PAUSED' }), /unknown type/);
    assert.throws(ev('state', { state: 'DONE' }), /"state" cannot be/);
    assert.equal(readLease(dir, '5741').tip, a.sha, 'nothing was written');
  } finally {
    cleanup();
  }
});

test('releaseExpected: releases a claim that carries events (the tombstone goes on the newest event)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const ev = appendClaimEvent(dir, {
      planId: '5741',
      claimSha: a.sha,
      type: 'state',
      set: { state: 'LANDING' },
    });
    const r = releaseExpected(dir, { planId: '5741', expectedSha: a.sha, reason: 'landed' });
    assert.equal(r.released, true);
    const tip = readClaimRefTip(dir, '5741');
    assert.match(tip.body, /^claim RELEASED plan=5741$/m);
    assert.match(tip.body, new RegExp(`^claim=${a.sha}$`, 'm'), 'the tombstone names the claim');
    assert.equal(git(dir, ['rev-parse', `${tip.sha}^`]).trim(), ev.sha);
    assert.equal(readHolder(dir, '5741'), null);
    // And a fresh claim over it is untouched by a stale lease on the old one.
    const b = acquire(dir, { planId: '5741', message: msg('B') });
    assert.equal(b.won, true);
    const stale = releaseExpected(dir, { planId: '5741', expectedSha: a.sha });
    assert.equal(stale.reason, 'holder-changed');
    assert.equal(readHolder(dir, '5741').sha, b.sha);
  } finally {
    cleanup();
  }
});

test('releaseExpected: an event appended after the caller judged the claim is re-parented, not lost', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    // The caller judged the claim with no events; a sibling appends one before the push. The
    // first tombstone (parented on the claim) is rejected non-ff; the re-read still names our
    // claim, so the release re-parents on the event and lands.
    appendClaimEvent(dir, {
      planId: '5741',
      claimSha: a.sha,
      type: 'state',
      set: { state: 'PAUSED' },
    });
    const r = releaseExpected(dir, { planId: '5741', expectedSha: a.sha });
    assert.equal(r.released, true);
    assert.equal(readHolder(dir, '5741'), null);
  } finally {
    cleanup();
  }
});

// plan 6527 A1: a caller that knows the tip releases in ONE push, never asking the holder reader.
test('releaseExpected: given the event as tip, releases in one push without reading the holder', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const ev = appendClaimEvent(dir, {
      planId: '5741',
      claimSha: a.sha,
      type: 'state',
      set: { state: 'LANDING' },
    });
    let reads = 0;
    const r = releaseExpected(dir, {
      planId: '5741',
      expectedSha: a.sha,
      tip: ev.sha,
      _readHolder: (...args) => {
        reads++;
        return readHolder(...args);
      },
    });
    assert.equal(r.released, true);
    assert.equal(reads, 0, 'the holder reader is never called');
    const tip = readClaimRefTip(dir, '5741');
    assert.equal(git(dir, ['rev-parse', `${tip.sha}^`]).trim(), ev.sha);
    assert.equal(readHolder(dir, '5741'), null);
  } finally {
    cleanup();
  }
});

test('releaseExpected: a tip of ANOTHER claim, or an unreadable tip, behaves as with no tip', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    // An event commit of a different claim, minted locally (never pushed onto this ref).
    const other = acquire(dir, { planId: '5742', message: msg('X').replace('5741', '5742') });
    const foreign = appendClaimEvent(dir, {
      planId: '5742',
      claimSha: other.sha,
      type: 'state',
      set: { state: 'PAUSED' },
    });
    for (const tip of [foreign.sha, 'f'.repeat(40)]) {
      const a = acquire(dir, { planId: '5741', message: msg(`A${tip.slice(0, 4)}`) });
      appendClaimEvent(dir, {
        planId: '5741',
        claimSha: a.sha,
        type: 'state',
        set: { state: 'PAUSED' },
      });
      let reads = 0;
      const r = releaseExpected(dir, {
        planId: '5741',
        expectedSha: a.sha,
        tip,
        _readHolder: (...args) => {
          reads++;
          return readHolder(...args);
        },
      });
      assert.equal(r.released, true, `released with tip ${tip}`);
      assert.equal(
        reads,
        1,
        'the bad tip is ignored: first push parents on the claim, rejected, one re-read',
      );
      const t = readClaimRefTip(dir, '5741');
      assert.match(t.body, new RegExp(`^claim=${a.sha}$`, 'm'));
    }
    assert.equal(readHolder(dir, '5742').sha, other.sha, 'the other claim is untouched');
  } finally {
    cleanup();
  }
});

test('appendClaimEvent: an unchanged state still returns the tip it read', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const ev = appendClaimEvent(dir, {
      planId: '5741',
      claimSha: a.sha,
      type: 'state',
      set: { state: 'PAUSED' },
    });
    const again = appendClaimEvent(dir, {
      planId: '5741',
      claimSha: a.sha,
      type: 'state',
      set: { state: 'PAUSED' },
    });
    assert.equal(again.unchanged, true);
    assert.equal(again.tip, ev.sha);
  } finally {
    cleanup();
  }
});

test('claim messages: an event of an unknown type keeps the claim HELD but contributes no state', () => {
  const body =
    'claim EVENT plan=5741 event=future-thing\nclaim=' +
    'a'.repeat(40) +
    '\nsession=A\nhost=h\niso=2026-11-07T00:00:00Z\nby=X\nat=2026-11-07T01:00:00Z\nstate=PAUSED\n';
  const parsed = parseClaimMessage(body);
  assert.equal(parsed.sessionUuid, 'A');
  assert.equal(parsed.released, false);
  assert.equal(parsed.event, 'future-thing');
  assert.equal(parsed.fields, undefined);
  const view = claimView({ sha: 'b'.repeat(40), body, ref: 'refs/heads/coord/claims/5741' });
  assert.equal(view.held, true);
  assert.equal(view.sha, 'a'.repeat(40));
  // An out-of-vocabulary value on a known type is no value either.
  const odd = parseClaimMessage(body.replace('future-thing', 'state').replace('PAUSED', 'GONE'));
  assert.equal(odd.fields, undefined);
});

test('claim messages: a batch claim seeds its batch field in the claim commit itself', () => {
  const m = buildClaimMessage({
    planId: '5741',
    sessionUuid: 'A',
    host: 'h',
    iso: '2026-11-07T00:00:00Z',
    fields: { batch: 'batch-2026-11-07-x' },
  });
  const p = parseClaimMessage(m);
  assert.equal(p.event, undefined);
  assert.deepEqual(p.fields, { batch: 'batch-2026-11-07-x' });
  assert.throws(
    () =>
      buildClaimMessage({
        planId: '5741',
        sessionUuid: 'A',
        host: 'h',
        iso: 'x',
        fields: { who: 'me' },
      }),
    /unknown field/,
  );
});

// ── plan 5741 task 4: the session state on the claim (setClaimState / pauseClaimIfActive) ──

test('claimState / claimStateAt: an untouched claim reads ACTIVE with no time; not held reads null', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.equal(claimState(readLease(dir, '5741')), null, 'no claim at all');
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const lease = readLease(dir, '5741');
    assert.equal(claimState(lease), 'ACTIVE');
    assert.equal(claimStateAt(lease), null);
    const ev = setClaimState(dir, { planId: '5741', state: 'LANDING', expectSha: a.sha });
    assert.equal(claimState(readLease(dir, '5741')), 'LANDING');
    assert.equal(claimStateAt(readLease(dir, '5741')), ev.fields.stateAt);
    releaseExpected(dir, { planId: '5741', expectedSha: a.sha });
    assert.equal(claimState(readLease(dir, '5741')), null, 'a released claim has no state');
    assert.equal(claimStateAt(readLease(dir, '5741')), null);
    assert.equal(claimState({ released: true, fields: { state: 'LANDING' } }), null);
  } finally {
    cleanup();
  }
});

test('setClaimState: writes onto the current claim, or the one named; a stale name is refused', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.deepEqual(setClaimState(dir, { planId: '5741', state: 'PAUSED' }), {
      appended: false,
      reason: 'released',
    });
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    const own = setClaimState(dir, { planId: '5741', state: 'PAUSED' });
    assert.equal(own.appended, true);
    assert.equal(readLease(dir, '5741').fields.state, 'PAUSED');
    assert.throws(
      () => setClaimState(dir, { planId: '5741', state: 'DONE' }),
      /claim state must be one of ACTIVE\/PAUSED\/LANDING/,
    );
    releaseExpected(dir, { planId: '5741', expectedSha: a.sha });
    acquire(dir, { planId: '5741', message: msg('B') });
    const stale = setClaimState(dir, { planId: '5741', state: 'LANDING', expectSha: a.sha });
    assert.equal(stale.appended, false);
    assert.equal(stale.reason, 'holder-changed');
    assert.equal(claimState(readLease(dir, '5741')), 'ACTIVE', 'the new claim starts ACTIVE');
  } finally {
    cleanup();
  }
});

test('pauseClaimIfActive: pauses an ACTIVE claim only; LANDING, PAUSED and released are left alone', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.deepEqual(pauseClaimIfActive(dir, '5741'), { paused: false, reason: 'released' });
    const a = acquire(dir, { planId: '5741', message: msg('A') });
    assert.deepEqual(pauseClaimIfActive(dir, '5741'), { paused: true });
    assert.equal(claimState(readLease(dir, '5741')), 'PAUSED');
    const tip = readLease(dir, '5741').tip;
    assert.deepEqual(pauseClaimIfActive(dir, '5741'), { paused: false, reason: 'PAUSED' });
    assert.equal(readLease(dir, '5741').tip, tip, 'no second event');
    setClaimState(dir, { planId: '5741', state: 'LANDING', expectSha: a.sha });
    assert.deepEqual(pauseClaimIfActive(dir, '5741'), { paused: false, reason: 'LANDING' });
    assert.equal(claimState(readLease(dir, '5741')), 'LANDING', 'a held land marker survives');
  } finally {
    cleanup();
  }
});

test('pauseClaimIfActive: the pause names the claim it read, so a takeover in between is left alone', () => {
  const calls = [];
  const lease = { sha: 'a'.repeat(40), held: true, fields: {} };
  const r = pauseClaimIfActive('/repo', '5741', {
    _readLease: () => lease,
    _setState: (dir, args) => {
      calls.push(args);
      return { appended: false, reason: 'holder-changed' };
    },
  });
  assert.deepEqual(calls, [{ planId: '5741', state: 'PAUSED', expectSha: 'a'.repeat(40) }]);
  assert.deepEqual(r, { paused: false, reason: 'holder-changed' });
});

// --- ref-generic leases (plan 5741 task 5) -------------------------------------------------

const LEASE_REF = 'refs/heads/coord/test-lease';
const holderMsg = (who) => `test-lease holder=${who}\n`;

test('acquireRefLease: creates an absent ref; a second create is busy with the live tip', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    assert.equal(readRefTip(dir, LEASE_REF), null);
    const a = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('A') });
    assert.deepEqual(a, { won: true, ref: LEASE_REF, sha: a.sha });
    const tip = readRefTip(dir, LEASE_REF);
    assert.equal(tip.sha, a.sha);
    assert.match(tip.body, /holder=A/);
    const b = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('B') });
    assert.equal(b.won, false);
    assert.equal(b.busy, true);
    assert.equal(b.tip, a.sha, 'busy names the live tip');
    assert.equal(readRefTip(dir, LEASE_REF).sha, a.sha, 'the ref is unchanged');
  } finally {
    cleanup();
  }
});

test('acquireRefLease: expectTip fast-forwards over exactly that tip, and a stale expectTip loses', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('A') });
    readRefTip(dir, LEASE_REF); // brings the tip local, as every caller's judging read does
    const b = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('B'), expectTip: a.sha });
    assert.equal(b.won, true, 'a takeover over the judged tip lands');
    // C judged A's tip too, but B moved it: C's CAS must lose and name B.
    const c = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('C'), expectTip: a.sha });
    assert.equal(c.won, false);
    assert.equal(c.busy, true);
    assert.equal(c.tip, b.sha);
    assert.equal(readRefTip(dir, LEASE_REF).sha, b.sha);
  } finally {
    cleanup();
  }
});

test('acquireRefLease: a create the server refuses while the ref is absent is an error, never busy', () => {
  // A server-side refusal prints `! [remote rejected]`, the same marker contention prints. The
  // live tip (absent) tells them apart.
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const hook = join(origin, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho lease refs denied >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const r = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('A') });
    assert.equal(r.won, false);
    assert.equal(r.error, true, JSON.stringify(r));
    assert.equal(r.busy, undefined);
    assert.match(r.stderr, /lease refs denied/);
  } finally {
    cleanup();
  }
});

test('acquireRefLease: a push that reports failure but landed is a win (plan 3554)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const gitImpl = (d, args, opts) => {
      const out = git(d, args, opts);
      if (args[0] === 'push') throw new Error('fatal: the remote end hung up unexpectedly');
      return out;
    };
    const r = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('A'), gitImpl });
    assert.equal(r.won, true);
    assert.equal(readRefTip(dir, LEASE_REF).sha, r.sha);
  } finally {
    cleanup();
  }
});

test('releaseRefLease: releases while the tip is expectedSha, by a commit on top (the ref survives)', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('A') });
    const r = releaseRefLease(dir, { ref: LEASE_REF, expectedSha: a.sha, message: 'released\n' });
    assert.deepEqual(r, { released: true, ref: LEASE_REF, sha: r.sha });
    const tip = readRefTip(dir, LEASE_REF);
    assert.equal(tip.sha, r.sha, 'the release commit is the tip: tombstone, not delete');
    assert.match(tip.body, /^released$/m);
    // The next holder takes the lease by fast-forwarding over the release.
    const b = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('B'), expectTip: r.sha });
    assert.equal(b.won, true);
  } finally {
    cleanup();
  }
});

test('releaseRefLease: a tip that moved since the caller judged it is holder-changed and survives', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const a = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('A') });
    readRefTip(dir, LEASE_REF);
    const b = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('B'), expectTip: a.sha });
    const r = releaseRefLease(dir, { ref: LEASE_REF, expectedSha: a.sha, message: 'released\n' });
    assert.deepEqual(r, { released: false, reason: 'holder-changed', ref: LEASE_REF, tip: b.sha });
    assert.equal(readRefTip(dir, LEASE_REF).sha, b.sha, "B's lease was not released by A");
  } finally {
    cleanup();
  }
});

test('releaseRefLease: a refusal that leaves the tip at expectedSha is an error, never a race', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const a = acquireRefLease(dir, { ref: LEASE_REF, message: holderMsg('A') });
    const hook = join(origin, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho release denied >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    const r = releaseRefLease(dir, { ref: LEASE_REF, expectedSha: a.sha, message: 'released\n' });
    assert.equal(r.released, false);
    assert.equal(r.reason, 'error');
    assert.equal(r.error, true);
    assert.match(r.stderr, /release denied/);
    assert.equal(readRefTip(dir, LEASE_REF).sha, a.sha, 'the lease is still held');
  } finally {
    cleanup();
  }
});

test('ref-generic verbs refuse to run without a ref or an expected sha', () => {
  assert.throws(() => acquireRefLease('/nonexistent', { message: 'x\n' }), /needs a ref/);
  assert.throws(() => releaseRefLease('/nonexistent', { message: 'x\n' }), /needs a ref/);
  assert.throws(
    () => releaseRefLease('/nonexistent', { ref: LEASE_REF, message: 'x\n' }),
    /expectedSha/,
  );
});

// ── plan 7009 Design 4 (S8): pushLeasesAtomic, the shared multi-ref atomic push ────────────────
//
// An in-memory remote double (plan 7009 S13: contention cases run on the gitImpl seam, one real
// bare-origin case kept). It answers exactly the git calls a lease write makes: `mktree`,
// `commit-tree [-p <parent>] -m <msg>`, `push [--atomic] origin <sha>:<ref>…` (non-force: a ref
// moves only while absent or while its tip is an ancestor of the pushed commit; `--atomic` moves
// all or none), `ls-remote origin <ref>…`, `fetch`, `cat-file commit <sha>`. Knobs:
//   noAtomic      refuse `--atomic` with the unsupported-server message
//   beforePush(r) runs once per push call before it is judged (a rival writes through `r.set`)
//   hangUp        apply the push, then throw a transport error (plan 3554)
function memRemote({ noAtomic = false, beforePush = null, hangUp = false } = {}) {
  const objects = new Map(); // sha -> { parent, message }
  const refs = new Map(); // ref -> sha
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
      beforePush?.(api);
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
    if (cmd === 'fetch') return '';
    if (cmd === 'cat-file') return `tree tree0\n\n${objects.get(rest[1])?.message ?? ''}`;
    throw new Error(`memRemote: unexpected git ${args.join(' ')}`);
  };
  const api = {
    gitImpl,
    refs,
    objects,
    pushes,
    set: (ref, message) => refs.set(ref, mint(refs.get(ref) ?? null, message)),
  };
  return api;
}

const LREF = (k) => `refs/heads/coord/test-leases/${k}`;

test('pushLeasesAtomic: several refs land in ONE atomic push, each on the parent it was given', () => {
  const m = memRemote();
  m.set(LREF('b'), 'released b\n');
  const parentB = m.refs.get(LREF('b'));
  const r = pushLeasesAtomic('/mem', {
    gitImpl: m.gitImpl,
    leases: [
      { ref: LREF('a'), parent: null, message: 'lease a\n' },
      { ref: LREF('b'), parent: parentB, message: 'lease b\n' },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(r.atomic, true);
  assert.equal(r.contention, false);
  assert.deepEqual(
    r.results.map((x) => [x.ref, x.won, x.reason]),
    [
      [LREF('a'), true, 'pushed'],
      [LREF('b'), true, 'pushed'],
    ],
  );
  assert.equal(m.pushes.length, 1, 'one push');
  assert.equal(m.pushes[0].atomic, true);
  for (const x of r.results) assert.equal(m.refs.get(x.ref), x.sha);
  assert.equal(m.objects.get(r.results[0].sha).parent, null, 'a create is parentless');
  assert.equal(m.objects.get(r.results[1].sha).parent, parentB);
});

test('pushLeasesAtomic: a rival that moves one ref refuses the WHOLE transaction, per ref', () => {
  const m = memRemote({
    beforePush: (api) => {
      if (api.pushes.length === 1) api.set(LREF('b'), 'rival b\n');
    },
  });
  const r = pushLeasesAtomic('/mem', {
    gitImpl: m.gitImpl,
    leases: [
      { ref: LREF('a'), parent: null, message: 'lease a\n' },
      { ref: LREF('b'), parent: null, message: 'lease b\n' },
    ],
  });
  assert.equal(r.ok, false);
  assert.equal(r.atomic, true);
  assert.equal(r.contention, true);
  const [a, b] = r.results;
  assert.deepEqual([a.won, a.reason, a.tip], [false, 'refused', null]);
  assert.deepEqual([b.won, b.reason, b.tip], [false, 'moved', m.refs.get(LREF('b'))]);
  assert.equal(m.refs.has(LREF('a')), false, 'nothing of ours landed');
  assert.match(r.stderr, /non-fast-forward/);
});

test('pushLeasesAtomic: a push that reports a transport failure but landed is a win (plan 3554)', () => {
  const m = memRemote({ hangUp: true });
  const r = pushLeasesAtomic('/mem', {
    gitImpl: m.gitImpl,
    leases: [
      { ref: LREF('a'), parent: null, message: 'lease a\n' },
      { ref: LREF('b'), parent: null, message: 'lease b\n' },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(r.atomic, true);
  assert.deepEqual(
    r.results.map((x) => x.reason),
    ['landed', 'landed'],
  );
  assert.match(r.stderr, /hung up/);
  for (const x of r.results) assert.equal(m.refs.get(x.ref), x.sha);
});

test('pushLeasesAtomic: a server without --atomic gets one push per ref, and the wins stand', () => {
  const m = memRemote({ noAtomic: true });
  m.set(LREF('b'), 'held by a rival\n');
  const rivalB = m.refs.get(LREF('b'));
  const r = pushLeasesAtomic('/mem', {
    gitImpl: m.gitImpl,
    leases: [
      { ref: LREF('a'), parent: null, message: 'lease a\n' },
      { ref: LREF('b'), parent: null, message: 'lease b\n' },
      { ref: LREF('c'), parent: null, message: 'lease c\n' },
    ],
  });
  assert.equal(r.ok, false);
  assert.equal(r.atomic, false);
  assert.equal(r.unsupported, true);
  assert.equal(r.contention, true);
  assert.deepEqual(
    r.results.map((x) => [x.won, x.reason]),
    [
      [true, 'pushed'],
      [false, 'moved'],
      [true, 'pushed'],
    ],
  );
  assert.equal(r.results[1].tip, rivalB);
  assert.equal(m.refs.get(LREF('a')), r.results[0].sha, 'a win is kept, never rolled back');
  assert.equal(m.refs.get(LREF('c')), r.results[2].sha);
  assert.equal(m.refs.get(LREF('b')), rivalB, "the rival's ref is untouched");
  assert.deepEqual(
    m.pushes.map((p) => [p.atomic, p.specs.length]),
    [
      [true, 3],
      [false, 1],
      [false, 1],
      [false, 1],
    ],
  );
});

test('pushLeasesAtomic: oneByOneFallback false pushes nothing on a server without --atomic', () => {
  const m = memRemote({ noAtomic: true });
  const r = pushLeasesAtomic('/mem', {
    gitImpl: m.gitImpl,
    oneByOneFallback: false,
    leases: [{ ref: LREF('a'), parent: null, message: 'lease a\n' }],
  });
  assert.equal(r.ok, false);
  assert.equal(r.unsupported, true);
  assert.equal(r.results[0].reason, 'atomic-unsupported');
  assert.equal(m.refs.size, 0);
  assert.throws(() => pushLeasesAtomic('/mem', { leases: [] }), /at least one lease/);
});

test('pushLeasesAtomic (real origin): two refs land together; a stale parent then moves neither', () => {
  const { dir, cleanup } = makeBareOrigin();
  try {
    const first = pushLeasesAtomic(dir, {
      leases: [
        { ref: LREF('a'), parent: null, message: 'lease a1\n' },
        { ref: LREF('b'), parent: null, message: 'lease b1\n' },
      ],
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    const [a1, b1] = first.results.map((x) => x.sha);
    const second = pushLeasesAtomic(dir, {
      leases: [
        { ref: LREF('a'), parent: a1, message: 'lease a2\n' },
        { ref: LREF('b'), parent: null, message: 'lease b2 (stale: b exists)\n' },
      ],
    });
    assert.equal(second.ok, false);
    assert.equal(second.contention, true);
    assert.deepEqual(
      second.results.map((x) => [x.reason, x.tip]),
      [
        ['refused', a1],
        ['moved', b1],
      ],
    );
    assert.equal(readRefTip(dir, LREF('a')).sha, a1, 'the transaction moved no ref');
  } finally {
    cleanup();
  }
});

// plan 6101: the released-state read put one object id per released claim on argv, which
// passed the Windows 32,767-character command-line limit (ENAMETOOLONG) once origin held
// ~800 tombstones. Linux allows a far longer argv, so the test asserts on the length of every
// git command line this path builds: it fails on the argv shape on any OS.
test('heldClaimsMap: released state for 1,200 tombstones, no git command line over 32,767 chars', () => {
  const { dir, origin, cleanup } = makeBareOrigin();
  try {
    const N = 1200;
    // plumbing, one process: each plan gets a claim commit carrying batch=b-<i>, then a
    // tombstone parented on it (fast-import chains a second commit on a ref onto the first).
    let stream = '';
    const commit = (ref, msgText) => {
      const len = Buffer.byteLength(msgText);
      stream += `commit ${ref}\ncommitter T <t@t.t> 1762992000 +0000\ndata ${len}\n${msgText}\n`;
    };
    for (let i = 0; i < N; i++) {
      const planId = String(20000 + i);
      const ref = `${CLAIM_PREFIX}${planId}`;
      commit(
        ref,
        buildClaimMessage({
          planId,
          sessionUuid: `s${i}`,
          host: 'h',
          iso: '2026-11-13T00:00:00Z',
          fields: { batch: `b-${i}` },
        }),
      );
      commit(
        ref,
        `claim RELEASED plan=${planId}\nsession=r${i}\nhost=h\niso=2026-11-13T01:00:00Z\n`,
      );
    }
    execFileSync('git', ['-C', origin, 'fast-import', '--quiet'], { input: stream });
    const lengths = [];
    const recordingGit = (d, args, opts) => {
      lengths.push(['git', '-C', d, ...args].join(' ').length);
      return git(d, args, opts);
    };
    const held = heldClaimsMap(dir, {
      _git: recordingGit,
      includeReleased: true,
      includePayload: true,
      releasedState: true,
    });
    const ids = Object.keys(held);
    assert.equal(ids.length, N);
    const wrong = ids.filter((id) => held[id].releasedFields?.batch !== `b-${Number(id) - 20000}`);
    assert.deepEqual(wrong, [], "every released claim carries its own ended claim's fields");
    const over = lengths.filter((l) => l > 32767);
    assert.deepEqual(over, [], 'a git command line on this path passed the Windows limit');
  } finally {
    cleanup();
  }
});
