#!/usr/bin/env node
// scripts/coord/stamp-lane.mjs  (plan 3967 T1)
//
// Stamp a plan's `lane:` frontmatter — the opt-in review-round fastlane
// (docs/coord/review.md § Stopping rule): a `lane: fast` plan's review-round cap
// is 1 (round 1 only; the second launch is denied by scripts/hooks/review-round-cap-guard.mjs),
// with every non-must-fix finding left open at that cap parked into ONE follow-up plan by
// scripts/project/park-review-findings.mjs rather than fixed in a second round.
//
// This is the ONE way the stamp is set: there is no `edit-plan.mjs --set` and none is added
// (plan 3967's spec-pass corrected an earlier draft that assumed one existed). Only the operator
// — or a board-pass acting on the operator's per-plan go — should reach for this tool.
// This operator-set opt-in is never the default; docs/coord/plan-lanes.md describes the
// separate executor and plan-folder lanes.
//
// Cloned from scripts/stamp-evidence.mjs (the leaner of the two stamp-<axis> patterns: one
// frontmatter key, no body banner, no filename-rename segment, no second axis) — same
// parseFlags (parse-flags.mjs) + stampFrontmatterAxis (stamp-lib.mjs) spine. The ONE
// difference from every existing stamp-<axis> tool: a SECOND verb, `clear`, which REMOVES the
// key rather than writing a value — `lane:` has no "explicit default" spelling (mirroring
// LANE_FAST's own header comment in read-plan-stamps.mjs: a second spelling for "no stamp" would
// only invite disagreement with it), so undoing the stamp means deleting the line, not writing
// one.
//
// Usage:
//   node scripts/coord/stamp-lane.mjs <id|basename> fast|clear [--dry]
//   e.g.  node scripts/coord/stamp-lane.mjs 3967 fast
//         node scripts/coord/stamp-lane.mjs 3967 clear --dry
//
// Like every other stamp-<axis> tool, this REFUSES `in-progress/` and `archive/` targets
// (assertStampableStatus, via the shared stamp-lib spine) — a stamp lands only on a plan still
// resting in a stampable folder. `--dry` previews without mutating anything.

import { fileURLToPath } from 'node:url';
import { parseFlags } from './parse-flags.mjs';
import { upsertFrontmatterKey, frontmatterEnd, escapeRegex } from './build-index-lib.mjs';
import { stampFrontmatterAxis } from './stamp-lib.mjs';
import { LANE_FAST } from './read-plan-stamps.mjs';

// `clear` is a VERB (remove the key), not a stampable lane value — kept in the same closed
// vocabulary as `fast` so the strict grammar and USAGE need no second list, but `upsertFrontmatterKey`
// vs `removeFrontmatterKey` below branch on it explicitly rather than ever writing `lane: clear`.
export const LANE_TARGETS = [LANE_FAST, 'clear'];

// The `clear` half `upsertFrontmatterKey` has no verb for: strip the `key:` line out of the
// leading frontmatter block entirely, preserving every sibling key and the block's own EOL
// convention. A body with no frontmatter block at all (nothing to clear) is returned unchanged —
// clearing an absent stamp is a legitimate no-op, not a refusal.
export function removeFrontmatterKey(content, key) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const end = frontmatterEnd(lines);
  if (end === -1) return content;
  const rxKey = new RegExp(`^${escapeRegex(key)}:`);
  const kept = lines.filter((line, i) => !(i > 0 && i < end && rxKey.test(line)));
  return kept.join(eol);
}

const USAGE = `usage: stamp-lane.mjs <id|basename> <${LANE_TARGETS.join('|')}> [--dry]`;

async function run() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  let parsed;
  try {
    parsed = parseFlags(rawArgs, {
      label: 'stamp-lane',
      boolean: ['dry'],
      strict: {
        positionals: { min: 2, max: 2, choices: { 1: LANE_TARGETS } },
        usage: USAGE.replace(/^usage: /, ''),
      },
    });
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const [idOrName, target] = parsed.positionals;
  const dry = parsed.flags.dry === true;

  const clearing = target === 'clear';
  const result = await stampFrontmatterAxis({
    tool: 'stamp-lane',
    idOrName,
    dry,
    mutateBody: (body) =>
      clearing ? removeFrontmatterKey(body, 'lane') : upsertFrontmatterKey(body, 'lane', target),
    commitSubject: ({ basename }) =>
      clearing
        ? `docs(plans): stamp ${basename} lane: clear`
        : `docs(plans): stamp ${basename} lane: ${target}`,
    dryPreview: () => [clearing ? '[dry] clear lane' : `[dry] set lane: ${target}`],
  });

  if (result.dry) {
    console.log(
      clearing
        ? `stamp-lane: [dry] ${result.basename} → lane cleared (no changes made)`
        : `stamp-lane: [dry] ${result.basename} → lane: ${target} (no changes made)`,
    );
  } else {
    console.log(
      clearing
        ? `stamp-lane: ${result.basename} → lane cleared — committed + pushed${result.stampSha ? ` ${result.stampSha.slice(0, 11)}` : ''}`
        : `stamp-lane: ${result.basename} → lane: ${target} — committed + pushed${result.stampSha ? ` ${result.stampSha.slice(0, 11)}` : ''}`,
    );
  }
  return 0;
}

// Exit contract (old CLI guard, kept inside the exported entry so the path-compat shim behaves
// identically): the code `run` returns, or 2 on a fatal error and 1 on any other throw.
export async function main() {
  try {
    return await run();
  } catch (e) {
    console.error('stamp-lane:', e.message);
    return e.fatal ? 2 : 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((c) => process.exit(c));
}
