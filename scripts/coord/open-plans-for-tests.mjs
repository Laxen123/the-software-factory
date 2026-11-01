#!/usr/bin/env node
import { currentPlanIo, planEntries } from './plan-reader-io.mjs';
import { gitExec } from './child-env.mjs';
// plan 4392 T-D1: which open plans already name a red test? The daily full-suite routine runs this
// before minting a plan so it does not file a duplicate of work somebody already holds.
//
// Usage: open-plans-for-tests.mjs [--ref <ref>] [--repo <path>] <test-path | suite:test>...
// Hits: every plan in an active lane (pending-approval, ready, in-progress, waiting-*) whose body
// names the test. Active lanes only: an archived plan is never cover, because a file still red
// on the fresh head was not fixed by it. One line per hit: `<id> <folder> <slug>`.
// Exit 0 with hits, 1 with none, 2 on a usage error.
// Plan bodies are read from `origin/master` (not the working tree) so a stale checkout is fine.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLAN_PATH_RX, STATUS_ORDER } from './build-index-lib.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';

const PLANS_DIR = 'docs/superpowers/plans/';

const normPath = (p) => String(p).replace(/\\/g, '/');

// Every string whose presence in a plan body counts as "names this test": the argument itself and,
// for a `suite:test` skip-log id, the test part and its file part (`path::name` / `path > name`).
export function needlesFor(arg) {
  const a = normPath(arg).trim();
  const out = new Set();
  if (!a) return [];
  out.add(a);
  const m = a.match(/^([a-z][a-z-]*):(?!\/)(.+)$/);
  const test = m ? m[2] : a;
  out.add(test);
  const file = test.split('::')[0].split(' > ')[0].trim();
  if (file) out.add(file);
  return [...out];
}

export function parsePlanPath(path) {
  const m = normPath(path).match(PLAN_PATH_RX);
  if (!m) return null;
  const base = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '');
  return { folder: m[1], id: m[2], slug: base.slice(m[2].length + 1) };
}

// Pure: plans = [{ path, body }]. The caller supplies active-lane plans only.
export function matchPlans(plans, args) {
  const needles = args.flatMap(needlesFor);
  const hits = [];
  for (const { path, body } of plans) {
    const info = parsePlanPath(path);
    if (!info) continue;
    if (needles.some((n) => String(body).includes(n))) hits.push(info);
  }
  return hits.sort((a, b) => Number(a.id) - Number(b.id));
}

export const formatHit = (h) => `${h.id} ${h.folder} ${h.slug}`;

function git(repo, args, input) {
  return gitExec(repo, args, { input });
}

function catBlobs(repo, ref, paths) {
  const out = spawnSync('git', ['-C', repo, 'cat-file', '--batch'], {
    input: paths.map((p) => `${ref}:${p}\n`).join(''),
    maxBuffer: 1 << 28,
    env: gitRepoIsolatedEnv(),
  });
  if (out.status !== 0) throw new Error(`git cat-file failed: ${String(out.stderr).trim()}`);
  const buf = out.stdout;
  const bodies = [];
  let pos = 0;
  for (const p of paths) {
    const nl = buf.indexOf(0x0a, pos);
    const header = buf.toString('utf8', pos, nl);
    const m = header.match(/ blob (\d+)$/);
    if (!m) {
      bodies.push({ path: p, body: '' });
      pos = nl + 1;
      continue;
    }
    const size = Number(m[1]);
    bodies.push({ path: p, body: buf.toString('utf8', nl + 1, nl + 1 + size) });
    pos = nl + 1 + size + 1;
  }
  return bodies;
}

// Reads candidate plans from `ref`: active lanes only, never archived plans.
export function readCandidatePlans(repo, ref) {
  if (ref === undefined)
    return planEntries(currentPlanIo(repo))
      .filter((row) => STATUS_ORDER.includes(parsePlanPath(row.path)?.folder))
      .map(({ path, content }) => ({ path, body: content }));
  const tree = git(repo, ['ls-tree', '-r', '--name-only', ref, PLANS_DIR]).split('\n');
  const active = new Set(STATUS_ORDER);
  const paths = tree
    .map((p) => p.trim())
    .filter((p) => {
      const info = parsePlanPath(p);
      return info && active.has(info.folder);
    });
  return catBlobs(repo, ref, paths);
}

export function run(argv, { out = console.log, err = console.error } = {}) {
  let ref;
  let repo = process.cwd();
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ref' && argv[i + 1]) ref = argv[++i];
    else if (argv[i] === '--repo' && argv[i + 1]) repo = resolve(argv[++i]);
    else if (argv[i].startsWith('--')) {
      err(
        'usage: open-plans-for-tests.mjs [--ref <ref>] [--repo <path>] <test-path|suite:test>...',
      );
      return 2;
    } else args.push(argv[i]);
  }
  if (!args.length) {
    err('usage: open-plans-for-tests.mjs [--ref <ref>] [--repo <path>] <test-path|suite:test>...');
    return 2;
  }
  const hits = matchPlans(readCandidatePlans(repo, ref), args);
  for (const h of hits) out(formatHit(h));
  return hits.length ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
