#!/usr/bin/env node
import {
  planStoreWrite as coordWrite,
  readPlanSnapshot,
  resolvePlanBase,
} from './plan-store-ref.mjs';
import { parseFlags } from './parse-flags.mjs';
import { changedPaths as listChangedPaths } from './git-range.mjs';
import { gitExec } from './child-env.mjs';
// scripts/cloud-land.mjs — hand a BUILT, reviewed, pushed plan branch to a cloud drain to land
// (plan 4255; the `/cloud-land` skill, coord/skills/cloud-land/SKILL.md, wraps it).
//
// This command hands a built, reviewed, pushed branch to a cloud drain to land: it checks the
// branch is ready to land, stamps the land-phase axis (`landCloudExec: true`),
// writes the hand-off note, frees the queue slot, re-files the plan to `ready/` (which stamps
// `adoptBranch`, plan 3111) and only then releases the claim. A cloud drain's oracle
// (`queue-drain.mjs --cloud`) then selects the plan as `landOnly`: adopt the branch, land it,
// never re-execute. Operator ruling R2 (2026-09-26): this is the DEFAULT for a local land; a plain
// `done-worktree` land is the override for a refusal below, an urgent land, or an operator ask.
// plan 5282 (rule 13): a plan stamped `priority: high` is REFUSED here and lands locally.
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
// Exit codes: 0 handed off (or already handed off for this HEAD), 2 refused (nothing written),
// 1 a step failed (the report names it; every step before `release` leaves the claim held, so
// fix the cause and re-run — each step is idempotent).
//
// Pure decisions live in cloud-land-lib.mjs (judgeHandoff / runHandoff); this file only gathers
// facts from git and calls the repo's own coord CLIs for the writes.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveManifestAtRef, parseBatchManifest } from './batch-paths.mjs';
import { resolveMain } from './coord-git.mjs';
import { runReapAndReport } from './reap-cloud-landed-worktrees.mjs';

import { parseWorktreePorcelain } from './worktree-porcelain.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { planIdFromBasename } from './plan-adopt-branch.mjs';
import { slugFromBranch } from './redgreen-lib.mjs';
import {
  MARKER_FAMILIES,
  findingsSidecarPath,
  parseFindingsRecord,
  planIdInTree,
} from './review-markers.mjs';
import {
  ORIGIN_FIRST_REFS,
  pickFreshestMarker,
  readSessionCandidates,
  resolveMarkerSource,
} from './record-marker-cli.mjs';
import { findingsGate } from './done-worktree-lib.mjs';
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
function planOnOrigin(MAIN, planId, snapshot = readPlanSnapshot(MAIN)) {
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

// The review marker + findings verdict for HEAD, read the way record-review's own pre-gate does
// (origin-first). Exact-sha only: the hand-off must describe the tip it hands over.
function reviewFacts(MAIN, cfg, slug, headSha, plansListing) {
  const fam = MARKER_FAMILIES.review;
  let src;
  try {
    src = resolveMarkerSource(MAIN, slug, cfg.paths, fam, TOOL, {
      refs: ORIGIN_FIRST_REFS,
      read: (p) => readSessionCandidates(MAIN, p, { strict: true }),
    });
  } catch (e) {
    return { review: null, findingsOpen: `could not read the session entry: ${e.message}` };
  }
  if (!src || !src.src || src.src.halted) return { review: null, findingsOpen: null };
  const marker = pickFreshestMarker(fam, src.src.contents || [], headSha);
  const review = marker ? { verdict: marker.verdict, sha: marker.sha } : null;
  if (!review || review.sha !== headSha) return { review, findingsOpen: null };
  let record = null;
  try {
    const rel = findingsSidecarPath(src.src.path);
    const parsed = readSessionCandidates(MAIN, rel).map((c) => parseFindingsRecord(c));
    record = parsed.find((r) => r && r.sha === headSha) || parsed.find(Boolean) || null;
  } catch {
    record = null;
  }
  const seam = findingsGate(review.verdict, record, headSha, (id) =>
    planIdInTree(plansListing, id),
  );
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
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const MAIN = (hooks.resolveMain || resolveMain)({ assertMaster: false });
  const scriptsDir = join(MAIN, 'scripts');
  const runMainScript = (cwd, script, args) =>
    runScript(scriptsDir, hooks.spawnSync || spawnSync, cwd, script, args);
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
  const readSnapshot = hooks.readSnapshot || readPlanSnapshot;
  const readClaim = hooks.claimStatus || claimStatus;
  (hooks.reap || runReapAndReport)(MAIN, { apply: !args.dryRun });
  const slug =
    args.slug ||
    slugFromBranch(gitOrNull(process.cwd(), ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || '');
  if (!slug) {
    console.error(`${TOOL}: name the plan slug, or run from its worktree-<slug> branch`);
    return 2;
  }
  const branch = `worktree-${slug}`;
  if (gitOrNull(MAIN, ['fetch', '-q', 'origin', 'master']) === null) {
    console.error(`${TOOL}: git fetch origin master failed`);
    return 2;
  }
  if (
    gitOrNull(MAIN, ['merge-base', '--is-ancestor', 'HEAD', 'origin/master']) !== null &&
    gitOrNull(MAIN, ['log', '--format=%h', 'HEAD..origin/master', '--', 'scripts/coord/'])?.trim()
  )
    console.error(
      `${TOOL}: WARNING — MAIN is behind origin/master on scripts/coord/; hand-off uses MAIN's current scripts.`,
    );
  const batch = /^batch-/i.test(slug)
    ? parseBatchManifest(
        resolveManifestAtRef(slug, (rel) => git(MAIN, ['show', `origin/master:${rel}`])).raw,
      )
    : null;
  const planId = batch?.members[0] ?? planIdFromBasename(`${slug}.md`);
  const wtPath =
    parseWorktreePorcelain(git(MAIN, ['worktree', 'list', '--porcelain'])).find(
      (e) => e.branch === branch,
    )?.path ?? null;
  if (!planId || !wtPath) {
    console.error(`${TOOL}: no plan id in "${slug}" or no worktree on ${branch}`);
    return 2;
  }

  const currentPlans = readSnapshot(MAIN);
  const plan = planOnOrigin(MAIN, planId, currentPlans);
  const memberPlans = batch?.members.map((id) => {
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
  const claim = readClaim(MAIN, planId);
  const cfg = loadCoordConfig(MAIN);
  const { review, findingsOpen } = (hooks.reviewFacts || reviewFacts)(
    MAIN,
    cfg,
    slug,
    headSha,
    plan.listing,
  );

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

  const judged = judgeHandoff(facts);
  if (judged.done) {
    console.log(
      `${TOOL}: ${slug} is already handed off for ${headSha.slice(0, 10)} — nothing to do.`,
    );
    return 0;
  }
  if (judged.refusals.length) {
    console.error(`${TOOL}: REFUSED — ${slug} stays local. Nothing was written.`);
    for (const r of judged.refusals) console.error(`  [${r.rubric ?? r.code}] ${r.reason}`);
    return 2;
  }
  let handoffAdvisories = [];
  try {
    handoffAdvisories =
      hooks.handoffAdvisories?.({ MAIN, cfg, slug, wtPath, changedPaths, headSha, tool: TOOL }) ??
      [];
  } catch {
    // Advisory hooks must not break the hand-off.
  }
  if (args.dryRun) {
    console.log(
      `${TOOL}: --dry-run — ${slug} @ ${headSha.slice(0, 10)} may be handed off ` +
        `(hand-off ${judged.handoffNumber}, ${facts.env} env). Would run: note → dequeue → move ready → verify adoptBranch → release.`,
    );
    for (const line of handoffAdvisories) console.log(`  ${line}`);
    return 0;
  }

  const ops = {
    writePlans: (updates) =>
      coordWrite(MAIN, {
        relPaths: updates.map((row) => row.path),
        message: `${slug}: cloud-land hand-off of ${branch} @ ${headSha.slice(0, 10)}`,
        tool: TOOL,
        mutate: (reader) => {
          // Compare-and-set, re-run on every attempt against the tip it lands on: validate every
          // member before writing any, so a retry never overwrites a fresh edit.
          for (const row of updates) {
            if (!readClaim(MAIN, row.planId).youAreHolder)
              throw new Error(`claim lost for ${row.planId}`);
            if (reader.read(row.path) !== row.planContent)
              throw new Error(`plan ${row.planId} changed; rerun hand-off`);
          }
          return Object.fromEntries(updates.map((row) => [row.path, row.content]));
        },
      }),
    writePlan: (content) => {
      const scratch = join(wtPath, '.scratch');
      mkdirSync(scratch, { recursive: true });
      const file = join(scratch, `cloud-land-${planId}.md`);
      writeFileSync(file, content);
      const { baseSha } = resolvePlanBase(MAIN, planId, { snapshot: currentPlans, _git: git });
      runMainScript(wtPath, 'edit-plan.mjs', [
        planId,
        '--body',
        file,
        '--base-sha',
        baseSha,
        '--message',
        `${planId}: cloud-land hand-off of ${branch} @ ${headSha.slice(0, 10)}`,
      ]);
    },
    dequeue: () => runMainScript(wtPath, 'landing-queue.mjs', ['dequeue', slug]),
    moveReady: (members) => {
      for (const member of members)
        runMainScript(wtPath, 'move-plan.mjs', [member.planId, 'ready']);
    },
    readAdoptBranch: () => {
      const readPointers = () => {
        const snapshot = readSnapshot(MAIN);
        return (batch?.members ?? [planId]).map((id) => {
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
    release: () => {
      for (const id of batch?.members ?? [planId]) {
        runMainScript(wtPath, 'release-claim.mjs', ['release', id]);
        if (readClaim(MAIN, id).held)
          throw new Error(`release-claim exited 0 but plan ${id} still reads held`);
      }
    },
  };

  const r = runHandoff(facts, ops);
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
    `${TOOL}: HANDED OFF — ${slug} @ ${headSha.slice(0, 10)} is in ready/ with landCloudExec: true ` +
      `(${facts.env}), adoptBranch ${branch}, claim released, queue slot freed.\n` +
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
