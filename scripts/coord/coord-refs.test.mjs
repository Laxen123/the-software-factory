// scripts/coord-refs.test.mjs — plan 3756. Pure name/predicate module: no git, no
// temp origin, no filesystem. Every case here is a string in and a string or boolean
// out, which is exactly why the namespace authority was split out of claim-plan-lib in
// the first place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COORD_PREFIX,
  LEGACY_COORD_PREFIX,
  CLAIM_PREFIX,
  LEGACY_CLAIM_PREFIX,
  CLAIM_GLOB,
  PROBE_PREFIX,
  PROBE_GLOB,
  isProbeRef,
  claimRef,
  legacyClaimRef,
  claimRefCandidates,
  coordRef,
  legacyCoordRef,
  coordRefCandidates,
  planIdFromClaimRef,
  isCoordRef,
  isCoordBranch,
  buildTombstoneMessage,
  isTombstoneMessage,
  claimIsHeld,
  parseClaimLsRemote,
  parseClaimLsRemoteEntries,
  SPEC_LOCK_PREFIX,
  canonicalPlanId,
  specLockRef,
  specLockSubjectFromRef,
} from './coord-refs.mjs';
import { buildClaimMessage, parseClaimMessage } from './claim-plan-lib.mjs';

// --- the namespace choice itself ------------------------------------------------

test('the live claim namespace is branch-shaped — that is the whole point of plan 3756', () => {
  // The proxy passes refs/heads/* and 403s everything else. If this assertion ever
  // fails, the fix this plan shipped has been undone.
  assert.ok(CLAIM_PREFIX.startsWith('refs/heads/'));
  assert.equal(claimRef('3756'), 'refs/heads/coord/claims/3756');
  assert.equal(coordRef('session-counter'), 'refs/heads/coord/session-counter');
});

test('claimRef accepts a bare id or a full plan basename', () => {
  assert.equal(claimRef('365'), `${CLAIM_PREFIX}365`);
  assert.equal(claimRef('365-UI-mobile-nav.md'), `${CLAIM_PREFIX}365`);
  assert.equal(claimRef(1000), `${CLAIM_PREFIX}1000`);
  assert.throws(() => claimRef('UI-no-id'), /cannot derive a plan id/);
});

test('legacy names are still constructible — the dual-read window needs them', () => {
  assert.equal(legacyClaimRef('3756'), 'refs/claims/3756');
  assert.equal(legacyCoordRef('session-counter'), 'refs/coord/session-counter');
  // plan 5364: the claim readers no longer try the legacy namespace.
  assert.deepEqual(claimRefCandidates('3756'), ['refs/heads/coord/claims/3756']);
  assert.deepEqual(coordRefCandidates('session-counter'), [
    'refs/heads/coord/session-counter',
    'refs/coord/session-counter',
  ]);
});

test('the claim candidate and the claim glob are the branch-shaped namespace only', () => {
  assert.deepEqual(claimRefCandidates('900'), [claimRef('900')]);
  assert.equal(CLAIM_GLOB, `${CLAIM_PREFIX}*`);
});

test('coordRef rejects an empty name and tolerates stray slashes', () => {
  assert.equal(coordRef('/queue-heartbeat/'), `${COORD_PREFIX}queue-heartbeat`);
  assert.throws(() => coordRef(''), /non-empty name/);
  assert.throws(() => coordRef('///'), /non-empty name/);
});

// --- the probe namespace (plan 3812) ---------------------------------------------

test('the probe namespace lives under COORD_PREFIX, separate from CLAIM_PREFIX', () => {
  // Separate from claims on purpose: a probe ref carries no claim state and no
  // tombstone, so it must never be swept by claim-specific logic (gcReleasedClaimRefs)
  // or misread by anything that asks "is this claim held?".
  assert.equal(PROBE_PREFIX, `${COORD_PREFIX}probes/`);
  assert.equal(PROBE_GLOB, `${COORD_PREFIX}probes/*`);
  assert.ok(!PROBE_PREFIX.startsWith(CLAIM_PREFIX));
  assert.ok(!CLAIM_PREFIX.startsWith(PROBE_PREFIX));
});

test('isProbeRef recognises only the probe namespace', () => {
  assert.ok(isProbeRef('refs/heads/coord/probes/zzz-abc123'));
  assert.equal(isProbeRef('refs/heads/coord/claims/3756'), false);
  assert.equal(isProbeRef('refs/heads/coord/session-counter'), false);
  assert.equal(isProbeRef('refs/heads/master'), false);
  assert.equal(isProbeRef(null), false);
});

test('a probe ref still counts as isCoordRef, so its push skips the gate battery', () => {
  assert.ok(isCoordRef('refs/heads/coord/probes/zzz-abc123'));
});

// --- classification -------------------------------------------------------------

test('planIdFromClaimRef reads the claim namespace and canonicalises leading zeros', () => {
  assert.equal(planIdFromClaimRef('refs/heads/coord/claims/3756'), '3756');
  // plan 5364: a legacy refs/claims ref is no longer a claim ref to any reader.
  assert.equal(planIdFromClaimRef('refs/claims/3756'), null);
  // Leading zeros are stripped here (the drain-marker reconciler did it itself until plan 5741).
  assert.equal(planIdFromClaimRef('refs/heads/coord/claims/0365'), '365');
});

test('planIdFromClaimRef returns null for anything that is not a claim ref', () => {
  assert.equal(planIdFromClaimRef('refs/heads/master'), null);
  assert.equal(planIdFromClaimRef('refs/heads/coord/session-counter'), null);
  assert.equal(planIdFromClaimRef('refs/coord/session-counter'), null);
  // A sub-3-digit or non-numeric leaf is not a plan id.
  assert.equal(planIdFromClaimRef('refs/heads/coord/claims/zzz-probe'), null);
  assert.equal(planIdFromClaimRef('refs/claims/12'), null);
  assert.equal(planIdFromClaimRef(null), null);
});

// --- canonical plan ids and the spec-lock refs (plan 7009 S10, Design 1) -------------

test('canonicalPlanId: leading digits, leading zeros stripped, from a number, an id or a basename', () => {
  for (const x of [7, '7', '007', '0007-x', '0007-Coord-foo.md'])
    assert.equal(canonicalPlanId(x), '7');
  assert.equal(canonicalPlanId('7009'), '7009');
  assert.equal(canonicalPlanId(0), '0');
  assert.equal(canonicalPlanId('000'), '0');
  for (const x of ['upkeep', 'x7', '', null, undefined, -7, 7.5])
    assert.equal(canonicalPlanId(x), null);
});

test('specLockRef: 7, 007 and 0007-x name ONE ref; upkeep is the one named subject', () => {
  assert.equal(SPEC_LOCK_PREFIX, 'refs/heads/coord/spec-locks/');
  assert.ok(
    !SPEC_LOCK_PREFIX.startsWith(CLAIM_PREFIX) && !CLAIM_PREFIX.startsWith(SPEC_LOCK_PREFIX),
  );
  for (const x of [7, '7', '007', '0007-x'])
    assert.equal(specLockRef(x), 'refs/heads/coord/spec-locks/7');
  assert.equal(specLockRef('upkeep'), 'refs/heads/coord/spec-locks/upkeep');
  assert.ok(isCoordRef(specLockRef('7')), 'a lock push skips the gate battery');
});

test('specLockRef refuses anything that is not a plan id or upkeep', () => {
  for (const x of ['', null, undefined, 'UPKEEP', 'upkeep2', 'x7', '0', 0, '000-x', -1, 1.5]) {
    assert.throws(() => specLockRef(x), /neither a plan id nor "upkeep"/, String(x));
  }
});

test('specLockSubjectFromRef inverts specLockRef and ignores every other ref', () => {
  assert.equal(specLockSubjectFromRef(specLockRef('0007-x')), '7');
  assert.equal(specLockSubjectFromRef(specLockRef('upkeep')), 'upkeep');
  assert.equal(specLockSubjectFromRef(`${SPEC_LOCK_PREFIX}0042`), '42');
  for (const r of [
    `${SPEC_LOCK_PREFIX}0`,
    `${SPEC_LOCK_PREFIX}7-x`,
    `${SPEC_LOCK_PREFIX}`,
    `${CLAIM_PREFIX}7`,
    'refs/heads/coord/' + 'spec-sweep-lock', // the retired board-wide ref (split so the plan-7009 retirement grep stays empty)
    null,
  ]) {
    assert.equal(specLockSubjectFromRef(r), null, String(r));
  }
});

test('isCoordRef covers every namespace whose push must SKIP the gate battery', () => {
  // Miss any of these and a claim acquire runs the full push-gate battery.
  assert.ok(isCoordRef('refs/heads/coord/claims/3756'));
  assert.ok(isCoordRef('refs/heads/coord/session-counter'));
  assert.ok(isCoordRef('refs/claims/3756'));
  assert.ok(isCoordRef('refs/coord/session-counter'));
});

test('isCoordRef does NOT exempt ordinary branches — including a coord-ish prefix', () => {
  assert.equal(isCoordRef('refs/heads/master'), false);
  assert.equal(isCoordRef('refs/heads/worktree-3756-FABLE-Coord-claim-cas'), false);
  // The boundary that matters: "coordination" is not "coord/".
  assert.equal(isCoordRef('refs/heads/coordination-rewrite'), false);
  assert.equal(isCoordRef('refs/heads/coord'), false);
});

test('isCoordBranch lets branch-hygiene sweeps skip claim refs BY PREFIX', () => {
  // The spec-pass asked this be confirmed rather than left to a hand-kept name list.
  assert.ok(isCoordBranch('coord/claims/3756'));
  assert.ok(isCoordBranch('origin/coord/claims/3756'));
  assert.ok(isCoordBranch('coord'));
  assert.equal(isCoordBranch('master'), false);
  assert.equal(isCoordBranch('worktree-3756-FABLE-Coord-claim-cas'), false);
  assert.equal(isCoordBranch('coordination-rewrite'), false);
});

// --- the held/released predicate -------------------------------------------------

const HOLDER = {
  planId: '3756',
  sessionUuid: 'e3f1c0de-0000-4000-8000-000000000001',
  host: 'cloud-drain',
  iso: '2026-09-06T12:00:00Z',
};

test('a fresh claim commit message reads as HELD', () => {
  assert.ok(claimIsHeld(buildClaimMessage(HOLDER)));
});

test('a tombstone reads as NOT held — the one new rule every reader learns', () => {
  const t = buildTombstoneMessage(HOLDER);
  assert.ok(isTombstoneMessage(t));
  assert.equal(claimIsHeld(t), false);
});

test('the tombstone keeps the holder metadata parseable by parseClaimMessage', () => {
  // A tombstone is a RECORD of who released and when, not an erasure — reconcile-board
  // and reap-dead-claims both report on released claims.
  const parsed = parseClaimMessage(buildTombstoneMessage(HOLDER));
  assert.ok(parsed, 'a tombstone must still parse as a claim record');
  assert.equal(parsed.planId, '3756');
  assert.equal(parsed.sessionUuid, HOLDER.sessionUuid);
  assert.equal(parsed.host, HOLDER.host);
  assert.equal(parsed.iso, HOLDER.iso);
});

test('a tombstone is detected even though its body carries the same holder lines', () => {
  // Regression guard for the ordering bug this predicate is one line away from: a
  // tombstone body contains session=/host=/iso= exactly like a held claim, so a
  // held-check that ran FIRST on a loose pattern would call every release "held" and
  // make the plan permanently unclaimable.
  const t = buildTombstoneMessage(HOLDER);
  assert.match(t, /^session=/m);
  assert.equal(claimIsHeld(t), false);
});

test('an optional release reason rides the tombstone without breaking the parse', () => {
  const t = buildTombstoneMessage({ ...HOLDER, reason: 'landed via done-worktree' });
  assert.match(t, /^reason=landed via done-worktree$/m);
  assert.equal(claimIsHeld(t), false);
  assert.equal(parseClaimMessage(t).planId, '3756');
});

test('a multi-line release reason cannot forge a second message line', () => {
  const t = buildTombstoneMessage({ ...HOLDER, reason: 'oops\nclaim plan=999' });
  assert.equal(claimIsHeld(t), false);
  assert.equal(parseClaimMessage(t).planId, '3756');
});

test('an empty or unparseable tip reads as HELD — only a tombstone frees a ref', () => {
  // The conservative direction, and a deliberate one: before plan 3756 the ref EXISTING was
  // the proof of holding, and claimStatus reports an unparseable body as "held by an unknown
  // holder" on purpose. Reading these as free would hand two sessions the same plan.
  assert.equal(claimIsHeld(''), true);
  assert.equal(claimIsHeld('   \n  '), true);
  assert.equal(claimIsHeld(null), true);
  assert.equal(claimIsHeld('some unrelated commit subject'), true);
  assert.equal(claimIsHeld('claim plan=99'), true); // sub-3-digit id: unparseable, still held
});

test("a tombstone is recognised in git's FOLDED subject rendering too", () => {
  // `%(contents:subject)` collapses the whole commit message onto one line, and that is the
  // form heldClaimsMap's single-round-trip sweep reads. An end-anchored pattern matches the
  // raw body and silently misses this one, reporting every released claim as still held.
  const folded = buildTombstoneMessage(HOLDER).trim().replace(/\n/g, ' ');
  assert.equal(folded.includes('\n'), false, 'this fixture must be the one-line rendering');
  assert.ok(isTombstoneMessage(folded));
  assert.equal(claimIsHeld(folded), false);
  // and the held claim's folded subject is still held
  assert.equal(claimIsHeld(buildClaimMessage(HOLDER).trim().replace(/\n/g, ' ')), true);
});

test('only the exact tombstone subject frees a ref — near-misses stay held', () => {
  // The predicate now subtracts exactly one shape, so that shape must be pinned tightly:
  // anything that merely mentions a release must NOT read as released.
  assert.equal(claimIsHeld('claim RELEASED plan=3756'), false);
  assert.equal(claimIsHeld('claim plan=3756\nnote=RELEASED later'), true);
  assert.equal(claimIsHeld('RELEASED plan=3756'), true);
  assert.equal(claimIsHeld('claim RELEASED plan=abc'), true);
  assert.equal(claimIsHeld('claim RELEASED plan=99'), true);
});

// --- ls-remote parsing -----------------------------------------------------------

test('parseClaimLsRemote reads the claim namespace out of one ls-remote sweep', () => {
  const out = [
    `aaaaaaa\t${CLAIM_PREFIX}3756`,
    `ccccccc\trefs/heads/master`,
    `ddddddd\t${COORD_PREFIX}session-counter`,
    '',
  ].join('\n');
  assert.deepEqual(parseClaimLsRemote(out), { 3756: 'aaaaaaa' });
});

test('parseClaimLsRemote ignores a legacy refs/claims ref (plan 5364: origin holds none)', () => {
  const out = [`legacysha\t${LEGACY_CLAIM_PREFIX}3756`, `newsha\t${CLAIM_PREFIX}3722`].join('\n');
  assert.deepEqual(parseClaimLsRemote(out), { 3722: 'newsha' });
});

test('parseClaimLsRemote tolerates junk, blank lines and empty input', () => {
  assert.deepEqual(parseClaimLsRemote(''), {});
  assert.deepEqual(parseClaimLsRemote(null), {});
  assert.deepEqual(parseClaimLsRemote('garbage\n\n   \nonefield\n'), {});
});

test('parseClaimLsRemote canonicalises padded ids and skips unparseable suffixes', () => {
  const refs = [CLAIM_PREFIX + '015', CLAIM_PREFIX + '0365', CLAIM_PREFIX + 'foo'];
  const out = refs.map((ref, i) => `sha${i}\t${ref}`).join('\r\n');
  assert.deepEqual(parseClaimLsRemote(out), { 15: 'sha0', 365: 'sha1' });
});

test('parseClaimLsRemoteEntries: ignores a legacy ref; a padded or unparseable ref keeps raw (plan 5364)', () => {
  const out = [
    `legacysha\t${LEGACY_CLAIM_PREFIX}3756`,
    `s1\t${CLAIM_PREFIX}0365`,
    `s2\t${CLAIM_PREFIX}3722`,
    `s3\t${CLAIM_PREFIX}foo`,
    `s4\trefs/heads/master`,
    'junk',
  ].join('\n');
  assert.deepEqual(parseClaimLsRemoteEntries(out), [
    { sha: 's1', ref: `${CLAIM_PREFIX}0365`, raw: '0365', id: '365' },
    { sha: 's2', ref: `${CLAIM_PREFIX}3722`, raw: '3722', id: '3722' },
    { sha: 's3', ref: `${CLAIM_PREFIX}foo`, raw: 'foo', id: null },
  ]);
  assert.deepEqual(parseClaimLsRemoteEntries(null), []);
});

test('commitOnEmptyTree materializes a tree and optionally attaches a parent', async () => {
  const { commitOnEmptyTree } = await import('./coord-refs.mjs');
  for (const parent of [undefined, 'parent-sha']) {
    const calls = [];
    const result = commitOnEmptyTree(
      (args, input) => {
        calls.push([args, input]);
        return args[0] === 'mktree' ? 'tree-sha\n' : 'commit-sha\n';
      },
      { parent, message: 'payload' },
    );
    assert.equal(result, 'commit-sha');
    assert.deepEqual(calls, [
      [['mktree'], ''],
      [['commit-tree', 'tree-sha', ...(parent ? ['-p', parent] : []), '-m', 'payload'], undefined],
    ]);
  }
});
