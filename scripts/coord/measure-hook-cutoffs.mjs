#!/usr/bin/env node
/**
 * measure-hook-cutoffs.mjs — plan 6581
 *
 * Counts how often the harness cut a hook off at its time limit, per hook, from Claude Code
 * session transcripts. Read-only: it opens transcript files and prints; it writes nothing.
 *
 * WHY THIS EXISTS
 * ---------------
 * A harness hook that runs past its limit is cut off and the call RUNS WITHOUT ITS ANSWER
 * (measured 2026-11-23 for the worktree guard: every one of 226 cut-off calls has a tool result in
 * the same transcript). The cut-off is recorded only in the transcript, never in git, so the
 * after-land check, the next `/doctor` sitting and every ledger line about a cut-off hook need
 * this same count again. Output/report: output/reports/2026-11-23-hook-cut-offs-plan-6581.md.
 *
 * WHAT IT READS
 * -------------
 * Every `*.jsonl` under each `--dir` (recursive: subagent transcripts live in sub-folders). A
 * cut-off is a record with `attachment.type === 'hook_cancelled'` and `attachment.timedOut ===
 * true`; its hook is named by `attachment.hookEvent` plus `attachment.command` (or
 * `attachment.hookName` when there is no command text). For a PreToolUse hook the tool name is
 * the part of `hookName` after the colon (`PreToolUse:Bash` -> `Bash`), and the call is found by
 * `attachment.toolUseID`: an assistant `tool_use` block with that id is the call, a user
 * `tool_result` block with that `tool_use_id` is the result the harness still produced.
 * Records are de-duplicated by their `uuid` (a resumed session repeats earlier lines).
 *
 * REFUSALS (plan 6925)
 * --------------------
 * The same pass also counts REFUSALS: a `user` record whose `tool_result` block has `is_error: true`
 * and text holding `hook error:` (a hook said no before the call ran). The reason is the first line
 * of the text after `hook error: `; refusals are grouped by its first 60 characters with digits
 * shown as N. A log under a `subagents` folder is a helper's; its type is `agentType` from the
 * `<log name without .jsonl>.meta.json` beside it (`unknown` when that file is missing). The
 * refused command is the `input.command` of the `tool_use` block with the same id. Per group:
 * top-level and helper counts, helpers by type, logs hit, logs hit more than once, and the
 * commonest command openings. A line is parsed as JSON only when it holds `hook error`,
 * `hook_cancelled` or a tool block, so a large week of logs reads in minutes.
 *
 * FILTERS (the shape plan 6928 Task 1 describes)
 * ----------------------------------------------
 * `--folder-contains <text>` walks only the immediate sub-folders of each `--dir` whose name holds
 * the text (the shared projects folder holds tens of thousands of project folders). `--since` also
 * skips, before opening it, a file not changed since that date; `--until <date>` is an exclusive
 * end for the records.
 *
 * PLAN 6928 TASK 1 ADDITIONS
 * --------------------------
 * `--dir-match <text>` is `--folder-contains` with a case-insensitive match (non-matching project
 * folders are never entered). A `*.jsonl` older than `--since` is skipped on its mtime alone,
 * before it is opened. The report prints files found (after the folder filter) and files read.
 * Each cut-off hook also gets a per-day count and its `timeoutMs` values. `--durations <text>`
 * (repeatable) takes the `durationMs` of every `hook_success` record whose command or hook name
 * holds the text: count, p50, p90, max (nearest rank), records with `timedOut: true`, and the count
 * per hook name (`SessionStart:startup`, `SessionStart:clear`, ...). For a PreToolUse cut-off the
 * call's command, file path and description come from the `tool_use` block with the same id; a
 * `worktree-guard.sh` row splits its cut-offs by where merge|push|lock|pytest sits (the command,
 * only the description or the work-copy folder name in `cwd`, or nowhere), and a
 * `worktree-owner-guard.sh` row by file path inside or outside `.claude/worktrees/`. `--calls`
 * lists each PreToolUse cut-off call (text report: first 10 per hook; JSON: all).
 *
 * Folders come in only as arguments: no home path is hard-coded here.
 *
 * Usage:
 *   node scripts/coord/measure-hook-cutoffs.mjs --dir <folder> [--dir <folder> ...]
 *     [--folder-contains <text> | --dir-match <text>] [--durations <text> ...] [--calls] [--since <ISO date>] [--until <ISO date>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

// A field the record leaves out or sets to null is not a measurement (Number(null) is 0).
function isMeasured(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

function parseArgs(argv) {
  const out = {
    dirs: [],
    since: null,
    until: null,
    folderContains: null,
    dirMatch: null,
    durations: [],
    calls: false,
    json: false,
    error: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dir') out.dirs.push(argv[(i += 1)]);
    else if (a === '--since') out.since = argv[(i += 1)];
    else if (a === '--until') out.until = argv[(i += 1)];
    else if (a === '--folder-contains') out.folderContains = argv[(i += 1)];
    else if (a === '--dir-match') out.dirMatch = argv[(i += 1)];
    else if (a === '--durations') out.durations.push(argv[(i += 1)]);
    else if (a === '--calls') out.calls = true;
    else if (a === '--json') out.json = true;
    else out.error = `unknown argument: ${a}`;
  }
  if (!out.error && out.dirs.length === 0) out.error = 'at least one --dir <folder> is required';
  if (!out.error && out.dirs.some((d) => !d)) out.error = '--dir needs a folder';
  if (!out.error && out.since !== null) {
    if (!out.since || Number.isNaN(Date.parse(out.since)))
      out.error = `--since is not a date: ${out.since}`;
  }
  if (!out.error && out.until !== null) {
    if (!out.until || Number.isNaN(Date.parse(out.until)))
      out.error = `--until is not a date: ${out.until}`;
  }
  if (!out.error && out.folderContains !== null && !out.folderContains)
    out.error = '--folder-contains needs a text';
  if (!out.error && out.dirMatch !== null && !out.dirMatch) out.error = '--dir-match needs a text';
  if (!out.error && out.durations.some((d) => !d)) out.error = '--durations needs a text';
  return out;
}

// With `folderContains`, only the immediate sub-folders of `dir` whose name holds the text are
// walked (files directly in `dir` are left out); without it, the whole tree.
function listJsonl(dir, nameMatches = null) {
  const files = [];
  const walk = (d, top) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (top && nameMatches !== null && !nameMatches(e.name)) continue;
        walk(p, false);
      } else if (e.isFile() && e.name.endsWith('.jsonl') && !(top && nameMatches !== null)) {
        files.push(p);
      }
    }
  };
  walk(dir, true);
  return files;
}

// Cheap filter before JSON.parse: only a line that can matter is parsed.
function lineCanMatter(line, wantSuccess) {
  return (
    line.includes('hook error') ||
    line.includes('hook_cancelled') ||
    line.includes('tool_use') ||
    line.includes('tool_result') ||
    (wantSuccess && line.includes('hook_success'))
  );
}

function isHelperLog(file) {
  return file.split(/[\\/]/).includes('subagents');
}

function helperType(file) {
  try {
    const meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
    return typeof meta?.agentType === 'string' && meta.agentType ? meta.agentType : 'unknown';
  } catch {
    return 'unknown';
  }
}

function blockText(block) {
  const c = block?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
  return '';
}

// The first tokens of a refused command, with paths and numbers masked so one habit is one row.
function commandOpening(command) {
  if (typeof command !== 'string' || !command.trim()) return '(unknown)';
  return command
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((t) => (t.includes('/') || t.includes('\\') ? '<path>' : t.replace(/\d+/g, 'N')))
    .join(' ');
}

function median(sorted) {
  const n = sorted.length;
  if (n === 0) return null;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

function contentBlocks(record) {
  const c = record?.message?.content;
  return Array.isArray(c) ? c : [];
}

async function readTranscript(file, sinceMs, untilMs, acc) {
  const helper = isHelperLog(file);
  const type = helper ? helperType(file) : null;
  const inputById = new Map();
  const rl = readline.createInterface({
    input: fs.createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line.trim() || !lineCanMatter(line, acc.durationNeedles.length > 0)) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec?.uuid) {
      if (acc.seen.has(rec.uuid)) continue;
      acc.seen.add(rec.uuid);
    }
    const ts = Date.parse(rec?.timestamp ?? '');
    // A call's command is kept before the window check, so a refusal inside the window still
    // finds the command of a call made just before it (review f82783).
    for (const block of contentBlocks(rec)) {
      if (
        block?.type === 'tool_use' &&
        block.id &&
        block.input &&
        typeof block.input === 'object'
      ) {
        const inp = block.input;
        inputById.set(block.id, {
          command: typeof inp.command === 'string' ? inp.command : null,
          filePath:
            typeof inp.file_path === 'string'
              ? inp.file_path
              : typeof inp.notebook_path === 'string'
                ? inp.notebook_path
                : null,
          description: typeof inp.description === 'string' ? inp.description : '',
        });
      }
    }
    if (sinceMs !== null && !(ts >= sinceMs)) continue;
    if (untilMs !== null && !(ts < untilMs)) continue;
    const att = rec?.attachment;
    if (att?.type === 'hook_cancelled' && att.timedOut === true) {
      acc.cutoffs.push({
        event: String(att.hookEvent ?? String(att.hookName ?? '').split(':')[0] ?? ''),
        label: String(att.command ?? att.hookName ?? 'unknown'),
        tool: String(att.hookName ?? '').includes(':') ? String(att.hookName).split(':')[1] : '',
        toolUseID: att.toolUseID ?? null,
        durationMs: isMeasured(att.durationMs) ? Number(att.durationMs) : null,
        hour: Number.isNaN(ts) ? 'unknown' : new Date(ts).toISOString().slice(0, 13),
        day: Number.isNaN(ts) ? 'unknown' : new Date(ts).toISOString().slice(0, 10),
        timeoutMs: isMeasured(att.timeoutMs) ? Number(att.timeoutMs) : null,
        cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
        input: inputById.get(att.toolUseID) ?? null,
      });
    }
    if (
      acc.durationNeedles.length > 0 &&
      (att?.type === 'hook_success' || att?.type === 'hook_cancelled')
    ) {
      const hay = `${att.command ?? ''}\n${att.hookName ?? ''}`.toLowerCase();
      for (const needle of acc.durationNeedles) {
        if (!hay.includes(needle.toLowerCase())) continue;
        const d = acc.durations.get(needle);
        const ok = att.type === 'hook_success';
        if (ok && isMeasured(att.durationMs)) d.ms.push(Number(att.durationMs));
        if (ok) d.success += 1;
        if (att.timedOut === true) d.timedOut += 1;
        const name = String(att.hookName ?? att.hookEvent ?? 'unknown');
        if (ok) d.byName.set(name, (d.byName.get(name) ?? 0) + 1);
        d.labels.add(String(att.command ?? att.hookName ?? 'unknown'));
        if (isMeasured(att.timeoutMs)) d.timeoutMs.add(Number(att.timeoutMs));
      }
    }
    for (const block of contentBlocks(rec)) {
      if (block?.type === 'tool_use' && typeof block.name === 'string') {
        acc.toolCalls.set(block.name, (acc.toolCalls.get(block.name) ?? 0) + 1);
        if (block.id) acc.toolNameById.set(block.id, block.name);
      } else if (block?.type === 'tool_result' && block.tool_use_id) {
        acc.resultById.set(block.tool_use_id, block.is_error === true ? 'error' : 'ordinary');
        if (block.is_error === true && rec?.type !== 'assistant') {
          const text = blockText(block);
          const at = text.indexOf('hook error: ');
          if (at !== -1) {
            const reason = text
              .slice(at + 'hook error: '.length)
              .split('\n')[0]
              .replace(/\d/g, 'N')
              .slice(0, 60);
            acc.refusals.push({
              reason,
              file,
              type,
              opening: commandOpening(inputById.get(block.tool_use_id)?.command),
            });
          }
        }
        // A result ends its call: drop the command so a long log keeps no unused text (review e75989).
        inputById.delete(block.tool_use_id);
      }
    }
  }
}

const TRIGGER = /merge|push|lock|pytest/i;

// Where the trigger word of the merge and push guard sits: the command, only the description or
// the work-copy folder name (the folder under .claude/worktrees/ in cwd), or nowhere.
function splitTrigger(items) {
  const out = { command: 0, descriptionOrFolderOnly: 0, nowhere: 0, noCallText: 0 };
  for (const i of items) {
    if (!i.input) out.noCallText += 1;
    else if (TRIGGER.test(i.input.command ?? '')) out.command += 1;
    else {
      const parts = i.cwd.split(/[\\/]/).filter(Boolean);
      const at = parts.lastIndexOf('worktrees');
      const folder = at !== -1 && parts[at + 1] ? parts[at + 1] : (parts.at(-1) ?? '');
      if (TRIGGER.test(i.input.description) || TRIGGER.test(folder))
        out.descriptionOrFolderOnly += 1;
      else out.nowhere += 1;
    }
  }
  return out;
}

function splitPath(items) {
  const out = { insideWorktrees: 0, outsideWorktrees: 0, noPath: 0 };
  for (const i of items) {
    const p = i.input?.filePath;
    if (!p) out.noPath += 1;
    else if (p.replace(/\\/g, '/').includes('/.claude/worktrees/')) out.insideWorktrees += 1;
    else out.outsideWorktrees += 1;
  }
  return out;
}

function nearestRank(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

function summarizeDurations(acc) {
  return acc.durationNeedles.map((needle) => {
    const d = acc.durations.get(needle);
    const ms = [...d.ms].sort((a, b) => a - b);
    return {
      match: needle,
      hooks: [...d.labels].sort(),
      successRecords: d.success,
      withDuration: ms.length,
      p50: nearestRank(ms, 50),
      p90: nearestRank(ms, 90),
      max: ms.at(-1) ?? null,
      timedOutRecords: d.timedOut,
      timeoutMs: [...d.timeoutMs].sort((a, b) => a - b),
      byHookName: Object.fromEntries([...d.byName].sort(([a], [b]) => a.localeCompare(b))),
    };
  });
}

/** Build the per-hook summary from the collected records. */
function summarize(acc) {
  const byHook = new Map();
  for (const c of acc.cutoffs) {
    const key = `${c.event}\u0000${c.label}`;
    if (!byHook.has(key)) byHook.set(key, { event: c.event, label: c.label, items: [] });
    byHook.get(key).items.push(c);
  }
  const hooks = [];
  for (const { event, label, items } of byHook.values()) {
    const durations = items
      .map((i) => i.durationMs)
      .filter((d) => Number.isFinite(d))
      .sort((a, b) => a - b);
    const perHour = {};
    for (const i of items) perHour[i.hour] = (perHour[i.hour] ?? 0) + 1;
    const perDay = {};
    for (const i of items) perDay[i.day] = (perDay[i.day] ?? 0) + 1;
    const row = {
      event,
      hook: label,
      cutOffs: items.length,
      timeoutMs: [...new Set(items.map((i) => i.timeoutMs).filter((t) => t !== null))].sort(
        (a, b) => a - b,
      ),
      perDay: Object.fromEntries(Object.entries(perDay).sort(([a], [b]) => a.localeCompare(b))),
      durationMs: {
        min: durations[0] ?? null,
        median: median(durations),
        max: durations.at(-1) ?? null,
      },
      perHour: Object.fromEntries(Object.entries(perHour).sort(([a], [b]) => a.localeCompare(b))),
    };
    if (event === 'PreToolUse') {
      const tool =
        items.map((i) => i.tool || acc.toolNameById.get(i.toolUseID)).find(Boolean) ?? '';
      const results = { ordinary: 0, error: 0, none: 0 };
      for (const i of items) results[acc.resultById.get(i.toolUseID) ?? 'none'] += 1;
      row.tool = tool;
      row.toolCalls = acc.toolCalls.get(tool) ?? 0;
      row.cutOffCallResults = results;
      if (/worktree-guard\.sh/.test(label) && !/owner-guard|main-checkout/.test(label))
        row.triggerWordSplit = splitTrigger(items);
      if (/worktree-owner-guard\.sh/.test(label)) row.pathSplit = splitPath(items);
      if (acc.listCalls)
        row.calls = items.map((i) => ({
          day: i.day,
          text: i.input?.command ?? i.input?.filePath ?? '',
          description: i.input?.description ?? '',
          cwd: i.cwd,
        }));
    }
    hooks.push(row);
  }
  return hooks.sort((a, b) => b.cutOffs - a.cutOffs || a.hook.localeCompare(b.hook));
}

/** Group the collected refusals by reason: top-level vs helper, helper types, logs hit, openings. */
function summarizeRefusals(acc) {
  const groups = new Map();
  for (const r of acc.refusals) {
    if (!groups.has(r.reason)) groups.set(r.reason, { reason: r.reason, items: [] });
    groups.get(r.reason).items.push(r);
  }
  const tally = (entries) => {
    const m = new Map();
    for (const k of entries) m.set(k, (m.get(k) ?? 0) + 1);
    return m;
  };
  const byCountThenName = ([a, x], [b, y]) => y - x || a.localeCompare(b);
  const rows = [];
  for (const { reason, items } of groups.values()) {
    const helpers = items.filter((i) => i.type !== null);
    const perFile = tally(items.map((i) => i.file));
    rows.push({
      reason,
      refusals: items.length,
      topLevel: items.length - helpers.length,
      helper: helpers.length,
      helperByType: Object.fromEntries(
        [...tally(helpers.map((i) => i.type))].sort(byCountThenName),
      ),
      logsHit: perFile.size,
      logsHitMoreThanOnce: [...perFile.values()].filter((n) => n > 1).length,
      openings: [...tally(items.map((i) => i.opening))]
        .sort(byCountThenName)
        .slice(0, 5)
        .map(([opening, count]) => ({ opening, count })),
    });
  }
  rows.sort((a, b) => b.refusals - a.refusals || a.reason.localeCompare(b.reason));
  return { total: acc.refusals.length, groups: rows };
}

function formatRefusals(refusals) {
  const lines = ['refusals (tool results holding "hook error:")', ''];
  if (refusals.groups.length === 0) lines.push('no refusal (hook error) records found');
  for (const g of refusals.groups) {
    lines.push(g.reason);
    lines.push(`  refusals: ${g.refusals} (top-level ${g.topLevel}, helpers ${g.helper})`);
    const types = Object.entries(g.helperByType).map(([t, n]) => `${t} ${n}`);
    if (types.length) lines.push(`  helpers by type: ${types.join(', ')}`);
    lines.push(`  logs hit: ${g.logsHit}; logs hit more than once: ${g.logsHitMoreThanOnce}`);
    lines.push(
      `  commonest openings: ${g.openings.map((o) => `${o.opening} ${o.count}`).join(', ')}`,
    );
    lines.push('');
  }
  return lines.join('\n');
}

function formatText(report) {
  const lines = [
    `hook cut-offs${report.since ? ` since ${report.since}` : ''}${report.until ? ` until ${report.until}` : ''} in ${report.files} transcript file(s) (found ${report.filesFound}, read ${report.filesRead})`,
    '',
  ];
  if (report.hooks.length === 0) lines.push('no cut-off (hook_cancelled, timedOut) records found');
  for (const h of report.hooks) {
    lines.push(`${h.event || '(event unknown)'}  ${h.hook}`);
    lines.push(`  cut-offs: ${h.cutOffs}`);
    lines.push(
      `  durationMs min/median/max: ${h.durationMs.min}/${h.durationMs.median}/${h.durationMs.max}`,
    );
    if (h.toolCalls !== undefined) {
      const r = h.cutOffCallResults;
      lines.push(
        `  ${h.tool || 'tool'} calls in the same files: ${h.toolCalls}; cut-off calls with a tool result: ordinary ${r.ordinary}, error ${r.error}, none ${r.none}`,
      );
    }
    lines.push(
      `  timeoutMs: ${h.timeoutMs.length ? h.timeoutMs.join(', ') : '(none on the records)'}`,
    );
    lines.push(
      `  per day (UTC): ${Object.entries(h.perDay)
        .map(([day, n]) => `${day} ${n}`)
        .join(', ')}`,
    );
    if (h.triggerWordSplit) {
      const t = h.triggerWordSplit;
      lines.push(
        `  trigger word (merge|push|lock|pytest): in the command ${t.command}, only in the description or work-copy folder name ${t.descriptionOrFolderOnly}, nowhere ${t.nowhere}, call not found ${t.noCallText}`,
      );
    }
    if (h.pathSplit) {
      const t = h.pathSplit;
      lines.push(
        `  file path: inside .claude/worktrees/ ${t.insideWorktrees}, outside ${t.outsideWorktrees}, no path ${t.noPath}`,
      );
    }
    if (h.calls) {
      for (const c of h.calls.slice(0, 10))
        lines.push(
          `    call ${c.day}: ${c.text.replace(/\s+/g, ' ').slice(0, 160) || '(unknown)'}`,
        );
      if (h.calls.length > 10) lines.push(`    ... ${h.calls.length - 10} more (--json lists all)`);
    }
    lines.push(
      `  per hour (UTC): ${Object.entries(h.perHour)
        .map(([hour, n]) => `${hour}h ${n}`)
        .join(', ')}`,
    );
    lines.push('');
  }
  if (report.durations.length > 0) {
    lines.push('hook run times (hook_success durationMs)', '');
    for (const d of report.durations) {
      lines.push(`match "${d.match}": ${d.hooks.join(' | ') || '(no record)'}`);
      lines.push(
        `  successful runs ${d.successRecords} (with durationMs ${d.withDuration}); p50 ${d.p50}, p90 ${d.p90}, max ${d.max} ms; records with timedOut true: ${d.timedOutRecords}`,
      );
      const names = Object.entries(d.byHookName).map(([k, n]) => `${k} ${n}`);
      lines.push(`  by hook name: ${names.join(', ') || '(none)'}`);
      if (d.timeoutMs.length) lines.push(`  timeoutMs: ${d.timeoutMs.join(', ')}`);
      lines.push('');
    }
  }
  lines.push(formatRefusals(report.refusals));
  return lines.join('\n');
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  const args = parseArgs(argv);
  if (args.error) {
    stderr.write(`measure-hook-cutoffs: ${args.error}\n`);
    return 2;
  }
  const sinceMs = args.since === null ? null : Date.parse(args.since);
  const untilMs = args.until === null ? null : Date.parse(args.until);
  const acc = {
    seen: new Set(),
    cutoffs: [],
    refusals: [],
    toolCalls: new Map(),
    toolNameById: new Map(),
    resultById: new Map(),
    durationNeedles: [...new Set(args.durations)],
    durations: new Map(),
    listCalls: args.calls,
  };
  for (const n of acc.durationNeedles)
    acc.durations.set(n, {
      ms: [],
      success: 0,
      timedOut: 0,
      byName: new Map(),
      labels: new Set(),
      timeoutMs: new Set(),
    });
  const nameMatches =
    args.dirMatch !== null
      ? (name) => name.toLowerCase().includes(args.dirMatch.toLowerCase())
      : args.folderContains !== null
        ? (name) => name.includes(args.folderContains)
        : null;
  // File-age filter: a file not changed since --since holds no record at or after it.
  const found = args.dirs.flatMap((d) => listJsonl(d, nameMatches));
  const files = found.filter((f) => {
    if (sinceMs === null) return true;
    try {
      return fs.statSync(f).mtimeMs >= sinceMs;
    } catch {
      return false;
    }
  });
  for (const file of files) await readTranscript(file, sinceMs, untilMs, acc);
  const report = {
    since: args.since,
    until: args.until,
    folderContains: args.folderContains,
    dirMatch: args.dirMatch,
    files: files.length,
    filesFound: found.length,
    filesRead: files.length,
    durations: summarizeDurations(acc),
    hooks: summarize(acc),
    refusals: summarizeRefusals(acc),
  };
  stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatText(report)}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
