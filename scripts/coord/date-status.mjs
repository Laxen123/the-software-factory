#!/usr/bin/env node
// scripts/coord/date-status.mjs  (plan 6673)
//
// The waiting-date/ release valve. A plan parked in waiting-date/ leaves it when its date
// arrives; until this script only a hand move (the board pass) did that. Twin of
// trip-status.mjs (same plan-reader IO, same depth-transparent lane walk).
//
//   node scripts/coord/date-status.mjs                      read-only table, exit 0
//   node scripts/coord/date-status.mjs --json               the same rows as JSON
//   node scripts/coord/date-status.mjs --promote            route + move every DUE plan
//   node scripts/coord/date-status.mjs --promote --dry-run  print the routes, move nothing
//   (--today YYYY-MM-DD overrides today's UTC date; for tests and what-if reads)
//
// A row's date comes from `readWaitingDate` (plan-body-state.mjs), the reader twin of the
// heartbeat writer. Due means date <= today's UTC date; a body with no readable date is
// `unreadable` and is never moved. `--promote` sends each due plan through
// `routeReleasedPlan` (promotion-route.mjs), the same router the land's close-out uses for
// waiting-blocked/ plans, and applies the route with `move-plan.mjs`, one child process per
// plan (move-plan owns the board-row sync, the claim-holder guard, the lane-entry gates and
// the store write). A park into waiting-operator/ runs with COORD_OPERATOR_LANE_JUDGE_CMD=none
// so the step stays model-free; the sweep's operator-lane backstop judges it later.
//
// Exit: 0 in table mode; with --promote 0 when every due plan moved or was skipped because
// another session holds it, 1 when a move failed for any other reason.
//
// Imports only Node built-ins and scripts/coord/ modules (no npm package), so the step runs
// on a fresh clone before any install.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { currentPlanIo, planDirEntries, readPlanText } from './plan-reader-io.mjs';
import { isCalendarDate } from './exec-model-default-lib.mjs';
import { walkPlanStatusDir, readCloudExecStamp } from './build-index-lib.mjs';
import { readWaitingDate, WHY_LINES } from './plan-body-state.mjs';
import { readPlanRecord } from './plan-record.mjs';
import { promotionSpendHold } from './plan-cost-banner.mjs';
import { routeReleasedPlan } from './promotion-route.mjs';
import { loadCoordConfig } from './coord-config.mjs';
import { repoRootFrom } from './scripts-anchor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = repoRootFrom(HERE);
export const STATUS_FOLDER = 'waiting-date';
const PLANS_ROOT = 'docs/superpowers/plans';
const MOVE_PLAN = join(HERE, 'move-plan.mjs');

const USAGE =
  'usage: date-status.mjs [--json] [--promote] [--dry-run] [--today YYYY-MM-DD]\n' +
  '  (no flag) print the waiting-date/ table; --promote routes and moves every due plan;\n' +
  '  --dry-run prints the routes and moves nothing.';

/** Today's date in UTC, YYYY-MM-DD. */
export function utcToday(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function parseCliArgs(argv) {
  const opts = { json: false, promote: false, dryRun: false, today: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--promote') opts.promote = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--today') {
      const v = argv[++i];
      if (!isCalendarDate(v))
        throw new Error(`--today needs a real calendar day, YYYY-MM-DD\n${USAGE}`);
      opts.today = v;
    } else throw new Error(`Unknown argument: ${a}\n${USAGE}`);
  }
  return opts;
}

function titleOf(content, slug) {
  const h1 = content.match(/^# (.+)$/m)?.[1]?.trim();
  return h1 || slug;
}

/** Every waiting-date/ resident as { id, slug, title, rel, date, label, status }, id order. */
export function readRows({ io, today }) {
  const entries = walkPlanStatusDir({
    statusFolder: STATUS_FOLDER,
    readdir: (segments) => planDirEntries(io, [PLANS_ROOT, STATUS_FOLDER, ...segments].join('/')),
  });
  const rows = [];
  for (const { basename, relInStatus } of entries) {
    const m = basename.match(/^(\d{3,})-(.+)\.md$/);
    const id = m ? m[1] : '???';
    const slug = m ? m[2] : basename.replace(/\.md$/, '');
    const rel = [PLANS_ROOT, STATUS_FOLDER, relInStatus].join('/');
    let content;
    try {
      content = readPlanText(io, rel);
    } catch (e) {
      if (e.code === 'ENOENT') continue; // moved by a parallel session while we read the lane
      throw e;
    }
    const read = readWaitingDate(content);
    rows.push({
      id,
      slug,
      basename,
      title: titleOf(content, slug),
      rel,
      date: read?.date ?? null,
      label: read?.label ?? null,
      status: !read ? 'unreadable' : read.date <= today ? 'due' : 'not-due',
    });
  }
  return rows.sort((a, b) => Number(a.id) - Number(b.id));
}

export function formatTable(rows, today) {
  const out = [`waiting-date/ on ${today} (UTC): ${rows.length} plan(s)`];
  for (const r of rows)
    out.push(
      `${r.id.padStart(5)}  ${r.status.padEnd(10)}  ${(r.date ?? '-').padEnd(10)}  ` +
        `${(r.label ?? '-').padEnd(10)}  ${r.title}`,
    );
  return out.join('\n');
}

// Spend hold the way plan-record's spendHoldBlocker computes it: only a cloudExec: true plan,
// against the operator spend ceiling. A failed ceiling read applies no hold (close-out's rule).
function makeSpendHold({ body, basename, repoRoot, warn }) {
  return () => {
    try {
      if (readCloudExecStamp(body) !== 'true') return null;
      const ceiling = loadCoordConfig(repoRoot).operatorSpendCeilingUsd;
      const spendHold = promotionSpendHold(basename, body, ceiling);
      return spendHold ? { spendHold, ceiling } : null;
    } catch (e) {
      warn(
        `date-status: WARNING — spend check failed for ${basename}; no spend hold applied: ${e?.message || e}`,
      );
      return null;
    }
  };
}

/** Route one due row. Pure of writes; returns { to, args, reason }. */
export function routeRow(row, body, { repoRoot = REPO_ROOT, warn = () => {} } = {}) {
  const planRecord = readPlanRecord(body, { basename: row.basename });
  const route = routeReleasedPlan(planRecord, {
    baseName: row.basename,
    label: 'date-status',
    warnPrefix: 'date-status',
    fromLane: STATUS_FOLDER,
    releasedNote: () => `date ${row.date} reached`,
    warn,
    getEvidenceGated: () => loadCoordConfig(repoRoot).planCategories.evidenceGated,
    getSpendHold: makeSpendHold({ body, basename: row.basename, repoRoot, warn }),
  });
  if (route.to === 'waiting-operator')
    return {
      to: route.to,
      args: [
        row.id,
        route.to,
        '--blocked-by',
        `${route.gateText} (date reached ${row.date})`,
        '--unblock',
        route.unblock,
        // plan 8627: the lane gate asks for the three lines.
        ...WHY_LINES.flatMap((line) => [`--${line.flag}`, route.why[line.key]]),
      ],
      reason: route.gateText,
    };
  return {
    to: route.to,
    args: [row.id, route.to],
    reason: route.to === 'ready' ? `date ${row.date} reached` : 'date reached, not specced',
  };
}

function defaultMove(args, repoRoot) {
  const r = spawnSync(process.execPath, [MOVE_PLAN, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    // CLI move-plan would otherwise build a real operator-lane judge and make a model call.
    env: { ...process.env, COORD_OPERATOR_LANE_JUDGE_CMD: 'none' },
  });
  return { code: r.status ?? 1, stderr: r.stderr || '', stdout: r.stdout || '' };
}

/**
 * Promote every due row, one at a time in id order. Returns one result per due plan:
 * { id, title, from, to, reason, outcome: 'moved'|'would-move'|'skipped'|'failed', note? }.
 */
export function promoteDue({
  io,
  today,
  dryRun = false,
  repoRoot = REPO_ROOT,
  move,
  log,
  freshIo = () => io,
}) {
  const results = [];
  const due = readRows({ io, today }).filter((r) => r.status === 'due');
  for (const first of due) {
    const base = { id: first.id, title: first.title, from: STATUS_FOLDER };
    // Re-read this one plan from a FRESH store snapshot: a parallel session (or an earlier
    // move in this loop) may have moved or re-dated it since the lane was listed.
    let body = null;
    try {
      body = readPlanText(freshIo(), first.rel);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const read = body === null ? null : readWaitingDate(body);
    if (!read || read.date > today) {
      results.push({
        ...base,
        to: '-',
        reason: '',
        outcome: 'skipped',
        note: 'no longer a due waiting-date/ plan',
      });
      continue;
    }
    const row = { ...first, title: titleOf(body, first.slug), date: read.date, label: read.label };
    base.title = row.title;
    const warnings = [];
    const route = routeRow(row, body, { repoRoot, warn: (l) => warnings.push(l) });
    if (dryRun) {
      results.push({ ...base, to: route.to, reason: route.reason, outcome: 'would-move' });
      log?.(warnings);
      continue;
    }
    const res = move(route.args, repoRoot);
    const out = `${res.stderr}${res.stdout}`;
    if (res.code === 0) {
      results.push({ ...base, to: route.to, reason: route.reason, outcome: 'moved' });
    } else if (/is CLAIMED by/.test(out)) {
      results.push({
        ...base,
        to: route.to,
        reason: route.reason,
        outcome: 'skipped',
        note: 'claimed by another session',
      });
    } else {
      results.push({
        ...base,
        to: route.to,
        reason: route.reason,
        outcome: 'failed',
        note: out.trim().split('\n').slice(-3).join(' | '),
      });
    }
    log?.(warnings);
  }
  return results;
}

function formatResult(r) {
  const verb = { moved: '', 'would-move': '[dry] ', skipped: 'SKIPPED ', failed: 'FAILED ' }[
    r.outcome
  ];
  const tail = r.note ? ` (${r.note})` : r.reason ? ` — ${r.reason}` : '';
  return `${verb}${r.id} ${r.title}: ${r.from} -> ${r.to}${tail}`;
}

export function main(
  argv = process.argv.slice(2),
  { io, move = defaultMove, out = console.log, err = console.error } = {},
) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (e) {
    err(e.message);
    return 2;
  }
  const injectedIo = io;
  io ??= currentPlanIo(REPO_ROOT);
  const today = opts.today ?? utcToday();
  const promote = opts.promote || opts.dryRun;
  if (!promote) {
    const rows = readRows({ io, today });
    out(opts.json ? JSON.stringify({ today, rows }, null, 2) : formatTable(rows, today));
    return 0;
  }
  const unreadable = readRows({ io, today }).filter((r) => r.status === 'unreadable');
  const results = promoteDue({
    io,
    today,
    dryRun: opts.dryRun,
    move,
    freshIo: injectedIo ? () => injectedIo : () => currentPlanIo(REPO_ROOT),
    log: (lines) => lines.forEach((l) => err(l)),
  });
  if (opts.json) out(JSON.stringify({ today, results, unreadable }, null, 2));
  else {
    out(`date-status: ${today} (UTC)${opts.dryRun ? ' [dry-run]' : ''}`);
    if (!results.length) out('no due waiting-date/ plans.');
    for (const r of results) out(formatResult(r));
    for (const r of unreadable)
      out(`UNREADABLE ${r.id} ${r.title}: no readable date line (left in waiting-date/)`);
  }
  return results.some((r) => r.outcome === 'failed') ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
