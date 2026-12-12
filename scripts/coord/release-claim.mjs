#!/usr/bin/env node
// scripts/release-claim.mjs — free a refs/claims/<id> lock on land or abandon (plan 368).
//
// Releasing the claim ref (a tombstone, plan 3756; through ref-lease.mjs, plan 5741). Called
// by done-worktree after a successful master merge, and by a session abandoning a
// claim. Owner-checked (the claim commit records the claimant's session uuid) so one
// session can't free another's lock — unless --force. Idempotent.
//
// Exit codes (plan 5741 task 2; before it every path after argument parsing exited 0, so a
// caller had to re-read the ref to learn whether the release happened):
//   0  the plan is not held by the claim asked about: `released`, `already-gone` or `unheld`
//   1  the release could not run (a push or read failure)
//   2  usage error
//   3  `holder-changed` / `raced`: a DIFFERENT claim than the one judged holds the ref now
//   4  `foreign`: held by another session and --force was not given
// A caller that must never be blocked by a release (the land's close-out) catches the non-zero
// exit and records it; a leaked ref is still healed by reconcile-board.

import { pathToFileURL } from 'node:url';
import { resolveMain } from './coord-git.mjs';
import { refForPlan, planIdOf, parseClaimMessage } from './claim-plan-lib.mjs';
// plan 5741 task 1: every claim-ref read and push goes through ref-lease.mjs. This module no
// longer imports claim-plan.mjs, which ends the claim-plan / release-claim import cycle.
import { readHolder, releaseExpected } from './ref-lease.mjs';
import { coordinationSessionId } from './coord-session-id.mjs';
import { parseFlags } from './parse-flags.mjs';

export const RELEASE_EXIT = Object.freeze({
  RELEASED: 0,
  FAILED: 1,
  USAGE: 2,
  HOLDER_CHANGED: 3,
  FOREIGN: 4,
});

// Pure: the exit code for a releaseClaim result (see the header table).
export function releaseExitCode(r) {
  if (r.released || r.reason === 'unheld') return RELEASE_EXIT.RELEASED;
  if (r.reason === 'foreign') return RELEASE_EXIT.FOREIGN;
  return RELEASE_EXIT.HOLDER_CHANGED; // 'holder-changed' and 'raced'
}

// Pure: may this release proceed? Owner = our session uuid matches the holder's, or
// --force. An unheld plan is a no-op; a foreign-held one is refused (without --force).
export function releaseDecision({ holder, sessionUuid, force = false }) {
  if (!holder) return { delete: false, reason: 'unheld' };
  if (force) return { delete: true, reason: 'forced' };
  if (sessionUuid && holder.sessionUuid === sessionUuid) return { delete: true, reason: 'owner' };
  return { delete: false, reason: 'foreign' };
}

// Release the plan's claim ref iff we own it (or --force), and only the claim we just read.
// Never throws on the happy / idempotent paths. `_readHolder` is a test seam (real `readHolder`
// by default) so the F-014 read→release race can be exercised deterministically.
//
// plan 5741 task 1: the push itself is ref-lease.mjs's `releaseExpected`, pinned to the sha read
// here — a tombstone parented on it (branch-shaped ref) or a `--force-with-lease` delete (legacy
// ref), chosen by the ref that ANSWERED, never the namespace this build writes to. A claim
// re-acquired in the read→release window refuses the push and is reported as 'raced'.
export function releaseClaim(
  mainDir,
  planId,
  // Must match the shared identity that `acquire` STORES (claim-plan.mjs), or self-release
  // reads an undefined sessionUuid, mismatches the stored holder, and refuses as 'foreign'.
  {
    force = false,
    expected = null,
    // Resolve even for --force: ambiguity must be explicit before ownership mutation.
    sessionUuid = coordinationSessionId(),
    _readHolder = readHolder,
  } = {},
) {
  const h = _readHolder(mainDir, planId);
  if (h && expected !== null && h.sha !== expected) {
    return {
      released: false,
      reason: 'holder-changed',
      holder: { ...(parseClaimMessage(h.body) ?? {}), sha: h.sha },
      expected,
    };
  }
  // A held ref whose body does not parse is still HELD (review caf44f): an empty holder record
  // keeps it out of the `unheld` branch, so only --force releases it and the owner check reads
  // it as foreign.
  const holder = h ? (parseClaimMessage(h.body) ?? {}) : null;
  const d = releaseDecision({ holder, sessionUuid, force });
  if (!d.delete) return { released: false, reason: d.reason, holder };
  // `h` is non-null here: `releaseDecision` only returns `delete:true` for a truthy holder.
  const r = releaseExpected(mainDir, {
    planId,
    expectedSha: h.sha,
    tip: h.tip, // plan 6527 task 1: parent on the real tip, so an event on the claim costs no rejected push
    ref: h.ref ?? refForPlan(planId),
    reason: d.reason,
    _readHolder,
  });
  if (r.released) return { released: true, reason: r.reason, holder };
  return { released: false, reason: 'raced', holder: r.holder };
}

export function main() {
  const argv = process.argv.slice(2);
  if (argv[0] !== 'release') {
    console.error(
      'usage: release-claim.mjs release <id|basename> [--force] [--expect-holder <claimSha>]',
    );
    return 2;
  }
  let parsed;
  try {
    parsed = parseFlags(argv.slice(1), {
      label: 'release-claim',
      boolean: ['force'],
      value: ['expect-holder'],
      requireValues: true,
    });
  } catch {
    console.error(
      'usage: release-claim.mjs release <id|basename> [--force] [--expect-holder <claimSha>]',
    );
    return 2;
  }
  const force = parsed.flags.force ?? false;
  const expectedValue = parsed.flags['expect-holder'] ?? null;
  if (expectedValue !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(expectedValue)) {
    console.error(
      'usage: release-claim.mjs release <id|basename> [--force] [--expect-holder <claimSha>]',
    );
    return 2;
  }
  const expected = expectedValue?.toLowerCase() ?? null;
  const [idArg] = parsed.positionals;
  if (!idArg) {
    console.error('release-claim: release needs an <id>');
    return 2;
  }
  const mainDir = resolveMain();
  let r;
  try {
    r = releaseClaim(mainDir, planIdOf(idArg), { force, expected });
  } catch (e) {
    // A real push or read failure: the claim may still be held. Exit non-zero so the caller
    // can tell it from a release; a close-out caller records it and carries on.
    console.error(`release-claim: ${idArg} release failed: ${e.message}`);
    return RELEASE_EXIT.FAILED;
  }
  console.log(JSON.stringify(r));
  if (!r.released && r.reason === 'foreign') {
    console.error(
      `release-claim: NOT releasing ${idArg} — held by session ${r.holder?.sessionUuid} (use --force to override).`,
    );
  } else if (!r.released && r.reason === 'holder-changed') {
    console.error(
      `release-claim: NOT releasing ${idArg} — the holder changed since ${r.expected} (now ${r.holder?.sha}); the live claim is intact.`,
    );
  } else if (!r.released && r.reason === 'raced') {
    // F-014 CAS refused the delete: a NEW claim landed in the read→delete window, so the ref
    // was NOT deleted and the live claim is intact. Surface this as loudly as 'foreign' — an
    // operator following reconcile-board's `--force` suggestion for a "dead" orphan must not
    // read the JSON as a successful release (it exits 3, plan 5741) and go run destructive cleanup (re-claim /
    // worktree teardown) against what is now a live plan held by session ${r.holder?.sessionUuid}.
    console.error(
      `release-claim: NOT releasing ${idArg} — a NEW claim was acquired by session ${r.holder?.sessionUuid} ` +
        `in the read→delete window (force-with-lease refused; the live claim is intact). ` +
        `Re-check the holder before any destructive cleanup.`,
    );
  }
  return releaseExitCode(r);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(main());
  } catch (e) {
    console.error('release-claim:', e.message);
    process.exit(RELEASE_EXIT.FAILED);
  }
}
