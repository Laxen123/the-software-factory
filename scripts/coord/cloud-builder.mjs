#!/usr/bin/env node
// scripts/coord/cloud-builder.mjs — which cloud drain builds a plan: Opus or Sonnet (plan 9608).
//
// The operator decided on 2027-01-01 that a cloud build whose calls were all settled at spec time
// runs in a session that is itself on the Sonnet line, and that each drain takes only its own plans.
// This module is the ONE rule. The queue (queue-drain.mjs), both claim paths (claim-plan.mjs) and
// the ready board read it, always from the plan text and the policy of the same snapshot, so a plan
// the queue hands out can never be refused at the claim for a different reading of the same text.
//
// THE RULE. A plan goes to Sonnet only when `claudeLaneDispatch` says `whole-plan-worker` AND its
// seed-write banner says NO AND its `spendClass` says `code-change` AND nothing below keeps it with Opus: the sol lane, a complete land-only
// hand-off, a return from a Sonnet drain, a data pass, or a category the project keeps with Opus.
// Everything unreadable goes to Opus. `claude-lane-dispatch.mjs` itself is unchanged: it also serves
// local drains, which have no builders.
//
// THE SWITCH. `cloudBuilderSplit` in the project's role table (CLOUD_BUILDER_POLICY_REL) says
// whether the two pools are apart. It is policy only: whether a routine is enabled, and when it
// runs, is read live and never written there.
//   off  the Opus selector takes every plan, as before. The Sonnet selector still sees only Sonnet
//        plans, so its routine can be tried by hand while the Opus drains cover everything.
//   on   each selector takes only its own. A train must belong to one of them as a whole.
// A repo with no role table, or one without the key, has no such feature: nothing is routed.
//
// The file is also the CLI of a Sonnet drain's return to Opus (`return`, at the end).

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLOUD_BUILDERS, cloudBuilderPolicyProblem, execLaneEntry } from './exec-lanes.mjs';
import { canonicalExecLane } from './exec-model-default-lib.mjs';
import { claudeLaneDispatch } from './claude-lane-dispatch.mjs';
import { readFrontmatterScalar, readSeedWriteValue } from './build-index-lib.mjs';
import {
  CLOUD_BUILDER_KEY,
  applyBuilderReturn,
  builderReturnId,
  formatBuilderTrain,
  hasBuilderReturn,
  isLandHandoff,
  readBuilderTrain,
} from './cloud-land-lib.mjs';
import { GIT_MAXBUFFER } from './child-env.mjs';
import { isCodexCloudSession } from './session-env.mjs';
import { parseFlags } from './parse-flags.mjs';
import { findScriptsDir } from './scripts-anchor.mjs';

export { CLOUD_BUILDERS };

// ─── The policy ──────────────────────────────────────────────────────────────

/** The project's role table, repo-relative. A missing file means the project has no such routines. */
export const CLOUD_BUILDER_POLICY_REL = 'scripts/routine-master.json'; // dangling-ok: the adopting project supplies its role table

/** "This project does not route by builder": what every caller that reads no policy gets. */
export const NO_BUILDER_POLICY = Object.freeze({
  configured: false,
  split: false,
  opusCategories: Object.freeze([]),
});

/** The policy in a role table's text. `null` (no such file) and a table without the switch give
 *  NO_BUILDER_POLICY. A broken table throws: guessing "off" could hand one plan to both drains. */
export function parseCloudBuilderPolicy(text) {
  if (text == null) return NO_BUILDER_POLICY;
  let table;
  try {
    table = JSON.parse(text);
  } catch (e) {
    throw new Error(`cloud-builder: ${CLOUD_BUILDER_POLICY_REL} is not valid JSON (${e.message})`, {
      cause: e,
    });
  }
  if (!table || typeof table !== 'object' || !Object.hasOwn(table, 'cloudBuilderSplit'))
    return NO_BUILDER_POLICY;
  const problem = cloudBuilderPolicyProblem(table);
  if (problem) throw new Error(`cloud-builder: ${CLOUD_BUILDER_POLICY_REL}: ${problem}`);
  return Object.freeze({
    configured: true,
    split: table.cloudBuilderSplit,
    opusCategories: Object.freeze([...(table.cloudBuilderOpusCategories ?? [])]),
  });
}

/** The policy as committed at `sha`, the commit the caller already read its own policy from. */
export function readCloudBuilderPolicyAt(repoRoot, sha, { _exec = execFileSync } = {}) {
  if (!repoRoot || !sha) return NO_BUILDER_POLICY;
  const git = (args) =>
    String(
      _exec('git', ['-C', repoRoot, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  // ls-tree exits 0 and prints nothing for an absent path, so only a real git fault throws.
  if (!git(['ls-tree', '--name-only', sha, '--', CLOUD_BUILDER_POLICY_REL]).trim())
    return NO_BUILDER_POLICY;
  return parseCloudBuilderPolicy(git(['show', `${sha}:${CLOUD_BUILDER_POLICY_REL}`]));
}

// ─── The decision ────────────────────────────────────────────────────────────

const opus = (code, reason) => ({ builder: 'opus', code, reason });

/** `9034-DQ-de-30-…` and `9034-FABLE-DQ-…` both give `DQ`; anything else gives null. */
function categoryOf(basename) {
  return /^\d+-(?:(?:FABLE|SOL)-)?([A-Za-z]+)-/.exec(String(basename ?? ''))?.[1] ?? null;
}

/**
 * Which cloud drain builds this plan. Pure: the plan text, its file name and the policy decide.
 * @returns {{ builder: 'opus'|'sonnet', code: string, reason: string }}
 */
export function decideCloudBuilder({ content, basename = '', policy = NO_BUILDER_POLICY } = {}) {
  const text = String(content ?? '');
  const scalar = (key) => readFrontmatterScalar(text, key) || '';
  let lane = null;
  try {
    lane = execLaneEntry(canonicalExecLane(scalar('execModel').toLowerCase()));
  } catch {
    /* an unreadable lane stays with Opus, below */
  }
  if (!lane) return opus('lane-unreadable', 'its execModel cannot be read');
  // Judged from the text alone, also when the built branch has since gone: the claim cannot see
  // origin's branches, and both must give one answer.
  if (isLandHandoff(text, scalar('adoptBranch') || null))
    return opus('land-only', 'its build is done and only the land is left');
  if (!lane.dispatchVerdict)
    return opus('other-lane', `the ${lane.lane} lane runs under an Opus session`);
  const override = scalar(CLOUD_BUILDER_KEY);
  if (override === 'opus' || readBuilderTrain(text))
    return opus('returned', 'a Sonnet drain handed it back');
  if (override)
    return opus(
      'override-unreadable',
      `its ${CLOUD_BUILDER_KEY}: "${override}" is not a known value`,
    );
  const seedWrite = readSeedWriteValue(text);
  if (seedWrite !== 'no')
    return opus(
      'protected-data',
      seedWrite === 'yes' ? 'it writes protected data' : 'its seed-write banner does not say NO',
    );
  // Every spec pass stamps it, so only a plan that says so counts as a settled code change. (The spend
  // gate guesses from the task list when the stamp is missing; here a guess could move a data pass.)
  const spendClass = scalar('spendClass').toLowerCase();
  if (spendClass !== 'code-change')
    return opus(
      'protected-data',
      spendClass === 'data-pass' ? 'it is a data pass' : 'its spendClass does not say code-change',
    );
  const category = categoryOf(basename);
  if (category && policy.opusCategories.includes(category))
    return opus('protected-data', `${category} plans are protected data work`);
  const dispatch = claudeLaneDispatch({ body: text });
  if (dispatch.mode !== 'whole-plan-worker') return opus('orchestrator-held', dispatch.reason);
  return { builder: 'sonnet', code: 'settled', reason: 'its calls were all settled at spec time' };
}

/** Does this selector leave the other builder's plans out? No selector never does. */
export function builderEnforced(selector, policy = NO_BUILDER_POLICY) {
  if (selector == null) return false;
  if (!CLOUD_BUILDERS.includes(selector))
    throw new Error(
      `cloud-builder: unknown builder "${selector}" (use ${CLOUD_BUILDERS.join(' or ')})`,
    );
  return selector === 'sonnet' || policy.split;
}

/** The one builder of a whole train, or `mixed`. */
export function trainBuilder(builders) {
  const names = new Set(builders);
  return names.size === 1 ? [...names][0] : 'mixed';
}

export const builderTitle = (builder) => (builder === 'sonnet' ? 'Sonnet' : 'Opus');

/** What to do about a train that spans both builders, with the train and its members named.
 *  `members`: `[{ id, builder }]`. */
export function mixedTrainAction(slug, members) {
  const named = members.map((m) => `${m.id} ${builderTitle(m.builder)}`).join(', ');
  return (
    `train ${slug} spans both cloud drains (${named}), so neither takes it while the split is on. ` +
    'Regroup it in a board pass, one builder per train. Never claim its members one by one.'
  );
}

// ─── The claim ───────────────────────────────────────────────────────────────

/** `opus`, `sonnet`, or null for a model that names neither, or both. `--model-id` is free text, so
 *  `claude-sonnet-5-6` and `Claude Sonnet 5.6` read the same. */
export function builderOfModel(modelId) {
  const words = String(modelId ?? '')
    .toLowerCase()
    .split(/[^a-z]+/);
  const named = CLOUD_BUILDERS.filter((builder) => words.includes(builder));
  return named.length === 1 ? named[0] : null;
}

/**
 * Why this cloud drain may not claim these plans, or null. Read again at the claim because the plan,
 * a train member or the policy can change after the queue answered. Only `cloud-drain` claims are
 * judged, and the manual Codex Cloud pilot has its own rules: it is known by its marker, without which
 * it does not start.
 * `plans`: `[{ id, content, basename }]`, one for a single claim, all members for a train.
 */
export function builderClaimRefusal({
  cmd,
  slug = null,
  dispatchMode,
  modelId,
  policy = NO_BUILDER_POLICY,
  plans,
  codexCloud = isCodexCloudSession(),
}) {
  if (dispatchMode !== 'cloud-drain' || codexCloud || !policy.configured) return null;
  const session = builderOfModel(modelId);
  if (!policy.split && session !== 'sonnet') return null;
  const at = `claim-plan ${cmd}:`;
  if (!session)
    return (
      `${at} --model-id "${modelId}" names neither an Opus nor a Sonnet model. With ` +
      'cloudBuilderSplit on, a cloud drain claims only the plans of its own builder, so it must ' +
      'pass the model it really runs as. Do not start work.'
    );
  const judged = plans.map((p) => ({
    id: p.id,
    ...decideCloudBuilder({ content: p.content, basename: p.basename, policy }),
  }));
  const wrong = judged.filter((p) => p.builder !== session);
  if (!wrong.length) return null;
  if (wrong.length < judged.length) return `${at} ${mixedTrainAction(slug ?? '(batch)', judged)}`;
  const named = wrong.map(
    (p) => `plan ${p.id} is built by the ${builderTitle(p.builder)} drains (${p.reason})`,
  );
  return (
    `${at} ${named.join('; ')}. This session runs as ${modelId}. Do not start work: run ` +
    'queue-drain again and take what it names.'
  );
}

/**
 * Why a plan that came back as part of a train may not be claimed like this, or null. Its branch is
 * shared, so only the same members under the same batch slug may take it, in any kind of session.
 */
export function returnedTrainRefusal({ cmd, slug = null, plans }) {
  const trains = plans.map((p) => ({ id: String(p.id), train: readBuilderTrain(p.content) }));
  const held = trains.filter((p) => p.train);
  if (!held.length) return null;
  const at = `claim-plan ${cmd}:`;
  const broken = held.find((p) => p.train.invalid);
  if (broken)
    return (
      `${at} plan ${broken.id} names a returned train that cannot be read: ` +
      `"${broken.train.raw}". Repair the line first.`
    );
  const { train } = held[0];
  const take = `claim-plan.mjs batch ${train.members.join(' ')} --slug ${train.slug}`;
  if (cmd !== 'batch')
    return (
      `${at} plan ${held[0].id} came back with the whole train ${train.slug}, and its work is on ` +
      `their shared branch ${train.branch}. Take the train: ${take}`
    );
  const sorted = (ids) => [...ids].sort().join();
  const same =
    slug === train.slug &&
    held.length === trains.length &&
    held.every((p) => p.train.raw === train.raw) &&
    sorted(train.members) === sorted(trains.map((p) => p.id));
  return same
    ? null
    : `${at} the returned train ${train.slug} is taken whole or not at all, and these are not its ` +
        `current members. Take it as: ${take}`;
}

/** Thrown by both claim paths, before the claim and again on the text the claim publishes over. */
export function assertCloudBuilderClaim(claim) {
  const refusal = builderClaimRefusal(claim);
  if (!refusal) return;
  const error = new Error(refusal);
  error.cloudBuilderRefusal = true;
  throw error;
}

// ─── The return to Opus ──────────────────────────────────────────────────────

const RETURN_LANES = ['ready', 'waiting-blocked', 'waiting-date'];

/**
 * Hand plans back to the Opus drains, step by step through injected `ops`. Nothing is released
 * before every plan is written, moved and read back. A failed step stops and names itself; the same
 * call again skips what is done. A claim that is not ours is never touched.
 *
 * request: { ids, session, at, note, to, blockedBy, branch, tip, trainSlug, derail }
 * ops: { status(id), read(id) -> {text, folder, baseSha}, write(id, text, baseSha),
 *        move(id, to, blockedBy), remoteTip(branch), release(id, claimSha), derail(id) }
 * @returns {{ ok: boolean, ran: string[], failedStep?: string, error?: string }}
 */
export function runBuilderReturn(request, ops) {
  const { ids, session, at, note, to = 'ready', blockedBy = null } = request;
  const { branch = null, tip = null, trainSlug = null, derail = false } = request;
  const ran = [];
  const stop = (failedStep, error) => ({ ok: false, ran, failedStep, error });
  if (!RETURN_LANES.includes(to))
    return stop(
      'check',
      `--to ${to} is not a return lane (${RETURN_LANES.join(', ')}). A question for the operator ` +
        'follows the ordinary park procedure',
    );
  if (ids.length > 1 && !trainSlug)
    return stop('check', 'several plans go back together only as a train: pass --train');
  if (trainSlug && ids.length < 2)
    return stop(
      'check',
      'a train needs two members. Push the branch tip as worktree-<plan slug> and return the plan alone',
    );
  if (trainSlug && (!branch || derail))
    return stop('check', 'a returned train needs its shared --branch and --tip, and no --derail');

  let train = null;
  let step = 'check';
  try {
    if (trainSlug) train = formatBuilderTrain({ slug: trainSlug, members: ids, branch, tip });
    const noteId = builderReturnId({ session, note, branch, tip, train });
    const open = [];
    for (const id of ids) {
      const claim = ops.status(id);
      const returned = hasBuilderReturn(ops.read(id).text, noteId);
      if (claim.held && !claim.youAreHolder) {
        if (returned) continue; // a receiver has it already
        return stop(step, `plan ${id} is claimed by another session`);
      }
      if (claim.held) open.push(id);
      else if (!returned)
        return stop(step, `this session does not hold plan ${id}, so it cannot hand it back`);
    }
    if (branch && open.length) {
      step = 'branch';
      const onOrigin = ops.remoteTip(branch);
      if (onOrigin !== tip)
        return stop(step, `origin has ${branch} at ${onOrigin ?? 'nothing'}, not at ${tip}`);
    }
    for (const id of open) {
      step = `write ${id}`;
      const before = ops.read(id);
      const text = applyBuilderReturn(before.text, { at, session, note, branch, tip, train });
      if (text !== before.text) {
        ops.write(id, text, before.baseSha);
        ran.push(step);
      }
      step = `move ${id}`;
      if (before.folder !== to) {
        ops.move(id, to, blockedBy);
        ran.push(step);
      }
    }
    for (const id of open) {
      step = `verify ${id}`;
      const after = ops.read(id);
      if (!hasBuilderReturn(after.text, noteId)) return stop(step, 'the return note is not there');
      if (after.folder !== to) return stop(step, `the plan is in ${after.folder}/, not ${to}/`);
      if (train && readBuilderTrain(after.text)?.raw !== train)
        return stop(step, 'the plan does not name its train');
      const adopt = readFrontmatterScalar(after.text, 'adoptBranch') || null;
      if (branch && !train && to === 'ready' && adopt !== branch)
        return stop(
          step,
          `its adoptBranch is ${adopt ?? 'missing'}, not ${branch}. Run ` +
            `node scripts/plan-adopt-branch.mjs ${id} first`,
        );
      ran.push(step);
    }
    for (const id of open) {
      step = `release ${id}`;
      // Read again: a move to a waiting lane pauses the claim, and that moves its tip.
      const claim = ops.status(id);
      if (!claim.held || !claim.youAreHolder)
        return stop(step, 'the claim is no longer held by this session');
      if (derail) ops.derail(id);
      else ops.release(id, claim.sha);
      const now = ops.status(id);
      if (now.held && now.youAreHolder) return stop(step, 'the claim is still held');
      ran.push(step);
    }
  } catch (e) {
    return stop(step, String(e?.stderr || e?.message || e).trim());
  }
  return { ok: true, ran };
}

// ─── CLI: return ─────────────────────────────────────────────────────────────

const USAGE =
  'node scripts/coord/cloud-builder.mjs return <id> [<id> …] --note <file.json>\n' +
  '    [--to ready|waiting-blocked|waiting-date] [--blocked-by "<text>"]\n' +
  '    [--branch <branch> --tip <sha>] [--train <batch-slug>] [--derail]\n' +
  '  the note file is JSON with the texts reason, done, decisions, tests, review and next';

function returnOps(scriptsDir) {
  const repoRoot = dirname(scriptsDir);
  const run = (bin, args) =>
    execFileSync(bin, args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: GIT_MAXBUFFER,
    });
  const node = (script, args) => run(process.execPath, [join(scriptsDir, script), ...args]);
  return {
    status: (id) => JSON.parse(node('claim-plan.mjs', ['status', id])),
    read: (id) => {
      // The base comes from the first read, so a change between the two is refused, never lost.
      const { plan, baseSha } = JSON.parse(node('plan-store-ref.mjs', ['read', id]));
      const text = node('plan-store-ref.mjs', ['read', id, '--raw']);
      return { text, folder: plan.statusFolder, baseSha };
    },
    write: (id, text, baseSha) => {
      const dir = mkdtempSync(join(tmpdir(), 'builder-return-'));
      try {
        const file = join(dir, `${id}.md`);
        writeFileSync(file, text);
        node('edit-plan.mjs', [id, '--body', file, '--base-sha', baseSha]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    move: (id, to, blockedBy) =>
      node('move-plan.mjs', [id, to, ...(blockedBy ? ['--blocked-by', blockedBy] : [])]),
    remoteTip: (branch) =>
      run('git', ['ls-remote', 'origin', `refs/heads/${branch}`]).split(/\s/)[0] || null,
    release: (id, sha) => node('release-claim.mjs', ['release', id, '--expect-holder', sha]),
    derail: (id) => node('claim-plan.mjs', ['derail', id]),
  };
}

export function main(argv = process.argv.slice(2), { ops = null, env = process.env } = {}) {
  const { cmd, positionals, flags } = parseFlags(argv, {
    label: 'cloud-builder',
    subcommand: true,
    value: ['note', 'to', 'blocked-by', 'branch', 'tip', 'train'],
    boolean: ['derail'],
    requireValues: true,
  });
  const ids = positionals.map((p) => /^\d+/.exec(p)?.[0]);
  if (cmd !== 'return' || !ids.length || ids.some((id) => !id) || !flags.note) {
    console.error(`usage: ${USAGE}`);
    return 2;
  }
  const result = runBuilderReturn(
    {
      ids,
      session: env.CLAUDE_CODE_REMOTE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || 'unknown',
      at: new Date().toISOString(),
      note: JSON.parse(readFileSync(flags.note, 'utf8')),
      to: flags.to,
      blockedBy: flags['blocked-by'],
      branch: flags.branch,
      tip: flags.tip,
      trainSlug: flags.train,
      derail: flags.derail === true,
    },
    ops ?? returnOps(findScriptsDir(dirname(fileURLToPath(import.meta.url)))),
  );
  console.log(JSON.stringify(result));
  console.error(
    result.ok
      ? `cloud-builder: ${ids.join(', ')} handed back to the Opus drains`
      : `cloud-builder: stopped at "${result.failedStep}": ${result.error}. Fix that and run the ` +
          'same command again. Finished steps are skipped.',
  );
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (e) {
    console.error(`cloud-builder: ${e?.message ?? e}`);
    process.exitCode = 2;
  }
}
