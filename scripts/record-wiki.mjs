#!/usr/bin/env node
// Record the wiki decision on coord/reviews, keyed by source, seed and wiki-subject content.
import { fileURLToPath } from 'node:url';
import { MARKER_FAMILIES } from './coord/review-markers.mjs';
import { runRecordMain } from './coord/record-marker-cli.mjs';

export const DESC = {
  tool: 'record-wiki',
  scope: 'wiki',
  family: MARKER_FAMILIES.wiki,
  nothingHint: 'decide + record first',
  detailRequired: (decision, detail) =>
    decision === 'SKIP' && !detail
      ? 'record-wiki: SKIP requires a reason (recorded visibly so the checkpoint keeps its teeth): ' +
        'node scripts/record-wiki.mjs SKIP "why this plan taught the wiki nothing durable"'
      : null,
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exit(runRecordMain(DESC, process.argv.slice(2)));
  } catch (e) {
    console.error('record-wiki:', e.message);
    process.exit(1);
  }
}
