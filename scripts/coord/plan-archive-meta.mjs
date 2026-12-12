// Archive provenance belongs to the plan record; the historical ledger is frozen.
import { upsertFrontmatterKey, removeFrontmatterKey } from './build-index-lib.mjs';

export function stampArchiveMetadata(content, fields = {}) {
  let next = content;
  // plan 6442: `foldedInto` names the plan this one was folded into (move-plan --folded-into).
  for (const key of ['archivedAt', 'mergedSha', 'archiveNote', 'foldedInto']) {
    if (fields[key] === undefined) continue;
    next =
      fields[key] === null
        ? removeFrontmatterKey(next, key)
        : upsertFrontmatterKey(next, key, JSON.stringify(String(fields[key])));
  }
  return next;
}
