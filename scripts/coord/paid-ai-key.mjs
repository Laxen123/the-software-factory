#!/usr/bin/env node
// scripts/coord/paid-ai-key.mjs — may this run use a paid AI key? The one decision (plan 8995).
//
// Only paidAiKey.smallJobTools may use a key without approval for jobs costing at most
// paidAiKey.askAboveUsd in all (coord.config.json). Every other use needs the operator's yes
// for that run or for a time they named. `stamp-spend-yes.mjs
// --paid-key` records that yes on the plan (the `paidAiKeyYes*` fields, read and written in
// plan-cost-banner.mjs). This module reads it fresh from origin and answers. It never sees a key: a
// request names the vendor and the environment variable, and no answer, receipt or refusal carries a
// value.
//
//   node scripts/coord/paid-ai-key.mjs start  --plan <id> --tool "<path> [sub]" --scope args:<hex> --keys <vendor:NAME,…> [--max-usd <n> [--limited]] [--continues]
//   node scripts/coord/paid-ai-key.mjs check  --plan <id> --run <run> --keys <vendor:NAME,…>
//   node scripts/coord/paid-ai-key.mjs finish --plan <id> --run <run> [--cost-usd <n>]
//   node scripts/coord/paid-ai-key.mjs cost   --plan <id> --run <run> --usd <n>
//
// One JSON line on stdout: `{ ok: true, run, grant, … }` or `{ ok: false, reason }`. Exit 0, 3 for a
// refusal, 2 for a bad call. The run's token comes in $VETAPP_PAID_AI_KEY_TOKEN, never as an argument.
//
// How a start is decided:
//   1. the plan is read from origin: open, one well-formed grant, made for this plan, naming this tool
//      and every key asked for, and either this very run (one use) or a time window still open;
//   2. this session holds the plan's claim (only UNCLAIMED_START_TOOLS may start before the claim);
//   3. the start is written as a receipt in the plan store, on the same ref as the plan. The grant is
//      judged again on the tip each attempt builds on. For a one-use grant the receipt's name is the
//      grant, so exactly one start wins on any number of machines.
// Every failure is a refusal, and nothing puts a used grant back.
//
// A small job (plan 9583): a start that no yes covers, but that states the most it can cost
// (`--max-usd`). One plan is one job, so every run of the plan counts, whatever its tool, arguments or
// key: by its recorded cost, else by its stated cost when the tool stops itself there (`--limited`),
// else as unknown, which stops further small starts until `cost` records it. The sum and the stated
// cost together may not pass the line, judged again on the tip each attempt builds on. A cloud session,
// a drain worker and the live websites' keys have no small jobs.
//
// A later process continues a run only if its tool keeps the state of an unfinished run (`--continues`),
// the run is recorded and not finished, the tool, scope and keys are the same, and it either holds the run's token (handed to a run's own children) or is the
// session that holds the plan's claim and started the run. `check` runs before every send, upload,
// poll and collection, and reads the grant again each time.

import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  ARCHIVE_FOLDER,
  IN_PROGRESS_FOLDER,
  PARKED_FOLDER,
  READY_FOLDER,
} from './build-index-lib.mjs';
import { planStatus } from './claim-plan.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { resolveMain } from './coord-git.mjs';
import { parseFlags } from './parse-flags.mjs';
import {
  isPaidAiKeyTool,
  parsePaidAiKeyNames,
  PAID_AI_KEY_SCOPE_RX,
  readPaidAiKeyYes,
} from './plan-cost-banner.mjs';
import { planStoreWrite, readPlanSnapshot } from './plan-store-ref.mjs';
import { isCloudSession } from './session-env.mjs';

export const TOKEN_ENV = 'VETAPP_PAID_AI_KEY_TOKEN';
/** Set for every headless drain worker (makeClaudeRunner in drain-run.mjs): it starts no small job. */
export const DRAIN_WORKER_ENV = 'VETAPP_DRAIN_WORKER';
const NOT_A_KEY_NAME =
  'the key is not named as vendor:ENV_NAME, such as anthropic:ANTHROPIC_API_KEY_HOME (the name says the vendor and that it is a key)';
const START_PREFIX = 'paid-ai-key:';
const END_PREFIX = 'paid-ai-key-end:';
const COST_PREFIX = 'paid-ai-key-cost:';

// The API worker proves its key with a probe before it claims the plan, so its start comes first.
const UNCLAIMED_START_TOOLS = Object.freeze(['scripts/project/pickup-plan-api.mjs']);

const no = (reason) => {
  throw Object.assign(new Error(reason), { refusal: true });
};
const sha = (text) => createHash('sha256').update(text).digest('hex');
const firstLine = (e) => String(e?.message ?? e).split('\n')[0];

/**
 * The scope of a run: a digest of the arguments that decide what it does. `leaveOut` names the flags
 * that only pick the approval or continue the run (value flags as `--x`, with their value; bare flags
 * as `--x!`), so a continuation has the scope of its start.
 */
export function scopeOfArgs(args, leaveOut = []) {
  const kept = [];
  for (let i = 0; i < args.length; i++) {
    const word = String(args[i]);
    const name = word.split('=')[0];
    if (leaveOut.includes(`${name}!`)) continue;
    if (leaveOut.includes(name)) {
      if (!word.includes('=')) i++;
      continue;
    }
    kept.push(word);
  }
  return `args:${sha(JSON.stringify(kept)).slice(0, 32)}`;
}

/** The request as asked for, checked for shape before anything is read. */
function readRequest({ plan, tool, scope, keys }) {
  const planId = String(plan ?? '');
  if (!/^[1-9]\d*$/.test(planId)) no('it needs the number of the plan that carries the yes');
  if (!isPaidAiKeyTool(tool)) no('the tool is not named by its path in the repository');
  if (!PAID_AI_KEY_SCOPE_RX.test(scope ?? '')) no('the run has no readable scope');
  const names = parsePaidAiKeyNames(keys);
  if (!names) no(NOT_A_KEY_NAME);
  return { planId, tool, scope, names };
}

const readPlanOf = (snapshot, planId) => {
  if (snapshot.source !== 'plans') no('the plan store cannot be read from origin');
  const plan = snapshot.readPlan(planId);
  if (!plan) no(`there is no plan ${planId}`);
  return { text: plan.text ?? snapshot.io.read(plan.path), lane: plan.statusFolder };
};

/** An open plan's grant, or null. A closed plan and a grant nobody can read refuse every run. */
function readGrant({ text, lane }, planId) {
  if ([ARCHIVE_FOLDER, PARKED_FOLDER].includes(lane)) no(`plan ${planId} is closed or parked`);
  const { grant, problem } = readPaidAiKeyYes(text);
  if (problem) no(`the paid key approval on plan ${planId} is not readable: ${problem}`);
  return grant;
}

/** The plan's grant if it covers `request` at `now`; every other case is a refusal. */
export function judgeGrant(plan, { planId, tool, scope, names }, now) {
  const grant = readGrant(plan, planId);
  if (!grant) no(`plan ${planId} carries no approval from the operator for a paid key`);
  if (!grant.id.startsWith(`${planId}-`)) no('the paid key approval was made for another plan');
  if (Date.parse(grant.on) > now) no('the paid key approval is dated in the future');
  if (grant.tool !== tool) no(`the paid key approval is for another tool (${grant.tool})`);
  const missing = names.filter((name) => !grant.names.includes(name));
  if (missing.length) no(`the paid key approval does not name ${missing.join(', ')}`);
  if (grant.run !== null && grant.run !== scope)
    no(`the paid key approval is for another run (${grant.run})`);
  if (grant.until !== null && !(now < Date.parse(grant.until.utc)))
    no(`the time the operator named for the paid key ended at ${grant.until.text}`);
  return grant;
}

// Money is counted in whole cents. A stated cost is a plain amount; a recorded one is rounded up.
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
const statedCents = (text) =>
  /^\d{1,7}(\.\d{1,2})?$/.test(String(text)) ? Math.round(Number(text) * 100) : null;
const costCents = (text) =>
  /^\d{1,7}(\.\d+)?$/.test(String(text)) ? Math.max(0, Math.ceil(Number(text) * 100 - 1e-6)) : null;
const costCommand = (planId, run) =>
  `node scripts/coord/paid-ai-key.mjs cost --plan ${planId} --run ${run} --usd <dollars>`;

/** What the plan's recorded runs count as: the cents that are known, and the runs whose cost is not. */
function countRuns(receipts, planId) {
  let cents = 0;
  const unknown = [];
  for (const [key, record] of Object.entries(receipts)) {
    if (!key.startsWith(START_PREFIX) || record?.plan !== planId) continue;
    const run = key.slice(START_PREFIX.length);
    const cost = receipts[`${COST_PREFIX}${run}`];
    const counts = cost
      ? costCents(cost.usd)
      : record.limited === true
        ? statedCents(record.maxUsd)
        : null;
    if (counts === null) unknown.push(run);
    else cents += counts;
  }
  return { cents, unknown };
}

/** The project's line, in cents, and the keys it does not open. What cannot be read closes it. */
function readRules(deps, mainDir) {
  try {
    const { askAboveUsd, websiteKeys, smallJobTools = [] } = deps.rules(mainDir);
    return { line: Math.round(askAboveUsd * 100) || 0, websiteKeys, smallJobTools };
  } catch {
    return { line: 0, websiteKeys: [], smallJobTools: [] };
  }
}
const requireLine = ({ line }) => {
  if (!(line > 0)) no('this project has no small-job line');
};

const requireSmallJobTool = ({ smallJobTools }, tool) => {
  if (!smallJobTools.includes(tool)) no(`this project has no small jobs for ${tool}`);
};

/** May this start be a small job? Returns what goes into its receipt. */
function judgeSmallJob({ planId, tool, names, maxUsd }, receipts, rules, env) {
  requireLine(rules);
  requireSmallJobTool(rules, tool);
  const stated = statedCents(maxUsd);
  if (!stated) no('the stated cost is not a plain dollar amount above zero');
  if (isCloudSession(env)) no('a cloud session starts no small job: leave the step to a local one');
  if (env[DRAIN_WORKER_ENV]) no('a drain worker starts no small job');
  const site = names.find((name) => rules.websiteKeys.includes(name.split(':')[1]));
  if (site) no(`${site} is a key the live websites run on`);
  const { cents, unknown } = countRuns(receipts, planId);
  if (unknown.length)
    no(
      `the cost of run ${unknown[0]} is not recorded, record it first with: ` +
        costCommand(planId, unknown[0]),
    );
  if (cents + stated > rules.line)
    no(
      `${dollars(cents)} counted on plan ${planId} and ${dollars(stated)} stated for this run are ` +
        `more than the line of ${dollars(rules.line)}`,
    );
  return stated / 100;
}

/** Does this caller own the recorded run? By its token, or as the session that started it. */
function ownsRun(record, { token, holder }) {
  if (token && record.token === sha(token)) return true;
  return record.holder !== null && holder !== null && record.holder === holder;
}

const defaultDeps = () => ({
  now: () => Date.now(),
  main: () => resolveMain(),
  readSnapshot: readPlanSnapshot,
  publish: planStoreWrite,
  claimStatus: planStatus,
  rules: (mainDir) => loadCoordConfig(mainDir).paidAiKey,
  env: process.env,
});

/** What origin says now: the snapshot, and who holds the plan's claim. A failed read is a refusal. */
function readNow(planId, deps) {
  const mainDir = deps.main();
  const attempt = (what, step) => {
    try {
      return step();
    } catch (e) {
      return no(`${what} cannot be read (${firstLine(e)})`);
    }
  };
  const snapshot = attempt(`plan ${planId}`, () => deps.readSnapshot(mainDir));
  const claim = attempt(`the claim of plan ${planId}`, () => deps.claimStatus(mainDir, planId));
  const holder =
    claim?.youAreHolder === true && claim.holder?.sessionUuid
      ? sha(claim.holder.sessionUuid).slice(0, 32)
      : null;
  return { mainDir, snapshot, holder, held: claim?.held === true };
}

function requireClaim(lane, holder, planId, mayBeUnclaimed) {
  if (holder) return;
  if (mayBeUnclaimed && lane === READY_FOLDER) return;
  no(`plan ${planId} is not claimed by this session`);
}

// `grant` is null for a small job, and `maxUsd` is null for a run on the operator's yes.
const answerOf = (run, grant, continued, maxUsd = null) => ({
  ok: true,
  run,
  grant: grant?.id ?? null,
  until: grant?.until?.utc ?? null,
  continued,
  maxUsd,
});

/**
 * Start (or continue) one run. `token` is a random word the caller keeps in memory and hands only to
 * the run's own children; the record holds its digest.
 */
export function startRun(asked, { token, ...overrides } = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const request = readRequest(asked);
  if (!/^[0-9a-f]{32,}$/.test(token ?? '')) no('the run has no token');
  const { planId, tool, scope, names } = request;
  const { mainDir, snapshot, holder } = readNow(planId, deps);
  const plan = readPlanOf(snapshot, planId);
  const receipts = snapshot.manifest?.receipts ?? {};
  // A run that this caller already owns and has not finished goes on, but only for a tool that says it
  // keeps the state of an unfinished run: any other would ask everything again.
  const goingOn = (belongs) =>
    Object.entries(receipts).find(
      ([key, record]) =>
        asked.continues === true &&
        key.startsWith(START_PREFIX) &&
        belongs(record) &&
        record.scope === scope &&
        !receipts[`${END_PREFIX}${key.slice(START_PREFIX.length)}`] &&
        ownsRun(record, { token, holder }),
    );
  const goOn = ([key, record], grant) => {
    if (record.keys.join() !== names.join()) no('the run was started with other keys');
    // A lower cost stated now is the limit of what goes on; a higher one was never counted.
    const stated = statedCents(asked.maxUsd);
    const maxUsd = grant ? null : stated ? Math.min(record.maxUsd, stated / 100) : record.maxUsd;
    return answerOf(key.slice(START_PREFIX.length), grant, true, maxUsd);
  };
  const unclaimed = UNCLAIMED_START_TOOLS.includes(tool);

  let grant = null;
  let notGranted = '';
  try {
    grant = judgeGrant(plan, request, deps.now());
    requireClaim(plan.lane, holder, planId, unclaimed);
    const mine = goingOn((record) => record?.grant === grant.id);
    if (mine) return goOn(mine, grant);
    if (grant.run !== null && receipts[`${START_PREFIX}${grant.id}`])
      no(
        receipts[`${END_PREFIX}${grant.id}`]
          ? 'the paid key approval was for one run, and that run is finished'
          : 'the paid key approval was for one run, and another process has used it',
      );
  } catch (e) {
    // No yes covers this run. With a stated cost it may still be a small job.
    if (!e?.refusal || asked.maxUsd === undefined) throw e;
    readGrant(plan, planId);
    requireClaim(plan.lane, holder, planId, unclaimed);
    grant = null;
    notGranted = e.message;
  }
  const rules = grant ? null : readRules(deps, mainDir);
  const smallJob = (judged) => {
    try {
      return judgeSmallJob({ planId, tool, names, maxUsd: asked.maxUsd }, judged, rules, deps.env);
    } catch (e) {
      if (!e?.refusal) throw e;
      return no(`${notGranted}, and it is not a small job: ${e.message}`);
    }
  };
  if (!grant) {
    const mine = goingOn(
      (record) => record?.plan === planId && !('grant' in record) && record.tool === tool,
    );
    if (mine) return goOn(mine, null);
  }

  const maxUsd = grant ? null : smallJob(receipts);
  const limited = asked.limited === true;
  const hex = randomBytes(6).toString('hex');
  const run = !grant
    ? `${planId}-small.${hex}`
    : grant.run !== null
      ? grant.id
      : `${grant.id}.${hex}`;
  const key = `${START_PREFIX}${run}`;
  const value = {
    ...(grant ? { grant: grant.id } : {}),
    plan: planId,
    tool,
    scope,
    keys: names,
    token: sha(token),
    holder,
    at: new Date(deps.now()).toISOString(),
    ...(grant ? {} : { maxUsd, limited }),
  };
  try {
    deps.publish(mainDir, {
      tool: 'paid-ai-key',
      message: grant
        ? `chore(paid-ai-key): plan ${planId} starts a run on approval ${grant.id}`
        : `chore(paid-ai-key): plan ${planId} starts a small job of at most $${maxUsd.toFixed(2)}`,
      receipt: { key, value },
      initialSnapshot: snapshot,
      refresh: false,
      mutate(reader) {
        // Every attempt judges the tip it builds on: a revocation published first wins, and so does
        // another small job of the plan.
        const tip = reader.tip ?? reader.sha;
        const fresh =
          tip === snapshot.sha
            ? snapshot
            : deps.readSnapshot(mainDir, { plansSha: tip, fetch: false });
        const again = readPlanOf(fresh, planId);
        requireClaim(again.lane, holder, planId, unclaimed);
        if (!grant) {
          readGrant(again, planId);
          smallJob(fresh.manifest?.receipts ?? {});
        } else if (judgeGrant(again, request, deps.now()).id !== grant.id)
          no('the paid key approval was replaced while the run was starting');
        return {};
      },
    });
  } catch (e) {
    if (e?.refusal) throw e;
    if (e?.code === 'receipt-conflict')
      no('the paid key approval was for one run, and another process has used it');
    no(
      grant
        ? `the start could not be recorded, so the approval counts as used (${firstLine(e)})`
        : `the start could not be recorded (${firstLine(e)})`,
    );
  }
  return answerOf(run, grant, false, maxUsd);
}

const RUN_RX = /^[1-9]\d*-([0-9a-f]{16}(\.[0-9a-f]{12})?|small\.[0-9a-f]{12})$/;

/** A recorded run of this plan, whoever started it. */
function findRun(asked, snapshot) {
  const run = String(asked.run ?? '');
  if (!RUN_RX.test(run)) no('the run is not named');
  const receipts = snapshot.manifest?.receipts ?? {};
  const record = receipts[`${START_PREFIX}${run}`];
  if (!record || record.plan !== String(asked.plan)) no('there is no such run on this plan');
  return { run, record, receipts, ended: Boolean(receipts[`${END_PREFIX}${run}`]) };
}

/** The recorded run, if this caller owns it. */
function ownRun(asked, snapshot, holder, token) {
  const found = findRun(asked, snapshot);
  if (!ownsRun(found.record, { token, holder })) no('the run belongs to another process');
  return found;
}

/** May this run make its next call? The grant, the time, the claim and the run are all read again. */
export function checkRun(asked, { token, ...overrides } = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const planId = String(asked.plan ?? '');
  const names = parsePaidAiKeyNames(asked.keys);
  if (!names) no(NOT_A_KEY_NAME);
  const { mainDir, snapshot, holder, held } = readNow(planId, deps);
  const plan = readPlanOf(snapshot, planId);
  const { run, record, receipts, ended } = ownRun(asked, snapshot, holder, token);
  if (ended) no('the run is finished');
  if (names.some((name) => !record.keys.includes(name))) no('the run was started without that key');
  // The API worker launcher (no holder in its record) moves the plan to in-progress/ itself, and the
  // claim is taken by the worker it is about to start. Until someone holds it, the token is enough.
  const beforeWorker = record.holder === null && !held && plan.lane === IN_PROGRESS_FOLDER;
  if (!beforeWorker) requireClaim(plan.lane, holder, planId, record.holder === null);
  if (!('grant' in record)) {
    readGrant(plan, planId);
    const rules = readRules(deps, mainDir);
    requireLine(rules);
    requireSmallJobTool(rules, record.tool);
    const { cents } = countRuns(receipts, planId);
    if (cents > rules.line)
      no(`plan ${planId} has used ${dollars(cents)}, above the line of ${dollars(rules.line)}`);
    return answerOf(run, null, true, record.maxUsd);
  }
  const grant = judgeGrant(
    plan,
    { planId, tool: record.tool, scope: record.scope, names },
    deps.now(),
  );
  if (grant.id !== record.grant) no('the paid key approval of this run was replaced');
  return answerOf(run, grant, true);
}

/** What the run cost and what its plan has used, in one line for the session. Null: nothing to say. */
function moneyNote({ run, record }, receipts, { line }) {
  const isSmall = !('grant' in record);
  const cost = receipts[`${COST_PREFIX}${run}`];
  if (!cost && !isSmall) return null;
  const stated = isSmall ? ` of the ${dollars(statedCents(record.maxUsd))} stated` : '';
  const said = cost
    ? `run ${run} cost ${dollars(costCents(cost.usd))}${stated}`
    : `run ${run} ended with no cost recorded${stated}, record it with: ${costCommand(record.plan, run)}`;
  if (!(line > 0)) return said;
  const { cents, unknown } = countRuns(receipts, record.plan);
  const used =
    `${said}; plan ${record.plan} has used ${dollars(cents)} of the ${dollars(line)} it may use ` +
    'without the operator' +
    (unknown.length ? `, and the cost of ${unknown.length} of its runs is not recorded` : '');
  return cents > line
    ? `${used}. That is above the line: no small job starts on this plan any more. Tell the operator now`
    : used;
}

/** Close `found` if it is open and record its cost if one is given. Each is one create-only receipt. */
function closeRun(found, cents, { mainDir, snapshot, holder }, deps) {
  const { run, record, ended } = found;
  const receipts = { ...found.receipts };
  const costKey = `${COST_PREFIX}${run}`;
  const taken = (cost) =>
    no(`the cost of run ${run} is already recorded as ${dollars(costCents(cost.usd))}`);
  if (cents !== null && receipts[costKey]) taken(receipts[costKey]);
  let initialSnapshot = snapshot;
  const publish = (key, value, message) => {
    deps.publish(mainDir, {
      tool: 'paid-ai-key',
      message: `chore(paid-ai-key): plan ${record.plan} ${message}`,
      receipt: { key, value },
      initialSnapshot,
      refresh: false,
      mutate: () => ({}),
    });
    initialSnapshot = undefined; // this write moved the tip
    receipts[key] = value;
  };
  const start = sha(JSON.stringify(record));
  if (!ended) {
    try {
      publish(`${END_PREFIX}${run}`, { start }, `finished run ${run}`);
    } catch (e) {
      no(`the end of the run could not be recorded (${firstLine(e)})`);
    }
  }
  if (cents !== null) {
    const at = new Date(deps.now()).toISOString();
    try {
      publish(
        costKey,
        { start, usd: cents / 100, holder, at },
        `run ${run} cost ${dollars(cents)}`,
      );
    } catch (e) {
      if (e?.code === 'receipt-conflict')
        taken(deps.readSnapshot(mainDir).manifest.receipts[costKey]);
      no(`the cost of the run could not be recorded (${firstLine(e)})`);
    }
  }
  const note = moneyNote(found, receipts, readRules(deps, mainDir));
  return { ok: true, run, finished: true, ...(note ? { note } : {}) };
}

/** Close a run: nothing continues it afterwards. Asking twice is fine. */
export function finishRun(asked, { token, ...overrides } = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const cents = asked.costUsd === undefined ? null : costCents(asked.costUsd);
  if (asked.costUsd !== undefined && cents === null) no('the cost is not a dollar amount');
  const now = readNow(String(asked.plan ?? ''), deps);
  if (now.snapshot.source !== 'plans') no('the plan store cannot be read from origin');
  return closeRun(ownRun(asked, now.snapshot, now.holder, token), cents, now, deps);
}

/** Record what any earlier run of a plan cost, by the session that holds the plan. Ends an open run. */
export function costOfRun(asked, { token: _token, ...overrides } = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const planId = String(asked.plan ?? '');
  const now = readNow(planId, deps);
  requireClaim(readPlanOf(now.snapshot, planId).lane, now.holder, planId, false);
  const cents = costCents(asked.usd);
  if (cents === null) no('the cost is not a dollar amount');
  return closeRun(findRun(asked, now.snapshot), cents, now, deps);
}

const USAGE =
  'paid-ai-key.mjs start --plan <id> --tool <path [sub]> --scope args:<hex> --keys <vendor:NAME,…> [--max-usd <n> [--limited]] [--continues] | ' +
  'check --plan <id> --run <run> --keys <vendor:NAME,…> | finish --plan <id> --run <run> [--cost-usd <n>] | ' +
  'cost --plan <id> --run <run> --usd <n>';
const COMMANDS = Object.freeze({
  start: startRun,
  check: checkRun,
  finish: finishRun,
  cost: costOfRun,
});

export function main(argv = process.argv.slice(2), { env = process.env, ...overrides } = {}) {
  let cmd;
  let flags;
  try {
    ({ cmd, flags } = parseFlags(argv, {
      label: 'paid-ai-key',
      subcommand: true,
      value: ['plan', 'tool', 'scope', 'keys', 'run', 'max-usd', 'cost-usd', 'usd'],
      boolean: ['continues', 'limited'],
      strict: { usage: USAGE, requireValues: true, positionals: { min: 0, max: 0 } },
    }));
    if (!Object.hasOwn(COMMANDS, cmd ?? '')) throw new Error(`usage: ${USAGE}`);
  } catch (e) {
    console.error(firstLine(e));
    return 2;
  }
  try {
    const { 'max-usd': maxUsd, 'cost-usd': costUsd, ...asked } = flags;
    const answer = COMMANDS[cmd](
      { ...asked, maxUsd, costUsd },
      { token: env[TOKEN_ENV], env, ...overrides },
    );
    console.log(JSON.stringify(answer));
    return 0;
  } catch (e) {
    const reason = e?.refusal ? e.message : `it could not be decided (${firstLine(e)})`;
    console.log(JSON.stringify({ ok: false, reason }));
    return 3;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
