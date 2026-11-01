#!/usr/bin/env node
// scripts/stamp-evidence.mjs  (plan 2943)
//
// Stamp a plan's `evidence:` frontmatter class — the second enforcement seam of the
// operator-adopted evidence floor (2026-08-06, docs/coord/plan-lanes.md § The evidence
// floor): a NEW plan may be minted as its own vehicle only when its wrongness was OBSERVED
// (wave output, the live site, a measured corpus/staged-rows run) or operator-commissioned;
// a LATENT finding (review/audit/code-reading "could go wrong", nothing observed wrong)
// folds to a line instead. `evidence:` is the durable record of which class a given plan
// carries, so `move-plan <id> ready` can refuse promoting a `latent` product-family plan
// (see move-plan.mjs's `assertEvidenceFloorOk`) instead of relying on prose discipline alone
// (the plan-2864 lesson: prose does not bind).
//
// Mirrors scripts/stamp-cloud-exec.mjs (the plan-1781 pattern — frontmatter merge +
// coordWrite, atomic snapshot/commit/push/rollback via the shared stamp-lib.mjs spine) but is
// deliberately the LEANER of the two: `evidence` has no body banner, no filename-rename
// segment (unlike `stamp-exec-model`'s FABLE- mirror), no second axis (unlike `cloudEnv`),
// and no INDEX regen (evidence does not feed the INDEX bullet, same as cloudExec). Do NOT
// extend `stamp-exec-model.mjs` — its FABLE- filename-segment rename machinery is entangled
// with `execModel` alone and has nothing to do with this axis.
//
// Usage:
//   node scripts/stamp-evidence.mjs <id|basename> <value> [--dry]
//   e.g.  node scripts/stamp-evidence.mjs 2943 observed-wave
//         node scripts/stamp-evidence.mjs 2943 latent --dry
//
// Valid values (docs/coord/plan-lanes.md § The evidence floor):
//   observed-wave      — surfaced in daily-wave output
//   observed-live       — surfaced on the live site
//   observed-measured   — surfaced by a measured corpus/staged-rows run
//   operator            — operator-commissioned or operator-reported
//   latent              — review/audit/code-reading "could go wrong"; nothing observed wrong
//
// A MISSING `evidence:` key is never a refusal anywhere downstream (forward-only stamping,
// the grandfathered-pool precedent `loop:`/`bulkShaped:` already set) — this tool only ever
// WRITES a value, it never validates the absence of one.
//
// Like stamp-cloud-exec, this REFUSES `in-progress/` and `archive/` targets
// (assertStampableStatus, via the shared stamp-lib spine) — a stamp lands only on a plan
// still resting in a stampable folder. `--dry` previews without mutating anything.

import { fileURLToPath } from 'node:url';
import { parseFlags } from './parse-flags.mjs';
import { upsertFrontmatterKey } from './build-index-lib.mjs';
import { stampFrontmatterAxis } from './stamp-lib.mjs';

// The five-value evidence-floor vocabulary (docs/coord/plan-lanes.md § The evidence
// floor). Order-preserved for usage/error messages — no ranking semantics, unlike
// stamp-cloud-exec's CLOUD_ENV_RUNGS ladder.
export const VALID_EVIDENCE = [
  'observed-wave',
  'observed-live',
  'observed-measured',
  'operator',
  'latent',
];

const USAGE = `usage: stamp-evidence.mjs <id|basename> <${VALID_EVIDENCE.join('|')}> [--dry]`;

async function run(argv) {
  const rawArgs = argv;
  if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  let parsed;
  try {
    parsed = parseFlags(rawArgs, {
      label: 'stamp-evidence',
      boolean: ['dry'],
      strict: {
        positionals: { min: 2, max: 2, choices: { 1: VALID_EVIDENCE } },
        usage: USAGE.replace(/^usage: /, ''),
      },
    });
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const [idOrName, target] = parsed.positionals;
  const dry = parsed.flags.dry === true;

  const result = await stampFrontmatterAxis({
    tool: 'stamp-evidence',
    idOrName,
    dry,
    mutateBody: (body) => upsertFrontmatterKey(body, 'evidence', target),
    commitSubject: ({ basename }) => `docs(plans): stamp ${basename} evidence: ${target}`,
    dryPreview: () => [`[dry] set evidence: ${target}`],
  });

  if (result.dry)
    console.log(`stamp-evidence: [dry] ${result.basename} → evidence: ${target} (no changes made)`);
  else
    console.log(
      `stamp-evidence: ${result.basename} → evidence: ${target} — committed + pushed${result.stampSha ? ` ${result.stampSha.slice(0, 11)}` : ''}`,
    );
  return 0;
}

// The CLI entry. Owns the exit contract (return 0/2, a fatal error exits 2 and any other error
// exits 1) so a run through the root path-compat shim behaves exactly as a direct run.
export async function main(argv = process.argv.slice(2)) {
  try {
    return await run(argv);
  } catch (e) {
    console.error('stamp-evidence:', e.message);
    return e.fatal ? 2 : 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(await main());
}
