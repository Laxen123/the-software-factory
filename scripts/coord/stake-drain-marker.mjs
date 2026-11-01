#!/usr/bin/env node
import { gitSpawn } from './child-env.mjs';
// scripts/coord/stake-drain-marker.mjs — collision-LOUD staking of the unclaimed-drain marker
// `refs/heads/claude/drain-<slug>` (plan 3621).
//
// THE PROBLEM. The marker is staked by pushing the current origin/master tip straight to the new
// branch name (`git push origin origin/master:refs/heads/claude/drain-<slug>`) — an empty branch
// at master's tip, published so a second unclaimed firing can see the plan is already taken
// (plan 2863). A PLAIN push there is not collision-safe. Measured against real git 2.43.0:
//
//   1. Marker ABSENT. The plain push creates it, exit 0. Correct — the common, intended case.
//
//   2. Marker EXISTS and our base is AHEAD of it (a second firing races in after the first's base
//      advanced). The plain push SILENTLY FAST-FORWARDS the marker onto our tip, exit 0 — the
//      second firing's stake looks exactly like a fresh one and BOTH firings proceed against the
//      same plan. This is the bug this module exists to close.
//
//   3. Marker EXISTS at the IDENTICAL sha — the COMMON shape, two firings landing inside the same
//      origin/master tick. BOTH the plain push and a push carrying `--force-with-lease` report
//      `Everything up-to-date`, exit 0. The lease alone does NOT close this case: there is
//      genuinely nothing to force, since the ref already points where we asked it to.
//
// THE FIX is two parts, because neither alone covers all three cases:
//   - an `--force-with-lease=<ref>:` (empty expected value = "the ref must not exist yet") on the
//     push itself, which turns case 2 into `! [rejected] (stale info)`, exit non-zero — LOUD; and
//   - an `ls-remote` PRE-CHECK that the ref is absent before pushing at all, which is what actually
//     catches case 3 (belt-and-braces re-check of the push's own output too, in case the marker
//     appears in the race window between the pre-check and the push landing at the same sha).
//
// REJECTED ALTERNATIVE: stamp a unique token into the marker commit (instead of reusing the bare
// origin/master tip verbatim) so two firings could never collide on an identical sha and the
// plain push's ordinary fast-forward semantics would do the rest. Not implemented here — it would
// need a new content exemption in `scripts/hooks/pre-push.sh` for the marker branch (mirroring the
// `.drain-status/*.json` exemption, plan 3619), which is outside this plan's file surface.
//
// A BEHAVIOUR THAT LOOKS LIKE A BUG BUT IS BY DESIGN (gpt-review, plan 3621 follow-up):
//
//   A firing that re-runs the stake after its own AMBIGUOUS success (e.g. it staked, then
//   lost the network before seeing the exit code) reads its own marker as a collision and skips
//   its own plan. Conservative on purpose: the marker deliberately carries no firing identity (it
//   is the bare base sha), so the helper cannot distinguish self from rival, and the safe
//   direction is to skip — a redundant skip costs one firing, a false "fresh stake" costs
//   duplicated work, which is the failure plan 2863 exists to prevent.
//
// A DEAD marker IS restakeable (gpt-review round 2, plan 3621 follow-up — CORRECTING the previous
// revision of this header, which claimed a dead marker is "reaped by deletion" by
// `scripts/coord/reconcile-worktree-branches.mjs`. That was wrong: read that module's own header — it is
// READ-ONLY / advisory by design, operator-invoked only, and NEVER calls `git branch -D` or
// `git push --delete` itself; it only prints a remediation command for a human to run. There is no
// automatic reaper. Meanwhile `queue-drain.mjs` (`originExecutedPlanIds`, ~line 2240/2313) DOES hand
// out a plan whose only execution branch is a dead seed — it calls the exact same `deadSeedVerdict`
// predicate below and admits the plan when the verdict is dead. Left unconditional, that plan's
// stake would collide forever and the plan would sit permanently unrunnable until a human manually
// deleted the branch — a regression against the pre-3621 behaviour, where a plain push just
// fast-forwarded over it.
//
// So when the pre-check finds the marker PRESENT, this module recomputes the SAME predicate the
// oracle uses (`deadSeedVerdict`, `scripts/coord/coord-git.mjs`, `DEAD_SEED_MIN_AGE_MS` = 6h; heartbeat-
// aware per plan 3619 via `scripts/drain-status.mjs`'s `readDrainStatuses`/`parseStatusHeads`) and
// branches: verdict `dead` restakes the ref with a compare-and-swap lease against the EXACT sha the
// pre-check observed (`--force-with-lease=<ref>:<observedSha>`, not the expect-absent form — a live
// session that moves the marker in the race window still makes this push REJECT); any other verdict
// (`fresh`, `carries-work`, `status-heartbeat`, `age-unknown`, `git-error`) still collides
// unconditionally, exit 2, exactly as before.
//
// CLI: node scripts/coord/stake-drain-marker.mjs <slug> [--remote origin] [--base origin/master]
//   Exit 0            — staked: the marker now exists at the resolved base sha, and either it
//                        didn't exist before this call, or it existed as a DEAD marker that this
//                        call restaked (see above; the success message names the restake).
//   Exit 2 (COLLISION) — another firing already owns this marker (or won the race for it just
//                        now), and the dead-seed predicate does not clear it. The caller's signal
//                        to skip the plan and take the next eligible one.
//   Exit 1             — a REAL error (bad --base ref, git not found, an unreachable remote, a
//                        hook rejection, an auth failure, a remote permission/protected-branch
//                        denial, more than one positional argument, …) — NOT evidence another
//                        firing owns the plan. Deliberately distinct from exit 2 (gpt-review, plan
//                        3621 follow-up): a failed push used to be treated as a collision
//                        unconditionally, which would make a transient network drop silently skip a
//                        plan nothing was wrong with.
//
// FIX G (gpt-review round 2): the base sha is resolved from the LOCAL remote-tracking ref (default
// `origin/master`), not a fresh fetch — a stale local `origin/master` stakes an OLDER sha than the
// real tip. That is acceptable and deliberately not "fixed" here: the marker's job is existence
// (announcing the plan is taken), not currency, and the caller is expected to have fetched already.
//
// Imports stay INSIDE `scripts/` (classifyPushResult from claim-plan-lib.mjs, the non-interactive
// git env + isStaleInfo + GIT_MAXBUFFER + deadSeedVerdict from coord-git.mjs, the drain-status
// readers from drain-status.mjs, parseFlags from parse-flags.mjs) — per docs/runbooks/scripts-
// module-layout.md a non-test `.mjs` module under `scripts/` must not import OUTSIDE `scripts/`
// (nor from `scripts/test-helpers/`); importing a sibling inside `scripts/` is fine. Reaching for
// coord-git.mjs's shared `git()` seam for the push itself would still lose stderr on a SUCCESSFUL
// push (`git push` writes its human-readable result, including `Everything up-to-date`, to stderr —
// and `git()`/execFileSync only surface stderr on a THROW), which is exactly the text case 3 above
// needs to see even when the push exits 0 — so the push call stays on the local spawnSync-based
// runGit below; only the RESULT is classified with the shared helper. `deadSeedVerdict` and
// `readDrainStatuses` DO fit that same local spawnSync seam: both take an injectable `_git` that is
// only ever called to READ (never a push whose success-path stderr matters), so `gitStringAdapter`
// below wraps the local `_runGit` into the string-returning, throw-on-failure shape those two
// helpers already expect — one injection seam (`_runGit`) drives every git call this module makes,
// direct or through a shared helper.

import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { classifyPushResult } from './claim-plan-lib.mjs';
import { isStaleInfo, deadSeedVerdict } from './coord-git.mjs';
import {
  readDrainStatuses,
  parseStatusHeads,
  planIdFromSlug,
  DRAIN_STATUS_REF_GLOB,
} from './drain-status.mjs';
import { parseFlags } from './parse-flags.mjs';

export const COLLISION_EXIT_CODE = 2;
export const ERROR_EXIT_CODE = 1;

export function markerBranchFor(slug) {
  return `claude/drain-${slug}`;
}

export function markerRefFor(slug) {
  return `refs/heads/${markerBranchFor(slug)}`;
}

// Distinguishable from a generic/infra Error so both the CLI (distinct exit code) and a
// programmatic caller (e.g. a future oracle integration) can tell "another firing owns this
// marker" apart from "something broke" without string-matching the message.
export class StakeCollisionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StakeCollisionError';
  }
}

// spawnSync (not execFileSync) deliberately: it returns { status, stdout, stderr } on BOTH success
// and failure, never throwing on a non-zero exit — every caller here needs to read output on the
// non-throwing paths too (a rejected push, and the exit-0-but-collision "Everything up-to-date"
// shape), so a try/catch-per-call idiom would just reconstruct this by hand at every call site.
//
// timeout default 600000ms (gpt-review, plan 3621 follow-up): matches this repo's own cloud-drain
// foreground-push budget (CLAUDE.md § Push retry discipline) — a 15s cap on a network git call
// contradicts that discipline and would turn an ordinary slow network into a hard failure.
// Overridable so the (local, no-network) tests stay fast.
//
// env merges GIT_NONINTERACTIVE_ENV (coord-git.mjs) over process.env last, so an unattended drain
// can never hang on a credential or terminal prompt (GIT_TERMINAL_PROMPT=0 + GCM_INTERACTIVE=never)
// — this call runs from a cloud drain with no human to click a prompt.
//
// FIX C (gpt-review round 2): `-C mainDir` tells git WHICH repo to operate on, but an ambient
// GIT_DIR / GIT_WORK_TREE / GIT_COMMON_DIR / GIT_INDEX_FILE in process.env (leaked from a parent
// shell, a wrapping test harness, or a caller mid-plumbing-write elsewhere in this same process)
// OVERRIDES `-C` — verified empirically: `GIT_DIR=<bogus> git -C <real-repo> rev-parse HEAD` fails
// against the bogus dir, not the repo `-C` named. The shared runner strips all GIT_REPO_SELECTOR_VARS from
// the ambient env before GIT_NONINTERACTIVE_ENV is merged in last.

// FIX D (gpt-review round 2): GIT_MAXBUFFER (coord-git.mjs) as spawnSync's maxBuffer, the same
// generous 512 MB every git child runner in the landing toolchain shares — the origin/master tip
// this pushes can carry a large tree, and a truncated stdout/stderr on a big rev-parse/ls-remote
// would surface as a confusing parse failure instead of the buffer overrun it actually is.
function runGit(mainDir, args, { timeout = 600000 } = {}) {
  return gitSpawn(mainDir, args, { timeout, nonInteractive: true });
}

function combinedOutput(r) {
  return `${r.stdout || ''}${r.stderr || ''}`;
}

// FIX A: adapt the local `_runGit` seam (spawnSync-shaped: `(dir, args, opts) => {status, stdout,
// stderr}`, never throws) into the string-returning, throw-on-failure `_git` shape that
// coord-git.mjs's `deadSeedVerdict` and drain-status.mjs's `readDrainStatuses` already expect for
// their own injectable git seam — so the SAME fake a test hands to `_runGit` also drives those two
// shared helpers, instead of this module growing a second, parallel injection point.
function gitStringAdapter(_runGit) {
  return (dir, args, opts) => {
    const r = _runGit(dir, args, opts);
    if (r.status !== 0) {
      throw new Error(combinedOutput(r) || `git ${args.join(' ')} exited ${r.status}`);
    }
    return r.stdout;
  };
}

// FIX A: the status heartbeat for THIS slug (plan 3619), read through the same `_runGit` seam.
// Mirrors queue-drain.mjs's `originExecutedPlanIds` wiring: one `ls-remote` scoped to the status
// namespace, `parseStatusHeads` to shape it, `readDrainStatuses` to fetch + parse the newest
// payload. Degrades to `null` (the pre-3619 "no heartbeat" behaviour) on ANY failure — an unreadable
// status channel must never block a stake; it only ever narrows how the dead-seed clock is read.
function statusHeartbeatMsFor(mainDir, remote, slug, _runGit) {
  try {
    const planId = planIdFromSlug(slug);
    if (!planId) return null; // no numeric plan-id prefix ⇒ status can never be keyed to this slug
    const ls = _runGit(mainDir, ['ls-remote', '--heads', remote, DRAIN_STATUS_REF_GLOB]);
    if (ls.status !== 0 || !ls.stdout.trim()) return null;
    const heads = parseStatusHeads(ls.stdout);
    if (heads.length === 0) return null;
    const statuses = readDrainStatuses(mainDir, heads, {
      _git: gitStringAdapter(_runGit),
      log: () => {}, // readDrainStatuses's own warnings are diagnostic noise here, not our concern
    });
    return statuses.get(planId)?.heartbeatMs ?? null;
  } catch {
    return null;
  }
}

// FIX B (gpt-review round 2): classifyPushResult's shared `NONFF_RX` also matches a bare
// `! [remote rejected]`, which real git emits for a server-side pre-receive HOOK rejection or a
// PERMISSIONS/protected-branch denial — neither of which means "another firing owns this marker".
// There is no existing shared helper for this distinction (checked: coord-git.mjs has none). This
// deliberately narrows what THIS call site trusts as a collision, before classifyPushResult ever
// runs: a claims-ref push (claim-plan-lib.mjs's own use of the same classifier) can afford the
// conflation because a hook/permission failure there is equally a real error either way, but here
// it would read as "the plan is already taken" and silently skip a plan nothing is wrong with. Kept
// local and narrow on purpose — NOT a claim-plan-lib.mjs edit, and not a general-purpose classifier.
const REMOTE_DENIAL_RX =
  /pre-receive hook declined|protected branch|permission denied|\b403\b|unable to access/i;

// The exported primitive. Throws StakeCollisionError on any of the collision shapes above, a plain
// Error on an unrelated failure, and returns { branch, ref, sha, remote, output, restakedFrom }
// once the marker is confirmed freshly staked — `restakedFrom` is `{ sha, ageMs }` when this call
// restaked a DEAD marker (FIX A) and `null` on an ordinary fresh stake.
export function stakeDrainMarker(
  mainDir,
  slug,
  {
    remote = 'origin',
    base = 'origin/master',
    _runGit = runGit,
    _now = Date.now,
    _deadSeedVerdict = deadSeedVerdict,
  } = {},
) {
  if (!slug) throw new Error('stake-drain-marker: needs a <slug>');
  const ref = markerRefFor(slug);
  const branch = markerBranchFor(slug);

  // (a) Resolve the base sha. Fails clearly rather than pushing a ref no one asked for.
  const rev = _runGit(mainDir, ['rev-parse', '--verify', '--quiet', base]);
  if (rev.status !== 0 || !rev.stdout.trim()) {
    throw new Error(
      `stake-drain-marker: cannot resolve base ref "${base}" in ${mainDir} (git rev-parse exit ` +
        `${rev.status}). Fetch it first, or pass --base with a ref that already exists locally.`,
    );
  }
  const baseSha = rev.stdout.trim();

  // (b) Pre-check: does the marker already exist on the remote? Absent is the ordinary path
  // (closes case 3, the identical-sha collision, below — a lease has nothing to reject when the ref
  // already points exactly where we're about to push it, so this has to run before we even try).
  // PRESENT is no longer an unconditional collision (FIX A, gpt-review round 2): it might be a DEAD
  // marker the oracle has already judged free (see the header) — so a present marker recomputes the
  // same `deadSeedVerdict` predicate `queue-drain.mjs` uses before deciding.
  const preCheck = _runGit(mainDir, ['ls-remote', '--heads', remote, ref]);
  if (preCheck.status !== 0) {
    throw new Error(
      `stake-drain-marker: ls-remote pre-check of ${ref} on ${remote} failed (exit ` +
        `${preCheck.status}): ${combinedOutput(preCheck).trim() || '(no output)'}`,
    );
  }

  // `restake` is null on the ordinary absent-marker path, or `{ sha, ageMs }` (the OBSERVED tip and
  // its dead-seed age) once a present marker is proven dead. It gates BOTH which lease value the
  // push below uses and whether the post-push "Everything up-to-date" belt-and-braces check applies.
  let restake = null;
  if (preCheck.stdout.trim()) {
    const existingSha = preCheck.stdout.trim().split('\t')[0];
    const statusHeartbeatMs = statusHeartbeatMsFor(mainDir, remote, slug, _runGit);
    const verdict = _deadSeedVerdict(mainDir, existingSha, {
      nowMs: _now(),
      _git: gitStringAdapter(_runGit),
      statusHeartbeatMs,
    });
    if (verdict?.dead !== true) {
      throw new StakeCollisionError(
        `stake-drain-marker: COLLISION — ${branch} already exists on ${remote} at ${existingSha} ` +
          `(dead-seed verdict: ${verdict?.reason ?? 'unknown'}). Another firing owns this plan; ` +
          'skip it and take the next eligible entry.',
      );
    }
    restake = { sha: existingSha, ageMs: verdict.ageMs };
  }

  // (c) Push. Ordinary path: an expect-ABSENT lease (`--force-with-lease=<ref>:`, nothing after the
  // `:`) means "this push must fail if <ref> already exists on the remote" — closes case 2 (the ref
  // appears — at any sha, ours or otherwise — in the window between the pre-check above and this
  // push landing): a plain push would silently fast-forward there instead of rejecting. Restake
  // path (FIX A): a compare-and-swap lease against the EXACT sha the pre-check observed
  // (`--force-with-lease=<ref>:<observedSha>`) — a live session that moves the marker in the race
  // window between our pre-check and this push still makes the push REJECT, same guarantee, just
  // against a non-empty expected value.
  const leaseValue = restake ? `${ref}:${restake.sha}` : `${ref}:`;
  const push = _runGit(mainDir, [
    'push',
    `--force-with-lease=${leaseValue}`,
    remote,
    `${baseSha}:${ref}`,
  ]);
  const out = combinedOutput(push);

  // FIX B (gpt-review round 2): a remote HOOK or PERMISSION rejection is not a collision — check
  // BEFORE trusting the shared classifier's `lost`, which would otherwise read
  // `! [remote rejected] ... (pre-receive hook declined)` as "another firing owns this plan".
  if (push.status !== 0 && REMOTE_DENIAL_RX.test(out)) {
    throw new Error(
      `stake-drain-marker: push of ${branch} to ${remote} was REJECTED by the remote (a hook or ` +
        `permission denial, NOT a collision — the plan is not taken): ${out.trim() || `git push exited ${push.status}`}`,
    );
  }

  // (d) Classify the push result with the SHARED classifier (claim-plan-lib.mjs) rather than
  // treating every non-zero exit as a collision — its own header states the exact principle this
  // module used to violate: "Anything else (hook, network, auth) is a real error we must surface,
  // NOT a silent 'lost'". `won` falls through to (e); `lost` (a genuine rejection: non-ff /
  // `[rejected]` / `already exists` / stale info) is the race-window collision — something staked
  // the ref between our pre-check and this push landing; `error` (network drop, auth failure, an
  // unreachable remote, …) is NOT evidence another firing owns the plan and must surface as a plain
  // Error (gpt-review, plan 3621 follow-up).
  const result = classifyPushResult({ ok: push.status === 0, stderr: out });

  // FIX D (gpt-review round 2): `isStaleInfo` (coord-git.mjs) instead of a locally duplicated
  // `stale info` regex — it reads `e.stdout`/`e.stderr`/`e.message`, and our spawnSync-shaped
  // `push` result already carries `.stdout`/`.stderr` strings (no `.message`, which just reads as
  // `''`), so it is functionally identical to testing `out` directly and needs no adaptation. Belt-
  // and-braces on top of the shared classifier: classifyPushResult's NONFF_RX matches
  // `\[rejected\]`, which real git's lease-rejection message ALWAYS carries alongside
  // `(stale info)` (verified empirically against git 2.43.0: `! [rejected] ... (stale info)`) — so
  // this is redundant against real git today. Kept as explicit insurance against a future git
  // wording that drops the literal "[rejected]" token but keeps "stale info", mirroring this
  // module's own belt-and-braces philosophy in case (e) below. NOT a claim-plan-lib.mjs edit — the
  // shared classifier's regex is left untouched; this only widens what THIS module additionally
  // treats as a collision on top of it.
  const staleInfoCollision = result.error && isStaleInfo(push);

  if (result.lost || staleInfoCollision) {
    throw new StakeCollisionError(
      `stake-drain-marker: COLLISION — push of ${branch} to ${remote} was rejected (another ` +
        `firing staked it after our pre-check): ${out.trim() || `git push exited ${push.status}`}`,
    );
  }
  if (result.error) {
    throw new Error(
      `stake-drain-marker: push of ${branch} to ${remote} FAILED — not a collision, a real error ` +
        `(network/auth/…): ${out.trim() || `git push exited ${push.status}`}`,
    );
  }

  // (e) Belt-and-braces for case 3 racing past the pre-check, ORDINARY path only: on an expect-
  // ABSENT lease, "Everything up-to-date" can only be reported when the ref already exists at
  // exactly baseSha — there is nothing else that shape could mean — so it is a same-sha collision,
  // not a fresh stake, even though git itself exits 0 for it. Does not apply to a restake: that
  // push carries a non-empty (observed-sha) lease and is pushing a DIFFERENT sha (baseSha, the
  // fresh tip) onto a ref currently at the dead marker's old sha, so "Everything up-to-date" cannot
  // legitimately occur there.
  if (!restake && /Everything up-to-date/i.test(out)) {
    throw new StakeCollisionError(
      `stake-drain-marker: COLLISION — ${branch} already exists on ${remote} at ${baseSha} (same ` +
        'sha as our base — git reported "Everything up-to-date"). Another firing staked this plan ' +
        'first, inside the same origin/master window.',
    );
  }

  // (f) Success.
  if (restake) {
    const hours = Math.floor(Math.max(0, restake.ageMs ?? 0) / (60 * 60 * 1000));
    process.stderr.write(
      `stake-drain-marker: RESTAKED a DEAD marker ${branch} (was ${restake.sha}, staked ≥${hours}h ` +
        `ago with no commits of its own) -> ${baseSha} on ${remote}\n`,
    );
  }
  return {
    branch,
    ref,
    sha: baseSha,
    remote,
    output: out.trim(),
    restakedFrom: restake ? { sha: restake.sha, ageMs: restake.ageMs } : null,
  };
}

export function main(argv = process.argv.slice(2)) {
  // parseFlags (scripts/coord/parse-flags.mjs, plan 1769/1777) instead of a hand-rolled loop — this
  // module's parser was a near-copy of the one that shared function exists to replace (gpt-review,
  // plan 3621 follow-up). `value: ['remote', 'base']` preserves the exact prior contract: each
  // consumes the next token, an unknown `--flag` throws `stake-drain-marker: unknown flag --x`
  // (exit 1 below), and a bare positional is the slug.
  let positionals, flags;
  try {
    ({ positionals, flags } = parseFlags(argv, {
      label: 'stake-drain-marker',
      value: ['remote', 'base'],
    }));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = ERROR_EXIT_CODE;
    return;
  }
  const remote = flags.remote ?? 'origin';
  const base = flags.base ?? 'origin/master';
  if (positionals.length === 0) {
    process.stderr.write(
      'usage: node scripts/coord/stake-drain-marker.mjs <slug> [--remote origin] [--base origin/master]\n',
    );
    process.exitCode = ERROR_EXIT_CODE;
    return;
  }
  // FIX E (gpt-review round 2): more than one positional is a typo'd invocation, not "extra
  // arguments quietly ignored" — a bare `positionals[0]` here would silently drop everything after
  // the slug (e.g. a caller who meant `--base` but wrote a bare token), and stake the WRONG marker
  // with no signal anything was wrong.
  if (positionals.length > 1) {
    process.stderr.write(
      `stake-drain-marker: unexpected extra argument(s) ${JSON.stringify(positionals.slice(1))} — ` +
        'usage: node scripts/coord/stake-drain-marker.mjs <slug> [--remote origin] [--base origin/master]\n',
    );
    process.exitCode = ERROR_EXIT_CODE;
    return;
  }
  const slug = positionals[0];
  try {
    const r = stakeDrainMarker(process.cwd(), slug, { remote, base });
    process.stdout.write(`stake-drain-marker: staked ${r.branch} at ${r.sha} on ${r.remote}\n`);
    if (r.restakedFrom) {
      const hours = Math.floor(Math.max(0, r.restakedFrom.ageMs ?? 0) / (60 * 60 * 1000));
      process.stdout.write(
        `stake-drain-marker: this restakes a DEAD marker (was ${r.restakedFrom.sha}, ≥${hours}h old)\n`,
      );
    }
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = e instanceof StakeCollisionError ? COLLISION_EXIT_CODE : ERROR_EXIT_CODE;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
