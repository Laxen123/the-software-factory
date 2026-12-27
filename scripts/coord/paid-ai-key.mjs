#!/usr/bin/env node
// scripts/coord/paid-ai-key.mjs — may this run use a paid AI key? The one decision (plan 8995).
//
// The rule (CLAUDE.md § Ownership and approvals): a paid AI key is used only when the operator asked
// for it, for that run or for a time they named. `stamp-spend-yes.mjs --paid-key` records that yes on
// the plan (the `paidAiKeyYes*` fields, read and written in plan-cost-banner.mjs). This module reads it
// fresh from origin and answers. It never sees a key: a request names the vendor and the environment
// variable, and no answer, receipt or refusal carries a value.
//
//   node scripts/coord/paid-ai-key.mjs start  --plan <id> --tool "<path> [sub]" --scope args:<hex> --keys <vendor:NAME,…> [--continues]
//   node scripts/coord/paid-ai-key.mjs check  --plan <id> --run <run> --keys <vendor:NAME,…>
//   node scripts/coord/paid-ai-key.mjs finish --plan <id> --run <run>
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
import { resolveMain } from './coord-git.mjs';
import { parseFlags } from './parse-flags.mjs';
import {
  isPaidAiKeyTool,
  parsePaidAiKeyNames,
  PAID_AI_KEY_SCOPE_RX,
  readPaidAiKeyYes,
} from './plan-cost-banner.mjs';
import { planStoreWrite, readPlanSnapshot } from './plan-store-ref.mjs';

export const TOKEN_ENV = 'VETAPP_PAID_AI_KEY_TOKEN';
const NOT_A_KEY_NAME =
  'the key is not named as vendor:ENV_NAME, such as anthropic:ANTHROPIC_API_KEY_HOME (the name says the vendor and that it is a key)';
const START_PREFIX = 'paid-ai-key:';
const END_PREFIX = 'paid-ai-key-end:';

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

/** The plan's grant if it covers `request` at `now`; every other case is a refusal. */
export function judgeGrant({ text, lane }, { planId, tool, scope, names }, now) {
  if ([ARCHIVE_FOLDER, PARKED_FOLDER].includes(lane)) no(`plan ${planId} is closed or parked`);
  const { grant, problem } = readPaidAiKeyYes(text);
  if (problem) no(`the paid key approval on plan ${planId} is not readable: ${problem}`);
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

const answerOf = (run, grant, continued) => ({
  ok: true,
  run,
  grant: grant.id,
  until: grant.until?.utc ?? null,
  continued,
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
  const grant = judgeGrant(plan, request, deps.now());
  const unclaimed = UNCLAIMED_START_TOOLS.includes(tool);
  requireClaim(plan.lane, holder, planId, unclaimed);

  const receipts = snapshot.manifest?.receipts ?? {};
  // A run of this grant that this caller already owns and has not finished goes on, but only for a
  // tool that says it keeps the state of an unfinished run: any other would ask everything again.
  const mine = Object.entries(receipts).find(
    ([key, record]) =>
      asked.continues === true &&
      key.startsWith(START_PREFIX) &&
      record?.grant === grant.id &&
      record.scope === scope &&
      !receipts[`${END_PREFIX}${key.slice(START_PREFIX.length)}`] &&
      ownsRun(record, { token, holder }),
  );
  if (mine) {
    const [key, record] = mine;
    if (record.keys.join() !== names.join()) no('the run was started with other keys');
    return answerOf(key.slice(START_PREFIX.length), grant, true);
  }

  const run = grant.run !== null ? grant.id : `${grant.id}.${randomBytes(6).toString('hex')}`;
  const key = `${START_PREFIX}${run}`;
  if (receipts[key])
    no(
      receipts[`${END_PREFIX}${run}`]
        ? 'the paid key approval was for one run, and that run is finished'
        : 'the paid key approval was for one run, and another process has used it',
    );
  const value = {
    grant: grant.id,
    plan: planId,
    tool,
    scope,
    keys: names,
    token: sha(token),
    holder,
    at: new Date(deps.now()).toISOString(),
  };
  try {
    deps.publish(mainDir, {
      tool: 'paid-ai-key',
      message: `chore(paid-ai-key): plan ${planId} starts a run on approval ${grant.id}`,
      receipt: { key, value },
      initialSnapshot: snapshot,
      refresh: false,
      mutate(reader) {
        // Every attempt judges the tip it builds on: a revocation published first wins.
        const tip = reader.tip ?? reader.sha;
        const fresh =
          tip === snapshot.sha
            ? snapshot
            : deps.readSnapshot(mainDir, { plansSha: tip, fetch: false });
        const again = readPlanOf(fresh, planId);
        requireClaim(again.lane, holder, planId, unclaimed);
        if (judgeGrant(again, request, deps.now()).id !== grant.id)
          no('the paid key approval was replaced while the run was starting');
        return {};
      },
    });
  } catch (e) {
    if (e?.refusal) throw e;
    if (e?.code === 'receipt-conflict')
      no('the paid key approval was for one run, and another process has used it');
    no(`the start could not be recorded, so the approval counts as used (${firstLine(e)})`);
  }
  return answerOf(run, grant, false);
}

/** The recorded run, if this caller owns it. */
function ownRun(asked, snapshot, holder, token) {
  const run = String(asked.run ?? '');
  if (!/^[1-9]\d*-[0-9a-f]{16}(\.[0-9a-f]{12})?$/.test(run)) no('the run is not named');
  const receipts = snapshot.manifest?.receipts ?? {};
  const record = receipts[`${START_PREFIX}${run}`];
  if (!record || record.plan !== String(asked.plan)) no('there is no such run on this plan');
  if (!ownsRun(record, { token, holder })) no('the run belongs to another process');
  return { run, record, ended: Boolean(receipts[`${END_PREFIX}${run}`]) };
}

/** May this run make its next call? The grant, the time, the claim and the run are all read again. */
export function checkRun(asked, { token, ...overrides } = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const planId = String(asked.plan ?? '');
  const names = parsePaidAiKeyNames(asked.keys);
  if (!names) no(NOT_A_KEY_NAME);
  const { snapshot, holder, held } = readNow(planId, deps);
  const plan = readPlanOf(snapshot, planId);
  const { run, record, ended } = ownRun(asked, snapshot, holder, token);
  if (ended) no('the run is finished');
  if (names.some((name) => !record.keys.includes(name))) no('the run was started without that key');
  // The API worker launcher (no holder in its record) moves the plan to in-progress/ itself, and the
  // claim is taken by the worker it is about to start. Until someone holds it, the token is enough.
  const beforeWorker = record.holder === null && !held && plan.lane === IN_PROGRESS_FOLDER;
  if (!beforeWorker) requireClaim(plan.lane, holder, planId, record.holder === null);
  const grant = judgeGrant(
    plan,
    { planId, tool: record.tool, scope: record.scope, names },
    deps.now(),
  );
  if (grant.id !== record.grant) no('the paid key approval of this run was replaced');
  return answerOf(run, grant, true);
}

/** Close a run: nothing continues it afterwards. Asking twice is fine. */
export function finishRun(asked, { token, ...overrides } = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const { mainDir, snapshot, holder } = readNow(String(asked.plan ?? ''), deps);
  if (snapshot.source !== 'plans') no('the plan store cannot be read from origin');
  const { run, record, ended } = ownRun(asked, snapshot, holder, token);
  if (!ended) {
    try {
      deps.publish(mainDir, {
        tool: 'paid-ai-key',
        message: `chore(paid-ai-key): plan ${record.plan} finished run ${run}`,
        receipt: { key: `${END_PREFIX}${run}`, value: { start: sha(JSON.stringify(record)) } },
        initialSnapshot: snapshot,
        refresh: false,
        mutate: () => ({}),
      });
    } catch (e) {
      no(`the end of the run could not be recorded (${firstLine(e)})`);
    }
  }
  return { ok: true, run, finished: true };
}

const USAGE =
  'paid-ai-key.mjs start --plan <id> --tool <path [sub]> --scope args:<hex> --keys <vendor:NAME,…> [--continues] | ' +
  'check --plan <id> --run <run> --keys <vendor:NAME,…> | finish --plan <id> --run <run>';
const COMMANDS = Object.freeze({ start: startRun, check: checkRun, finish: finishRun });

export function main(argv = process.argv.slice(2), { env = process.env, ...overrides } = {}) {
  let cmd;
  let flags;
  try {
    ({ cmd, flags } = parseFlags(argv, {
      label: 'paid-ai-key',
      subcommand: true,
      value: ['plan', 'tool', 'scope', 'keys', 'run'],
      boolean: ['continues'],
      strict: { usage: USAGE, requireValues: true, positionals: { min: 0, max: 0 } },
    }));
    if (!Object.hasOwn(COMMANDS, cmd ?? '')) throw new Error(`usage: ${USAGE}`);
  } catch (e) {
    console.error(firstLine(e));
    return 2;
  }
  try {
    console.log(JSON.stringify(COMMANDS[cmd](flags, { token: env[TOKEN_ENV], ...overrides })));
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
