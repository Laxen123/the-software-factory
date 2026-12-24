#!/usr/bin/env node
import { currentPlanIo, planEntries, readPlanText } from './plan-reader-io.mjs';
// scripts/coord/waiting-operator-status.mjs
//
// On-demand view of docs/superpowers/plans/waiting-operator/ grouped by WHAT
// unblocks each plan — the manual / decision split. Read-only, no network,
// no args. Works from the main tree or any worktree.
//
//   🔨 manual   — operator must personally act (recruit, outreach, run a
//                 measurement, operate an external dashboard) — no agent can do it
//   🟢 decision — operator says yes/no, then an agent executes the work
//
// `cost` is NOT an operator hold (plan 1065): spend is governed by the 💰
// Cost-forecast banner + the drain's pause-on->$5, so a cost-gated plan is safe in
// ready/. An `unblock: cost` plan parked here is a MISFILE — it surfaces in the ⚠️
// bucket with the move-to-ready/ fix (move-plan also auto-routes a new one).
//
// Source of truth is an explicit `unblock:` field in each plan's YAML
// frontmatter (chosen 2026-06-02 over heuristic Blocked-by parsing, which
// mis-buckets oddly-worded blockers). A plan with no `unblock:` field lands in
// the ❓ bucket so it gets annotated — the script never guesses.
//
// Add the field when a plan enters waiting-operator/ (sits right under summary:):
//   ---
//   summary: "..."
//   unblock: decision
//   ---
//
// Usage:  node scripts/coord/waiting-operator-status.mjs

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
// ONE shared `unblock:` reader (plan-body-state.getUnblock) so this view and the
// move-plan / lint-stale-blocked guards can never disagree about what is `unblock: cost`
// — incl. tolerating a trailing YAML inline comment (code-review wmct563vc).
import { getUnblock, whyFirstLine } from './plan-body-state.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';

const REPO = repoRootFrom(dirname(fileURLToPath(import.meta.url)));
const DIR = 'docs/superpowers/plans/waiting-operator';

const CATEGORIES = {
  manual: { emoji: '🔨', label: 'Manual — operator must personally act' },
  decision: { emoji: '🟢', label: 'Decision — yes/no, then an agent executes' },
};
const ORDER = ['manual', 'decision'];

function git(args) {
  return execFileSync('git', ['-C', REPO, ...args], {
    encoding: 'utf8',
    env: gitRepoIsolatedEnv(),
  });
}

function planLabel(file) {
  const base = basename(file, '.md'); // 007-P07-scrape-concurrency-sweep
  const m = base.match(/^(\d{3,})-(.+)$/);
  return m ? { id: m[1], rest: m[2] } : { id: '???', rest: base };
}

const io = currentPlanIo(REPO);
const files = io.list(DIR, { recursive: true }).filter((p) => p.endsWith('.md'));

const buckets = { manual: [], decision: [], cost: [], unknown: [] };
for (const f of files) {
  const content = readPlanText(io, f);
  const val = getUnblock(content);
  const { id, rest } = planLabel(f);
  // plan 8627: the first line of "## Why this waits for you", when the plan has one.
  const why = whyFirstLine(content);
  (val && buckets[val] ? buckets[val] : buckets.unknown).push({ id, rest, raw: val, why });
}

const whyNote = (it) => (it.why ? `\n         Why it is yours: ${it.why}` : '');
const byId = (a, b) => a.id.localeCompare(b.id, undefined, { numeric: true });
const out = ['', `Waiting-operator plans — by what unblocks them   (${files.length} total)`];

for (const cat of ORDER) {
  const items = buckets[cat].sort(byId);
  out.push('', `${CATEGORIES[cat].emoji} ${CATEGORIES[cat].label} (${items.length})`);
  if (!items.length) out.push('   —');
  for (const it of items) out.push(`   ${it.id}   ${it.rest}${whyNote(it)}`);
}

if (buckets.cost.length) {
  out.push(
    '',
    `⚠️  MISFILED — \`unblock: cost\` (${buckets.cost.length}). Cost is never an operator hold ` +
      `(plan 1065); the drain gates spend. Move to ready/:  node scripts/move-plan.mjs <id> ready`,
  );
  for (const it of buckets.cost.sort(byId)) out.push(`   ${it.id}   ${it.rest}${whyNote(it)}`);
}

if (buckets.unknown.length) {
  out.push(
    '',
    `❓ No \`unblock:\` marker (${buckets.unknown.length}) — add \`unblock: manual|decision\` to frontmatter:`,
  );
  for (const it of buckets.unknown.sort(byId)) {
    out.push(`   ${it.id}   ${it.rest}${it.raw ? `   (saw: "${it.raw}")` : ''}${whyNote(it)}`);
  }
}

out.push('');
console.log(out.join('\n'));
