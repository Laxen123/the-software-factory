#!/usr/bin/env node
// Manual retry/preview of the same parking operation used by both runner lanes.
import { fileURLToPath } from 'node:url';
import { resolveMain } from './coord-git.mjs';
import { readReviewRecord, reviewSubjectId } from './review-record-store.mjs';
import { finishReviewRound, slugForPlanId } from './review-diff-scope.mjs';

export async function park(planId, options = {}) {
  const mainDir = options.mainDir ?? resolveMain();
  let slug, record;
  try {
    slug =
      String(planId).startsWith('batch-') && reviewSubjectId(planId) === planId
        ? planId
        : (options.resolveSlugFn ?? slugForPlanId)(mainDir, planId);
    record = (options.readRecordFn ?? readReviewRecord)(mainDir, reviewSubjectId(slug)).record;
  } catch (e) {
    (options.error ?? console.error)(
      `park-review-findings: could not resolve plan ${planId}; could not read the review record: ${e.message}`,
    );
    return { code: 1 };
  }
  if (!record) {
    (options.log ?? console.log)('park-review-findings: no recorded review — nothing to park.');
    return { code: 0 };
  }
  const result = await finishReviewRound(
    mainDir,
    { slug },
    {
      writeRecordFn: () => ({ ok: true, record }),
      parkingOptions: { log: console.log, ...options, resolveSlugFn: () => slug },
      error: options.error ?? console.error,
    },
  );
  return result.parking;
}
export async function main(argv = process.argv.slice(2)) {
  let planId, repo;
  let invalid = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo') {
      repo = argv[++i];
      if (!repo || repo.startsWith('--')) invalid = true;
    } else if (argv[i] === '--dry') {
      // Preview only.
    } else if (!argv[i].startsWith('--') && !planId) planId = argv[i];
    else invalid = true;
  }
  if (!planId || invalid) {
    console.error('usage: node scripts/park-review-findings.mjs <planId> [--dry] [--repo <path>]');
    return 2;
  }
  return (await park(planId, { dry: argv.includes('--dry'), ...(repo ? { mainDir: repo } : {}) }))
    .code;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.error(e.message);
      process.exitCode = 1;
    },
  );
}
