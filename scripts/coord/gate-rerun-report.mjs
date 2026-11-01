// Plan 4830 G: measure executed gate minutes in a bounded telemetry window.
// A repeat is an executed row (every result except cache-hit/skipped) with an
// earlier pass for the same gate and branch IN THE WINDOW. Rows are ordered by
// timestamp, then log order (writers record only whole seconds).
// Missing/unknown branches bucket as (unknown), never in the numerator.
// Same-content repeats are measurable only for rows carrying sha= (pre-push).
// Land rows carry no sha=. SHA is a commit proxy, not proof of identical gate
// inputs. Missing sha cannot establish same-content repeats. Unknown durations
// count as rows but contribute no minutes; comments/blanks are ignored, malformed lines counted.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gitRepoIsolatedEnv } from './child-env.mjs';

// Names/prefixes emitted by pre-push-core/project and the land gate runner.
export const GATE_CLASSES = [
  ['battery', /^scripts-battery$/],
  ['pytest', /^pytest-/],
  ['vitest', /^vitest-/],
  ['typecheck', /^(?:tsc-|typecheck)/],
  ['build', /^(?:production-build|frontend-build|next-build|build)$/],
  ['mobile', /^mobile-gate$/],
];

export function summarizeTelemetry(text, { days = 7, now = Date.now() } = {}) {
  const cutoff = now - days * 86400000;
  const report = {
    days,
    now: new Date(now).toISOString(),
    malformedLines: 0,
    unknownDurationRows: 0,
    unknownBranchRows: 0,
    contentKeyRows: 0,
    byClass: Object.create(null),
    byTrigger: Object.create(null),
  };
  const rows = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const [stamp, ...tokens] = line.trim().split(/\s+/);
    const fields = Object.fromEntries(
      tokens.map((token) => {
        const at = token.indexOf('=');
        return [token.slice(0, at), token.slice(at + 1)];
      }),
    );
    const time = Date.parse(stamp);
    const duration = fields.dur_s;
    if (
      !/^\d{4}-\d{2}-\d{2}T/.test(stamp) ||
      !Number.isFinite(time) ||
      !fields.gate ||
      !fields.result ||
      tokens.some((token) => !/^[\w-]+=\S+$/.test(token)) ||
      !(duration === 'unknown' || (/^\d+$/.test(duration ?? '') && Number(duration) <= 86400))
    ) {
      report.malformedLines++;
      continue;
    }
    if (time < cutoff || time > now) continue;
    rows.push({ ...fields, time, index });
  }
  rows.sort((a, b) => a.time - b.time || a.index - b.index);
  const passes = new Map();
  const keyedPasses = new Map();
  function add(table, name, minutes, repeat, sameContent) {
    const group = (table[name] ??= {
      executedMinutes: 0,
      repeatMinutes: 0,
      repeatSharePct: 0,
      rows: 0,
      sameContentRepeatMinutes: 0,
    });
    group.rows++;
    group.executedMinutes += minutes;
    if (repeat) group.repeatMinutes += minutes;
    if (sameContent) group.sameContentRepeatMinutes += minutes;
    group.repeatSharePct = group.executedMinutes
      ? (group.repeatMinutes / group.executedMinutes) * 100
      : 0;
  }
  for (const row of rows) {
    if (['cache-hit', 'skipped'].includes(row.result)) continue;
    const branch = row.branch || row.ref || '(unknown)';
    const knownBranch = !['(unknown)', 'unknown', 'HEAD'].includes(branch);
    const identity = JSON.stringify([branch, row.gate]);
    const key = row.sha ? JSON.stringify([identity, row.sha]) : null;
    const repeat = knownBranch && passes.has(identity);
    const sameContent = knownBranch && key !== null && keyedPasses.has(key);
    if (!knownBranch) report.unknownBranchRows++;
    if (key) report.contentKeyRows++;
    if (row.dur_s === 'unknown') report.unknownDurationRows++;
    const minutes = row.dur_s === 'unknown' ? 0 : Number(row.dur_s) / 60;
    const gateClass = GATE_CLASSES.find(([, pattern]) => pattern.test(row.gate))?.[0] || 'other';
    add(report.byClass, gateClass, minutes, repeat, sameContent);
    add(report.byTrigger, row.trigger || '(none)', minutes, repeat, sameContent);
    if (row.result === 'pass' && knownBranch) {
      if (!passes.has(identity)) passes.set(identity, row.time);
      if (key && !keyedPasses.has(key)) keyedPasses.set(key, row.time);
    }
  }
  return report;
}

export function formatReport(report) {
  const lines = [`Gate reruns over ${report.days} days ending ${report.now}`];
  for (const [title, table] of [
    ['By gate class', report.byClass],
    ['By trigger', report.byTrigger],
  ]) {
    lines.push(
      '',
      title,
      'Name                     Executed min  Repeat min  Repeat %  Rows  Same-content repeat min',
    );
    for (const [name, group] of Object.entries(table).sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(
        `${name.padEnd(24)} ${group.executedMinutes.toFixed(2)}  ${group.repeatMinutes.toFixed(2)}  ${group.repeatSharePct.toFixed(2)}  ${group.rows}  ${group.sameContentRepeatMinutes.toFixed(2)}`,
      );
    }
  }
  lines.push(
    '',
    `Malformed lines skipped: ${report.malformedLines}; unknown duration rows (minutes omitted): ${report.unknownDurationRows}; unknown branch rows (excluded from repeats): ${report.unknownBranchRows}.`,
  );
  lines.push(
    report.contentKeyRows
      ? `sha= present on ${report.contentKeyRows} executed rows; same-content repeats are measurable only for rows carrying sha= (pre-push); land rows carry no sha=; sha is a commit proxy, not a gate content key.`
      : 'No sha= on executed rows; same-content repeats are measurable only for rows carrying sha= (pre-push); land rows carry no sha=; only branch-level repeats are measurable.',
  );
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  let days = 7;
  let now = Date.now();
  let log;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') json = true;
    else if (args[i] === '--days') days = Number(args[++i]);
    else if (args[i] === '--now') now = Date.parse(args[++i]);
    else if (args[i] === '--log') log = args[++i];
    else throw new Error(`unknown argument: ${args[i]}`);
  }
  if (!Number.isFinite(days) || days <= 0 || !Number.isFinite(now))
    throw new Error('invalid --days or --now');
  log ??= resolve(
    execFileSync('git', ['rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      env: gitRepoIsolatedEnv(),
    }).trim(),
    'gate-outcome-telemetry.log',
  );
  let text;
  try {
    text = readFileSync(log, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.log(`no telemetry log at ${log}`);
    return;
  }
  const report = summarizeTelemetry(text, { days, now });
  console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
