#!/usr/bin/env node
import {
  planStoreWrite as coordWrite,
  readPlanSnapshot,
  readPlanSnapshotForWrite,
} from './plan-store-ref.mjs';
import { parseFlags } from './parse-flags.mjs';
import { changedPaths as listChangedPaths } from './git-range.mjs';
import { gitExec } from './child-env.mjs';
// scripts/cloud-land.mjs — hand a BUILT, reviewed, pushed plan branch to a cloud drain to land
// (plan 4255; the `/cloud-land` skill, coord/skills/cloud-land/SKILL.md, wraps it).
//
// This command hands a built, reviewed, pushed branch to a cloud drain to land: it checks the
// branch is ready to land, then (plan 6527) publishes ONE plans-store commit through move-plan's
// own code (the hand-off note, the land-phase axis `landCloudExec: true`, the move to `ready/`
// and the `adoptBranch` stamp, plan 3111), frees the queue slot if this session holds one, and
// only then releases the claim. A cloud drain's oracle
// (`queue-drain.mjs --cloud`) then selects the plan as `landOnly`: adopt the branch, land it,
// never re-execute. Operator ruling R2 (2026-09-26): this is the DEFAULT for a local land; a plain
// `done-worktree` land is the override for a refusal below, an urgent land, or an operator ask.
// plan 5282 (rule 13): a plan stamped `priority: high` is REFUSED here and lands locally.
//
// plan 6527 S3: started from any copy but MAIN's own (a plan worktree's, say), the command
// re-runs MAIN's `scripts/cloud-land.mjs` once with the same arguments and returns its exit
// code, so every step runs MAIN's current coordination code (plan 5485) without a child process
// per step. One fetch up front carries master, the plans store, the queue and the claims.
//
// Not to be confused with scripts/hooks/cloud-land-backgrounding-guard.mjs (plan 4218), a hook
// about backgrounding INSIDE a cloud land. Unrelated to this hand-off.
//
// Usage (from the plan's worktree, or anywhere with the slug):
//   node scripts/cloud-land.mjs [<slug>] [--dry-run]
//
//   --dry-run            judge only: print the refusals (or the steps it would run), write nothing
//
// plan 5282 RETIRED the `bounce` and `route-local` subcommands and the `--gates-cloud-safe` /
// `--fit-override` flags (no land runs a gate or overruns a cloud round); each is refused by name.
//
// Exit codes: 0 handed off (or already handed off for this HEAD), 2 refused (nothing written:
// a preflight refusal, or a move-plan lane gate refusing the commit), 1 a step failed (the
// report names it; every step before `release` leaves the claim held, so fix the cause and
// re-run — each step is idempotent).
//
// Pure decisions live in cloud-land-lib.mjs (judgeHandoff / runHandoff); this file gathers facts
// from git and runs the writes in process (a batch's member moves and the already-in-ready/
// adopt repair still call MAIN's own coord CLIs).

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendClaimEvent, batchMembersFromClaims, releaseExpected } from './ref-lease.mjs';
import { movePlanInProcess } from './move-plan.mjs';
import { dequeueSlug } from './landing-queue.mjs';
import { readQueueDoc } from './landing-queue-ref.mjs';
import { resolveMain } from './coord-git.mjs';
import { runReapAndReport } from './reap-cloud-landed-worktrees.mjs';

import { parseWorktreePorcelain } from './worktree-porcelain.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { planIdFromBasename } from './plan-adopt-branch.mjs';
import { slugFromBranch } from './redgreen-lib.mjs';
import { planIdInTree } from './review-markers.mjs';
import { findingsGate } from './done-worktree-lib.mjs';
import { readCurrentReviewRecord } from './land/preflight.mjs';
import { reviewSubjectId } from './review-record-store.mjs';
import { planStatus } from './claim-plan.mjs';
import { judgeHandoff, runHandoff } from './cloud-land-lib.mjs';

import { resolveExecLane, EXEC_LANE_TABLE } from './claim-plan-lib.mjs';

export const TOOL = 'cloud-land';

// plan 4551: the drain pool a handed-off plan is taken from, named for the hand-off's "fire ONE
// run of this account's <pool>-full drain" line. A lane with a pool of its own (`hasNativeRun`)
// is its own pool; a lane without one (`sol`) rides the native-run pool — the claude pool since
// plan 4551. Both read off EXEC_LANE_TABLE through the one resolver, never a hand-typed lane list;
// an unreadable or unrecognized execModel falls back to the native-run pool too (the queue-drain
// oracle, not this hint, is where a bad value is refused). Until 2026-10-06 this chose between a
// sonnet-full and a fable-full routine.
export function drainPoolLaneFor(execModel) {
  const nativeRun = Object.values(EXEC_LANE_TABLE).find((e) => e.hasNativeRun).lane;
  try {
    const entry = resolveExecLane(execModel);
    return entry.hasNativeRun ? entry.lane : nativeRun;
  } catch {
    return nativeRun;
  }
}

// Run one of the repo's own coord CLIs; throw on a non-zero exit so runHandoff names the step.
function runScript(scriptsDir, spawn, cwd, script, args) {
  const r = spawn(process.execPath, [join(scriptsDir, script), ...args], {
    cwd,
    stdio: 'inherit',
  });
  if (r.status !== 0) throw new Error(`${script} ${args.join(' ')} exited ${r.status ?? r.signal}`);
}

// The claim read, through claim-plan's own planStatus (review r4 855614) — never a parse of its CLI
// output, which degraded to "not held" on any format change and misreported a held claim.
function claimStatus(MAIN, planId) {
  return planStatus(MAIN, planId);
}

// The plan file for `planId` on origin/master: { path, folder, content } or null.
function planOnOrigin(MAIN, planId, snapshot) {
  const paths = snapshot.io.list('docs/superpowers/plans', { recursive: true });
  const record = snapshot.readPlan(planId);
  if (!record || record.statusFolder === 'archive') return null;
  const path = record.path;
  return {
    path,
    folder: record.statusFolder,
    content: snapshot.io.read(path),
    listing: paths.join('\n'),
  };
}

// The review record + findings verdict for the tip this hand-off names (plan 5742 B1): the SAME
// reader the land uses (preflight.mjs readCurrentReviewRecord), keyed by the reviewable-path
// patch-id of merge-base..HEAD. The hand-off must describe the tip it hands over, so only a record
// current for that key counts. A store read that failed is reported, never read as "no review".
function reviewFacts(MAIN, { slug, headSha, mergeBase, keyDir, plansListing }) {
  // S15: the one record-id rule the writers and the land use (a plan id, or a whole batch slug).
  const planId = reviewSubjectId(slug);
  const rr = readCurrentReviewRecord(MAIN, planId, {
    tip: headSha,
    base: mergeBase || undefined,
    keyDir,
  });
  if (rr.fault)
    return {
      review: null,
      findingsOpen: `could not read the review record for plan ${planId} (${rr.fault.code}: ${rr.fault.message})`,
    };
  if (!rr.record) return { review: null, findingsOpen: null };
  const review = {
    verdict: rr.record.verdict,
    patchId: rr.record.patchId,
    tipPatchId: rr.patchId,
    current: rr.current,
  };
  if (!rr.current) return { review, findingsOpen: null };
  const seam = findingsGate(rr.record, (id) => planIdInTree(plansListing, id));
  return { review, findingsOpen: seam ? seam.reason : null };
}

// `git status --porcelain` → the dirty file list (both sides of a rename; a quoted path unquoted
// when it parses, kept as is otherwise — a dropped dirty path would hand off an incomplete land).
export function dirtyPathsFromPorcelain(text) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    const rest = line.slice(3).trim();
    const arrow = rest.indexOf(' -> ');
    const parts =
      arrow === -1 ? [rest] : [rest.slice(0, arrow).trim(), rest.slice(arrow + 4).trim()];
    for (let p of parts) {
      if (!p) continue;
      if (p.startsWith('"') && p.endsWith('"') && p.length > 1) {
        try {
          p = JSON.parse(p);
        } catch {
          /* keep the quoted form — a path we cannot parse still counts as dirt */
        }
      }
      out.push(p);
    }
  }
  return out;
}

// plan 6527 S3: the environment marker that tells the re-run it IS MAIN's copy (loop guard).
export const MAIN_RERUN_ENV = 'CLOUD_LAND_MAIN_RERUN';

// Is `self` MAIN's own scripts/coord/cloud-land.mjs? Real paths, case-insensitive on Windows. A
// MAIN without that file (a test's temp directory) has nothing to re-run: run here. The re-run
// starts MAIN's root shim, which also injects the project's live-check advisory; a MAIN copy with
// no shim beside it is refused loudly by main, never skipped (review 13tkyax, rounds 1-3).
export function needsMainRerun(
  self,
  MAIN,
  { env = process.env, platform = process.platform } = {},
) {
  if (env[MAIN_RERUN_ENV] === '1') return false;
  const mainCopy = join(MAIN, 'scripts', 'coord', 'cloud-land.mjs');
  if (!existsSync(mainCopy)) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const fold = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  return fold(real(self)) !== fold(real(mainCopy));
}

function parseArgs(argv) {
  const { positionals, flags } = parseFlags(argv, {
    label: TOOL,
    boolean: ['dry-run'],
    strict: {
      retired: {
        ...(argv[0] === 'bounce'
          ? {
              bounce:
                'RETIRED (plan 5282) — the drain-side bounce counter went with the land gates; nothing was written. A land is a merge now: node scripts/cloud-land.mjs <slug>',
            }
          : {}),
        ...(argv[0] === 'route-local'
          ? {
              'route-local':
                'RETIRED (plan 5282) — the fit-check local route went with the land gates; nothing was written. A land is a merge now: node scripts/cloud-land.mjs <slug>',
            }
          : {}),
        '--gates-cloud-safe':
          'RETIRED (plan 5282) — the S2 land-gate assertion went with the land gates; nothing was written. A land is a merge now: node scripts/cloud-land.mjs <slug>',
        '--fit-override':
          'RETIRED (plan 5282) — the cloud fit check went with the land gates; nothing was written. A land is a merge now: node scripts/cloud-land.mjs <slug>',
      },
      usage: 'node scripts/cloud-land.mjs [<slug>] [--dry-run]',
    },
  });
  // Preserve the old parser's last positional wins convention.
  return { slug: positionals.at(-1) ?? null, dryRun: Boolean(flags['dry-run']) };
}

export function main(argv, hooks = {}) {
  const started = (hooks.now || Date.now)();
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const MAIN = (hooks.resolveMain || resolveMain)({ assertMaster: false });
  const spawn = hooks.spawnSync || spawnSync;
  // plan 6527 S3: run MAIN's current coordination code, never a plan worktree's older copy
  // (plan 5485). One node start, no network call; the re-run carries the loop-guard marker.
  const self = hooks.selfPath || fileURLToPath(import.meta.url);
  if (needsMainRerun(self, MAIN, { env: hooks.env || process.env })) {
    const shim = join(MAIN, 'scripts', 'cloud-land.mjs');
    if (!(hooks.exists || existsSync)(shim)) {
      console.error(
        `${TOOL}: MAIN's ${shim} is missing, so MAIN's copy cannot be re-run; nothing was written. ` +
          'Bring MAIN up to date (node scripts/heal-main.mjs) and re-run.',
      );
      return 1;
    }
    const r = spawn(process.execPath, [shim, ...argv], {
      cwd: process.cwd(),
      stdio: 'inherit',
      env: { ...process.env, [MAIN_RERUN_ENV]: '1' },
    });
    return typeof r.status === 'number' ? r.status : 1;
  }
  const scriptsDir = join(MAIN, 'scripts');
  const runMainScript = (cwd, script, args) => runScript(scriptsDir, spawn, cwd, script, args);
  const git =
    hooks.git ||
    ((cwd, args, options) => gitExec(cwd, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options }));
  const gitOrNull = (cwd, args) => {
    try {
      return git(cwd, args);
    } catch {
      return null;
    }
  };
  const readSnapshot = hooks.readSnapshot || readPlanSnapshotForWrite;
  const readClaim = hooks.claimStatus || claimStatus;
  const logHandoff =
    hooks.logHandoff ||
    ((dir, { planId: id, claimSha, value }) =>
      appendClaimEvent(dir, { planId: id, claimSha, type: 'handoff', set: { handoff: value } }));
  const timing = hooks.timing || ((line) => process.stderr.write(`${line}\n`));
  const slug =
    args.slug ||
    slugFromBranch(gitOrNull(process.cwd(), ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || '');
  if (!slug) {
    console.error(`${TOOL}: name the plan slug, or run from its worktree-<slug> branch`);
    return 2;
  }
  const branch = `worktree-${slug}`;
  // plan 6527: ONE fetch carries master, the plans store, the queue and the claim snapshot
  // (readPlanSnapshotForWrite with board sources); the move and the dequeue decision reuse it.
  const boardSources = {};
  let currentPlans;
  const t0 = (hooks.now || Date.now)();
  try {
    currentPlans = readSnapshot(MAIN, { boardSources });
  } catch (e) {
    console.error(`${TOOL}: reading the plan store from origin failed: ${e?.message || e}`);
    return 2;
  }
  timing(`[cloud-land] step=snapshot ms=${(hooks.now || Date.now)() - t0}`);
  // A failed combined fetch is not a stale read: the snapshot then fetches master and the plans
  // ref one by one, and either failure throws (plan-store-ref.mjs policySnapshot / remoteTip), so
  // the catch above refuses. Only the board sources stay unfetched, and the dequeue below then
  // takes the ordinary path (review t3r070, rounds 1-4).
  // Plan 6099: one detached sweep, started after this command's own fetch so the sweep's
  // `git fetch origin` cannot race it; a dry run starts none.
  (hooks.reap || runReapAndReport)(MAIN, { apply: !args.dryRun });
  if (
    gitOrNull(MAIN, ['merge-base', '--is-ancestor', 'HEAD', 'origin/master']) !== null &&
    gitOrNull(MAIN, ['log', '--format=%h', 'HEAD..origin/master', '--', 'scripts/coord/'])?.trim()
  )
    console.error(
      `${TOOL}: WARNING — MAIN is behind origin/master on scripts/coord/; hand-off uses MAIN's current scripts.`,
    );
  // plan 5741 task 4: a batch's members are read off their claims (each records batch=<slug>).
  const batchMembers = /^batch-/i.test(slug) ? batchMembersFromClaims(MAIN, slug) : null;
  const planId = batchMembers?.[0] ?? planIdFromBasename(`${slug}.md`);
  const wtPath =
    parseWorktreePorcelain(git(MAIN, ['worktree', 'list', '--porcelain'])).find(
      (e) => e.branch === branch,
    )?.path ?? null;
  if (!planId || !wtPath) {
    console.error(`${TOOL}: no plan id in "${slug}" or no worktree on ${branch}`);
    return 2;
  }

  const plan = planOnOrigin(MAIN, planId, currentPlans);
  const memberPlans = batchMembers?.map((id) => {
    const member = planOnOrigin(MAIN, id, currentPlans);
    if (!member) throw new Error(`no live plan for batch member ${id}`);
    return {
      planId: id,
      path: member.path,
      planContent: member.content,
      planFolder: member.folder,
      adoptBranch: readFrontmatterScalar(member.content, 'adoptBranch') || null,
      claim: readClaim(MAIN, id),
    };
  });
  if (!plan) {
    console.error(`${TOOL}: no live plan file for ${planId} on origin/master`);
    return 2;
  }
  const headSha = git(wtPath, ['rev-parse', 'HEAD']).trim();
  const originSha =
    (gitOrNull(wtPath, ['ls-remote', 'origin', `refs/heads/${branch}`]) || '').split(/\s/)[0] ||
    null;
  const mergeBase = gitOrNull(wtPath, ['merge-base', 'origin/master', 'HEAD'])?.trim();
  const changedPaths = mergeBase
    ? listChangedPaths((args) => git(wtPath, args), [mergeBase, 'HEAD'])
    : [];
  // Untracked (non-ignored) files count too: a source file left out of the commit would ship a
  // land without it (review fix, gpt-review r1 202918). `.scratch/` is gitignored, so it never shows.
  const dirtyPaths = dirtyPathsFromPorcelain(git(wtPath, ['status', '--porcelain']));
  // plan 6527 S5: the ONE claim read of the run. The judge refuses unless this session holds it,
  // the move's guard and the release reuse it, and the release's lease refuses a changed holder.
  const claim = memberPlans ? memberPlans[0].claim : readClaim(MAIN, planId);
  const cfg = loadCoordConfig(MAIN);
  const { review, findingsOpen } = (hooks.reviewFacts || reviewFacts)(MAIN, {
    slug,
    headSha,
    mergeBase,
    keyDir: wtPath,
    plansListing: plan.listing,
  });

  const facts = {
    memberPlans,
    planId,
    slug,
    branch,
    headSha,
    originSha,
    dirtyPaths,
    changedPaths,
    planContent: plan.content,
    planFolder: plan.folder,
    adoptBranch: readFrontmatterScalar(plan.content, 'adoptBranch') || null,
    claim,
    review,
    findingsOpen,
    sessionId: claim.holder?.sessionUuid ?? null,
  };

  const refused = (reasons) => {
    console.error(`${TOOL}: REFUSED — ${slug} stays local. Nothing was written.`);
    for (const r of reasons) console.error(`  [${r.rubric ?? r.code}] ${r.reason}`);
    return 2;
  };
  const judged = judgeHandoff(facts);
  if (judged.done) {
    console.log(
      `${TOOL}: ${slug} is already handed off for ${headSha.slice(0, 10)} — nothing to do.`,
    );
    return 0;
  }
  if (judged.refusals.length) return refused(judged.refusals);
  let handoffAdvisories = [];
  try {
    handoffAdvisories =
      hooks.handoffAdvisories?.({ MAIN, cfg, slug, wtPath, changedPaths, headSha, tool: TOOL }) ??
      [];
  } catch {
    // Advisory hooks must not break the hand-off.
  }

  // The commit: the move to ready/ through move-plan's own code, with the hand-off body
  // transform and our branch required as adoptBranch (S1, S7). `dry` runs the same read pass.
  const movePlan = hooks.movePlan || movePlanInProcess;
  const commit = (transform, { dry = false } = {}) =>
    movePlan({
      mainDir: MAIN,
      planId,
      takeSnapshot: () => currentPlans,
      boardSources,
      claimStatus: claim,
      bodyTransform: transform,
      requireAdoptBranch: branch,
      dry,
    });
  const willCommit = !memberPlans && plan.folder !== 'ready';
  if (args.dryRun) {
    // S8 / A7: a lane gate that would refuse the commit refuses the dry run too.
    if (willCommit) {
      try {
        commit((content) => content, { dry: true });
      } catch (e) {
        if (e?.fatal) return refused([{ code: 'MOVE_REFUSED', reason: String(e.message ?? e) }]);
        throw e;
      }
    }
    const steps = memberPlans
      ? 'note → dequeue → move ready → verify adoptBranch → release'
      : willCommit
        ? 'commit (note + move ready + adoptBranch) → dequeue → release'
        : 'note → dequeue → verify adoptBranch → release';
    console.log(
      `${TOOL}: --dry-run — ${slug} @ ${headSha.slice(0, 10)} may be handed off ` +
        `(hand-off ${judged.handoffNumber}). Would run: ${steps}.`,
    );
    for (const line of handoffAdvisories) console.log(`  ${line}`);
    return 0;
  }

  const ops = {
    commit,
    // A note written on its own: a plan already in ready/, or a batch's members. Compare-and-set
    // against the bytes this run read; the claim was judged once, in preflight (S5).
    writePlans: (updates) =>
      (hooks.writePlans || coordWrite)(MAIN, {
        relPaths: updates.map((row) => row.path),
        message: `${slug}: cloud-land hand-off of ${branch} @ ${headSha.slice(0, 10)}`,
        tool: TOOL,
        mutate: (reader) => {
          for (const row of updates) {
            if (reader.read(row.path) !== row.planContent)
              throw new Error(`plan ${row.planId} changed; rerun hand-off`);
          }
          return Object.fromEntries(updates.map((row) => [row.path, row.content]));
        },
      }),
    writePlan: (content) =>
      ops.writePlans([{ planId, path: plan.path, planContent: plan.content, content }]),
    // plan 6527 task 4: no queue entry for the slug on the queue document the snapshot fetched
    // means nothing to free and no call. Only a fresh, fault-free read may skip; anything else
    // runs the ordinary dequeue (self-heal on). An entry is removed without the self-heal.
    dequeue: () => {
      const dequeue = hooks.dequeue || dequeueSlug;
      if (boardSources.prefetched) {
        const q = (hooks.readQueueDoc || readQueueDoc)(MAIN, { fetch: false });
        if (!q.fault && q.parsed) {
          if (!q.parsed.entries.some((e) => e.slug === slug)) return false;
          dequeue(MAIN, slug, { selfHeal: false });
          return true;
        }
      }
      dequeue(MAIN, slug);
      return true;
    },
    moveReady: (members) => {
      for (const member of members)
        runMainScript(wtPath, 'move-plan.mjs', [member.planId, 'ready']);
    },
    readAdoptBranch: () => {
      const readPointers = () => {
        const snapshot = (hooks.readSnapshot || readPlanSnapshot)(MAIN, {});
        return (batchMembers ?? [planId]).map((id) => {
          const now = planOnOrigin(MAIN, id, snapshot);
          if (!now)
            throw new Error(
              `plan ${id} is no longer in the plan store at verify (archived or moved by another session); adoptBranch not checked`,
            );
          return {
            id,
            plan: now,
            pointer: now ? readFrontmatterScalar(now.content, 'adoptBranch') || null : null,
          };
        });
      };
      let pointers = readPointers();
      for (const row of pointers.filter((row) => row.pointer !== branch && row.plan)) {
        runMainScript(wtPath, 'plan-adopt-branch.mjs', [row.id]);
      }
      if (pointers.some((row) => row.pointer !== branch)) pointers = readPointers();
      return pointers.every((row) => row.pointer === branch) ? branch : null;
    },
    // plan 5741 S6 / plan 6527 S6: a self-release of the claim THIS session holds, named by the
    // sha the preflight judged, in process. `released` passes; a changed holder or a throw fails
    // the step with the claim reported held.
    release: () => {
      const claims = memberPlans
        ? memberPlans.map((m) => ({ id: m.planId, claim: m.claim }))
        : [{ id: planId, claim }];
      for (const { id, claim: c } of claims) {
        if (!c.held) continue; // a re-run after a partial release: nothing left to free
        if (!c.youAreHolder || !c.sha)
          throw new Error(`plan ${id}'s claim is not held by this session; not releasing it`);
        // plan 5741 S28: the hand-off is logged on the claim's own history (a `handoff` event,
        // `<branch>@<sha>`) right before the release, so the released chain says how it ended and
        // the adopting drain's new claim (parented on this tombstone) carries it in its ancestry.
        // History only: the plan file's landCloudExec / adoptBranch / note stay the record the
        // drain selects on (the plan has no owner between this release and the pickup). A failed
        // log never blocks the release, which is the step that matters. plan 6527 task 1: the
        // event's commit (or the tip it left alone) is the tip the tombstone parents on.
        let tip = null;
        try {
          const ev = logHandoff(MAIN, {
            planId: id,
            claimSha: c.sha,
            value: `${branch}@${headSha}`,
          });
          tip = ev?.sha ?? ev?.tip ?? null;
        } catch (e) {
          console.error(
            `${TOOL}: warning: could not log the hand-off on plan ${id}'s claim: ${e.message || e}`,
          );
        }
        const r = (hooks.releaseExpected || releaseExpected)(MAIN, {
          planId: id,
          expectedSha: c.sha,
          tip,
          ref: c.ref || null,
          reason: 'owner',
        });
        if (!r.released)
          throw new Error(
            `plan ${id}'s claim was not released (${r.reason}${r.holder?.sessionUuid ? `, now held by ${r.holder.sessionUuid}` : ''})`,
          );
      }
    },
  };

  const r = runHandoff(facts, ops, { log: timing });
  timing(`[cloud-land] total ms=${(hooks.now || Date.now)() - started}`);
  if (!r.ok && r.refused) return refused([{ code: 'MOVE_REFUSED', reason: r.error }]);
  if (!r.ok) {
    console.error(
      `${TOOL}: step "${r.failedStep}" FAILED — ${r.error}\n` +
        `  done so far: ${r.ran.join(' → ') || '(nothing)'}; the claim is ${r.claimHeld ? 'STILL HELD' : 'released'}. ` +
        'Fix the cause and re-run the same command (every step is idempotent).',
    );
    return 1;
  }
  const poolLane = drainPoolLaneFor(readFrontmatterScalar(plan.content, 'execModel'));
  console.log(
    `${TOOL}: HANDED OFF — ${slug} @ ${headSha.slice(0, 10)} is in ready/ with landCloudExec: true, ` +
      `adoptBranch ${branch}, claim released, queue slot freed.\n` +
      `  Next (S5/R1): fire ONE run of THIS account's ${poolLane}-full drain ` +
      'routine via the in-session RemoteTrigger action `run` (it fires even when the routine is paused); ' +
      "otherwise the account's next scheduled full-env drain picks it up. Never another account's routine.",
  );
  for (const line of handoffAdvisories) console.log(`  ${line}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
