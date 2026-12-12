#!/usr/bin/env node
// scripts/coord/stamp-plan-seedwrite.mjs — mirror each ACTIVE plan's authoritative
// SEED-WRITE banner into a generated `seedWrite: true|false` frontmatter key, so
// docs/superpowers/plans/_dashboard.base (Obsidian Bases) can render a 🟥/🟩 column.
// Bases columns only on frontmatter / file-metadata / formulas — it cannot read the
// body banner where seed-write actually lives, hence this mirror (plan 1005).
//
// SINGLE SOURCE OF TRUTH stays the BODY banner: the value is derived via
// build-index-lib's `readSeedMarker` (the SAME parser docs/INDEX.md uses, plan 362),
// and written as a MIRROR. Re-run this after a plan's SEED-WRITE banner changes; the
// frontmatter is generated, never hand-authored.
//
// New plans show a
// blank seed-write cell until the next stamp run (no author-time auto-fill) — a deliberate
// tradeoff; `--check` lets you spot drift on demand.
//
// SCOPE: the active status folders only (in-progress, ready, pending-approval, waiting-*) —
// i.e. ACTIVE_STATUSES below, which plan 1447 derives as ALL_PLAN_FOLDERS minus the two frozen
// lanes. archive/ and parked/ are excluded — an archived/parked plan's seed-write is historical
// and the board's archive tab is a glance, not a coordination surface. Paths come from
// `git ls-files` (TRACKED only), so an untracked/foreign plan a parallel session dropped in
// never gets written or gates a run.
//
// Usage:
//   node scripts/coord/stamp-plan-seedwrite.mjs           # apply: write the changed plans
//   node scripts/coord/stamp-plan-seedwrite.mjs --check    # report GENUINE drift (banner≠mirror);
//                                                     # merely-unstamped plans are info, not a failure
//   node scripts/coord/stamp-plan-seedwrite.mjs --help     # usage, exit 0 (writes nothing)
// Any other flag or argument prints the error and usage and exits 2 before anything is read
// or written (plan 6874).
//
// Exit codes:  0 clean / stamped / only-unstamped · 1 genuine drift in --check · 2 error.

import { currentPlanIo, planStoreWrite } from './plan-store-ref.mjs';
import { parseFlags } from './parse-flags.mjs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoRootFrom } from './scripts-anchor.mjs';
import {
  readSeedMarker,
  readFrontmatterKey,
  frontmatterEnd,
  upsertFrontmatterKey as sharedUpsertFrontmatterKey,
  ALL_PLAN_FOLDERS,
  ARCHIVE_FOLDER,
  PARKED_FOLDER,
} from './build-index-lib.mjs';

const REPO_ROOT = repoRootFrom(dirname(fileURLToPath(import.meta.url)));

// Derived from build-index-lib's ALL_PLAN_FOLDERS (plan 1447) as "every folder minus the
// two FROZEN ones" — never hand-list folder names here again; add a folder to
// STATUS_ORDER/ALL_PLAN_FOLDERS there and this site picks it up automatically. `archive`
// stays out (an archived plan's seed-write is historical, per the file-header SCOPE note).
// `pending-approval` is now INCLUDED (decision front-loaded by plan 1447, superseding the
// prior hand-list's pre-existing exclusion): a spec-pass banner correction on a plan resting
// in pending-approval/ must re-sync the mirror immediately, not wait until the plan routes
// out. Only `parked` stays excluded alongside `archive` — both are frozen lanes.
export const ACTIVE_STATUSES = ALL_PLAN_FOLDERS.filter(
  (s) => s !== ARCHIVE_FOLDER && s !== PARKED_FOLDER,
);
// Exported (plan 1447) so a test can assert the git ls-files glob a pending-approval plan's
// mirror re-sync depends on — without exercising the impure git call itself.
export const ACTIVE_GLOBS = ACTIVE_STATUSES.map((s) => `docs/superpowers/plans/${s}/*.md`);

// --- pure -------------------------------------------------------------------

// The body-derived seed-write boolean (true = 🟥, mutates seed). Reuses the
// authoritative banner parser so this mirror can never disagree with INDEX.md.
export function seedWriteBool(content) {
  return readSeedMarker(content) === '🟥';
}

// Upsert a single-line frontmatter scalar into the leading `---`…`---` block.
// Returns { content, changed, noFrontmatter }. Idempotent: if the key already holds
// the desired value, changed=false. A plan with NO frontmatter is left untouched
// (noFrontmatter=true) — we never fabricate a block (every real plan has `summary:`).
//
// plan 5364 (Finding 8): a justified exception to stampFrontmatterAxis (stamp-lib.mjs). That
// spine commits ONE plan atomically and refuses in-progress/ (assertStampableStatus); this tool
// is a corpus-wide drift check/fix whose scope INCLUDES in-progress/, so it keeps its own
// pure upsert and writes through its own loop.
//
// Thin wrapper (plan 1328) over the shared build-index-lib upsertFrontmatterKey —
// this file's own fence-scan/escape/merge logic was the FIFTH copy of the same
// "merge a scalar into leading YAML frontmatter" transform the 1304 review found.
// The noFrontmatter check is done here (via the shared frontmatterEnd) so the
// shared helper is never asked to fabricate a block. frontmatterEnd's fence rule
// (a line that is EXACTLY `---` at column 0) is byte-for-byte this file's old
// local `isFence` — the leading-whitespace exclusion that keeps an indented
// `---` inside a block-scalar summary from being mistaken for the closing fence
// was folded INTO the shared helper (not dropped) during this refactor.
export const upsertFrontmatterKey = (content, key, value) => {
  const lines = content.split(/\r?\n/);
  if (frontmatterEnd(lines) === -1) return { content, changed: false, noFrontmatter: true };
  const out = sharedUpsertFrontmatterKey(content, key, value);
  return { content: out, changed: out !== content };
};

// Drift between the body-derived value and the current frontmatter mirror.
// { bannerVal: boolean, fmVal: string('true'|'false'|''), missing, drifted }.
export function seedWriteDrift(content) {
  const bannerVal = seedWriteBool(content);
  const fmVal = readFrontmatterKey(content, 'seedWrite'); // '' when the key is absent
  const missing = fmVal === '';
  const drifted = !missing && String(bannerVal) !== fmVal;
  return { bannerVal, fmVal, missing, drifted };
}

// --- io ---------------------------------------------------------------------

function activeEntries(io) {
  return io
    .list('docs/superpowers/plans', { recursive: true })
    .filter((rel) => rel.endsWith('.md') && ACTIVE_STATUSES.includes(rel.split('/').at(-2)))
    .map((path) => ({ path, content: io.read(path) }));
}

const USAGE = 'stamp-plan-seedwrite.mjs [--check]';

export function main(
  argv = process.argv.slice(2),
  { repoDir = REPO_ROOT, readIo = currentPlanIo, publish = planStoreWrite } = {},
) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`usage: ${USAGE}`);
    return 0;
  }
  let parsed;
  try {
    parsed = parseFlags(argv, {
      label: 'stamp-plan-seedwrite',
      boolean: ['check'],
      strict: { positionals: { min: 0, max: 0 }, usage: USAGE },
    });
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const check = parsed.flags.check === true;
  let entries;
  try {
    entries = check ? activeEntries(readIo(repoDir)) : [];
  } catch (e) {
    console.error('stamp-plan-seedwrite: could not list active plans:', e.message);
    return 2;
  }

  // drifted = key present but DISAGREES with the banner (a real error: someone changed
  // a SEED-WRITE banner without re-stamping). unstamped = key absent (expected for a
  // brand-new plan; NOT an error — the contained scope has no author-time auto-fill).
  let drifted = [];
  let unstamped = [];
  let skipped = [];
  const compute = (latest) => {
    entries = latest;
    drifted = [];
    unstamped = [];
    skipped = [];
    const changes = {};
    for (const e of entries) {
      const d = seedWriteDrift(e.content);
      if (!check && (d.drifted || d.missing)) {
        const res = upsertFrontmatterKey(e.content, 'seedWrite', String(d.bannerVal));
        if (res.noFrontmatter) {
          skipped.push(e.path);
          continue;
        }
        if (res.changed) changes[e.path] = res.content;
      }
      if (d.drifted) drifted.push(e.path);
      else if (d.missing) unstamped.push(e.path);
    }

    return changes;
  };
  try {
    if (check) compute(entries);
    else
      publish(repoDir, {
        tool: 'stamp-plan-seedwrite',
        message: 'docs(plans): stamp seedWrite frontmatter mirror',
        mutate: (reader) => compute(activeEntries(reader.io ?? reader)),
      });
  } catch (error) {
    console.error('stamp-plan-seedwrite:', error.message);
    return 2;
  }

  for (const p of skipped) console.warn(`  skip (no frontmatter): ${p}`);

  if (check) {
    if (drifted.length) {
      console.error(
        `stamp-plan-seedwrite --check: ${drifted.length} plan(s) DRIFT — frontmatter seedWrite disagrees with the SEED-WRITE banner:`,
      );
      for (const p of drifted) console.error(`  - ${p}`);
      console.error('  Fix: node scripts/coord/stamp-plan-seedwrite.mjs');
    }
    if (unstamped.length) {
      console.log(
        `stamp-plan-seedwrite --check: ${unstamped.length} active plan(s) not yet stamped (run apply to fill their SW cell — not an error).`,
      );
    }
    if (!drifted.length) {
      console.log(`stamp-plan-seedwrite --check: no drift across ${entries.length} active plans.`);
      return 0;
    }
    return 1; // genuine drift only
  }

  const stamped = drifted.length + unstamped.length;
  console.log(
    `stamp-plan-seedwrite: stamped ${stamped}/${entries.length} active plan(s)${
      skipped.length ? ` (${skipped.length} skipped — no frontmatter)` : ''
    }.`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
