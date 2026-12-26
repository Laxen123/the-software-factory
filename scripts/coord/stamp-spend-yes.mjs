#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { readOperatorSpendCeilingUsd } from './drain-run.mjs';
import { isCalendarDate } from './exec-model-default-lib.mjs';
import { parseFlags } from './parse-flags.mjs';
import { readPlainAmount, withPaidRunYes, withSpendYes } from './plan-cost-banner.mjs';
import { isCloudSession } from './session-env.mjs';
import { stampFrontmatterAxis } from './stamp-lib.mjs';

// Two forms. Without an amount: the yes for a plan's forecast above the ceiling (spendYes*). With
// --paid-run-usd or --paid-run-sek (plan 8838): the operator's yes for all paid runs of the plan
// together from that day on, and nothing else. A new one replaces the old one whole. A cloud session
// may not record it, so a run cannot raise its own limit.
const USAGE =
  'stamp-spend-yes.mjs <id|basename> --on <YYYY-MM-DD> [--paid-run-usd <n>] [--paid-run-sek <n>] [--dry]';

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

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`usage: ${USAGE}`);
    return 0;
  }

  let parsed;
  try {
    parsed = parseFlags(argv, {
      label: 'stamp-spend-yes',
      boolean: ['dry'],
      value: ['on', 'paid-run-usd', 'paid-run-sek'],
      strict: {
        positionals: { min: 1, max: 1 },
        usage: USAGE,
        requireValues: true,
        refuseFlagValues: true,
      },
    });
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
