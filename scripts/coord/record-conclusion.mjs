#!/usr/bin/env node
// Record the refuter verdict and detail on coord/reviews, keyed by reviewable content.
import { fileURLToPath } from 'node:url';
// plan 3959 T2: MARKER_FAMILIES moved to scripts/coord/review-markers.mjs.
import { MARKER_FAMILIES } from './review-markers.mjs';
import { runRecordMain } from './record-marker-cli.mjs';

export const DESC = {
  tool: 'record-conclusion',
  scope: 'conclusion',
  family: MARKER_FAMILIES.conclusion,
  nothingHint: 'review + record first',
  // Unlike record-wiki (where only SKIP needs a reason), EVERY verdict carries the
  // missing-source / unanswered-question line — it is the artifact the gate exists
  // to produce, for UPHELD as much as the others ("what source could contradict this,
  // and what question does the evidence not answer").
  detailRequired: (_verdict, detail) =>
    detail
      ? null
      : 'record-conclusion: a detail line is required for every verdict — the missing-source / ' +
        'unanswered-question line the refuter produced, e.g.: node scripts/record-conclusion.mjs ' +
        'UPHELD "refuter checked bolagsverket + the premises\' new-tenant angle; no contradicting source found"',
};

export function main(argv) {
  return runRecordMain(DESC, argv);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error('record-conclusion:', e.message);
    process.exit(1);
  }
}
