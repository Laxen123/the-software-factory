#!/usr/bin/env node
import { currentPlanIo, planEntries } from './plan-reader-io.mjs';
import { gitExec } from './child-env.mjs';
// plan 4392 T-D1: which open plans already name a red test? The daily full-suite routine runs this
// before minting a plan so it does not file a duplicate of work somebody already holds.
//
// Usage: open-plans-for-tests.mjs [--ref <ref>] [--repo <path>] [--each]
//          [--history <days> [--today <yyyy-mm-dd>]] <test-path | suite:test>...
// Cover: a declared owns-red marker in pending-approval, ready or in-progress.
// Other related plans print under "mentions (not cover):"; mentions never affect the exit.
// --history <days> (plan 6124): after the cover output, one `history: <id> <yyyy-mm-dd>` line per
// daily full-suite red plan (`Infra-full-suite-red-<yyyymmdd>[-runN]`, any lane, archive included)
// whose owns-red marker matches, dated within the last <days> days (today included), then one
// `history-days: <N> of <days>` line counting the distinct red dates. The skip log forgets a
// red the morning after its fix; these archived markers do not, so this is the repeat record.
// --each (plan 6999): read the store once and print one block per key, in argument order:
// `key:`, `cover:` lines (or `cover: none`), with --history its `history:` lines, `history-days:`,
// `red-days: <M> of <days>` (history-days plus one when no history line is dated today),
// `first-seen:`, `previous-plans:` and, when M reaches REPEAT_THRESHOLD, one `REPEAT red:` line.
// --each prints no mentions; exit 0 when every key has a declared owner, else 1.
// Every key except a `recipe:` key must name a file in the tree the read pinned (plan 6999):
// an unknown key prints one stderr line naming it and exits 2. A read fault (fetch, store,
// git) prints one `LOOKUP-FAULT:` line on stderr and exits 3, so exit 1 only ever means
// "read fine, no declared owner".
// Exit 0 with a declared owner, 1 without one, 2 on a usage error or an unknown key, 3 on a
// read fault; --history never changes it.
// By default currentPlanIo reads the authoritative plan store, not the working tree.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLAN_PATH_RX, ALL_PLAN_FOLDERS } from './build-index-lib.mjs';
import { gitRepoIsolatedEnv } from './child-env.mjs';
import { SKIP_SUITES } from './test-skip-log.mjs';
import { isCalendarDate } from './exec-model-default-lib.mjs';
import { LANE_MARKER_ALTERNATION } from './plan-lane-segments.mjs';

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

const COUNTING_LANES = new Set(['in-progress', 'ready', 'pending-approval']);

function normalizedKey(arg) {
  const a = normPath(arg).trim();
  const m = a.match(/^([a-z][a-z-]*):(?!\/)(.+)$/);
  const path = (m ? m[2] : a).split('::')[0].split(' > ')[0].trim();
  return { suite: m?.[1], path };
}

// Pure: the values of every `<!-- NAME: VALUE -->` marker that stands on a line of its own in a plan
// body, in file order, each exactly as written (no trimming, no case folding). A marker inside a
// sentence or between backticks is not one. The daily full-suite pass reads `owns-red` through it
// (markersOwn below); the daily live walk's filing step reads `owns-walk` (plan 6566).
export function planMarkerValues(body, name) {
  const rx = new RegExp(
    `^\\s*<!-- ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: (.+?) -->\\s*$`,
    'gm',
  );
  return [...String(body).matchAll(rx)].map((m) => m[1]);
}

// Does this plan body carry an owns-red marker for one of the keys? Lane-blind: matchPlans adds
// the counting-lane filter for cover, historyFor reads every lane.
function markersOwn(body, keys) {
  const markers = planMarkerValues(body, 'owns-red').map(normalizedKey);
  return keys.some((key) =>
    markers.some(
      (marker) =>
        key.path === marker.path &&
        (key.suite === marker.suite ||
          ((!key.suite || !marker.suite) && SKIP_SUITES.includes(key.suite || marker.suite))),
    ),
  );
}

// Pure: plans = [{ path, body }]. Mentions retain the old substring search.
export function matchPlans(plans, args, { mentions = false } = {}) {
  const needles = args.flatMap(needlesFor);
  const keys = args.map(normalizedKey);
  const hits = [];
  for (const { path, body } of plans) {
    const info = parsePlanPath(path);
    if (!info) continue;
    const owns = COUNTING_LANES.has(info.folder) && markersOwn(body, keys);
    if (mentions ? !owns && needles.some((n) => normPath(body).includes(n)) : owns) hits.push(info);
  }
  return hits.sort((a, b) => Number(a.id) - Number(b.id));
}

// The daily full-suite routine's pooled plan slug (docs/runbooks/cloud-routines/full-suite.md).
// A lane mint carries its marker segment (`SOL-`, legacy `FABLE-`) in the basename; the
// alternation comes from the one marker table, never a hand-typed literal.
export const DAILY_RED_SLUG_RX = new RegExp(
  `^(?:${LANE_MARKER_ALTERNATION})?Infra-full-suite-red-(\\d{4})(\\d{2})(\\d{2})(?:-run\\d+)?$`,
);

const DAY_MS = 86_400_000;
const utcDay = (d) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

// Pure: the daily red plans (any lane) that owned one of the keys within the last `days` days,
// today included. Returns [{ id, date }] sorted by date, then id.
export function historyFor(plans, args, { days, today = new Date() }) {
  const keys = args.map(normalizedKey);
  const end = utcDay(today);
  const start = end - (days - 1) * DAY_MS;
  const out = [];
  for (const { path, body } of plans) {
    const info = parsePlanPath(path);
    const m = info && info.slug.match(DAILY_RED_SLUG_RX);
    if (!m) continue;
    const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (t < start || t > end || !markersOwn(body, keys)) continue;
    out.push({ id: info.id, date: `${m[1]}-${m[2]}-${m[3]}` });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || Number(a.id) - Number(b.id));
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

// Reads all known lanes for mention reporting; matchPlans restricts declared cover.
// Returns the plans and `rev`, the commit whose tree the key check reads: the policy (master)
// commit of the default read, the --ref value in fixture mode.
function readPlansPinned(repo, ref) {
  if (ref === undefined) {
    const io = currentPlanIo(repo);
    const plans = planEntries(io)
      .filter((row) => ALL_PLAN_FOLDERS.includes(parsePlanPath(row.path)?.folder))
      .map(({ path, content }) => ({ path, body: content }));
    if (!io.policySha) throw new Error('plan store read returned no policy commit');
    return { plans, rev: io.policySha };
  }
  return { plans: readFixturePlans(repo, ref), rev: ref };
}

export function readCandidatePlans(repo, ref) {
  return readPlansPinned(repo, ref).plans;
}

function readFixturePlans(repo, ref) {
  const tree = git(repo, ['ls-tree', '-r', '--name-only', ref, PLANS_DIR]).split('\n');
  const active = new Set(ALL_PLAN_FOLDERS);
  const paths = tree
    .map((p) => p.trim())
    .filter((p) => {
      const info = parsePlanPath(p);
      return info && active.has(info.folder);
    });
  return catBlobs(repo, ref, paths);
}

// The keys whose file part names no file at `rev` (one `git cat-file --batch-check` call).
// A `recipe:` key is a recipe id, not a path, and is never checked (plan 6999 S5).
function unknownKeys(repo, rev, args) {
  const checked = args
    .map((arg) => ({ arg, key: normalizedKey(arg) }))
    .filter(({ key }) => key.suite !== 'recipe');
  if (!checked.length) return [];
  const out = spawnSync('git', ['-C', repo, 'cat-file', '--batch-check'], {
    input: checked.map(({ key }) => `${rev}:${key.path}\n`).join(''),
    encoding: 'utf8',
    env: gitRepoIsolatedEnv(),
  });
  if (out.error) throw out.error;
  if (out.status !== 0)
    throw new Error(`git cat-file --batch-check failed: ${String(out.stderr).trim()}`);
  const lines = out.stdout.split('\n');
  // `<sha> blob <size>` for a file; ` missing` for no such path, `tree` for a folder (or an empty key).
  return checked.filter((_, i) => !/^\S+ blob \d+$/.test(lines[i] ?? ''));
}

// A key counts as repeating when it was red on this many of the window's days, today included:
// the threshold plan 6124 settled in its session decisions (3 of 14 days).
const REPEAT_THRESHOLD = 3;

const ymd = (d) => new Date(utcDay(d)).toISOString().slice(0, 10);

// One --each block for one key over the one plans array.
function eachBlock(plans, arg, { historyDays, today }) {
  const lines = [`key: ${arg}`];
  const hits = matchPlans(plans, [arg]);
  if (hits.length) for (const h of hits) lines.push(`cover: ${formatHit(h)}`);
  else lines.push('cover: none');
  if (historyDays !== undefined) {
    const history = historyFor(plans, [arg], { days: historyDays, today });
    const day = ymd(today);
    const dates = new Set(history.map((h) => h.date));
    const redDays = dates.size + (dates.has(day) ? 0 : 1);
    const ids = history.map((h) => h.id);
    for (const h of history) lines.push(`history: ${h.id} ${h.date}`);
    lines.push(`history-days: ${dates.size} of ${historyDays}`);
    lines.push(`red-days: ${redDays} of ${historyDays}`);
    lines.push(`first-seen: ${history.length ? history[0].date : day}`);
    lines.push(`previous-plans: ${ids.length ? ids.join(', ') : 'none'}`);
    if (redDays >= REPEAT_THRESHOLD)
      lines.push(
        `REPEAT red: ${arg}, red on ${redDays} of the last ${historyDays} days (plans ${ids.join(', ')})`,
      );
  }
  return { lines, covered: hits.length > 0 };
}

const firstLine = (e) =>
  String(e?.message ?? e)
    .split('\n')
    .find((l) => l.trim()) ?? 'error';

const USAGE =
  'usage: open-plans-for-tests.mjs [--ref <ref>] [--repo <path>] [--each] [--history <days> [--today <yyyy-mm-dd>]] <test-path|suite:test>...';

export function run(argv, { out = console.log, err = console.error, today = new Date() } = {}) {
  let ref;
  let repo = process.cwd();
  let historyDays;
  let each = false;
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ref' && argv[i + 1]) ref = argv[++i];
    else if (argv[i] === '--repo' && argv[i + 1]) repo = resolve(argv[++i]);
    else if (argv[i] === '--history' && /^[1-9]\d*$/.test(argv[i + 1] ?? ''))
      historyDays = Number(argv[++i]);
    else if (argv[i] === '--each') each = true;
    else if (argv[i] === '--today' && isCalendarDate(argv[i + 1]))
      today = new Date(`${argv[++i]}T12:00:00Z`);
    else if (argv[i].startsWith('--')) {
      err(USAGE);
      return 2;
    } else args.push(argv[i]);
  }
  if (!args.length || Number.isNaN(today.getTime())) {
    err(USAGE);
    return 2;
  }
  try {
    const { plans, rev } = readPlansPinned(repo, ref);
    const unknown = unknownKeys(repo, rev, args);
    if (unknown.length) {
      for (const { arg, key } of unknown)
        err(
          `open-plans-for-tests: unknown key ${arg}: no file ${key.path} at ${String(rev).slice(0, 12)}; keys are repo-relative, e.g. vitest-backend:backend/tests/market.test.ts`,
        );
      return 2;
    }
    if (each) {
      const blocks = args.map((arg) => eachBlock(plans, arg, { historyDays, today }));
      for (const b of blocks) for (const l of b.lines) out(l);
      return blocks.every((b) => b.covered) ? 0 : 1;
    }
    const hits = matchPlans(plans, args);
    for (const h of hits) out(formatHit(h));
    const mentions = matchPlans(plans, args, { mentions: true });
    if (mentions.length) {
      out('mentions (not cover):');
      for (const h of mentions) out(formatHit(h));
    }
    if (historyDays !== undefined) {
      const history = historyFor(plans, args, { days: historyDays, today });
      for (const h of history) out(`history: ${h.id} ${h.date}`);
      out(`history-days: ${new Set(history.map((h) => h.date)).size} of ${historyDays}`);
    }
    return hits.length ? 0 : 1;
  } catch (e) {
    err(`LOOKUP-FAULT: ${e?.code ?? 'error'}: ${firstLine(e)}`);
    return 3;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
