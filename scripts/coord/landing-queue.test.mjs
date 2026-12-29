// scripts/landing-queue.test.mjs (plan 504)
// Integration: the landing-queue CLI against a real bare origin + two clones
// (two parallel sessions). Proves the done-criteria queue semantics:
//   - FIFO ordering survives a moving master (push order = queue order, zero leapfrog)
//   - dequeue promotes the next waiter; enqueue is idempotent (position retained)
//   - a fresh head refuses a steal; a stale head is stolen WITH an audit line
//   - every queue-doc commit carries the Coord-Write trailer (lint-guard food)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// plan 3459: the pinned-snapshot seam. `groundTruthSource`/`pruneAllLanded` are exported for
// exactly one reason — the pinning property (an answer that is a function of the SHA alone)
// can only be asserted by building two sources at two known commits over one unchanged tree.
import {
  parseQueueArgs,
  groundTruthSource,
  pruneAllLanded,
  dequeueSlug,
} from './landing-queue.mjs';
// plan 2603: HEARTBEAT_REF_PREFIX is the only extra thing these integration tests need
// from the new module — everything else is exercised through the CLI (`lq`) exactly like
// every other verb in this file.
import { HEARTBEAT_REF_PREFIX } from './queue-heartbeat-ref.mjs';
import { PLANS_REF } from './coord-refs.mjs';
import { readLease } from './ref-lease.mjs';
// plan 3973: the queue doc lives on the coord ref; these tests read it back the way the accessor
// does (fetch by explicit refspec, show the doc at the tracking ref's tip) and write a RAW doc
// the way an older CLI or a hand edit would (a child commit pushed onto the ref).
import {
  QUEUE_REF,
  QUEUE_REF_LOCAL,
  QUEUE_FETCH_REFSPEC,
  QUEUE_DOC_NAME,
} from './landing-queue-ref.mjs';
// plan 3000: the operator-override's PURE surface (the reason normalizer and the two
// now-disjoint audit counters) is asserted directly — the rest of the override rides the
// CLI like every other verb here.
import {
  normalizeOverrideReason,
  OVERRIDE_REASON_MAX,
  parseAuditLine,
  demoteAuditCount,
  operatorDemoteAuditCount,
  applyDemote,
  OPERATOR_AXIS,
  deadLandVerdict,
  IN_LAND_STATE,
  DEFAULT_DEMOTE_STALE_MIN,
} from './landing-queue-lib.mjs';
// plan 3000 review fix: the land-duration reader is the OTHER production consumer of the
// audit grammar, so its knowledge of the new verb is pinned here beside the writer's.
import { parseQueueAudit } from './land-duration-lib.mjs';
// plan 3459 (review): the board/queue paths are CONFIG, never hard-coded in a fixture.
import { loadCoordConfig } from './coord-config.mjs';

import {
  HERE,
  CLI,
  makeOriginAndClones,
  queueDocOnOrigin,
  writeRawQueueDocOnOrigin,
  lq,
  lqJson,
  archivePlan,
  claimBatch,
  releaseBatch,
  claimPlanWithState,
  planClaimState,
  movingMaster,
  NEVER_ALLOCATED_PID,
  pidProvablyAbsent,
  deadPid,
  pushBranchWithFile,
  originRefShas,
  originMasterSha,
  NOW,
  minsAgo,
  deadBase,
  injectRawQueueRow,
  breakObjectAt,
  lqRaw,
} from '../test-helpers/landing-queue-test-helpers.mjs';
import { trackedMkdtempSync } from '../test-helpers/tracked-tmpdir.mjs';

const mkdtempSync = trackedMkdtempSync();

// --- parseQueueArgs (plan 1777: spec'd wrapper over coord-git parseFlags) ------------------
// The old hand-rolled loop had no direct pins; these hold the surface the spine relies on
// (done-worktree passes --lane/--host/--note/--json) plus the new loud unknown-flag refusal.
test('parseQueueArgs: cmd + positionals + value and boolean flags', () => {
  const a = parseQueueArgs(['enqueue', 's1', '--lane', 'seed', '--host', 'PC', '--json']);
  assert.equal(a.cmd, 'enqueue');
  assert.deepEqual(a.positionals, ['s1']);
  assert.deepEqual(a.flags, { lane: 'seed', host: 'PC', json: true });
});
test('parseQueueArgs: booleans register true at end-of-args; unknown flag throws loudly', () => {
  const a = parseQueueArgs(['steal', 's1', '--stale-min', '45', '--confirm-holder-gone']);
  assert.equal(a.flags['stale-min'], '45');
  assert.equal(a.flags['confirm-holder-gone'], true);
  assert.throws(
    () => parseQueueArgs(['enqueue', 's1', '--lan', 'seed']),
    /landing-queue: unknown flag --lan/,
  );
});

// plan 338: clear inherited GIT_* so temp-repo git ops honour cwd, not the real repo.

// The queue doc as origin holds it (plan 3973): fetch the ref, show the doc at its tip.

// Push a RAW doc onto the ref as a child of its current tip — the shape a hand edit / an older
// CLI leaves behind, bypassing every CLI-side guard (the mirror of the old `git add + commit +
// push origin master` of the master-doc era).

// Run the CLI from `cwd` (a clone, on master → resolveMain() resolves that clone).

// Simulate a land archiving its plan: commit plans/archive/<slug>.md + push.
// After this, slugIsLanded(clone, slug) is true for any clone freshened to origin.

// Simulate a batch land: write the claim manifest (claim-plan.mjs batch), or delete it
// (done-worktree.mjs closeOutBatch's SAME-commit manifest delete). Mirrors archivePlan's
// pattern above but for the batch ground truth (manifest presence, not plans/archive/<slug>.md
// — a batch slug never has one). plan 1467: the manifest moved to
// docs/superpowers/batches/<slug>/manifest.json; `where` selects the new folder path
// (default) or the legacy docs/handoff/batches/<slug>.json (a grandfathered in-flight batch)
// so the dual-read ground truth is exercised on both.

test('FIFO across two clones against a moving master; idempotent re-enqueue; dequeue promotes', () => {
  const s = makeOriginAndClones();
  try {
    // A enqueues a 🟥 lander
    lq(s.A, ['enqueue', 'seed-alpha', '--lane', 'seed', '--session', '431', '--host', 'PC-A']);
    // master moves under everyone
    movingMaster(s, 1);
    // B (a different session/PC) enqueues a 🟩 lander — must land BEHIND alpha
    lq(s.B, ['enqueue', 'free-beta', '--lane', 'free', '--session', '432', '--host', 'PC-B']);
    movingMaster(s, 2);
    // and a third waiter from A
    lq(s.A, ['enqueue', 'seed-gamma', '--lane', 'seed', '--session', '433', '--host', 'PC-A']);

    // both clones agree on the order — zero leapfrog
    for (const dir of [s.A, s.B]) {
      const st = lqJson(dir, ['status']);
      assert.deepEqual(
        st.entries.map((e) => e.slug),
        ['seed-alpha', 'free-beta', 'seed-gamma'],
        'push order on origin = queue order',
      );
      assert.equal(st.head, 'seed-alpha');
    }

    // re-enqueue of a queued slug keeps its position (idempotent — the resume path)
    lq(s.B, ['enqueue', 'free-beta', '--lane', 'free']);
    assert.equal(lqJson(s.A, ['status', 'free-beta']).position, 2);

    // head dequeues (landed) → next waiter promotes, visible from the OTHER clone
    lq(s.A, ['dequeue', 'seed-alpha']);
    const st = lqJson(s.B, ['status']);
    assert.equal(st.head, 'free-beta');
    assert.equal(st.total, 2);

    // dequeue of an absent slug is a no-op, exit 0 (abort paths must never crash)
    lq(s.B, ['dequeue', 'ghost']);
  } finally {
    s.cleanup();
  }
});

test('reenter: always re-enters at the TAIL — no preserved position, idempotent, head never displaced (plan 2517)', () => {
  const s = makeOriginAndClones();
  try {
    const T1 = '2026-07-20T10:01:00.000Z';
    const T2 = '2026-07-20T10:02:00.000Z';
    const T3 = '2026-07-20T10:03:00.000Z';
    lq(s.A, ['enqueue', 'p-one', '--lane', 'free'], { LQ_FAKE_NOW: T1 });
    lq(s.A, ['enqueue', 'p-two', '--lane', 'free'], { LQ_FAKE_NOW: T2 });
    lq(s.A, ['enqueue', 'p-three', '--lane', 'free'], { LQ_FAKE_NOW: T3 });

    // the middle waiter dequeues for rework, then re-enters — lands at the TAIL, not back
    // between one and three (no back-of-queue starvation exemption, plan 2517), visible
    // from the OTHER clone
    lq(s.A, ['dequeue', 'p-two']);
    const r = lqJson(s.B, ['reenter', 'p-two', '--lane', 'free']);
    assert.equal(r.position, 3, 'a plan carries no priority — re-entry is a plain tail append');
    assert.deepEqual(
      lqJson(s.A, ['status']).entries.map((e) => e.slug),
      ['p-one', 'p-three', 'p-two'],
    );

    // the HEAD dequeues for rework — re-entry is STILL the tail (never displaces the new
    // in-flight head, but that's now a trivial consequence of appending at the tail, not a
    // special clamp)
    lq(s.A, ['dequeue', 'p-one']);
    const rh = lqJson(s.A, ['reenter', 'p-one', '--lane', 'free']);
    assert.equal(rh.position, 3, 'the former head re-enters at the tail like anyone else');
    assert.equal(lqJson(s.A, ['status']).head, 'p-three');

    // reenter while already queued is idempotent (crash-safe re-run)
    const ri = lqJson(s.A, ['reenter', 'p-one', '--lane', 'free']);
    assert.equal(ri.position, 3);
    assert.equal(ri.total, 3);
  } finally {
    s.cleanup();
  }
});

test('plan 2328: enqueue --priority inserts at position 2 (head never displaced), FIFO among ⚡, persisted cross-clone', () => {
  const s = makeOriginAndClones();
  try {
    lq(s.A, ['enqueue', 'head', '--lane', 'seed']);
    lq(s.A, ['enqueue', 'w1', '--lane', 'free']);
    lq(s.A, ['enqueue', 'w2', '--lane', 'free']);
    // a ⚡ enqueue from the OTHER clone inserts behind the head, ahead of both waiters
    const p1 = lqJson(s.B, ['enqueue', 'urgent-1', '--lane', 'free', '--priority']);
    assert.equal(p1.position, 2, '⚡ inserts immediately behind the head');
    assert.equal(p1.head, 'head', 'the head is never displaced');
    // a second ⚡ stays FIFO among priority entries — after urgent-1, before the normals
    const p2 = lqJson(s.A, ['enqueue', 'urgent-2', '--lane', 'free', '--priority']);
    assert.equal(p2.position, 3);
    const st = lqJson(s.B, ['status']);
    assert.deepEqual(
      st.entries.map((e) => e.slug),
      ['head', 'urgent-1', 'urgent-2', 'w1', 'w2'],
    );
    // the ⚡ field is PERSISTED in the doc (round-trips through render/parse cross-clone)
    assert.equal(st.entries[1].priority, true);
    assert.equal(st.entries[3].priority, false);
    // idempotent re-enqueue keeps the position (the resume path)
    const again = lqJson(s.B, ['enqueue', 'urgent-1', '--lane', 'free', '--priority']);
    assert.equal(again.position, 2);
    // plan 4395 review G: a `reenter --priority` re-earns the front block (behind the head and
    // the existing ⚡) in the same write — a ⚡ entry never sits at the tail
    lq(s.A, ['dequeue', 'urgent-1']);
    const re = lqJson(s.A, ['reenter', 'urgent-1', '--lane', 'free', '--priority']);
    assert.equal(re.position, 3, 'behind head + urgent-2, ahead of the plain waiters');
  } finally {
    s.cleanup();
  }
});

test('heartbeat refreshes own row; status reports position for a slug', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'one', '--lane', 'seed'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'two', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    const T_NEW = '2026-06-10T01:00:00.000Z';
    lq(s.A, ['heartbeat', 'one'], { LQ_FAKE_NOW: T_NEW });
    const st = lqJson(s.B, ['status']);
    const one = st.entries.find((e) => e.slug === 'one');
    const two = st.entries.find((e) => e.slug === 'two');
    assert.equal(one.heartbeatIso, T_NEW);
    assert.equal(two.heartbeatIso, T_OLD, 'sibling row untouched');
    assert.equal(lqJson(s.A, ['status', 'two']).position, 2);
  } finally {
    s.cleanup();
  }
});

test('steal: fresh head refused; stale head stolen only with --confirm-holder-gone + audit line', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T01:00:00.000Z'; // 60 min later — over the 45-min default
    lq(s.A, ['enqueue', 'dead-head', '--lane', 'seed'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    // fresh head (age 0) → refused, exit 2
    assert.throws(
      () => lq(s.B, ['steal', 'waiter', '--confirm-holder-gone'], { LQ_FAKE_NOW: T_OLD }),
      (e) => e.status === 2 && /fresh/i.test(`${e.stderr}`),
    );

    // stale head WITHOUT the holder-gone confirmation → refused, exit 2, says how
    assert.throws(
      () => lq(s.B, ['steal', 'waiter'], { LQ_FAKE_NOW: T_STALE }),
      (e) => e.status === 2 && /--confirm-holder-gone/.test(`${e.stderr}`),
    );

    // stale + confirmed → stolen; waiter is the new head; audit line written
    lq(s.B, ['steal', 'waiter', '--confirm-holder-gone'], { LQ_FAKE_NOW: T_STALE });
    const st = lqJson(s.A, ['status']);
    assert.equal(st.head, 'waiter');
    const doc = queueDocOnOrigin(s.A);
    assert.match(doc, /- .*waiter stole the head slot from dead-head/);
  } finally {
    s.cleanup();
  }
});

test('steal: F-008 — a ghost slug that was never enqueued is refused, real second-in-line untouched', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T01:00:00.000Z'; // over the 45-min default
    lq(s.A, ['enqueue', 'dead-head', '--lane', 'seed'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'real-second', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    assert.throws(
      () => lq(s.B, ['steal', 'ghost', '--confirm-holder-gone'], { LQ_FAKE_NOW: T_STALE }),
      (e) => e.status === 2 && /not queued/i.test(`${e.stderr}`),
    );
    // the head must be UNCHANGED — a refused steal must never mutate the queue
    const st = lqJson(s.A, ['status']);
    assert.equal(st.head, 'dead-head', 'a non-member steal attempt leaves the queue untouched');
  } finally {
    s.cleanup();
  }
});

test('a landed plan is reaped from the queue on the next op — teardown-crash AND re-add race (plan 574)', () => {
  const s = makeOriginAndClones();
  const docOf = () => queueDocOnOrigin(s.A);
  try {
    // two waiters queued; then 'landed-x' lands (its plan file moves to archive/) but
    // its queue row survives — the orphan/wedge scenario (561 teardown crash).
    lq(s.A, ['enqueue', 'landed-x', '--lane', 'free']);
    lq(s.A, ['enqueue', 'live-y', '--lane', 'free']);
    archivePlan(s.A, 'landed-x'); // the land archives the plan; the queue row is now an orphan

    // `status` alone (no mutate yet) reaps the orphan from the DISPLAY — the persisted
    // doc still lists landed-x, but the status view prunes it. (plan 574 status-prune)
    assert.deepEqual(
      lqJson(s.A, ['status']).entries.map((e) => e.slug),
      ['live-y'],
      'status display reaps the landed orphan',
    );
    assert.match(docOf(), /\blanded-x\b/, 'but the persisted doc still has it until a mutate runs');

    // any subsequent queue mutation self-heals by GROUND TRUTH: the orphan is pruned and
    // the reap PERSISTS to the doc, so it never reaches the head and never wedges the queue.
    lq(s.A, ['enqueue', 'another-z', '--lane', 'free']);
    assert.ok(!/\blanded-x\b/.test(docOf()), 'teardown-crash orphan reaped from the persisted doc');
    const st = lqJson(s.A, ['status']);
    assert.deepEqual(
      st.entries.map((e) => e.slug),
      ['live-y', 'another-z'],
      'live waiters preserved in order',
    );
    assert.equal(st.head, 'live-y', 'the landed orphan never reaches the head');

    // the 570 re-add race: a racing post-land invoke re-enqueues the landed slug. enqueue
    // still succeeds (the spine's gate relies on it), but the re-added orphan is reaped on
    // the very NEXT op — so it can never climb to the head either.
    lq(s.A, ['enqueue', 'landed-x', '--lane', 'free']); // racing post-land re-enqueue
    // plan 2603: a FLAGLESS heartbeat is a ref stamp, not a doc write, so it is no longer
    // one of the "next ops" that can persist the reap - pin that directly, since this test
    // used to rely on it and the reliance is exactly what the transport change removed.
    lq(s.A, ['heartbeat', 'live-y']);
    assert.match(
      docOf(),
      /landed-x/,
      'a flagless heartbeat writes no doc, so nothing is persisted',
    );
    lq(s.A, ['heartbeat', 'live-y', '--pid', '4242']); // a CONTENT heartbeat still mutates the doc
    assert.ok(!/\blanded-x\b/.test(docOf()), 're-added landed orphan reaped on the next op');
    assert.equal(lqJson(s.A, ['status']).head, 'live-y');
  } finally {
    s.cleanup();
  }
});

// plan 6527 A4: the in-process dequeue cloud-land calls. With the self-heal off it removes only
// the slug's own entry (a landed orphan stays for the next ordinary op to reap); with it on it
// behaves exactly as the `dequeue` verb.
test('dequeueSlug: selfHeal off removes the slug and leaves a landed orphan; on, it prunes as dequeue does', () => {
  const s = makeOriginAndClones();
  const docOf = () => queueDocOnOrigin(s.A);
  try {
    lq(s.A, ['enqueue', 'landed-x', '--lane', 'free']);
    lq(s.A, ['enqueue', 'mine', '--lane', 'free']);
    lq(s.A, ['enqueue', 'live-y', '--lane', 'free']);
    archivePlan(s.A, 'landed-x');
    dequeueSlug(s.A, 'mine', { selfHeal: false });
    assert.ok(!/\bmine\b/.test(docOf()), 'the slug is gone');
    assert.match(docOf(), /\blanded-x\b/, 'the landed orphan stays: no prune ran');
    dequeueSlug(s.A, 'live-y');
    assert.ok(!/\blanded-x\b/.test(docOf()), 'with the self-heal on, the orphan is pruned');
    assert.ok(!/\blive-y\b/.test(docOf()));
  } finally {
    s.cleanup();
  }
});

test('steal still works against a stale ORPHAN head — steal opts out of the prune (plan 574)', () => {
  // Regression guard for the review finding: mutateQueue prunes landed orphans, but
  // steal passes {prune:false}. Run steal from the checkout that HAS the archive file
  // (so a prune, if it ran, WOULD fire) — the stealer must still be promoted, NOT throw
  // "already head" from a pruned-then-re-verdicted queue.
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T01:00:00.000Z'; // 60 min — over the 45-min default
    lq(s.A, ['enqueue', 'orphan-head', '--lane', 'seed'], { LQ_FAKE_NOW: T_OLD });
    lq(s.A, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    archivePlan(s.A, 'orphan-head'); // head is now a landed orphan (A's tree has the archive file)

    lq(s.A, ['steal', 'waiter', '--confirm-holder-gone'], { LQ_FAKE_NOW: T_STALE });
    const st = lqJson(s.A, ['status']);
    assert.equal(
      st.head,
      'waiter',
      'orphan head stolen; waiter promoted (no "already head" throw)',
    );
    assert.equal(st.total, 1);
  } finally {
    s.cleanup();
  }
});

// plan 1364 review R1 (F1, CONFIRMED — the severe finding): pruneLandedBatches was
// defined + unit-tested in landing-queue-lib.mjs but never WIRED into landing-queue.mjs's
// real prune call sites, so a landed batch's queue entry was a PERMANENT phantom head
// (no status/enqueue/dequeue/heartbeat call could ever reap it). This drives the real CLI
// end to end — not just the pure lib function — to prove the wiring actually fires.
test('a landed BATCH entry is reaped from the queue via the real CLI — released member claims are the ground truth (plan 1364 review R1 F1, plan 5741)', () => {
  const s = makeOriginAndClones();
  const docOf = () => queueDocOnOrigin(s.A);
  try {
    // the batch is claimed (member claims name it) BEFORE it enqueues — a live batch entry.
    claimBatch(s.A, 'batch-2026-07-03-x');
    lq(s.A, ['enqueue', 'batch-2026-07-03-x', '--lane', 'free']);
    lq(s.A, ['enqueue', 'live-y', '--lane', 'free']);

    // still live (members claimed) — status must NOT prune it yet.
    assert.deepEqual(
      lqJson(s.A, ['status']).entries.map((e) => e.slug),
      ['batch-2026-07-03-x', 'live-y'],
      'a batch entry with live member claims is never pruned',
    );

    // the batch LANDS: the land's post-merge release ends every member claim — no
    // plans/archive/<slug>.md ever exists for a batch slug, so ONLY the released-claims
    // ground truth can reap this entry.
    releaseBatch(s.A, 'batch-2026-07-03-x');

    // `status` alone (no mutate) reaps it from the DISPLAY, mirroring the single-plan orphan
    // behavior (plan 574) — proves the SAME real code path pruneLandedBatches feeds is live.
    assert.deepEqual(
      lqJson(s.A, ['status']).entries.map((e) => e.slug),
      ['live-y'],
      'status display reaps the landed batch orphan',
    );
    assert.match(
      docOf(),
      /batch-2026-07-03-x/,
      'but the persisted doc still has it until a mutate runs',
    );

    // any subsequent queue mutation self-heals the PERSISTED doc — without this the batch
    // entry would wedge the FIFO head forever (the exact severity the finding named).
    lq(s.A, ['enqueue', 'another-z', '--lane', 'free']);
    assert.ok(
      !/batch-2026-07-03-x/.test(docOf()),
      'landed batch orphan reaped from the persisted doc via the real mutate call site',
    );
    const st = lqJson(s.A, ['status']);
    assert.deepEqual(
      st.entries.map((e) => e.slug),
      ['live-y', 'another-z'],
    );
    assert.equal(st.head, 'live-y', 'the landed batch orphan never reaches the head');
  } finally {
    s.cleanup();
  }
});

test('every queue-doc write is a commit on the queue REF (never on master) carrying the Coord-Write + Queue-Attempt trailers (plan 3973)', () => {
  const s = makeOriginAndClones();
  try {
    const masterBefore = originMasterSha(s.origin);
    lq(s.A, ['enqueue', 'x', '--lane', 'free']);
    // plan 2603: --pid makes this a CONTENT heartbeat, which still rides the doc write; the
    // flagless form writes only refs/coord/queue-heartbeat/x and so contributes no
    // queue-doc commit for this invariant to cover.
    lq(s.A, ['heartbeat', 'x', '--pid', '99']);
    lq(s.A, ['dequeue', 'x']);
    assert.equal(originMasterSha(s.origin), masterBefore, 'zero commits on master');
    execFileSync('git', ['-C', s.A, 'fetch', '-q', 'origin', QUEUE_FETCH_REFSPEC]);
    const log = execFileSync('git', ['-C', s.A, 'log', '--format=%B', QUEUE_REF_LOCAL], {
      encoding: 'utf8',
    });
    assert.match(log, /coord\(queue\): enqueue x/);
    assert.match(log, /coord\(queue\): heartbeat x/);
    assert.match(log, /coord\(queue\): dequeue x/);
    assert.equal(
      (log.match(/Coord-Write: landing-queue/g) || []).length,
      3,
      'each commit carries the trailer',
    );
    assert.equal((log.match(/Queue-Attempt: 1/g) || []).length, 3, 'uncontended: one attempt each');
  } finally {
    s.cleanup();
  }
});

// ── plan 1682: demote — waiter-side move-to-tail of a stale, not-landing head ──────
// The liveness-keyed "release on reopen" enforcement (the 1674 hog). A demote MOVES
// the head entry to the tail (total unchanged) — contrast the steal, which removes it.

// Commit + push a board (legacy config-less path: handoff-board.md at the repo root —
// coord-config's fallback boardFile) so readBoardFresh sees it on origin/master.

test('demote: fresh head refused; ghost demoter refused; stale not-landing head MOVED to tail + audit line', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_FRESH = '2026-06-10T00:10:00.000Z'; // 10 min — under the 15-min default
    const T_STALE = '2026-06-10T00:20:00.000Z'; // 20 min — over it
    lq(s.A, ['enqueue', 'busy-head', '--lane', 'seed'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    // fresh head → refused, exit 2, no write
    assert.throws(
      () => lq(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_FRESH }),
      (e) => e.status === 2 && /fresh/i.test(`${e.stderr}`),
    );
    assert.equal(lqJson(s.A, ['status']).head, 'busy-head', 'a refused demote never mutates');

    // a demoter that is not queued behind the head → refused
    assert.throws(
      () => lq(s.B, ['demote', 'ghost'], { LQ_FAKE_NOW: T_STALE }),
      (e) => e.status === 2 && /not queued behind/i.test(`${e.stderr}`),
    );

    // stale + not landing → moved to the tail, waiter promoted, total unchanged
    const out = lqJson(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_STALE });
    assert.equal(out.demoted, 'busy-head');
    assert.equal(out.head, 'waiter');
    assert.equal(out.total, 2, 'moved, never removed');
    const st = lqJson(s.A, ['status']);
    assert.equal(st.head, 'waiter');
    assert.equal(st.entries[1].slug, 'busy-head');
    assert.equal(st.entries[1].heartbeatIso, T_STALE, 'fresh tail residency timestamps');
    const doc = queueDocOnOrigin(s.A);
    assert.match(
      doc,
      /auto-demote: busy-head → tail \(heartbeat age 20m > 15m, not landing\) by waiter/,
    );
  } finally {
    s.cleanup();
  }
});

// plan 5741 task 4 (S23): the head's LANDING is its plan CLAIM's state (the slug's leading id names
// the plan), no longer a board row.
test('demote: a 🟢 LANDING head is refused even when heartbeat-stale (mid-land battery gap)', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T00:20:00.000Z';
    claimPlanWithState(s.A, '9100', 'LANDING');
    lq(s.A, ['enqueue', '9100-busy-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    assert.throws(
      () => lq(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_STALE }),
      (e) => e.status === 2 && /LANDING/.test(`${e.stderr}`),
    );
    assert.equal(
      lqJson(s.A, ['status']).head,
      '9100-busy-head',
      'the mid-land head keeps its slot',
    );
  } finally {
    s.cleanup();
  }
});

// plan 3973 review (keys eabd36 / 5af627 / ef8569): the CAS retry re-reads the BOARD, not only
// the queue doc. A retry happens exactly when a sibling wrote the queue first — which is also
// when the head's land may have just published its 🟢 LANDING row. Judging the freshened queue
// against the snapshot taken before the first attempt is plan 3450 G3's race, re-opened.
//
// Forced deterministically with a one-shot `pre-push` hook in the demoting clone: the moment its
// first CAS push is about to go out, the other clone publishes the LANDING row AND advances the
// queue ref, so that push is rejected non-fast-forward and the retry must see both changes.
// plan 5741 task 4 (S23): the head's LANDING is now its plan claim's `state`, so the racer marks
// the head's claim LANDING (a real `state` event) instead of publishing a board row.
test('plan 3973: a head that goes 🟢 LANDING between CAS attempts is NOT demoted (ground truth is re-read per attempt)', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T00:20:00.000Z';
    // The head's plan is claimed and ACTIVE before the demote judges it: not landing yet.
    claimPlanWithState(s.A, '9100', 'ACTIVE');
    lq(s.A, ['enqueue', '9100-busy-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    // What the racing clone does, once, while B's first push is in flight. Deliberately NOT a
    // heartbeat of the head: that would refuse the demote on freshness and prove nothing.
    const racer = join(s.root, 'racer.mjs');
    const refLeaseUrl = new URL('./ref-lease.mjs', import.meta.url).href;
    writeFileSync(
      racer,
      [
        `import { execFileSync } from 'node:child_process';`,
        `import { setClaimState } from ${JSON.stringify(refLeaseUrl)};`,
        `const A = ${JSON.stringify(s.A)};`,
        `const ev = setClaimState(A, { planId: '9100', state: 'LANDING' });`,
        `if (!ev.appended || ev.unchanged) throw new Error('racer: LANDING not written: ' + JSON.stringify(ev));`,
        `execFileSync(process.execPath, [${JSON.stringify(CLI)}, 'enqueue', 'third', '--lane', 'free'], {`,
        `  cwd: A, encoding: 'utf8', env: { ...process.env, LQ_FAKE_NOW: ${JSON.stringify(T_OLD)} },`,
        `});`,
      ].join('\n'),
    );
    const hooksDir = join(s.B, '.git', 'hooks');
    // Pin the hooks dir for THIS clone: a machine whose global config sets `core.hooksPath`
    // (husky does it per-repo, but the setting is inheritable) would otherwise ignore the hook
    // and the test would pass vacuously.
    execFileSync('git', ['-C', s.B, 'config', 'core.hooksPath', hooksDir.replace(/\\/g, '/')]);
    const hook = join(hooksDir, 'pre-push');
    writeFileSync(
      hook,
      [
        '#!/bin/sh',
        'marker="$(git rev-parse --git-dir)/racer-fired"',
        '[ -e "$marker" ] && exit 0',
        ': > "$marker"',
        `"${process.execPath.replace(/\\/g, '/')}" "${racer.replace(/\\/g, '/')}" >&2 || exit 1`,
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    assert.throws(
      () => lq(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_STALE }),
      (e) => e.status === 2 && /LANDING/.test(`${e.stderr}`),
      'the retry judged the head against its claim as it is NOW, not as it was before attempt 1',
    );
    assert.ok(
      existsSync(join(s.B, '.git', 'racer-fired')),
      'fixture precondition: the racer actually ran during the first CAS push',
    );
    assert.equal(planClaimState(s.A, '9100'), 'LANDING', 'the racer marked the head LANDING');
    assert.equal(
      lqJson(s.A, ['status']).head,
      '9100-busy-head',
      'the actively-landing head keeps its slot',
    );
  } finally {
    s.cleanup();
  }
});

test('demote: starvation cap — a third auto-demote of the same slug within 24h is refused', () => {
  const s = makeOriginAndClones();
  try {
    const T0 = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'hog', '--lane', 'free'], { LQ_FAKE_NOW: T0 });
    lq(s.B, ['enqueue', 'w1', '--lane', 'free'], { LQ_FAKE_NOW: T0 });
    // demote #1 at +20m → [w1, hog]; w1 "lands" (dequeue) → [hog] head again
    lq(s.B, ['demote', 'w1'], { LQ_FAKE_NOW: '2026-06-10T00:20:00.000Z' });
    lq(s.B, ['dequeue', 'w1']);
    // demote #2 (hog heartbeat re-stamped 00:20 by the move) at +40m → [w2, hog]
    lq(s.B, ['enqueue', 'w2', '--lane', 'free'], { LQ_FAKE_NOW: '2026-06-10T00:20:00.000Z' });
    lq(s.B, ['demote', 'w2'], { LQ_FAKE_NOW: '2026-06-10T00:40:00.000Z' });
    lq(s.B, ['dequeue', 'w2']);
    // demote #3 → refused by the cap, and the refusal names the steal recourse
    lq(s.B, ['enqueue', 'w3', '--lane', 'free'], { LQ_FAKE_NOW: '2026-06-10T00:40:00.000Z' });
    assert.throws(
      () => lq(s.B, ['demote', 'w3'], { LQ_FAKE_NOW: '2026-06-10T01:00:00.000Z' }),
      (e) =>
        e.status === 2 && /starvation cap/i.test(`${e.stderr}`) && /steal/i.test(`${e.stderr}`),
    );
    assert.equal(
      lqJson(s.A, ['status']).head,
      'hog',
      'capped head holds — the steal is the recourse',
    );
  } finally {
    s.cleanup();
  }
});

// ── plan 2414: self-demote refusal + the IN_LAND free-lane liveness token ──────────
// The 2026-07-25 incident this plan fixes: a free-lane land never sets the 🟢 LANDING
// board row (only 🟥 does), so a healthy gate-phase battery outliving the 15-min demote
// staleMin was demote-eligible on heartbeat age ALONE — and the demoter that fired was
// owned by the SAME session as the head, evicting its own other land.

test('demote: same-session demoter is refused even when the head is genuinely stale', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T00:20:00.000Z';
    lq(s.A, ['enqueue', 'my-other-land', '--lane', 'free', '--session', 'sess-9'], {
      LQ_FAKE_NOW: T_OLD,
    });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free', '--session', 'sess-9'], { LQ_FAKE_NOW: T_OLD });
    assert.throws(
      () => lq(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_STALE }),
      (e) =>
        e.status === 2 &&
        /same session/i.test(`${e.stderr}`) &&
        /sess-9/.test(`${e.stderr}`) &&
        /my-other-land/.test(`${e.stderr}`) &&
        /waiter/.test(`${e.stderr}`),
    );
    assert.equal(lqJson(s.A, ['status']).head, 'my-other-land', 'a refused demote never mutates');
  } finally {
    s.cleanup();
  }
});

test('demote: two entries BOTH defaulting to the "?" session placeholder are NOT treated as a match', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T00:20:00.000Z';
    // neither enqueue passes --session — both default to '?' (the pre-2414 status quo
    // for any caller that omits it); this must NEVER read as "same session".
    lq(s.A, ['enqueue', 'hog', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    const out = lqJson(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_STALE });
    assert.equal(out.demoted, 'hog', 'two unknown-session entries demote normally');
  } finally {
    s.cleanup();
  }
});

test('plan 2414: mark-in-land is head-gated and visible via status headState', () => {
  const s = makeOriginAndClones();
  try {
    const T = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'holder', '--lane', 'free'], { LQ_FAKE_NOW: T });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T });
    // a non-head slug may never be stamped IN_LAND
    assert.throws(
      () => lq(s.B, ['mark-in-land', 'waiter'], { LQ_FAKE_NOW: T }),
      (e) => e.status !== 0 && /not the queue head/i.test(`${e.stderr}`),
    );
    lq(s.A, ['mark-in-land', 'holder'], { LQ_FAKE_NOW: T });
    // bare `status --json` has no top-level headState (that's the <slug>-scoped
    // payload — see printStatus); the per-entry `state` cell is where it lives here.
    assert.equal(lqJson(s.A, ['status']).entries[0].state, 'IN_LAND');
    assert.equal(lqJson(s.A, ['status', 'holder']).headState, 'IN_LAND');
  } finally {
    s.cleanup();
  }
});

// plan 2437: `heartbeat --state IN_LAND` composes heartbeatEntry + setEntryState (with
// mark-in-land's assertIsHead preserved) in the SAME mutateQueue transform — the fold
// markHeadAcquired/markQueueInLand (done-worktree.mjs) rides at head-acquisition, one
// coordWrite instead of two. These tests hit the CLI/lib layer directly (the folded
// call is invisible in a done-worktree.mjs DRY trace — see the done-worktree.test.mjs
// plan 2437 tests for that side of the change).
test('plan 2437: heartbeat --pid X --state IN_LAND stamps BOTH in one call — equivalent to heartbeat --pid then mark-in-land separately', () => {
  const s = makeOriginAndClones();
  try {
    const T = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'holder', '--lane', 'free'], { LQ_FAKE_NOW: T });
    lq(s.A, ['heartbeat', 'holder', '--pid', '4242', '--state', 'IN_LAND'], { LQ_FAKE_NOW: T });
    const view = lqJson(s.A, ['status', 'holder']);
    assert.equal(view.headState, 'IN_LAND', 'IN_LAND rode the composed call');
    assert.equal(lqJson(s.A, ['status']).entries[0].pid, '4242', 'pid rode the SAME call');
  } finally {
    s.cleanup();
  }
});

test('plan 2437: heartbeat --state IN_LAND is head-gated exactly like standalone mark-in-land — a non-head slug refuses the state stamp', () => {
  const s = makeOriginAndClones();
  try {
    const T = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'holder', '--lane', 'free'], { LQ_FAKE_NOW: T });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T });
    assert.throws(
      () =>
        lq(s.B, ['heartbeat', 'waiter', '--pid', '99', '--state', 'IN_LAND'], { LQ_FAKE_NOW: T }),
      (e) => e.status !== 0 && /not the queue head/i.test(`${e.stderr}`),
    );
    assert.equal(
      lqJson(s.B, ['status', 'waiter']).headState,
      null,
      'IN_LAND never lands on a non-head entry',
    );
  } finally {
    s.cleanup();
  }
});

// plan 2437 (review fix): before this diff, `heartbeat --pid` (no --state) had no
// head-gate and always committed via its own mutateQueue call — the pid stamp was
// "Deliberately UNCONDITIONAL" (plan 2266) so a later waiter's mechanical steal-verdict
// always sees the true current pid, even for an entry that just lost the head race.
// Folding IN_LAND's head-gate into the SAME transform must not make a head-gate
// refusal drag that unconditional pid write down with it.
test('plan 2437 (review fix): a --state IN_LAND head-gate refusal still commits the pid stamp — the pid write stays unconditional (plan 2266) despite the fold', () => {
  const s = makeOriginAndClones();
  try {
    const T = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'holder', '--lane', 'free'], { LQ_FAKE_NOW: T });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T });
    assert.throws(
      () =>
        lq(s.B, ['heartbeat', 'waiter', '--pid', '99', '--state', 'IN_LAND'], { LQ_FAKE_NOW: T }),
      (e) => e.status !== 0 && /not the queue head/i.test(`${e.stderr}`),
    );
    const waiterEntry = lqJson(s.A, ['status']).entries.find((e) => e.slug === 'waiter');
    assert.equal(
      waiterEntry.pid,
      '99',
      'the pid stamp commits even though the state stamp was refused — no collateral loss',
    );
  } finally {
    s.cleanup();
  }
});

test('plan 2437: heartbeat --state only supports IN_LAND — any other value is rejected', () => {
  const s = makeOriginAndClones();
  try {
    const T = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'holder', '--lane', 'free'], { LQ_FAKE_NOW: T });
    assert.throws(
      () => lq(s.A, ['heartbeat', 'holder', '--state', 'BOGUS'], { LQ_FAKE_NOW: T }),
      (e) => e.status === 5 && /only supports IN_LAND/.test(`${e.stderr}`),
    );
  } finally {
    s.cleanup();
  }
});

test('plan 2437: a plain heartbeat (no --state) never touches the state cell — composed flag is opt-in only', () => {
  const s = makeOriginAndClones();
  try {
    const T = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'holder', '--lane', 'free'], { LQ_FAKE_NOW: T });
    lq(s.A, ['mark-in-land', 'holder'], { LQ_FAKE_NOW: T });
    lq(s.A, ['heartbeat', 'holder', '--pid', '77'], { LQ_FAKE_NOW: T });
    assert.equal(
      lqJson(s.A, ['status', 'holder']).headState,
      'IN_LAND',
      'an ordinary heartbeat (plan 2266 pattern) never clears a prior IN_LAND stamp',
    );
  } finally {
    s.cleanup();
  }
});

// plan 4338 T2 / acceptance 1: the --wait-chunk arrival at position 1 (queue.mjs markQueueAtHead)
// is `heartbeat <slug> --state AT_HEAD`. It must leave the head with the AT_HEAD state AND a
// non-null progress baseline — the pre-4338 plain heartbeat left both null, so the convergence
// axis abstained for the whole catch-up.
test('plan 4338: heartbeat --state AT_HEAD on the head stamps AT_HEAD and a progress baseline', () => {
  const s = makeOriginAndClones();
  try {
    const T0 = '2026-06-10T00:00:00.000Z';
    const T1 = '2026-06-10T00:05:00.000Z';
    lq(s.A, ['enqueue', 'holder', '--lane', 'free'], { LQ_FAKE_NOW: T0 });
    assert.equal(lqJson(s.A, ['status', 'holder']).headProgressIso, null, 'no baseline before');
    const out = lq(s.A, ['heartbeat', 'holder', '--state', 'AT_HEAD'], { LQ_FAKE_NOW: T1 });
    assert.match(out, /heartbeat holder \(at-head\)/, 'reports the stamp applied');
    const view = lqJson(s.A, ['status', 'holder']);
    assert.equal(view.headState, 'AT_HEAD');
    assert.equal(view.headProgressIso, T1, 'the arrival IS the residency progress baseline');
    assert.equal(view.heartbeatIso, T1);
  } finally {
    s.cleanup();
  }
});

test('plan 4390: heartbeat <slug> --pid <n> --state AT_HEAD persists both the state and the pid', () => {
  const s = makeOriginAndClones();
  try {
    const T0 = '2026-06-10T00:00:00.000Z';
    const T1 = '2026-06-10T00:05:00.000Z';
    lq(s.A, ['enqueue', 'holder', '--lane', 'free'], { LQ_FAKE_NOW: T0 });
    lq(s.A, ['heartbeat', 'holder', '--pid', String(process.pid), '--state', 'AT_HEAD'], {
      LQ_FAKE_NOW: T1,
    });
    const view = lqJson(s.A, ['status', 'holder']);
    assert.equal(view.headState, 'AT_HEAD');
    assert.equal(String(view.headPid), String(process.pid));
  } finally {
    s.cleanup();
  }
});

test('plan 4338: a repeat AT_HEAD stamp keeps the baseline unless --progress; never downgrades IN_LAND; no-op off-head', () => {
  const s = makeOriginAndClones();
  try {
    const T0 = '2026-06-10T00:00:00.000Z';
    const T1 = '2026-06-10T00:05:00.000Z';
    const T2 = '2026-06-10T00:10:00.000Z';
    const T3 = '2026-06-10T00:15:00.000Z';
    lq(s.A, ['enqueue', 'holder', '--lane', 'free'], { LQ_FAKE_NOW: T0 });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T0 });
    lq(s.A, ['heartbeat', 'holder', '--state', 'AT_HEAD'], { LQ_FAKE_NOW: T1 });
    // A second --wait-chunk arrival is liveness, not progress: the baseline stays at T1.
    lq(s.A, ['heartbeat', 'holder', '--state', 'AT_HEAD'], { LQ_FAKE_NOW: T2 });
    let view = lqJson(s.A, ['status', 'holder']);
    assert.equal(view.headProgressIso, T1, 'a repeat arrival does not move the progress clock');
    assert.equal(view.heartbeatIso, T2, 'but it does refresh liveness');
    // A chunk that proved gate work stamps --progress.
    lq(s.A, ['heartbeat', 'holder', '--state', 'AT_HEAD', '--progress'], { LQ_FAKE_NOW: T3 });
    assert.equal(lqJson(s.A, ['status', 'holder']).headProgressIso, T3);
    // IN_LAND is never downgraded by a later AT_HEAD stamp.
    lq(s.A, ['mark-in-land', 'holder'], { LQ_FAKE_NOW: T3 });
    lq(s.A, ['heartbeat', 'holder', '--state', 'AT_HEAD', '--progress'], { LQ_FAKE_NOW: T3 });
    assert.equal(lqJson(s.A, ['status', 'holder']).headState, 'IN_LAND');
    // A non-head slug is left untouched and the call still exits 0 (best-effort liveness path).
    const off = lq(s.B, ['heartbeat', 'waiter', '--state', 'AT_HEAD'], { LQ_FAKE_NOW: T3 });
    // Review dc2a3b: the caller must be able to tell a no-op from a stamp (markQueueAtHead retries).
    assert.match(off, /not head — unchanged/);
    assert.doesNotMatch(off, /\(at-head\)/);
    const waiter = lqJson(s.A, ['status']).entries.find((e) => e.slug === 'waiter');
    assert.equal(waiter.state, null, 'AT_HEAD never lands on a non-head entry');
    assert.equal(waiter.progressIso, null);
  } finally {
    s.cleanup();
  }
});

test('demote: IN_LAND head with a LIVE same-host pid is immune past staleMin (the gate-phase gap)', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_PAST_DEMOTE = '2026-06-10T00:20:00.000Z'; // 20m > 15m demote staleMin
    lq(s.A, ['enqueue', 'busy-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    lq(s.A, ['mark-in-land', 'busy-head'], { LQ_FAKE_NOW: T_OLD });
    // this TEST PROCESS's own pid is guaranteed alive for the duration of the assertion
    // (mirrors the mechanical-steal "LIVE pid" test above) — heartbeat carries it the
    // same way markHeadAcquired's real call does.
    lq(s.A, ['heartbeat', 'busy-head', '--pid', String(process.pid)], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    assert.throws(
      () => lq(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_PAST_DEMOTE }),
      (e) =>
        e.status === 2 &&
        /IN_LAND/.test(`${e.stderr}`) &&
        /pid is verified alive/i.test(`${e.stderr}`),
    );
    assert.equal(lqJson(s.A, ['status']).head, 'busy-head', 'immune head keeps its slot');
  } finally {
    s.cleanup();
  }
});

test('demote: IN_LAND head with a DEAD same-host pid loses immunity (provably gone, not just stale)', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_PAST_DEMOTE = '2026-06-10T00:20:00.000Z';
    lq(s.A, ['enqueue', 'crashed-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    lq(s.A, ['mark-in-land', 'crashed-head'], { LQ_FAKE_NOW: T_OLD });
    lq(s.A, ['heartbeat', 'crashed-head', '--pid', String(deadPid())], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    const out = lqJson(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_PAST_DEMOTE });
    assert.equal(out.demoted, 'crashed-head', 'IN_LAND never means unconditional immunity');
  } finally {
    s.cleanup();
  }
});

test('demote: IN_LAND head with an UNPROBEABLE pid (cross-host) keeps a longer leash to the 45-min steal threshold', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_PAST_DEMOTE = '2026-06-10T00:20:00.000Z'; // 20m > 15m demote staleMin, < 45m steal
    const T_PAST_STEAL = '2026-06-10T00:50:00.000Z'; // 50m > 45m steal threshold
    lq(s.A, ['enqueue', 'cloud-head', '--lane', 'free', '--host', 'cloud-runner-9'], {
      LQ_FAKE_NOW: T_OLD,
    });
    lq(s.A, ['mark-in-land', 'cloud-head'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    // still within the 45-min leash → immune, even though it's past the 15-min demote staleMin
    assert.throws(
      () => lq(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_PAST_DEMOTE }),
      (e) =>
        e.status === 2 && /IN_LAND/.test(`${e.stderr}`) && /steal threshold/i.test(`${e.stderr}`),
    );
    assert.equal(lqJson(s.A, ['status']).head, 'cloud-head');

    // past the 45-min leash → the free-standing immunity finally expires (bounded, not forever)
    const out = lqJson(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_PAST_STEAL });
    assert.equal(out.demoted, 'cloud-head');
  } finally {
    s.cleanup();
  }
});

test('plan 2414 review fix: a same-host LIVE pid does NOT grant unconditional IN_LAND immunity — it expires at the 45-min leash too', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_PAST_STEAL = '2026-06-10T00:50:00.000Z'; // 50m > 45m leash
    lq(s.A, ['enqueue', 'wedged-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    lq(s.A, ['mark-in-land', 'wedged-head'], { LQ_FAKE_NOW: T_OLD });
    // this TEST PROCESS's own pid stays alive for the whole test — a genuinely wedged
    // (never crashing, never progressing) process, the exact case the first draft left
    // unconditionally immune.
    lq(s.A, ['heartbeat', 'wedged-head', '--pid', String(process.pid)], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    const out = lqJson(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_PAST_STEAL });
    assert.equal(
      out.demoted,
      'wedged-head',
      'a verified-alive pid no longer blocks demote once the 45-min leash has expired',
    );
  } finally {
    s.cleanup();
  }
});

// ── plan 2266: mechanical steal — a same-host, verifiably-dead pid needs no
// --confirm-holder-gone, and (unlike the pre-existing manual steal) also flips the head's board row LANDING → IN-PROGRESS (the 2208 incident's
// dangling-tenure gap).
//
// spawnSync blocks until the child exits, so `dead.pid` is a real, definitely-terminated
// pid on THIS host by the time the assertion runs — no sleep/poll needed.
// A pid these tests can rely on being NOT RUNNING for the whole test body.
//
// The obvious fixture — spawn a process, let it exit, reuse its pid — is racy, and it cost
// plan 3341 a land: it was the sole red in 8644 battery tests and passed 62/62 in isolation.
// A pid is only dead until the OS RECYCLES that number, and the full battery spawns thousands
// of short-lived processes, so a live one can claim it before the assertion. The queue's
// isPidAlive() then answers "alive" CORRECTLY and the test fails on an artefact of its own
// fixture. Probing the pid harder does NOT fix that: every lq() call below spawns another node
// process, so the window that matters runs from the probe here to the queue's own probe inside
// a LATER process, and any pid the OS is free to hand out can be taken inside it.
//
// So don't use an allocatable pid at all. A pid far above anything an OS allocates
// (Windows hands out small DWORDs; Linux's pid_max caps well below this) can never be claimed
// mid-test, which makes the fixture recycling-IMMUNE rather than merely recycling-unlucky. It
// is still verified absent with the SAME probe landing-queue.mjs uses (`process.kill(pid, 0)`,
// where ESRCH alone is the unambiguous "no such process" and anything else — EPERM included —
// means still running), so a platform that disagrees fails loudly here instead of silently
// weakening the assertion. The spawn-and-exit trick stays as a fallback for such a platform,
// retried until it yields a provably-absent pid.

// plan 5741 task 4 (S19/S23): the tenure the reap cleans up is the head plan's LANDING CLAIM state;
// the steal's `board.mjs set-state <slug> IN-PROGRESS` writes ACTIVE onto that claim.
test('steal: MECHANICAL — same-host dead pid reaps without --confirm-holder-gone, putting the head claim back to ACTIVE', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T01:00:00.000Z'; // over the 45-min default
    // seed the tenure this reap must clean up: the head plan's claim marked LANDING.
    const claimSha = claimPlanWithState(s.A, '9101', 'LANDING');
    lq(s.A, ['enqueue', '9101-dead-head', '--lane', 'seed'], { LQ_FAKE_NOW: T_OLD });
    // stamp the head's pid — mirrors markHeadAcquired's own heartbeat(..., --pid) call
    lq(s.A, ['heartbeat', '9101-dead-head', '--pid', String(deadPid())], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    // The mechanical reap's {host, pid} proof is same-host, so the steal runs from s.A.
    // no --confirm-holder-gone at all — the mechanical path takes it on {host, pid} alone
    const out = lq(s.A, ['steal', 'waiter'], { LQ_FAKE_NOW: T_STALE });
    assert.match(out, /MECHANICAL/);

    const st = lqJson(s.A, ['status']);
    assert.equal(st.head, 'waiter');

    assert.equal(
      planClaimState(s.A, '9101'),
      'ACTIVE',
      'the head claim went LANDING → ACTIVE on a mechanical reap — no dangling LANDING survives',
    );
    assert.equal(
      readLease(s.A, '9101').sha,
      claimSha,
      'on the same claim (an event, not a re-claim)',
    );
  } finally {
    s.cleanup();
  }
});

test('steal: a LIVE pid on the same host is NOT mechanically reaped — falls back to the manual path', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T01:00:00.000Z';
    lq(s.A, ['enqueue', 'live-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    // this TEST PROCESS's own pid is guaranteed alive for the duration of the assertion
    lq(s.A, ['heartbeat', 'live-head', '--pid', String(process.pid)], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    assert.throws(
      () => lq(s.B, ['steal', 'waiter'], { LQ_FAKE_NOW: T_STALE }),
      (e) =>
        e.status === 2 &&
        /--confirm-holder-gone/.test(`${e.stderr}`) &&
        /still running/.test(`${e.stderr}`),
    );
    // the existing manual path still works unchanged
    const out = lq(s.B, ['steal', 'waiter', '--confirm-holder-gone'], { LQ_FAKE_NOW: T_STALE });
    assert.doesNotMatch(out, /MECHANICAL/);
    assert.equal(lqJson(s.A, ['status']).head, 'waiter');
  } finally {
    s.cleanup();
  }
});

test('steal: a stale head on a DIFFERENT host is never mechanically reaped, even with a dead pid — falls back to manual', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T01:00:00.000Z';
    lq(s.A, ['enqueue', 'foreign-head', '--lane', 'free', '--host', 'some-other-pc'], {
      LQ_FAKE_NOW: T_OLD,
    });
    lq(s.A, ['heartbeat', 'foreign-head', '--pid', String(deadPid())], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    assert.throws(
      () => lq(s.B, ['steal', 'waiter'], { LQ_FAKE_NOW: T_STALE }),
      (e) =>
        e.status === 2 &&
        /--confirm-holder-gone/.test(`${e.stderr}`) &&
        /differs/.test(`${e.stderr}`),
    );
  } finally {
    s.cleanup();
  }
});

test('heartbeat --pid stamps the queue entry pid; a plain heartbeat afterward never blanks it', () => {
  const s = makeOriginAndClones();
  try {
    const T0 = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'one', '--lane', 'seed'], { LQ_FAKE_NOW: T0 });
    lq(s.A, ['heartbeat', 'one', '--pid', '12345'], { LQ_FAKE_NOW: T0 });
    const before = lqJson(s.B, ['status']);
    assert.equal(before.entries.find((e) => e.slug === 'one').pid, '12345');
    lq(s.A, ['heartbeat', 'one'], { LQ_FAKE_NOW: '2026-06-10T00:05:00.000Z' });
    const after = lqJson(s.B, ['status']);
    assert.equal(
      after.entries.find((e) => e.slug === 'one').pid,
      '12345',
      'a plain heartbeat preserves pid',
    );
  } finally {
    s.cleanup();
  }
});

test('status <slug> --json (plan 2280): round-trips headHost/headPid — null on a pid-less head, populated after a --pid heartbeat', () => {
  const s = makeOriginAndClones();
  try {
    const T0 = '2026-06-10T00:00:00.000Z';
    lq(s.A, ['enqueue', 'head-slug', '--lane', 'free', '--host', 'host-a'], { LQ_FAKE_NOW: T0 });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T0 });

    // pre-2266-shaped entry (no pid column stamped yet) — both fields readable, pid null
    const beforePid = lqJson(s.B, ['status', 'waiter']);
    assert.equal(beforePid.head, 'head-slug');
    assert.equal(beforePid.headHost, 'host-a');
    assert.equal(beforePid.headPid, null);

    lq(s.A, ['heartbeat', 'head-slug', '--pid', '54321'], { LQ_FAKE_NOW: T0 });
    const afterPid = lqJson(s.B, ['status', 'waiter']);
    assert.equal(afterPid.headHost, 'host-a');
    assert.equal(afterPid.headPid, '54321');
  } finally {
    s.cleanup();
  }
});

test('status <slug> --json (plan 2280): headHost/headPid are null on an empty queue rather than throwing', () => {
  const s = makeOriginAndClones();
  try {
    const empty = lqJson(s.B, ['status', 'nobody-queued']);
    assert.equal(empty.head, null);
    assert.equal(empty.headHost, null);
    assert.equal(empty.headPid, null);
  } finally {
    s.cleanup();
  }
});

test('status <slug> --json (plan 2334): exposes headHeartbeatIso — tracks the head heartbeat, null on an empty queue', () => {
  const s = makeOriginAndClones();
  try {
    const T0 = '2026-07-25T08:00:00.000Z';
    const T1 = '2026-07-25T08:30:00.000Z';
    // an empty queue has no head to report an age for — null, never a throw (same shape as
    // headHost/headPid above), and the waiter's local pre-check reads that as "not fresh"
    assert.equal(lqJson(s.B, ['status', 'nobody-queued']).headHeartbeatIso, null);

    lq(s.A, ['enqueue', 'head-slug', '--lane', 'free', '--host', 'host-a'], { LQ_FAKE_NOW: T0 });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T0 });
    assert.equal(
      lqJson(s.B, ['status', 'waiter']).headHeartbeatIso,
      T0,
      'the enqueue stamp is the head heartbeat a waiter ages locally',
    );

    // a later heartbeat moves it — this is the field that makes the local demote/reap
    // pre-checks (landing-queue-lib demoteLocallyEligible / reapLocallyEligible) possible
    lq(s.A, ['heartbeat', 'head-slug'], { LQ_FAKE_NOW: T1 });
    assert.equal(lqJson(s.B, ['status', 'waiter']).headHeartbeatIso, T1);

    // it is the HEAD's stamp, not the queried slug's own
    assert.equal(lqJson(s.A, ['status', 'head-slug']).headHeartbeatIso, T1);
  } finally {
    s.cleanup();
  }
});

// ── plan 2331: reap — arm-then-fire mechanical dequeue of a dead, NOT-landing head ──

test('reap: fresh head refused; ghost waiter refused; stale head ARMS (no write mutation of the queue length), then refuses while grace is pending, then FIRES (removed + audit line)', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-07-24T00:00:00.000Z';
    const T_FRESH = '2026-07-24T00:10:00.000Z'; // 10m — under the 45m default
    const T_STALE = '2026-07-24T00:50:00.000Z'; // 50m — over it, ARMS
    const T_GRACE_PENDING = '2026-07-24T00:55:00.000Z'; // armed 5m ago — grace (10m) pending
    const T_FIRES = '2026-07-24T01:00:00.000Z'; // armed 10m ago — fires
    lq(s.A, ['enqueue', 'busy-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });

    // fresh head → refused, exit 2, no write
    assert.throws(
      () => lq(s.B, ['reap', 'waiter'], { LQ_FAKE_NOW: T_FRESH }),
      (e) => e.status === 2 && /fresh/i.test(`${e.stderr}`),
    );
    assert.equal(lqJson(s.A, ['status']).head, 'busy-head', 'a refused reap never mutates');

    // a waiter not queued behind the head → refused
    assert.throws(
      () => lq(s.B, ['reap', 'ghost'], { LQ_FAKE_NOW: T_STALE }),
      (e) => e.status === 2 && /not queued behind/i.test(`${e.stderr}`),
    );

    // stale, not yet armed → ARMS (exit 2, entry stays — total unchanged — but the doc now
    // carries the arm stamp, visible on the full-queue --json payload)
    assert.throws(
      () => lq(s.B, ['reap', 'waiter'], { LQ_FAKE_NOW: T_STALE }),
      (e) => e.status === 2 && /ARMED/.test(`${e.stderr}`),
    );
    let st = lqJson(s.A, ['status']);
    assert.equal(st.head, 'busy-head', 'armed but not yet fired — still head');
    assert.equal(st.total, 2, 'arming never removes anything');
    assert.equal(st.entries[0].reapArmedIso, T_STALE);

    // armed, grace not yet elapsed → still refused, still no removal, arm stamp untouched
    assert.throws(
      () => lq(s.B, ['reap', 'waiter'], { LQ_FAKE_NOW: T_GRACE_PENDING }),
      (e) =>
        e.status === 2 && /grace/i.test(`${e.stderr}`) && /not yet elapsed/i.test(`${e.stderr}`),
    );
    st = lqJson(s.A, ['status']);
    assert.equal(st.head, 'busy-head');
    assert.equal(
      st.entries[0].reapArmedIso,
      T_STALE,
      'the arm stamp is untouched by a grace-pending re-check',
    );

    // grace elapsed → fires: head removed, waiter promoted, total shrinks, audit line
    const out = lqJson(s.B, ['reap', 'waiter'], { LQ_FAKE_NOW: T_FIRES });
    assert.equal(out.reaped, 'busy-head');
    assert.equal(out.head, 'waiter');
    assert.equal(out.total, 1, 'reap REMOVES the head — never moves it like demote');
    st = lqJson(s.A, ['status']);
    assert.equal(st.head, 'waiter');
    assert.equal(st.total, 1);
    const doc = queueDocOnOrigin(s.A);
    assert.match(doc, /reap: busy-head removed by waiter \(heartbeat \d+m stale, armed 10m ago\)/);
  } finally {
    s.cleanup();
  }
});

test('reap: a 🟢 LANDING head is refused even when heartbeat-stale — never even arms', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-07-24T00:00:00.000Z';
    const T_STALE = '2026-07-24T00:50:00.000Z';
    // plan 5741 task 4 (S23): the head's LANDING is its plan claim's state, not a board row.
    claimPlanWithState(s.A, '9100', 'LANDING');
    lq(s.A, ['enqueue', '9100-busy-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    assert.throws(
      () => lq(s.B, ['reap', 'waiter'], { LQ_FAKE_NOW: T_STALE }),
      (e) => e.status === 2 && /LANDING/.test(`${e.stderr}`),
    );
    const st = lqJson(s.A, ['status']);
    assert.equal(st.head, '9100-busy-head', 'the mid-land head keeps its slot');
    assert.equal(st.entries[0].reapArmedIso, null, 'a LANDING head never even arms');
  } finally {
    s.cleanup();
  }
});

// ── plan 2414 review fix: reap needed the SAME IN_LAND + self-session closes as demote
// (reap is a more destructive verb — full removal, not move-to-tail).

test('reap: an IN_LAND head is refused (demote/steal are the recourse), even comfortably past stale + grace', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-07-24T00:00:00.000Z';
    const T_LONG_AFTER = '2026-07-24T02:00:00.000Z';
    lq(s.A, ['enqueue', 'busy-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    lq(s.A, ['mark-in-land', 'busy-head'], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    assert.throws(
      () => lq(s.B, ['reap', 'waiter'], { LQ_FAKE_NOW: T_LONG_AFTER }),
      (e) =>
        e.status === 2 &&
        /IN_LAND/.test(`${e.stderr}`) &&
        /demote/.test(`${e.stderr}`) &&
        /steal/.test(`${e.stderr}`),
    );
    const st = lqJson(s.A, ['status']);
    assert.equal(
      st.head,
      'busy-head',
      'an IN_LAND head keeps its slot — reap is never the recourse',
    );
    assert.equal(st.entries[0].reapArmedIso, null, 'an IN_LAND head never even arms');
  } finally {
    s.cleanup();
  }
});

test('reap: same-session waiter is refused from reaping its own other queued land', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-07-24T00:00:00.000Z';
    const T_LONG_AFTER = '2026-07-24T02:00:00.000Z';
    lq(s.A, ['enqueue', 'my-other-land', '--lane', 'free', '--session', 'sess-9'], {
      LQ_FAKE_NOW: T_OLD,
    });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free', '--session', 'sess-9'], { LQ_FAKE_NOW: T_OLD });
    assert.throws(
      () => lq(s.B, ['reap', 'waiter'], { LQ_FAKE_NOW: T_LONG_AFTER }),
      (e) => e.status === 2 && /same session/i.test(`${e.stderr}`) && /sess-9/.test(`${e.stderr}`),
    );
    assert.equal(lqJson(s.A, ['status']).head, 'my-other-land');
  } finally {
    s.cleanup();
  }
});

// ── plan 2603: the heartbeat-ref transport, integration ─────────────────────────────

test('heartbeat: a FLAGLESS ping writes NO new commit on origin/master but DOES create the heartbeat ref', () => {
  const s = makeOriginAndClones();
  try {
    lq(s.A, ['enqueue', 'my-slug', '--lane', 'free']);
    const shaBefore = originMasterSha(s.origin);
    // no ref for this slug yet
    assert.equal(originRefShas(s.origin, `${HEARTBEAT_REF_PREFIX}my-slug`), '');

    lq(s.A, ['heartbeat', 'my-slug']);

    assert.equal(
      originMasterSha(s.origin),
      shaBefore,
      'a flagless heartbeat must not push any new commit onto origin/master — this is the ' +
        'whole point of moving it off the coord-write spine',
    );
    assert.notEqual(
      originRefShas(s.origin, `${HEARTBEAT_REF_PREFIX}my-slug`),
      '',
      'the ref must exist on origin after a flagless heartbeat',
    );
  } finally {
    s.cleanup();
  }
});

test('heartbeat: --pid / --state IN_LAND still ride the doc write (a commit lands on the queue ref, none on master)', () => {
  const s = makeOriginAndClones();
  try {
    lq(s.A, ['enqueue', 'my-slug', '--lane', 'free']);
    const masterBefore = originMasterSha(s.origin);
    const refBefore = originRefShas(s.origin, QUEUE_REF);
    lq(s.A, ['heartbeat', 'my-slug', '--pid', String(process.pid), '--state', 'IN_LAND']);
    assert.notEqual(
      originRefShas(s.origin, QUEUE_REF),
      refBefore,
      'a heartbeat carrying --pid/--state is genuine doc content and must still commit (on the ref)',
    );
    assert.equal(originMasterSha(s.origin), masterBefore, 'never on master (plan 3973)');
    // A flag-carrying heartbeat writes the doc ONLY — it deliberately does not also stamp
    // the ref (see "THE WRITE SEAM" in cmdHeartbeat). Nothing is lost: the two channels are
    // read through decorateWithHeartbeatRefs' max(), so this fresher doc stamp already wins
    // every staleness verdict, and a second push would only add a failure mode. Pinned
    // because the opposite (stamping both) is the tempting "for symmetry" change, and this
    // assertion is what would fail and force the reader back to the max() rationale.
    assert.equal(
      originRefShas(s.origin, `${HEARTBEAT_REF_PREFIX}my-slug`),
      '',
      'a --pid/--state heartbeat writes the doc only; the reader-side max() covers it',
    );
  } finally {
    s.cleanup();
  }
});

test("THE CENTRAL BEHAVIOUR: a flagless ref-only heartbeat from the head keeps a waiter's demote refused — cross-session liveness survived the transport change", () => {
  const s = makeOriginAndClones();
  try {
    const T0 = '2026-07-30T00:00:00.000Z';
    // A enqueues the head; B queues in behind it — same shape as the plain demote test
    // above ('demote: fresh head refused; ...'), which proves that WITHOUT any further
    // heartbeat, a demote 20 minutes later (past DEFAULT_DEMOTE_STALE_MIN = 15m) succeeds.
    // This test's whole point is that a flagless (ref-only, no coordWrite) heartbeat in
    // between must be enough to keep that same demote refused — proving the doc-only
    // fallback the plan-2603 diff removed was never load-bearing for cross-session
    // liveness, because the ref now carries it.
    lq(s.A, ['enqueue', 'busy-head', '--lane', 'free'], { LQ_FAKE_NOW: T0 });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T0 });

    // A pings — flagless, ref-only — 18 minutes in (still within the 15m window measured
    // from THIS ping, even though it is already past 15m since the original enqueue).
    const T_PING = '2026-07-30T00:18:00.000Z';
    lq(s.A, ['heartbeat', 'busy-head'], { LQ_FAKE_NOW: T_PING });

    // B attempts the demote at the SAME wall-clock time the plain (no-further-heartbeat)
    // test proves would succeed (20 minutes after the original enqueue, i.e. only 2
    // minutes after the ref ping) — it must now be REFUSED as fresh.
    const T_DEMOTE_ATTEMPT = '2026-07-30T00:20:00.000Z';
    assert.throws(
      () => lq(s.B, ['demote', 'waiter'], { LQ_FAKE_NOW: T_DEMOTE_ATTEMPT }),
      (e) => e.status === 2 && /fresh/i.test(`${e.stderr}`),
      'a ref-only heartbeat must fold into the effective heartbeat age and refuse the demote',
    );
    assert.equal(
      lqJson(s.A, ['status']).head,
      'busy-head',
      'the head must have kept its slot — the ref ping alone was enough to save it',
    );
  } finally {
    s.cleanup();
  }
});

test('plan 9304: a reused slug keeps its head slot although its first ping carries last week’s progress', () => {
  const s = makeOriginAndClones();
  try {
    const at = (iso) => ({ LQ_FAKE_NOW: iso, LQ_NO_MUTATE_SWEEP: '1' });
    const ref = `${HEARTBEAT_REF_PREFIX}weekly`;
    const git = (...args) => execFileSync('git', ['-C', s.A, ...args], { encoding: 'utf8' }).trim();
    const LAST_WEEK = '2026-12-21T08:09:52.011Z';
    lq(
      s.A,
      ['enqueue', 'weekly', '--lane', 'free', '--session', 'a'],
      at('2026-12-21T08:00:00.000Z'),
    );
    lq(s.A, ['heartbeat', 'weekly', '--progress'], at(LAST_WEEK));
    const leftover = git('rev-parse', ref);
    lq(s.A, ['dequeue', 'weekly'], at('2026-12-21T08:10:00.000Z'));
    // The delete is best-effort; the case under test is the one where the local copy survived it.
    git('update-ref', ref, leftover);

    lq(
      s.A,
      ['enqueue', 'weekly', '--lane', 'free', '--session', 'a'],
      at('2026-12-28T16:37:00.000Z'),
    );
    lq(
      s.B,
      ['enqueue', 'waiter', '--lane', 'free', '--session', 'b'],
      at('2026-12-28T16:38:00.000Z'),
    );
    lq(s.A, ['heartbeat', 'weekly'], at('2026-12-28T18:03:00.000Z'));
    const carried = execFileSync('git', ['-C', s.origin, 'log', '-1', '--format=%s', ref], {
      encoding: 'utf8',
    });
    assert.match(
      carried,
      new RegExp(LAST_WEEK),
      'precondition: the plain ping carried the old stamp',
    );

    const T = at('2026-12-28T18:04:00.000Z');
    const st = lqJson(s.B, ['status', 'waiter'], T);
    assert.equal(st.headProgressIso, null, 'status reports no progress for this stay');
    assert.equal(lqJson(s.B, ['sweep'], T).action, 'none');
    assert.equal(lqJson(s.B, ['status'], T).head, 'weekly', 'a live, freshly pinged head stays');

    // An explicit progress stamp in THIS stay counts, and 47 quiet minutes after it still move.
    lq(s.A, ['heartbeat', 'weekly', '--progress'], at('2026-12-28T18:05:00.000Z'));
    lq(s.A, ['heartbeat', 'weekly'], at('2026-12-28T18:51:00.000Z'));
    const T2 = at('2026-12-28T18:52:00.000Z');
    assert.equal(lqJson(s.B, ['status', 'waiter'], T2).headProgressIso, '2026-12-28T18:05:00.000Z');
    assert.equal(lqJson(s.B, ['sweep'], T2).action, 'demoted');
  } finally {
    s.cleanup();
  }
});

test("dequeue removes the slug's heartbeat ref from origin", () => {
  const s = makeOriginAndClones();
  try {
    lq(s.A, ['enqueue', 'my-slug', '--lane', 'free']);
    lq(s.A, ['heartbeat', 'my-slug']); // flagless — stamps the ref
    assert.notEqual(
      originRefShas(s.origin, `${HEARTBEAT_REF_PREFIX}my-slug`),
      '',
      'precondition: the ref exists before dequeue',
    );
    lq(s.A, ['dequeue', 'my-slug']);
    assert.equal(
      originRefShas(s.origin, `${HEARTBEAT_REF_PREFIX}my-slug`),
      '',
      "dequeue must remove the slug's heartbeat ref from origin",
    );
  } finally {
    s.cleanup();
  }
});

// plan 2656 (review finding on 2603, fix 1): before this fix, readFresh ran ONE combined
// `git fetch origin master +refs/coord/queue-heartbeat/*:...` under ONE try/catch, so a
// broken heartbeat ref threw the whole fetch and poisoned the UNRELATED master-doc read
// too. Reproduce the exact mechanism VERIFIER 16 used: a D/F path conflict scoped only to
// the heartbeat wildcard refspec (a local ref at `.../dfconflict` collides with an
// incoming `.../dfconflict/oops`), which makes ONLY that refspec's fetch fail.
test('a heartbeat-ref D/F conflict must not poison the master-doc fetch (readFresh split, fix 1)', () => {
  const s = makeOriginAndClones();
  try {
    lq(s.A, ['enqueue', 'live-slug', '--lane', 'free']);
    // B never wrote a heartbeat ping for 'dfconflict', but plants a LOCAL ref at that
    // exact path, then a nested one arrives from origin on the next fetch — the classic
    // git D/F (directory/file) ref collision, scoped to the heartbeat namespace only.
    execFileSync('git', [
      '-C',
      s.A,
      'update-ref',
      `${HEARTBEAT_REF_PREFIX}dfconflict/oops`,
      'refs/heads/master',
    ]);
    execFileSync('git', [
      '-C',
      s.B,
      'update-ref',
      HEARTBEAT_REF_PREFIX + 'dfconflict',
      'refs/heads/master',
    ]);
    execFileSync('git', ['-C', s.B, 'push', '-q', 'origin', `${HEARTBEAT_REF_PREFIX}dfconflict`]);
    // A's local tree now has .../dfconflict/oops while origin has .../dfconflict (a file
    // where A has a directory) — A's next heartbeat-refspec fetch must fail on this ref
    // alone. The master-doc read must survive it regardless: `status` must still see the
    // live entry enqueued above, not an empty/failed doc.
    const st = lqJson(s.A, ['status']);
    assert.deepEqual(
      st.entries.map((e) => e.slug),
      ['live-slug'],
      'the master doc read must succeed even though the heartbeat-ref fetch for a sibling path failed',
    );
  } finally {
    s.cleanup();
  }
});

// plan 2656 round-3 review finding: the in-mutate re-probe left the manual path open —
// `--confirm-holder-gone` short-circuited it. The guard added for that is keyed on the
// head's pid IDENTITY changing mid-steal (a resumed land re-stamping the same entry), not
// on liveness, precisely so the flag keeps overriding a live-but-wedged pid — the
// behaviour the 'a LIVE pid on the same host is NOT mechanically reaped' test above pins
// and which this must not regress. Like `assertHeadUnchanged` and cmdOvertake's identical
// guard, the pid-change branch itself ships untested: forcing a write onto origin strictly
// BETWEEN two lines of one synchronous CLI invocation needs a pause hook this file does
// not have. What IS pinned here is the no-race path — the flag still works, and the pid
// comparison does not spuriously refuse a steal where nothing changed.
test('steal: the mid-steal residency guard does not disturb a normal --confirm-holder-gone steal', () => {
  const s = makeOriginAndClones();
  try {
    const T_OLD = '2026-06-10T00:00:00.000Z';
    const T_STALE = '2026-06-10T01:00:00.000Z'; // over the 45-min default
    lq(s.A, ['enqueue', 'live-head', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    // a live pid on this host: the mechanical path must refuse, the manual one must not
    lq(s.A, ['heartbeat', 'live-head', '--pid', String(process.pid)], { LQ_FAKE_NOW: T_OLD });
    lq(s.B, ['enqueue', 'waiter', '--lane', 'free'], { LQ_FAKE_NOW: T_OLD });
    const out = lq(s.B, ['steal', 'waiter', '--confirm-holder-gone'], { LQ_FAKE_NOW: T_STALE });
    assert.doesNotMatch(out, /MECHANICAL/, 'a forced steal is never reported as mechanical');
    assert.equal(lqJson(s.A, ['status']).head, 'waiter', 'the forced steal still took the slot');
  } finally {
    s.cleanup();
  }
});

// plan 2656 SELF-REVIEW regressions. The first cut of the readFresh split above collapsed
// the `git fetch origin master` and the `git show origin/master:<doc>` into ONE try/catch,
// which silently traded the fixed bug for two new ones. Both are pinned here.
//
// [1] A failed fetch must NOT skip the show. origin/master stays readable from the last
// successful fetch, and that cached view is authoritative for a queue five-to-seven
// sessions share; this checkout's own working-tree copy is not (coord writes push through
// a disposable checkout and never touch it). Falling straight to the local file on a
// transient fetch failure silently reverts the queue to a private, older view.
test('readFresh reads the CACHED origin/master when this call’s own fetch fails', () => {
  const s = makeOriginAndClones();
  try {
    lq(s.A, ['enqueue', 'a-slug', '--lane', 'free']);
    lq(s.B, ['enqueue', 'b-slug', '--lane', 'free']);
    // Freshen A's origin/master cache while origin is still reachable.
    assert.deepEqual(
      lqJson(s.A, ['status']).entries.map((e) => e.slug),
      ['a-slug', 'b-slug'],
      'precondition: both entries are visible on origin/master',
    );
    // Origin goes away. refs/remotes/origin/master still holds BOTH entries; A's own
    // working tree holds neither.
    execFileSync('git', ['-C', s.A, 'remote', 'set-url', 'origin', join(s.root, 'gone.git')]);
    const cached = lqRaw(s.A, ['status', '--json']);
    assert.equal(cached.status, 0, cached.stderr);
    assert.match(cached.stderr, /showing the last-known copy/);
    assert.match(cached.stderr, /current plans authority.*showing every entry unpruned/);
    assert.deepEqual(
      JSON.parse(cached.stdout).entries.map((e) => e.slug),
      ['a-slug', 'b-slug'],
      'a failed fetch must still read the last-known origin/master, not the local file',
    );
  } finally {
    s.cleanup();
  }
});

test('status preserves every queue entry when current plans authority is malformed; steal refuses', () => {
  const s = makeOriginAndClones();
  try {
    lq(s.A, ['enqueue', 'head-slug', '--lane', 'free']);
    lq(s.A, ['enqueue', 'waiter', '--lane', 'free']);
    archivePlan(s.A, 'head-slug');
    // A fetched plans ref is authoritative even when malformed. Master still
    // carries an archive file that a forbidden legacy fallback would use to prune.
    execFileSync('git', ['-C', s.A, 'push', '-q', 'origin', `master:${PLANS_REF}`]);
    const view = lqRaw(s.A, ['status', '--json']);
    assert.equal(view.status, 0, view.stderr);
    assert.match(
      view.stderr,
      /current plans authority.*malformed-store.*showing every entry unpruned/,
    );
    assert.deepEqual(
      JSON.parse(view.stdout).entries.map((e) => e.slug),
      ['head-slug', 'waiter'],
    );
    const steal = lqRaw(s.A, ['steal', 'waiter', '--stale-min', '0']);
    assert.notEqual(steal.status, 0);
    assert.match(steal.stderr, /malformed-store/);
  } finally {
    s.cleanup();
  }
});

// [2] …and a failed fetch must still FAIL CLOSED for the three displacing verbs. Before
// the split, an unfetchable origin forced hb.ok=false (one combined fetch) and every
// staleness-keyed verb refused. Splitting the fetches let the heartbeat half succeed
// independently, so without docReadRefusal a steal/demote/reap would compute its verdict
// against whatever stale queue snapshot was on hand and displace a head on it.
test('steal REFUSES when origin/master could not be fetched (fail-closed doc read)', () => {
  const s = makeOriginAndClones();
  try {
    lq(s.A, ['enqueue', 'head-slug', '--lane', 'free']);
    lq(s.A, ['enqueue', 'me', '--lane', 'free']);
    // Freshen A's origin/master cache while origin is reachable — and assert it, so this
    // is a stated precondition rather than a bare CLI call run for its side effect.
    assert.deepEqual(
      lqJson(s.A, ['status']).entries.map((e) => e.slug),
      ['head-slug', 'me'],
      'precondition: both entries are on origin/master before origin goes away',
    );
    execFileSync('git', ['-C', s.A, 'remote', 'set-url', 'origin', join(s.root, 'gone.git')]);
    const r = spawnSync('node', [CLI, 'steal', 'me', '--stale-min', '0'], {
      cwd: s.A,
      encoding: 'utf8',
    });
    assert.notEqual(r.status, 0, 'a steal against an unfetchable origin must not succeed');
    assert.match(
      r.stderr,
      /origin\/master could not be fetched/,
      'the refusal must name the stale DOC, not only the heartbeat namespace',
    );
  } finally {
    s.cleanup();
  }
});

// plan 2656 fix 2 (cmdSteal's stale-mech-reuse guard, mirroring cmdOvertake's identical
// `v.head.slug !== pre.head.slug` check) ships WITHOUT a dedicated integration test here,
// matching this file's own existing precedent: cmdOvertake's guard for the SAME race (a
// head changing between the pre-verdict fetch and the in-mutate re-verdict) has no test
// of its own either — reproducing it deterministically needs an action to land on origin
// strictly BETWEEN two lines of one synchronous CLI invocation, which no test hook in this
// file currently provides (LQ_FAKE_NOW freezes the clock, not the git timeline). Verified
// instead by direct code reading against cmdOvertake's working, precedented pattern.
