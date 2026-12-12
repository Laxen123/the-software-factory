#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { readFrontmatterScalar } from './build-index-lib.mjs';
import { readOperatorSpendCeilingUsd } from './drain-run.mjs';
import { isCalendarDate } from './exec-model-default-lib.mjs';
import { parseFlags } from './parse-flags.mjs';
import { withSpendYes } from './plan-cost-banner.mjs';
import { stampFrontmatterAxis } from './stamp-lib.mjs';

const USAGE = 'stamp-spend-yes.mjs <id|basename> --on <YYYY-MM-DD> [--dry]';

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
      value: ['on'],
      strict: { positionals: { min: 1, max: 1 }, usage: USAGE },
    });
    const on = parsed.flags.on;
    if (!isCalendarDate(on) || on > new Date().toISOString().slice(0, 10))
      throw new Error('--on requires a real calendar date (YYYY-MM-DD) no later than today UTC');
  } catch (e) {
    console.error('stamp-spend-yes:', e.message);
    return 2;
  }

  const [idOrName] = parsed.positionals;
  const { on, dry } = parsed.flags;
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
