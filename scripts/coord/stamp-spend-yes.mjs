#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { planIdOf } from './claim-plan-lib.mjs';
import { resolveMain } from './coord-git.mjs';
import { readOperatorSpendCeilingUsd } from './drain-run.mjs';
import { isCalendarDate } from './exec-model-default-lib.mjs';
import { parseFlags } from './parse-flags.mjs';
import { lsPlans, resolvePlanRel } from './move-plan.mjs';
import { operatorEvidence } from './operator-evidence.mjs';
import {
  isPaidAiKeyTool,
  parsePaidAiKeyNames,
  parsePaidAiKeyUntil,
  PAID_AI_KEY_SCOPE_RX,
  paidAiKeyLines,
  readPaidAiKeyYes,
  readPlainAmount,
  withPaidAiKeyYes,
  withPaidRunYes,
  withSpendYes,
} from './plan-cost-banner.mjs';
import { planStoreWrite, readPlanSnapshot } from './plan-store-ref.mjs';
import { isCloudSession } from './session-env.mjs';
import { stampFrontmatterAxis } from './stamp-lib.mjs';
import { ioFromReader } from './tree-io.mjs';

// Three forms, never two at once. Without an amount: the yes for a plan's forecast above the ceiling (spendYes*). With
// --paid-run-usd or --paid-run-sek (plan 8838): the operator's yes for all paid runs of the plan
// together from that day on, and nothing else. A new one replaces the old one whole. A cloud session
// may not record it, so a run cannot raise its own limit. With --paid-key (plan 8995): the operator's
// yes for a paid AI key, for one tool and either one run or until a time they named. It is recorded
// only with proof that the operator asked (operator-evidence.mjs), a new one replaces the old one
// whole, and --revoke-paid-key takes it away in any lane. paid-ai-key.mjs decides with it.
const USAGE =
  'stamp-spend-yes.mjs <id|basename> --on <YYYY-MM-DD> [--paid-run-usd <n>] [--paid-run-sek <n>] [--dry]\n' +
  '       stamp-spend-yes.mjs <id|basename> --paid-key <vendor:ENV_NAME,…> --tool "<path> [subcommand]" ' +
  '(--run <args:…> | --until <YYYY-MM-DDTHH:MM[Zone]>) [--said "<the operator\'s words>"] [--dry]\n' +
  '       stamp-spend-yes.mjs <id|basename> --revoke-paid-key [--dry]';
const KEY_FLAGS = ['paid-key', 'tool', 'run', 'until', 'said', 'revoke-paid-key'];
const AMOUNT_FLAGS = ['on', 'paid-run-usd', 'paid-run-sek'];

/** The grant as asked for, without its id, time and source. Throws on anything unclear. */
function readKeyRequest(flags) {
  const names = parsePaidAiKeyNames(flags['paid-key']);
  if (!names)
    throw new Error(
      '--paid-key takes vendor:ENV_NAME, such as anthropic:ANTHROPIC_API_KEY_HOME; the name says the vendor and that it is a key',
    );
  if (!isPaidAiKeyTool(flags.tool))
    throw new Error('--tool takes the path of the tool in the repository, and its subcommand');
  if ('run' in flags === 'until' in flags)
    throw new Error('give --run or --until, not both: the yes is for one run or for a named time');
  if ('run' in flags && !PAID_AI_KEY_SCOPE_RX.test(flags.run))
    throw new Error('--run takes the args:… word that the tool prints when it refuses');
  const until = 'until' in flags ? parsePaidAiKeyUntil(flags.until) : null;
  if (until && !(Date.parse(until.utc) > Date.now()))
    throw new Error(`--until ${flags.until} has already passed`);
  return { names, tool: flags.tool, run: flags.run ?? null, until };
}

async function stampPaidKeyYes({ idOrName, flags, evidence }) {
  let request;
  let source;
  try {
    request = readKeyRequest(flags);
    source = await evidence({ said: flags.said, plan: idOrName, names: request.names });
  } catch (e) {
    console.error('stamp-spend-yes:', e.message);
    return 2;
  }
  const on = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const random = randomBytes(8).toString('hex');
  const scope = request.run ?? `until ${request.until.text}`;
  const what = `${request.names.join(' and ')} in ${request.tool}, ${scope}`;
  try {
    const result = await stampFrontmatterAxis({
      tool: 'stamp-spend-yes',
      idOrName,
      dry: flags.dry,
      mutateBody: (body, { basename }) => {
        const id = `${Number(planIdOf(basename))}-${random}`;
        const next = withPaidAiKeyYes(body, { id, on, source, ...request });
        const { problem } = readPaidAiKeyYes(next);
        if (problem) throw Object.assign(new Error(problem), { fatal: true });
        return next;
      },
      commitSubject: ({ basename }) => `docs(plans): stamp ${basename} paid AI key yes`,
      dryPreview: () => [`[dry] record the paid AI key yes: ${what}`, `[dry] said by: ${source}`],
    });
    if (!result.dry)
      console.log(`stamp-spend-yes: recorded a paid AI key yes on ${result.basename}: ${what}`);
    return 0;
  } catch (e) {
    console.error('stamp-spend-yes:', e.message);
    return e.fatal ? 2 : 1;
  }
}

// Taking a permission away is safe from any session and in any lane, and must reach a run at once, so
// it does not go through the stamp that refuses a plan in progress.
function revokePaidKeyYes({ idOrName, dry }) {
  const without = (io) => {
    const rel = resolvePlanRel(lsPlans(io), idOrName);
    const body = io.read(rel);
    if (!paidAiKeyLines(body)) throw new Error(`${rel} carries no paid AI key yes`);
    return { rel, body: withPaidAiKeyYes(body, null) };
  };
  try {
    const mainDir = resolveMain();
    const { rel } = without(readPlanSnapshot(mainDir).io);
    if (dry) {
      console.log(`[dry] revoke the paid AI key yes on ${rel}`);
      return 0;
    }
    planStoreWrite(mainDir, {
      tool: 'stamp-spend-yes',
      message: `docs(plans): revoke ${rel.split('/').pop()} paid AI key yes`,
      mutate: (reader) => {
        const fresh = without(reader.io ?? ioFromReader(reader));
        return { [fresh.rel]: fresh.body };
      },
    });
    console.log(`stamp-spend-yes: revoked the paid AI key yes on ${rel}`);
    return 0;
  } catch (e) {
    console.error('stamp-spend-yes:', e.message);
    return 1;
  }
}

async function stampPaidRunYes({ idOrName, dry, yes }) {
  if (isCloudSession()) {
    console.error(
      "stamp-spend-yes: the yes for paid runs is recorded in a session on the operator's computer, never in a cloud session",
    );
    return 2;
  }
  const amounts = [yes.usd && `$${yes.usd}`, yes.sek && `SEK ${yes.sek}`]
    .filter(Boolean)
    .join(' and ');
  try {
    const result = await stampFrontmatterAxis({
      tool: 'stamp-spend-yes',
      idOrName,
      dry,
      mutateBody: (body) => withPaidRunYes(body, yes),
      commitSubject: ({ basename }) =>
        `docs(plans): stamp ${basename} paid runs yes ${amounts} from ${yes.on}`,
      dryPreview: () => [`[dry] set the paid runs yes: ${amounts} from ${yes.on}`],
    });
    if (!result.dry)
      console.log(
        `stamp-spend-yes: recorded a yes of ${amounts} for all paid runs of ${result.basename} from ${yes.on}`,
      );
    return 0;
  } catch (e) {
    console.error('stamp-spend-yes:', e.message);
    return e.fatal ? 2 : 1;
  }
}

export async function main(argv = process.argv.slice(2), { evidence = operatorEvidence } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`usage: ${USAGE}`);
    return 0;
  }

  let parsed;
  try {
    parsed = parseFlags(argv, {
      label: 'stamp-spend-yes',
      boolean: ['dry', 'revoke-paid-key'],
      value: [...AMOUNT_FLAGS, 'paid-key', 'tool', 'run', 'until', 'said'],
      strict: {
        positionals: { min: 1, max: 1 },
        usage: USAGE,
        requireValues: true,
        refuseFlagValues: true,
      },
    });
    const given = (names) => names.filter((name) => name in parsed.flags);
    if (given(KEY_FLAGS).length) {
      if (given(AMOUNT_FLAGS).length)
        throw new Error('a yes for an amount and a yes for a paid key are two separate commands');
      const [idOrName] = parsed.positionals;
      if (!parsed.flags['revoke-paid-key'])
        return await stampPaidKeyYes({ idOrName, flags: parsed.flags, evidence });
      if (given(KEY_FLAGS).length > 1) throw new Error('--revoke-paid-key takes only --dry');
      return revokePaidKeyYes({ idOrName, dry: parsed.flags.dry });
    }
    const on = parsed.flags.on;
    if (!isCalendarDate(on) || on > new Date().toISOString().slice(0, 10))
      throw new Error('--on requires a real calendar date (YYYY-MM-DD) no later than today UTC');
    for (const flag of ['paid-run-usd', 'paid-run-sek'])
      if (flag in parsed.flags && readPlainAmount(parsed.flags[flag]) === null)
        throw new Error(
          `--${flag} takes a plain amount above zero with at most two decimals, such as 45 or 45.39`,
        );
  } catch (e) {
    console.error('stamp-spend-yes:', e.message);
    return 2;
  }

  const [idOrName] = parsed.positionals;
  const { on, dry } = parsed.flags;
  const yes = { usd: parsed.flags['paid-run-usd'], sek: parsed.flags['paid-run-sek'], on };
  if (yes.usd !== undefined || yes.sek !== undefined)
    return stampPaidRunYes({ idOrName, dry, yes });
  const apply = (body, { mainDir }) =>
    withSpendYes(body, { ceilingUsd: readOperatorSpendCeilingUsd(mainDir), on });
  const uncoveredError = 'the forecast has no uncovered spend above the ceiling';
  let preview;
  try {
    const result = await stampFrontmatterAxis({
      tool: 'stamp-spend-yes',
      idOrName,
      dry,
      preflight: (body, ctx) => {
        if (preview) return;
        preview = apply(body, ctx);
        if (!preview.stamped.length) throw new Error(uncoveredError);
      },
      mutateBody: (body, ctx) => {
        const stamp = apply(body, ctx);
        if (!stamp.stamped.length) throw Object.assign(new Error(uncoveredError), { fatal: true });
        return stamp.content;
      },
      commitSubject: ({ basename }) => `docs(plans): stamp ${basename} spend yes from ${on}`,
      dryPreview: () =>
        preview.stamped
          .map((axis) => {
            const key = axis === 'cash' ? 'spendYesCash' : 'spendYesClaude';
            return `[dry] set ${key}: ${readFrontmatterScalar(preview.content, key)}`;
          })
          .concat(`[dry] set spendYesOn: ${on}`),
    });
    if (!result.dry)
      console.log(`stamp-spend-yes: recorded spend yes for ${result.basename} on ${on}`);
    return 0;
  } catch (e) {
    console.error('stamp-spend-yes:', e.message);
    return e.fatal ? 2 : 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main();
}
