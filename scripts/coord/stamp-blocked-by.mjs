#!/usr/bin/env node
import {
  planStoreWrite as coordWrite,
  currentPlanIo,
  readPlanSnapshot,
} from './plan-store-ref.mjs';
// scripts/stamp-blocked-by.mjs — backfill + drift-check the blockedBy / blockedReason frontmatter
// mirror (plan 4324).
//
// A plan resting in waiting-blocked/ carries two GENERATED frontmatter keys mirroring its body
// `**Blocked-by:**` line, so the Obsidian / VS Code Properties block (and the "Blocked by" column
// in docs/superpowers/plans/_dashboard.base) shows what it waits on:
//
//   blockedBy:     ["[[<blocker basename>]]", …]   quoted Obsidian wikilinks, current basenames
//   blockedReason: "<the live Blocked-by text, one line, ≤160 chars>"
//
// The body line stays the single source of truth. The mirror itself is computed ONLY by
// blocked-by-lib.mjs's `syncBlockedByMirror` — this script, move-plan.mjs, edit-plan.mjs and the
// done-worktree close-out promoter all call it, none re-derives it. Every writer keeps its own
// plan in sync as it writes; this script is the corpus-wide backstop:
//
//   --check   read-only. Recompute every tracked plan's mirror (every status folder, archive/
//             included — a key left behind anywhere outside waiting-blocked/ is drift) and exit 1
//             listing each plan whose frontmatter disagrees. Blocker ids that no tracked plan
//             file resolves are listed as warnings (they are NOT written into `blockedBy`, plan 4357).
//             Plan 4357 adds two hard findings, both exit 1: a waiting-blocked/ plan whose live
//             Blocked-by line names no real plan (the land step unblocks by plan id only, so it can
//             never clear itself), and a frontmatter `blockedBy:` link that resolves to no tracked
//             plan file (e.g. a pass id the mirror once turned into a wikilink).
//   --apply   rewrite every drifted plan and commit + push it on master in ONE coord write
//             (coordWrite — the object-level publish every coord tool uses: no working tree,
//             lease push, mutate re-run on the new tip). Recomputed against the origin tip on
//             every retry, so it never writes a stale mirror.
//
// WHY A RENAMED BLOCKER IS CAUGHT HERE, NOT CHASED BY THE RENAME PATHS (plan 4324 design choice).
// A dependent's wikilink carries its blocker's CURRENT basename, which changes when the blocker's
// FILENAME changes. That happens on at least four paths — `move-plan --rename`, stamp-exec-model's
// FABLE-/SOL- filename stamp, edit-plan's execModel-driven rename, and the close-out promoter's
// stamped ready/ destination. Wiring a dependent-refresh into one of them would leave the other
// three silently stale while looking complete; widening each hardened rename commit to also
// rewrite N unrelated plan files would enlarge four rollback paths for a cosmetic link. So the
// rename paths are left alone and this drift check owns the case: a stale basename is drift,
// `--check` names it, `--apply` repairs it. A blocker merely changing FOLDER (the common case:
// archived on land) changes nothing — Obsidian resolves a wikilink by basename.
//
// Usage:
//   node scripts/stamp-blocked-by.mjs --check [--repo <dir>]
//   node scripts/stamp-blocked-by.mjs --apply
//
// Exit codes: 0 clean / applied · 1 drift found (--check) · 2 usage or runtime error.

import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyPlanRel, frontmatterEnd } from './build-index-lib.mjs';
import {
  syncBlockedByMirror,
  liveBlockedByLines,
  makePlanBasenameResolver,
} from './blocked-by-lib.mjs';
import { resolveMain } from './coord-git.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

const REPO_ROOT = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
export const PLANS_PREFIX = 'docs/superpowers/plans/';

// --- pure -------------------------------------------------------------------

/**
 * The corpus-wide drift computation. `entries` is every tracked plan file as
 * `{ rel, content }` (repo-relative `rel`); `planRels` defaults to the same list and is what
 * blocker ids resolve against. Returns the plans whose mirror disagrees with their body/folder
 * (with the corrected content) plus every unresolved blocker id, per plan.
 * Plan 4357 adds `noPlan` (waiting-blocked/ plans whose live Blocked-by line names no real plan)
 * and `strayLinks` (a frontmatter `blockedBy:` wikilink that resolves to no tracked plan file).
 * @returns {{drifted:{rel:string,content:string}[], unresolved:{rel:string,ids:string[]}[],
 *   noPlan:string[], strayLinks:{rel:string,links:string[]}[]}}
 */
export function computeMirrorDrift(entries, planRels = entries.map((e) => e.rel)) {
  const drifted = [];
  const unresolved = [];
  const noPlan = [];
  const strayLinks = [];
  const resolveId = makePlanBasenameResolver(planRels);
  const known = new Set(planRels.map((r) => String(r).split('/').pop().replace(/\.md$/, '')));
  // a bare `[[<id>]]` link is not stray while some tracked plan file claims that id (an ambiguous
  // id resolves to no basename but is still a real plan id)
  for (const { rel, content } of entries) {
    if (!rel.startsWith(PLANS_PREFIX)) continue;
    const { statusFolder, basename } = classifyPlanRel(rel.slice(PLANS_PREFIX.length));
    if (!statusFolder) continue; // plans/ root files (_dashboard.base, FOG.md) are not plans
    const r = syncBlockedByMirror(content, { folder: statusFolder, basename, planRels });
    if (r.changed) drifted.push({ rel, content: r.content });
    if (r.mirror?.unresolvedIds.length) unresolved.push({ rel, ids: r.mirror.unresolvedIds });
    if (r.mirror && r.mirror.blockedBy.length === 0) noPlan.push(rel);
    // a waiting-blocked/ plan with no Blocked-by line at all can never clear itself either
    // (live lines only: a cleared/struck line waits on nothing, so it can never clear itself either)
    else if (statusFolder === 'waiting-blocked' && liveBlockedByLines(content).length === 0)
      noPlan.push(rel);
    const links = frontmatterBlockedByLinks(content).filter(
      (l) => !known.has(l) && !resolveId.has(l),
    );
    if (links.length) strayLinks.push({ rel, links });
  }
  return { drifted, unresolved, noPlan, strayLinks };
}

// The `[[…]]` link targets on the leading frontmatter block's `blockedBy:` line(s).
function frontmatterBlockedByLinks(content) {
  const lines = String(content).split(/\r?\n/);
  const end = frontmatterEnd(lines);
  if (end === -1) return [];
  const out = [];
  for (let i = 1; i < end; i++)
    if (lines[i].startsWith('blockedBy:'))
      for (const m of lines[i].matchAll(/\[\[([^\]]+)\]\]/g)) out.push(m[1]);
  return out;
}

// --- io ---------------------------------------------------------------------

export function trackedPlanRels(dir) {
  return currentPlanIo(dir)
    .list(PLANS_PREFIX.replace(/\/$/, ''), { recursive: true })
    .filter((p) => p.endsWith('.md'));
}

function printUnresolved(unresolved) {
  for (const u of unresolved)
    console.warn(
      `  warn: ${u.rel.split('/').pop()} names plan id(s) no tracked plan file resolves: ` +
        `${u.ids.join(', ')} (not written into blockedBy)`,
    );
}

export function runCheck(dir, { readSnapshot = readPlanSnapshot } = {}) {
  const { rels, entries } = entriesFromReader(readSnapshot(dir).reader);
  const { drifted, unresolved, noPlan, strayLinks } = computeMirrorDrift(entries, rels);
  printUnresolved(unresolved);
  let bad = false;
  if (noPlan.length) {
    bad = true;
    console.error(
      `stamp-blocked-by --check: ${noPlan.length} waiting-blocked/ plan(s) name NO real blocking plan ` +
        `(plan 4357 — the land step unblocks by plan id only, so these can never clear themselves):`,
    );
    for (const rel of noPlan) console.error(`  - ${rel}`);
    console.error(
      '  Fix: name the blocking plan by number in the Blocked-by line; if none exists, mint one ' +
        'first (node scripts/next-plan-id.mjs claim …), or move the plan to the folder that fits.',
    );
  }
  if (strayLinks.length) {
    bad = true;
    console.error(
      `stamp-blocked-by --check: ${strayLinks.length} plan(s) carry a frontmatter blockedBy link that ` +
        'resolves to no tracked plan file:',
    );
    for (const s of strayLinks) console.error(`  - ${s.rel}: ${s.links.join(', ')}`);
  }
  if (!drifted.length) {
    if (bad) return 1;
    console.log(`stamp-blocked-by --check: no drift across ${rels.length} tracked plan(s).`);
    return 0;
  }
  console.error(
    `stamp-blocked-by --check: ${drifted.length} plan(s) DRIFT — frontmatter blockedBy/blockedReason ` +
      `disagrees with the body Blocked-by line and the plan's folder:`,
  );
  for (const d of drifted) console.error(`  - ${d.rel}`);
  console.error('  Fix: node scripts/stamp-blocked-by.mjs --apply');
  return 1; // drift and any 4357 finding above both exit 1
}

// Every tracked plan .md as { rel, content } read from a tree reader (one batched cat-file for
// the whole corpus, not a spawn per file). Same set as `git ls-files -- docs/superpowers/plans/*.md`.
function entriesFromReader(reader) {
  const rels = reader
    .list(PLANS_PREFIX.replace(/\/$/, ''), { recursive: true })
    .filter((p) => p.endsWith('.md'));
  reader.prefetch?.(rels);
  return { rels, entries: rels.map((rel) => ({ rel, content: reader.read(rel) ?? '' })) };
}

function runApply({ _coordWrite = coordWrite } = {}) {
  const mainDir = resolveMain();
  let written = [];
  let unresolvedSeen = [];
  _coordWrite(mainDir, {
    // mutate re-runs against the exact tip it lands on (recomputed on every retry), so it never
    // writes a stale mirror; it returns only the plans that actually drift on this attempt.
    mutate: (reader) => {
      const { rels, entries } = entriesFromReader(reader);
      const { drifted, unresolved } = computeMirrorDrift(entries, rels);
      written = drifted.map((d) => d.rel);
      unresolvedSeen = unresolved;
      return Object.fromEntries(drifted.map((d) => [d.rel, d.content]));
    },
    message: 'docs(plans): stamp blockedBy/blockedReason frontmatter mirror (plan 4324)',
    tool: 'stamp-blocked-by',
  });
  printUnresolved(unresolvedSeen);
  if (!written.length) {
    console.log('stamp-blocked-by --apply: no drift — nothing to write.');
    return 0;
  }
  console.log(
    `stamp-blocked-by --apply: re-stamped ${written.length} plan(s) — committed + pushed:`,
  );
  for (const rel of written) console.log(`  - ${rel}`);
  return 0;
}

const USAGE = 'usage: stamp-blocked-by.mjs --check [--repo <dir>] | --apply';

export function main(argv = process.argv.slice(2), deps = {}) {
  const check = argv.includes('--check');
  const apply = argv.includes('--apply');
  const repoIdx = argv.indexOf('--repo');
  const repo = repoIdx === -1 ? null : argv[repoIdx + 1];
  const known = new Set(['--check', '--apply', '--repo']);
  const unknown = argv.filter((a, i) => !known.has(a) && !(repoIdx !== -1 && i === repoIdx + 1));
  if (check === apply || unknown.length || (repoIdx !== -1 && !repo) || (apply && repo)) {
    console.error(USAGE);
    return 2;
  }
  try {
    return check ? runCheck(repo ? resolve(repo) : REPO_ROOT, deps) : runApply();
  } catch (e) {
    console.error(`stamp-blocked-by: ${e?.message || e}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
